// Writes the lists of modules the server and the page are put together from, out of what each module says of
// itself, so that adding a module edits no list somewhere else (modules/AGENTS.md). A side of a module says it in the
// `openWorkspace` field of its package.json:
//
//   "openWorkspace": { "server": [{ "export": "files", "order": 30 }] }                        // modules/drive/server
//   "openWorkspace": { "client": [{ "export": "office", "many": true, "order": 20 }] }        // modules/office/client
//
// `export` names what the package (or its subpath `from`) exports: a ServerModule or an AppManifest, or with `many`
// an array of them. `order` places it: the server starts and reports modules in that order, and the launcher shows
// apps in it. The lists go to apps/api/src/modules.ts and apps/web/src/apps/modules.ts, and the packages to the
// entries' dependencies.
//
// Usage: node scripts/modules.mjs          writes them
//        node scripts/modules.mjs --check  fails when they are not what the modules say (pnpm check)
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readManifest, workspacePackages } from "./workspace.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const checking = process.argv.includes("--check");

const sides = {
  server: { entry: "apps/api", file: "apps/api/src/modules.ts", type: "ServerModule", typeFrom: "@open-workspace/server-core/module", name: "installed",
    doc: "The modules this server has, in the order they start and report. WORKSPACE_MODULES chooses which a deployment loads." },
  client: { entry: "apps/web", file: "apps/web/src/apps/modules.ts", type: "AppManifest", typeFrom: "@open-workspace/client-core/apps", name: "installedApps",
    doc: "The apps of this workspace, in the order the launcher shows them." },
};

const problems = [];
const entries = { server: [], client: [] };
for (const dir of workspacePackages(root)) {
  const manifest = readManifest(root, dir);
  const described = manifest.openWorkspace;
  if (!described) continue;
  for (const side of Object.keys(described)) {
    if (!sides[side]) { problems.push(`${dir}: "openWorkspace" has "${side}", which is neither "server" nor "client".`); continue; }
    for (const item of described[side]) {
      const from = item.from && item.from !== "." ? `${manifest.name}/${item.from.replace(/^\.\//, "")}` : manifest.name;
      const exported = item.from && item.from !== "." ? item.from : ".";
      if (!manifest.exports?.[exported]) problems.push(`${dir}: "openWorkspace" names ${exported}, which the package does not export.`);
      if (!/^[A-Za-z_$][\w$]*$/.test(item.export ?? "")) problems.push(`${dir}: "openWorkspace" needs "export", the name of what the package exports.`);
      if (!Number.isFinite(item.order)) problems.push(`${dir}: "openWorkspace" gives ${item.export} no "order".`);
      entries[side].push({ package: manifest.name, from, export: item.export, many: Boolean(item.many), order: item.order });
    }
  }
}

const written = [];
for (const [side, rules] of Object.entries(sides)) {
  const list = entries[side].sort((left, right) => left.order - right.order || left.export.localeCompare(right.export));
  const names = new Map();
  for (const entry of list) {
    if (names.has(entry.export)) problems.push(`Two ${side} modules are both exported as "${entry.export}" (${names.get(entry.export)} and ${entry.package}).`);
    names.set(entry.export, entry.package);
  }
  const imports = [...new Set(list.map((entry) => entry.from))].sort().map((from) =>
    `import { ${list.filter((entry) => entry.from === from).map((entry) => entry.export).sort().join(", ")} } from "${from}";`);
  const text = [
    "// Written by scripts/modules.mjs from the `openWorkspace` field of each module's package.json; `pnpm modules` writes",
    "// it again. A module is added by saying so in its own package.json, not here.",
    `import type { ${rules.type} } from "${rules.typeFrom}";`,
    ...imports,
    "",
    `/** ${rules.doc} */`,
    `export const ${rules.name}: ${rules.type}[] = [${list.map((entry) => entry.many ? `...${entry.export}` : entry.export).join(", ")}];`,
    "",
  ].join("\n");
  written.push({ file: rules.file, text });
  // The entry depends on every package it is put together from.
  const entryManifest = readManifest(root, rules.entry);
  const needed = [...new Set(list.map((entry) => entry.package))];
  const missing = needed.filter((name) => !entryManifest.dependencies?.[name]);
  if (missing.length) {
    entryManifest.dependencies = Object.fromEntries(Object.entries({ ...entryManifest.dependencies, ...Object.fromEntries(missing.map((name) => [name, "workspace:*"])) }).sort());
    written.push({ file: `${rules.entry}/package.json`, text: `${JSON.stringify(entryManifest, null, 2)}\n` });
  }
}

if (problems.length) {
  console.error(`The modules do not all say what they are:\n  ${problems.join("\n  ")}`);
  process.exit(1);
}
const stale = written.filter(({ file, text }) => { try { return readFileSync(join(root, file), "utf8") !== text; } catch { return true; } });
if (checking) {
  if (stale.length) {
    console.error(`${stale.map(({ file }) => file).join(", ")} ${stale.length === 1 ? "is" : "are"} not what the modules say. Run \`pnpm modules\` and then \`pnpm install\`.`);
    process.exit(1);
  }
  console.log(`Modules registered: ${entries.server.length} on the server, ${entries.client.length} in the page.`);
} else {
  for (const { file, text } of stale) writeFileSync(join(root, file), text);
  console.log(stale.length ? `Wrote ${stale.map(({ file }) => file).join(", ")}.${stale.some(({ file }) => file.endsWith("package.json")) ? " Run `pnpm install` to link the new packages." : ""}` : "The module lists are up to date.");
}
