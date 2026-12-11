import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readManifest, workspacePackages } from "./workspace.mjs";

export const root = fileURLToPath(new URL("..", import.meta.url));
export const platforms = ["linux-x64-gnu", "linux-arm64-gnu", "linux-x64-musl", "darwin-arm64", "darwin-x64", "win32-x64-msvc"];

export function engines() {
  return workspacePackages(root).filter(dir => dir.startsWith("engines/")).flatMap(dir => {
    const { version, openWorkspace } = readManifest(root, dir);
    const engine = openWorkspace?.engine;
    if (!engine) return [];
    if (engine.kind !== "napi" || !engine.crate || !engine.npmPrefix) throw new Error("Invalid engine manifest in " + dir);
    return [{ ...engine, dir, name: basename(dir), version }];
  });
}

export function hostPlatform() {
  const abi = process.platform === "linux" ? (process.report.getReport().header.glibcVersionRuntime ? "-gnu" : "-musl")
    : process.platform === "win32" ? "-msvc" : "";
  return process.platform + "-" + process.arch + abi;
}

export function asset(engine, platform) {
  const lock = readFileSync(join(root, "engines/Cargo.lock"), "utf8").replaceAll("\r\n", "\n");
  const version = createHash("sha256").update(lock).digest("hex").slice(0, 16);
  return engine.name + "-" + platform + "-" + version + ".node";
}
