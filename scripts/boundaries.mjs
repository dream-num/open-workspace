// Checks who may depend on whom. Every part with code is a workspace package (pnpm-workspace.yaml lists them), and
// the workspace stays easy to extend, and its parts stay separate pieces of work, only while these hold:
//   - the core (platform/core) depends on nothing, and a module's contracts only on the core;
//   - the Intl runtime (platform/intl), which turns a localization context into text on either side, depends only on
//     the core, and anything but the core and contracts may use it;
//   - the client core (platform/client-core) knows no module, and a module's client side (modules/<name>/client)
//     uses the client core and never another module;
//   - the server core (platform/server-core) knows no module, and a module's server side (modules/<name>/server)
//     uses the server core and never another module; a protocol adapter (protocols/<name>) does the same;
//   - a module holds no SQL: the database layer (platform/database) answers the repository interface a module
//     declares, so it may depend on a module's server side, and nothing but an entry depends on it;
//   - only the entries (apps/<name>) put modules together: the web app the client sides, the others the server sides;
//   - no client package depends on a server package, and no server package on a client package;
//   - there are no cycles.
// A package reaches another only through a dependency it declares and a subpath the other exports, and a relative
// import never leaves its own package. What two modules both need belongs one level down, in a core.
//
// Usage: node scripts/boundaries.mjs [root]
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, posix, resolve } from "node:path";
import { registeredImport } from "./modules.mjs";
import { workspacePackages } from "./workspace.mjs";

const root = resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
const SCOPE = "@open-workspace/";

/** What a package is, from where it is: its kind and the side of the product it is on. */
function kindOf(dir) {
  const [top, second, third] = dir.split("/");
  if (dir === "platform/core") return { kind: "core", side: "both" };
  if (dir === "platform/intl") return { kind: "intl", side: "both" };
  if (dir === "platform/client-core") return { kind: "client core", side: "client" };
  if (dir === "platform/server-core") return { kind: "server core", side: "server" };
  if (dir === "platform/database") return { kind: "database layer", side: "server" };
  if (top === "modules" && third === "contracts") return { kind: "contracts", side: "both", module: second };
  if (top === "modules" && third === "client") return { kind: "module client", side: "client", module: second };
  if (top === "modules" && third === "server") return { kind: "module server", side: "server", module: second };
  if (dir === "packages/client") return { kind: "public client", side: "both" };
  if (top === "protocols") return { kind: "protocol adapter", side: "server" };
  if (top === "connectors") return { kind: "connector", side: "server" };
  if (top === "engines") return { kind: "engine", side: "server" };
  if (top === "interfaces") return { kind: "interface pack", side: "client" };
  if (dir === "apps/web") return { kind: "web app", side: "client" };
  if (top === "apps") return { kind: "server entry", side: "server" };
  return undefined;
}

