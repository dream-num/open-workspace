import { link, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parseExtension, type ExtensionManifest } from "@open-workspace/core/extensions";
import { SettingError, type ServerModule } from "./module.ts";

export type ExtensionState = "enabled" | "disabled" | "uninstalled";
export interface ExtensionInstallation { generation: number; state: ExtensionState; manifest: ExtensionManifest }
type Change = { operation: "install"; manifest: ExtensionManifest } |
  { operation: "upgrade"; manifest: ExtensionManifest; expectedVersion: string } |
  { operation: "enable" | "disable" | "uninstall"; id: string; expectedVersion: string };

const filename = /^([a-z][a-z0-9]{1,62})\.([1-9]\d{0,9})\.json$/;
const directoryOf = (data: string) => join(data, "extensions");
const missing = (failure: unknown) => (failure as NodeJS.ErrnoException).code === "ENOENT";

/** Identity and the host namespace are also present outside the generated optional server-module list. */
export function checkExtensionId(id: string, available: Pick<ServerModule, "manifest">[]) {
  if (id === "workspace" || id === "accounts" || id === "identity" || available.some(module => module.manifest.id === id)) {
    throw new SettingError("Extension ID " + id + " is reserved by the host.");
  }
}

/** The deployment CLI alone writes this journal. Its last complete generation is authoritative after a restart. */
export async function extensionInstallations(data: string): Promise<ExtensionInstallation[]> {
  const directory = directoryOf(data);
  const names = await readdir(directory).catch((failure: unknown) => { if (missing(failure)) return []; throw failure; });
  const latest = new Map<string, number>();
  for (const name of names) {
    const match = filename.exec(name);
    if (match) latest.set(match[1], Math.max(latest.get(match[1]) ?? 0, Number(match[2])));
  }
  return Promise.all([...latest].sort(([a], [b]) => a.localeCompare(b)).map(async ([id, generation]) => {
    const path = join(directory, id + "." + generation + ".json");
    try {
      const { state, manifest } = JSON.parse(await readFile(path, "utf8"));
      if (!["enabled", "disabled", "uninstalled"].includes(state)) throw new Error("Invalid installation state.");
      const checked = parseExtension(manifest);
      if (checked.id !== id) throw new Error("The module ID differs from its journal.");
      return { state, generation, manifest: checked };
    } catch (failure) { throw new Error("Cannot read extension " + id + " generation " + generation + ".", { cause: failure }); }
  }));
}

/** A create-only hard link commits one generation atomically, including concurrent first installations or upgrades. */
export async function changeExtension(data: string, change: Change): Promise<ExtensionInstallation> {
  const manifest = "manifest" in change ? parseExtension(change.manifest) : undefined;
  const id = manifest?.id ?? ("id" in change ? change.id : "");
  const current = (await extensionInstallations(data)).find(entry => entry.manifest.id === id);
  if (change.operation === "install") {
    if (current && current.state !== "uninstalled") throw new Error("Extension " + id + " is already installed.");
  } else {
    if (!current || current.state === "uninstalled") throw new Error("Extension " + id + " is not installed.");
    if (change.expectedVersion !== current.manifest.version) throw new Error("Extension " + id + " is at version " + current.manifest.version + ". Read it before changing it.");
    if (change.operation === "upgrade" && manifest!.version === current.manifest.version) throw new Error("An upgrade needs a new release version.");
  }
  const state = change.operation === "uninstall" ? "uninstalled" : change.operation === "disable" ? "disabled" :
    change.operation === "upgrade" ? current!.state : "enabled";
  if (current && !manifest && current.state === state) return current;
  const generation = (current?.generation ?? 0) + 1;
  const next = { state, generation, manifest: manifest ?? current!.manifest } satisfies ExtensionInstallation;
  const directory = directoryOf(data);
  await mkdir(directory, { recursive: true });
  const staged = join(directory, randomUUID() + ".tmp");
  try {
    await writeFile(staged, JSON.stringify({ state, manifest: next.manifest }), { flag: "wx", mode: 0o600 });
    try { await link(staged, join(directory, id + "." + generation + ".json")); }
    catch (failure) {
      if ((failure as NodeJS.ErrnoException).code === "EEXIST") throw new Error("Extension " + id + " changed concurrently. Read its current version and retry.");
      throw failure;
    }
  } finally { await rm(staged, { force: true }); }
  return next;
}
