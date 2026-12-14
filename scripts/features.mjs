// What a workspace can have installed, and what this copy has. Each module describes itself as a feature in
// modules/<id>/module.json: its name and what it does, in English with translations, whether it is core, and which
// features it needs. Core features are always installed; every other one is installed unless left out.
//
// Every built feature is installed by default for a unified out-of-the-box experience (`pnpm install` never prompts).
// To customize which features this copy installs, pass explicit CLI flags (stored in gitignored workspace.features.json):
//
//   pnpm features --all              install every feature (default)
//   pnpm features --only office,mail install core plus these features
//   pnpm features --without chat,meet remove these features (and any that require them)
//   pnpm features --list             show what is installed
//   pnpm features --interactive      open the optional interactive checklist in a terminal
//   WORKSPACE_FEATURES=office,mail   same as --only, for one run (all: every feature)
//
// What is chosen decides what scripts/modules.mjs lists for the server and the page, so what the server loads, what
// the launcher shows and what the build holds. The packages are installed either way, from the one lockfile.
import { existsSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReadStream, WriteStream } from "node:tty";
import { fileURLToPath } from "node:url";
import { installerLanguage } from "../apps/cli/src/installer-messages.ts";
import { featureMenuMessages } from "./feature-menu-messages.ts";

import { contributionSource } from "./workspace.mjs";

export const SELECTION_FILE = "workspace.features.json";
const byOrder = (left, right) => left.order - right.order || left.id.localeCompare(right.id);

/** Whether a side's entry says it is planned (`state: "planned"`), which is how `pnpm new:module --planned` makes it. */
function plannedSide(root, dir) {
  const manifest = join(root, dir, "package.json");
  if (!existsSync(manifest)) return undefined;
  const entry = contributionSource(dir, JSON.parse(readFileSync(manifest, "utf8")), {}, dir.split("/").at(-1));
  return Boolean(entry && /state: "planned"/.test(readFileSync(join(root, entry), "utf8")));
}

/** Every feature, in the order the list shows them. Throws with every problem the descriptions have. */
export function loadFeatures(root) {
  const modules = join(root, "modules");
  const features = [];
  const problems = [];
  for (const id of existsSync(modules) ? readdirSync(modules).sort() : []) {
    const file = join(modules, id, "module.json");
    if (!existsSync(file)) continue;
    const described = JSON.parse(readFileSync(file, "utf8"));
    if (!described.name || !described.description) problems.push(`modules/${id}/module.json needs "name" and "description".`);
    if (!Number.isFinite(described.order)) problems.push(`modules/${id}/module.json needs "order".`);
    const sides = ["server", "client"].map((side) => plannedSide(root, `modules/${id}/${side}`)).filter((side) => side !== undefined);
    features.push({
      id, name: described.name, description: described.description, order: described.order ?? 0,
      core: described.core === true, requires: described.requires ?? [], translations: described.translations ?? {},
      // A module with no side yet, or whose every side is planned, is planned.
      planned: sides.every(Boolean),
    });
  }
  // Interface packs (U8, decision 0107): each pack under interfaces/<id>/package.json (`openWorkspace.interface`) is
  // independently installable via `pnpm features` (feature id `interface-<id>`). At least one pack always stays installed.
  const interfaces = join(root, "interfaces");
  for (const dir of existsSync(interfaces) ? readdirSync(interfaces).sort() : []) {
    const file = join(interfaces, dir, "package.json");
    if (!existsSync(file)) continue;
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    const described = manifest.openWorkspace?.interface;
    if (!described) continue;
    if (!described.id || !described.name || !described.description) {
      problems.push(`interfaces/${dir}/package.json openWorkspace.interface needs "id", "name" and "description".`);
    }
    if (!Number.isFinite(described.order)) problems.push(`interfaces/${dir}/package.json openWorkspace.interface needs "order".`);
    features.push({
      id: `interface-${described.id ?? dir}`,
      name: described.name ?? dir,
      description: described.description ?? "",
      order: 900 + (described.order ?? 0),
      core: false,
      kind: "interface",
      packId: described.id ?? dir,
      requires: [],
      translations: described.translations ?? {},
      planned: false,
    });
  }
  const ids = new Set(features.map((feature) => feature.id));
  for (const feature of features) {
    for (const needed of feature.requires) {
      if (!ids.has(needed)) problems.push(`modules/${feature.id}/module.json requires "${needed}", which is no module.`);
      else if (feature.core && !features.find((other) => other.id === needed).core) problems.push(`${feature.id} is core and requires ${needed}, which is not.`);
    }
  }
  if (problems.length) throw new Error(`The features do not all say what they are:\n  ${problems.join("\n  ")}`);
  return features.sort(byOrder);
}