/** "a" or "an", as the word needs. */
const an = (word) => `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;

/** Why `from` may not depend on `to`, or nothing when it may. */
function refusal(from, to) {
  if (from.side !== "both" && to.side !== "both" && from.side !== to.side) return `${an(from.side)} package depends on ${an(to.side)} package`;
  const allowed = {
    "public client": [],
    "core": [],
    "intl": ["core"],
    "contracts": ["core"],
    "client core": ["core", "intl"],
    "server core": ["core", "intl"],
    "database layer": ["core", "intl", "server core", "contracts", "module server"],
    "protocol adapter": ["core", "intl", "server core", "contracts"],
    "module client": ["core", "intl", "client core", "contracts"],
    "module server": ["core", "intl", "server core", "contracts", "engine"],
    engine: [],
    connector: ["core", "intl", "server core", "contracts"],
    "interface pack": ["core", "intl", "client core"],
    "web app": ["core", "intl", "client core", "contracts", "module client", "interface pack"],
    "server entry": ["core", "intl", "server core", "contracts", "database layer", "protocol adapter", "module server", "connector", "engine"],
  }[from.kind];
  if (!allowed.includes(to.kind)) return `${an(from.kind)} may not depend on ${an(to.kind)}`;
  // A module's sides may use its own contracts; one module never reaches into another.
  if ((from.kind === "module client" || from.kind === "module server") && to.kind === "contracts" && to.module !== from.module) return "a module may not depend on another module";
  return undefined;
}

function walk(directory, out = []) {
  for (const name of readdirSync(join(root, directory))) {
    if (name === "node_modules" || directory === "engines" && (name === "target" || name === "dist")) continue;
    const path = posix.join(directory, name);
    if (statSync(join(root, path)).isDirectory()) { if (name !== "icons") walk(path, out); }
    else if (/\.(ts|tsx)$/.test(name)) out.push(path);
  }
  return out;
}

const problems = [];
// The packages pnpm-workspace.yaml names, by path or by pattern.
const listed = workspacePackages(root);
const packages = new Map();
for (const dir of listed) {
  const where = kindOf(dir);
  if (!where) { problems.push(`${dir}: a package in a place that has no rules (pnpm-workspace.yaml)`); continue; }
  const manifest = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
  packages.set(manifest.name, { ...where, dir, name: manifest.name, manifest, deps: Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith(SCOPE)) });
}
const byDir = [...packages.values()].sort((a, b) => b.dir.length - a.dir.length);
const ownerOf = (file) => byDir.find((entry) => file.startsWith(`${entry.dir}/`));

// Declared dependencies.
for (const entry of packages.values()) {
  for (const name of entry.deps) {
    const to = packages.get(name);
    if (!to) { problems.push(`${entry.dir}/package.json: depends on ${name}, which is not a package of the workspace`); continue; }
    const why = refusal(entry, to);
    if (why) problems.push(`${entry.dir}/package.json: ${entry.name} (${entry.kind}) depends on ${name} (${to.kind}): ${why}`);
  }
}

// Cycles.
const state = new Map();
function visit(name, path) {
  if (state.get(name) === "done") return;
  if (state.get(name) === "open") { problems.push(`a cycle: ${[...path.slice(path.indexOf(name)), name].join(" -> ")}`); return; }
  state.set(name, "open");
  for (const next of packages.get(name)?.deps ?? []) if (packages.has(next)) visit(next, [...path, name]);
  state.set(name, "done");
}
for (const name of packages.keys()) visit(name, []);

// Imports.
const exported = (entry, subpath) => {
  const exports = entry.manifest.exports;
  if (!exports) return false;
  if (typeof exports === "string") return subpath === ".";
  return Object.hasOwn(exports, subpath);
};
const places = ["platform", "modules", "protocols", "connectors", "interfaces", "apps", "packages", "engines"].filter((directory) => existsSync(join(root, directory)));
for (const file of places.flatMap((directory) => walk(directory))) {
  const from = ownerOf(file);
  if (!from) { problems.push(`${file}: code outside any package`); continue; }
  const text = readFileSync(join(root, file), "utf8");
  for (const [, specifier] of text.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
    if (specifier.startsWith(".")) {
      const target = posix.normalize(posix.join(posix.dirname(file), specifier));
      if (!target.startsWith(`${from.dir}/`)) {
        const to = ownerOf(target);
        if (!to || refusal(from, to) || !registeredImport(file, target, to.dir, to.manifest))
          problems.push(`${file}: imports ${specifier}, outside ${from.name}. Use the package's name and what it exports`);
      }
    } else if (specifier.startsWith(SCOPE)) {
      const name = specifier.split("/").slice(0, 2).join("/");
      const subpath = `.${specifier.slice(name.length)}`;
      const to = packages.get(name);
      if (!to) problems.push(`${file}: imports ${specifier}, and there is no package ${name}`);
      else if (!from.deps.includes(name)) problems.push(`${file}: imports ${name}, which ${from.dir}/package.json does not declare${refusal(from, to) ? `, and may not: ${refusal(from, to)}` : ""}`);
      else if (!exported(to, subpath)) problems.push(`${file}: imports ${specifier}, which ${name} does not export`);
    }
  }
}

if (problems.length) {
  console.error(`${problems.length} boundar${problems.length === 1 ? "y is" : "ies are"} crossed:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
console.log(`Boundaries hold: ${packages.size} packages.`);
