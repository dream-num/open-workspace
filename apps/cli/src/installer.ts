import { existsSync, lstatSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir, networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { installerLanguage, installerMessages } from "./installer-messages.ts";

/*
 * The installer's choices (FR1, SET-001; ../DESIGN.md, "The installer's choices"). `open-workspace start` on a data
 * directory it has not set up asks where data is kept and which features to install, as `pnpm install` asks in a
 * checkout (scripts/features.mjs); the same choices are flags and a file, and then nothing is asked. What was chosen is
 * kept beside the data, so a later start asks nothing, and the server starts with accounts of the workspace's own at
 * localhost (or at the network address HOST names), loading the modules of the chosen features. Everything it reaches outside is handed in.
 */

/** A feature as `modules/<id>/module.json` describes it, as scripts/modules.mjs writes it beside the server's list. */
export interface Feature {
  id: string; name: string; description: string; order: number; core: boolean; requires: string[]; planned: boolean;
  translations: Record<string, { name?: string; description?: string }>;
}
/** A server module, with the feature it belongs to where it belongs to one. */
export interface ServerEntry { id: string; feature?: string; testing?: boolean; planned?: boolean }

/** The file `--answers` names, for a script (SET-001, SUT-11). */
export interface Answers {
  data?: string;
  features?: string[];
  /** Settings by key, written to the deployment file beside the data. */
  settings?: Record<string, unknown>;
}
/** What is kept in the data directory once chosen. */
export interface Installation { features: string[]; chosenAt: number }

export interface InstallerIo {
  /** Whether a person is at the terminal to answer. */
  interactive: boolean;
  ask(question: string): Promise<string>;
  say(line: string): void;
  now(): number;
}

export const INSTALLATION_FILE = "installation.json";
export const DEPLOYMENT_FILE = "deployment.json";

/** The core and everything a chosen feature needs. */
export function complete(features: Feature[], chosen: Iterable<string>): Set<string> {
  const selected = new Set([...chosen, ...features.filter((feature) => feature.core).map((feature) => feature.id)]);
  for (let added = true; added;) {
    added = false;
    for (const feature of features) {
      if (!selected.has(feature.id)) continue;
      for (const needed of feature.requires) if (!selected.has(needed)) { selected.add(needed); added = true; }
    }
  }
  return selected;
}

/** A choice without the named features and any features that require them. Core features cannot be removed. */
export function withoutFeatures(features: Feature[], selected: Iterable<string>, omitted: string[], locale = "en-US"): Set<string> {
  const words = installerMessages[installerLanguage(locale)];
  const unknown = omitted.filter((id) => !features.some((feature) => feature.id === id));
  if (unknown.length) throw new InstallerError(words.unknown(unknown, features.filter((feature) => !feature.planned).map((feature) => feature.id)));
  const next = new Set(selected);
  const leave = (gone: string) => {
    if (features.find((feature) => feature.id === gone)?.core || !next.delete(gone)) return;
    for (const feature of features) if (feature.requires.includes(gone)) leave(feature.id);
  };
  for (const id of omitted) leave(id);
  return complete(features, next);
}

/** What the list proposes: every feature that is built. Planned ones are not offered. */
export const proposed = (features: Feature[]) => complete(features, features.filter((feature) => !feature.planned).map((feature) => feature.id));

/** The ids a choice names, refused with the features there are when one is no feature. */
export function named(features: Feature[], given: string[], locale = "en-US"): Set<string> {
  const words = installerMessages[installerLanguage(locale)];
  const unknown = given.filter((id) => !features.some((feature) => feature.id === id));
  if (unknown.length) throw new InstallerError(words.unknown(unknown, features.filter(feature => !feature.planned).map(feature => feature.id)));
  const planned = given.filter((id) => features.find((feature) => feature.id === id)?.planned);
  if (planned.length) throw new InstallerError(words.planned(planned));
  return complete(features, given);
}

/** The server modules of the chosen features: those of no feature are the platform's and always load. */
export function modulesOf(entries: ServerEntry[], chosen: Set<string>): string[] {
  return entries.filter((entry) => !entry.testing && !entry.planned && (!entry.feature || chosen.has(entry.feature))).map((entry) => entry.id);
}

export class InstallerError extends Error {}

/** Asks which features, with the core fixed and what the list proposes ticked: numbers toggle, Enter confirms. */
export async function chooseFeatures(features: Feature[], io: InstallerIo, locale = "en-US"): Promise<Set<string>> {
  const language = installerLanguage(locale), words = installerMessages[language];
  const nameOf = (feature: Feature) => feature.translations[language]?.name || feature.name;
  const optional = features.filter((feature) => !feature.core && !feature.planned).sort((left, right) => left.order - right.order);
  let chosen = proposed(features);
  for (;;) {
    io.say(words.core(features.filter(feature => feature.core).map(nameOf)));
    optional.forEach((feature, index) => {
      const description = feature.translations[language]?.description || feature.description;
      io.say(`  ${String(index + 1).padStart(2)}. [${chosen.has(feature.id) ? "x" : " "}] ${words.option(nameOf(feature), description)}`);
    });
    const answer = (await io.ask(words.choose)).trim();
    if (!answer) return chosen;
    const next = new Set(chosen);
    for (const word of answer.split(/[\s,]+/)) {
      const feature = optional[Number(word) - 1];
      if (!feature) { io.say(words.invalid(word)); continue; }
      if (next.has(feature.id)) {
        next.delete(feature.id);
        // What needs it goes with it.
        for (const other of optional) if (other.requires.includes(feature.id)) next.delete(other.id);
      } else next.add(feature.id);
    }
    chosen = complete(features, next);
  }
}

export interface StartOptions {
  /** `--data`, `--features`, `--without`, `--yes`, `--interactive`, `--answers`, `--port`, as the command was given them. */
  data?: string; features?: string; without?: string; yes?: boolean; interactive?: boolean; answers?: string; port?: string;
  env: Record<string, string | undefined>;
  catalog: Feature[];
  modules: ServerEntry[];
  io: InstallerIo;
  locale?: string;
  /** The suggested directory on this machine, supplied separately from an administrator’s explicit choice. */
  defaultData?: string;
  /** This machine's address on its network, where HOST listens on every address; the first external IPv4 when absent. */
  addresses?(): string | undefined;
}

/** The first IPv4 address of this machine that is not its loopback. */
function networkAddress(): string | undefined {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) if (entry.family === "IPv4" && !entry.internal) return entry.address;
  }
  return undefined;
}