/** What `features` adds to a choice: the core, everything a chosen feature needs, and at least one interface pack. */
export function complete(features, chosen) {
  const selected = new Set([...chosen, ...features.filter((feature) => feature.core).map((feature) => feature.id)]);
  for (let added = true; added;) {
    added = false;
    for (const feature of features) {
      if (!selected.has(feature.id)) continue;
      for (const needed of feature.requires) if (!selected.has(needed)) { selected.add(needed); added = true; }
    }
  }
  const packs = features.filter((feature) => feature.kind === "interface");
  if (packs.length && !packs.some((pack) => selected.has(pack.id))) {
    selected.add(packs[0].id);
  }
  return selected;
}

/** A choice without `id`, and without what needs it. The core and the last remaining interface pack cannot be left out. */
export function without(features, selected, id) {
  const next = new Set(selected);
  const leave = (gone) => {
    const feature = features.find((entry) => entry.id === gone);
    if (!feature || feature.core) return;
    if (feature.kind === "interface") {
      const remaining = features.filter((entry) => entry.kind === "interface" && next.has(entry.id) && entry.id !== gone);
      if (remaining.length === 0) return;
    }
    if (!next.delete(gone)) return;
    for (const other of features) if (other.requires.includes(gone)) leave(other.id);
  };
  leave(id);
  return next;
}

export function readSelection(root) {
  const file = join(root, SELECTION_FILE);
  if (!existsSync(file)) return undefined;
  const stored = JSON.parse(readFileSync(file, "utf8"));
  return { chosen: stored.chosen ?? [], offered: stored.offered ?? [] };
}

export function writeSelection(root, features, selected) {
  const optional = features.filter((feature) => !feature.core);
  writeFileSync(join(root, SELECTION_FILE), `${JSON.stringify({
    $comment: "The features this copy of the workspace installs, chosen with `pnpm features`. Not committed.",
    chosen: optional.filter((feature) => selected.has(feature.id)).map((feature) => feature.id),
    offered: optional.map((feature) => feature.id),
  }, null, 2)}\n`);
}

/**
 * What is installed: WORKSPACE_FEATURES when it is set, else the kept choice with every feature added since it was
 * made, else everything. `undecided` names the features nobody has been asked about yet.
 */
export function resolveSelection(features, { stored, variable } = {}) {
  const optional = features.filter((feature) => !feature.core).map((feature) => feature.id);
  if (variable !== undefined && variable.trim() !== "") {
    const listed = variable.split(",").map((id) => id.trim()).filter(Boolean);
    if (listed.length === 1 && listed[0] === "all") return { selected: complete(features, optional), undecided: [], source: "variable" };
    const unknown = listed.filter((id) => !features.some((feature) => feature.id === id));
    if (unknown.length) throw new Error(`WORKSPACE_FEATURES names ${unknown.join(", ")}, which ${unknown.length === 1 ? "is" : "are"} no feature. There are ${features.map((feature) => feature.id).join(", ")}.`);
    return { selected: complete(features, listed), undecided: [], source: "variable" };
  }
  if (!stored) return { selected: complete(features, optional), undecided: optional, source: "default" };
  const added = optional.filter((id) => !stored.offered.includes(id));
  return { selected: complete(features, [...stored.chosen.filter((id) => optional.includes(id)), ...added]), undecided: added, source: "file" };
}

/** What this copy installs, for scripts/modules.mjs. */
export function installedFeatures(root, env = process.env) {
  const features = loadFeatures(root);
  return { features, ...resolveSelection(features, { stored: readSelection(root), variable: env.WORKSPACE_FEATURES }) };
}

// The list in the terminal.

const environmentLocale = () => process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale;
const featureText = (feature, language, field) => feature.translations[language]?.[field] || feature[field];

/** Columns a string takes in a terminal: two for the wide characters of Chinese, Japanese and Korean. */
function columns(value) {
  let width = 0;
  for (const character of value) {
    const code = character.codePointAt(0);
    width += code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3)
      || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6)) ? 2 : 1;
  }
  return width;
}
function fit(value, width) {
  if (columns(value) <= width) return value;
  let out = "";
  for (const character of value) {
    if (columns(`${out}${character}…`) > width) break;
    out += character;
  }
  return `${out}…`;
}

