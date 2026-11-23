// What a workspace can have installed, and what this copy has. Each module describes itself as a feature in
// modules/<id>/module.json: its name and what it does, in English with translations, whether it is core, and which
// features it needs. Core features are always installed; every other one is installed unless left out.
//
// The choice is made once, after the first `pnpm install`, in a list in the terminal, and kept in
// workspace.features.json beside package.json, which git ignores: it belongs to this copy, not to the repository.
// A later `pnpm install` asks again only when features have been added since; new ones are chosen to begin with.
// Without a terminal (CI, Docker) nothing is asked and every feature is installed, or what WORKSPACE_FEATURES lists.
//
//   pnpm features                    the list again, to change the choice
//   pnpm features --all              every feature
//   pnpm features --without chat,meet
//   pnpm features --only office,mail the core and these
//   pnpm features --list             what is installed
//   WORKSPACE_FEATURES=office,mail   the same as --only, for one run (all: every feature)
//
// What is chosen decides what scripts/modules.mjs lists for the server and the page, so what the server loads, what
// the launcher shows and what the build holds. The packages are installed either way, from the one lockfile.
import { existsSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ReadStream, WriteStream } from "node:tty";
import { fileURLToPath } from "node:url";

export const SELECTION_FILE = "workspace.features.json";
const byOrder = (left, right) => left.order - right.order || left.id.localeCompare(right.id);

/** Whether a side's entry says it is planned (`state: "planned"`), which is how `pnpm new:module --planned` makes it. */
function plannedSide(root, dir) {
  const manifest = join(root, dir, "package.json");
  if (!existsSync(manifest)) return undefined;
  const entry = JSON.parse(readFileSync(manifest, "utf8")).exports?.["."];
  return typeof entry === "string" && /state: "planned"/.test(readFileSync(join(root, dir, entry), "utf8"));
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

/** What `features` adds to a choice: the core, and everything a chosen feature needs. */
export function complete(features, chosen) {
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

/** A choice without `id`, and without what needs it. The core cannot be left out. */
export function without(features, selected, id) {
  const next = new Set(selected);
  const leave = (gone) => {
    if (features.find((feature) => feature.id === gone)?.core || !next.delete(gone)) return;
    for (const feature of features) if (feature.requires.includes(gone)) leave(feature.id);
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

const chinese = /^zh/i.test(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || Intl.DateTimeFormat().resolvedOptions().locale);
const text = chinese ? {
  title: "选择这个工作区要安装的功能", core: "必装", optional: "可选（默认全部安装）",
  keys: "↑↓ 移动 · 空格 选择/取消 · a 全选/全不选 · 回车 确认 · Esc 保持原样", planned: "规划中", needs: "需要",
  kept: "未作更改。", summary: (count, total) => `已安装 ${count}/${total} 项功能。之后可用 pnpm features 修改。`,
} : {
  title: "Choose the features of this workspace", core: "Always installed", optional: "Optional (all installed unless left out)",
  keys: "↑↓ move · space choose · a all or none · enter confirm · esc keep as it was", planned: "planned", needs: "needs",
  kept: "Nothing changed.", summary: (count, total) => `${count} of ${total} features installed. Change them with pnpm features.`,
};
const nameOf = (feature) => (chinese && feature.translations["zh-CN"]?.name) || feature.name;
const descriptionOf = (feature) => (chinese && feature.translations["zh-CN"]?.description) || feature.description;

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
export function choose(features, selected, { stdin, stdout } = process) {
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
        const words = fit(`${nameOf(feature)}${tail ? ` (${tail})` : ""} — ${descriptionOf(feature)}`, width - 6);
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

async function main(argv) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const option = (name) => { const at = argv.indexOf(`--${name}`); return at >= 0 ? argv[at + 1] ?? "" : undefined; };
  const features = loadFeatures(root);
  const stored = readSelection(root);
  const variable = process.env.WORKSPACE_FEATURES;
  const current = resolveSelection(features, { stored, variable });
  const asking = argv.includes("--list") || argv.includes("--all") || option("only") !== undefined || option("without") !== undefined
    ? undefined : terminal();
  const ask = async () => {
    try {
      return await choose(features, current.selected, asking);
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
  if (argv.includes("--all")) next = complete(features, features.map((feature) => feature.id));
  else if (option("only") !== undefined) next = complete(features, named(option("only")));
  else if (option("without") !== undefined) next = named(option("without")).reduce((choice, id) => without(features, choice, id), current.selected);
  else if (argv.includes("--install")) {
    // After `pnpm install`: ask when there is someone to ask and something nobody was asked about. Leaving the list
    // the first time keeps everything, and is not asked again.
    if (asking && current.undecided.length) next = await ask() ?? current.selected;
    else asking?.close();
  } else if (!argv.includes("--list")) {
    if (!asking) throw new Error("There is no terminal to ask in. Use --all, --only a,b or --without a,b, or set WORKSPACE_FEATURES.");
    next = await ask();
    if (!next) console.log(text.kept);
  }
  if (next) writeSelection(root, features, next);
  const installed = next ?? current.selected;
  if (argv.includes("--list")) {
    for (const feature of features) {
      console.log(`${installed.has(feature.id) ? "[x]" : "[ ]"} ${feature.id.padEnd(14)} ${nameOf(feature)}${feature.core ? ` (${text.core})` : ""}${feature.planned ? ` (${text.planned})` : ""}`);
    }
  }
  // The lists the server and the page are put together from follow the choice.
  const { writeModuleLists } = await import("./modules.mjs");
  writeModuleLists(root, { quiet: true });
  console.log(text.summary(installed.size, features.length));
  if (installed.has("office") && !argv.includes("--install")) {
    console.log(chinese ? "可选的文件封面服务（默认关闭）：" : "Optional file cover service (off by default):");
    console.log("  WORKSPACE_COVERS_URL=http://covers:3020 docker compose --profile covers up -d");
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