/** The host command that names an administrator and the installed server must agree on the account mode and public address. */
export function installationAccountSettings(env: NodeJS.ProcessEnv, port?: string, addresses = networkAddress) {
  // localhost, where passkeys work, unless the server listens on an address of the network, which people then open.
  const host = env.HOST?.trim();
  // Listening on every address: the first address of this machine on its network is the one others can reach.
  const reachable = host === "0.0.0.0" || host === "::" ? addresses() : host;
  const shown = reachable && !["127.0.0.1", "::1", "localhost", "0.0.0.0", "::"].includes(reachable) ? (reachable.includes(":") ? `[${reachable}]` : reachable) : "localhost";
  return {
    WORKSPACE_AUTH: env.WORKSPACE_AUTH?.trim() || "accounts",
    WORKSPACE_URL: env.WORKSPACE_URL?.trim() || `http://${shown}:${port ?? env.PORT ?? "3010"}`,
  };
}

/**
 * Settles the start of an installed server: where data is kept, which features, and the variables that follow from
 * them. Answers the variables to set, each only where the environment does not already say.
 */
export async function prepareStart(options: StartOptions): Promise<{ data: string; features: string[]; variables: Record<string, string>; first: boolean }> {
  const { env, catalog, io } = options;
  const locale = options.locale ?? (env.LC_ALL || env.LC_MESSAGES || env.LANG || Intl.DateTimeFormat().resolvedOptions().locale);
  const words = installerMessages[installerLanguage(locale)];
  const answers: Answers = options.answers ? JSON.parse(await readFile(resolve(options.answers), "utf8")) as Answers : {};
  const scripted = Boolean(options.answers || options.features || options.without || options.yes);
  const promptInteractive = Boolean(options.interactive && io.interactive && !scripted);
  let data = options.data ?? answers.data ?? env.WORKSPACE_DATA;
  const fallback = options.defaultData ?? join(homedir(), ".open-workspace");
  if (!data && promptInteractive && !existsSync(join(fallback, INSTALLATION_FILE))) {
    data = (await io.ask(words.data(fallback))).trim() || fallback;
  }
  data = resolve(data || fallback);
  const kept = join(data, INSTALLATION_FILE);
  let installation = existsSync(kept) ? JSON.parse(await readFile(kept, "utf8")) as Installation : undefined;
  const first = !installation;
  const given = options.features?.split(",").map((id) => id.trim()).filter(Boolean) ?? answers.features;
  const omitted = options.without?.split(",").map((id) => id.trim()).filter(Boolean);
  if (given && omitted?.length) {
    throw new InstallerError("Choose either --features or --without, not both.");
  }
  if (given || omitted?.length || !installation) {
    const chosen = given ? named(catalog, given, locale)
      : omitted?.length ? withoutFeatures(catalog, proposed(catalog), omitted, locale)
      : promptInteractive ? await chooseFeatures(catalog, io, locale)
      : proposed(catalog);
    installation = { features: [...chosen].sort(), chosenAt: io.now() };
    await mkdir(data, { recursive: true });
    await writeFile(kept, `${JSON.stringify(installation, null, 2)}\n`);
  }
  const variables: Record<string, string> = {};
  const set = (name: string, value: string) => { if (!env[name]?.trim()) variables[name] = value; };
  const deployment = join(data, DEPLOYMENT_FILE);
  if (answers.settings && Object.keys(answers.settings).length) {
    await writeFile(deployment, `${JSON.stringify(answers.settings, null, 2)}\n`, { mode: 0o600 });
  }
  // A broken settings link must reach the configuration reader and stop startup.
  if (!env.WORKSPACE_CONFIG_FILE?.trim() && lstatSync(deployment, { throwIfNoEntry: false })) variables.WORKSPACE_CONFIG_FILE = deployment;
  for (const [key, value] of Object.entries(installationAccountSettings(env, options.port, options.addresses))) set(key, value);
  set("WORKSPACE_MODULES", modulesOf(options.modules, new Set(installation.features)).join(","));
  if (first) io.say(words.installing(installation.features, data));
  return { data, features: installation.features, variables, first };
}

/** The terminal of the person who runs the command, as the installed command hands it. */
export function nodeIo(): InstallerIo {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI);
  return {
    interactive,
    async ask(question) {
      const reader = createInterface({ input: process.stdin, output: process.stdout });
      try { return await reader.question(question); } finally { reader.close(); }
    },
    say: (line) => console.log(line),
    now: () => Date.now(),
  };
}