/**
 * The terminal of the person running the command. `pnpm install` passes a script's output through its own reporter,
 * so the script talks to the terminal directly, as installers that ask questions do. None in CI, in Docker or on a
 * machine without one; Windows is asked only from `pnpm features` itself.
 */
function terminal() {
  if (process.env.CI || process.env.WORKSPACE_FEATURES) return undefined;
  if (process.stdin.isTTY && process.stdout.isTTY) return { stdin: process.stdin, stdout: process.stdout, close() {} };
  if (process.platform === "win32") return undefined;
  try {
    const stdin = new ReadStream(openSync("/dev/tty", "r"));
    const stdout = new WriteStream(openSync("/dev/tty", "w"));
    return { stdin, stdout, close() { stdin.destroy(); stdout.destroy(); } };
  } catch {
    return undefined;
  }
}

/** Asks with a list of check boxes. Answers the new choice, or undefined when the person kept the old one. */
export function choose(features, selected, { stdin, stdout } = process, locale = environmentLocale()) {
  const language = installerLanguage(locale);
  const text = featureMenuMessages[language];
  const nameOf = feature => featureText(feature, language, "name");
  const optional = features.filter((feature) => !feature.core);
  const core = features.filter((feature) => feature.core);
  let chosen = new Set(selected);
  let cursor = 0;
  let drawn = 0;
  const dim = (value) => `\x1b[2m${value}\x1b[22m`;
  const draw = () => {
    const width = Math.max(40, (stdout.columns || 80) - 1);
    const lines = [
      `\x1b[1m${text.title}\x1b[22m`,
      dim(fit(`${text.core}: ${core.map(nameOf).join(", ")}`, width)),
      text.optional,
      ...optional.map((feature, index) => {
        const here = index === cursor;
        const needs = feature.requires.filter((id) => !features.find((other) => other.id === id).core);
        const tail = [feature.planned ? text.planned : "", needs.length ? `${text.needs} ${needs.map((id) => nameOf(features.find((other) => other.id === id))).join(", ")}` : ""].filter(Boolean).join(" · ");
        // Six columns go to the pointer and the box.
        const words = fit(`${nameOf(feature)}${tail ? ` (${tail})` : ""} — ${featureText(feature, language, "description")}`, width - 6);
        return `${here ? "\x1b[36m›\x1b[39m" : " "} ${chosen.has(feature.id) ? "\x1b[32m[x]\x1b[39m" : "[ ]"} ${here ? `\x1b[1m${words}\x1b[22m` : words}`;
      }),
      dim(fit(text.keys, width)),
    ];
    stdout.write(`${drawn ? `\x1b[${drawn}A` : ""}\x1b[J${lines.join("\n")}\n`);
    drawn = lines.length;
  };
  return new Promise((resolve) => {
    const finish = (answer) => {
      stdin.off("data", onKey);
      stdin.setRawMode(false);
      stdin.pause();
      resolve(answer);
    };
    // One read may hold several keys, as when they are typed fast or pasted.
    const onKey = (chunk) => {
      for (const pressed of chunk.toString().match(/\u001b\[[A-D]|[\s\S]/g) ?? []) {
        if (pressed === "\u0003" || pressed === "\u001b" || pressed === "q") return finish(undefined);
        if (pressed === "\r" || pressed === "\n") return finish(chosen);
        if (pressed === "\u001b[A" || pressed === "k") cursor = (cursor + optional.length - 1) % optional.length;
        else if (pressed === "\u001b[B" || pressed === "j") cursor = (cursor + 1) % optional.length;
        else if (pressed === " ") {
          const feature = optional[cursor];
          chosen = chosen.has(feature.id) ? without(features, chosen, feature.id) : complete(features, [...chosen, feature.id]);
        } else if (pressed === "a") {
          chosen = optional.every((feature) => chosen.has(feature.id)) ? complete(features, []) : complete(features, optional.map((feature) => feature.id));
        }
      }
      draw();
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onKey);
    draw();
  });
}

function formatFeaturesHelp() {
  return [
    "Usage: pnpm features [options]",
    "",
    "Inspect or customize which Open Workspace features are enabled in this checkout.",
    "Choices are stored in git-ignored workspace.features.json (core features always stay enabled).",
    "",
    "Options:",
    "  --list              Show all features and whether each is installed (default)",
    "  --all               Install every built feature",
    "  --only <a,b>        Install core plus only the named comma-separated features",
    "  --without <a,b>     Omit the named comma-separated features (and any that require them)",
    "  --interactive       Open the interactive feature checklist in a terminal",
    "  --help, -h          Show this help message",
    "",
    "Environment:",
    "  WORKSPACE_FEATURES=office,mail   Override enabled features for one run (or \"all\")",
  ].join("\n");
}

async function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(formatFeaturesHelp());
    return;
  }
  const knownFlags = new Set(["--list", "--all", "--interactive", "--install", "--only", "--without"]);
  const parsed = { list: false, all: false, interactive: false, install: false, only: undefined, without: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue;
    if (arg === "--only") {
      const value = argv[++i];
      if (!value || value.startsWith("-")) throw new Error("--only requires a comma-separated list of feature IDs (for example: pnpm features --only office,mail).");
      parsed.only = value;
    } else if (arg.startsWith("--only=")) {
      const value = arg.slice("--only=".length);
      if (!value) throw new Error("--only requires a comma-separated list of feature IDs (for example: pnpm features --only office,mail).");
      parsed.only = value;
    } else if (arg === "--without") {
      const value = argv[++i];
      if (!value || value.startsWith("-")) throw new Error("--without requires a comma-separated list of feature IDs (for example: pnpm features --without chat,meet).");
      parsed.without = value;
    } else if (arg.startsWith("--without=")) {
      const value = arg.slice("--without=".length);
      if (!value) throw new Error("--without requires a comma-separated list of feature IDs (for example: pnpm features --without chat,meet).");
      parsed.without = value;
    } else if (knownFlags.has(arg)) {
      parsed[arg.slice(2)] = true;
    } else {
      throw new Error(`Unknown option: ${arg}. Run \`pnpm features --help\` for usage.`);
    }
  }
  const language = installerLanguage(environmentLocale());
  const text = featureMenuMessages[language];
  const root = fileURLToPath(new URL("..", import.meta.url));
  const features = loadFeatures(root);
  const stored = readSelection(root);
  const variable = process.env.WORKSPACE_FEATURES;
  const current = resolveSelection(features, { stored, variable });
  const interactive = parsed.interactive;
  const asking = interactive ? terminal() : undefined;
  const ask = async () => {
    try {
      return await choose(features, current.selected, asking, language);
    } finally {
      asking.close();
    }
  };
  const named = (value) => {
    const ids = value.split(",").map((id) => id.trim()).filter(Boolean);
    const unknown = ids.filter((id) => !features.some((feature) => feature.id === id));
    if (unknown.length) throw new Error(`There is no feature ${unknown.join(", ")}. There are ${features.map((feature) => feature.id).join(", ")}.`);
    return ids;
  };

  let next;
  let showList = parsed.list;
  if (parsed.all) next = complete(features, features.map((feature) => feature.id));
  else if (parsed.only !== undefined) next = complete(features, named(parsed.only));
  else if (parsed.without !== undefined) next = named(parsed.without).reduce((choice, id) => without(features, choice, id), current.selected);
  else if (parsed.install) {
    // Default `pnpm install` installs every built feature with zero interactive prompts.
    // Existing explicit selections in workspace.features.json stay intact while auto-adding new features.
    if (stored && current.undecided.length) next = current.selected;
  } else if (interactive) {
    if (!asking) throw new Error("There is no terminal to ask in. Use --all, --only a,b or --without a,b, or set WORKSPACE_FEATURES.");
    next = await ask();
    if (!next) console.log(text.kept);
  } else {
    showList = true;
  }
  if (next) writeSelection(root, features, next);
  const installed = next ?? current.selected;
  if (showList) {
    for (const feature of features) {
      console.log(`${installed.has(feature.id) ? "[x]" : "[ ]"} ${feature.id.padEnd(14)} ${featureText(feature, language, "name")}${feature.core ? ` (${text.core})` : ""}${feature.planned ? ` (${text.planned})` : ""}`);
    }
    if (!argv.includes("--list")) {
      console.log("\nChange features by command: pnpm features --all | --only a,b | --without a,b | --interactive");
    }
  }
  // The lists the server and the page are put together from follow the choice.
  const { writeModuleLists } = await import("./modules.mjs");
  writeModuleLists(root, { quiet: true });
  console.log(text.summary(installed.size, features.length));
  if (installed.has("office") && !argv.includes("--install")) {
    console.log(text.covers);
    console.log("  WORKSPACE_COVERS_URL=http://covers:3020 docker compose --profile covers up -d");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
