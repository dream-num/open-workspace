// Writes the lists of modules the server and the page are put together from, out of what each module says of
// itself, so that adding a module edits no list somewhere else (modules/AGENTS.md). A side of a module says it in the
// `openWorkspace` field of its package.json:
//
//   "openWorkspace": { "server": [{ "export": "files", "order": 30 }] }                        // modules/drive/server
//   "openWorkspace": { "client": [{ "export": "office", "many": true, "order": 20 }] }        // modules/office/client
//
// `export` names what the package (or its subpath `from`) exports: a ServerModule, an AppManifest or, under "admin",
// an AdminPage (platform/client-core/src/admin.ts), or with `many` an array of them. `order` places it: the server starts and reports modules in that order, and the launcher shows
// apps in it. Only the features this copy installs are listed (scripts/features.mjs); the entries depend on every
// module's packages either way. The lists, apps/api/src/modules.ts and apps/web/src/apps/modules.ts, are written
// after `pnpm install` and by `pnpm check`, and are not committed: they follow each copy's choice.
//
// Usage: node scripts/modules.mjs          writes them
//        node scripts/modules.mjs --check  fails when they are not what the modules and the choice say
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { installedFeatures, loadFeatures } from "./features.mjs";
import { readManifest, workspacePackages } from "./workspace.mjs";

const sides = {
  server: { entry: "apps/api", file: "apps/api/src/modules.ts", type: "ServerModule", typeFrom: "@open-workspace/server-core/module", name: "installed",
    doc: "The modules this server has, in the order they start and report. WORKSPACE_MODULES chooses which a deployment loads." },
  client: { entry: "apps/web", file: "apps/web/src/apps/modules.ts", type: "AppManifest", typeFrom: "@open-workspace/client-core/apps", name: "installedApps",
    doc: "The apps of this workspace, in the order the launcher shows them." },
  admin: { entry: "apps/web", file: "apps/web/src/apps/admin.ts", type: "AdminPage", typeFrom: "@open-workspace/client-core/admin", name: "installedAdminPages",
    doc: "The pages modules add to the Admin console, in the order each section shows them." },
};

// The deployment, including a server-only service, supplies the page with the names of the services it has.
function serverLabels(root, selected, entries) {
  const label = ({ name, translations }) => ({
    name,
    translations: Object.fromEntries(Object.entries(translations ?? {}).filter(([, value]) => value.name).map(([tag, value]) => [tag, value.name])),
  });
  const features = Object.fromEntries(loadFeatures(root).filter(({ id }) => selected.has(id)).map((feature) => [feature.id, label(feature)]));
  const rows = [];
  for (const entry of entries) {
    if (!entry.display && !features[entry.feature]) continue;
    const value = entry.display ? JSON.stringify(label(entry.display)) : `features[${JSON.stringify(entry.feature)}]`;
    rows.push(entry.many
      ? `  ...Object.fromEntries(${entry.export}.map(({ manifest }) => [manifest.id, ${value}])),`
      : `  [${entry.export}.manifest.id]: ${value},`);
  }
  // The feature each server module belongs to, and the features this copy has, for the installer's choices (FR1).
  const owners = entries.filter((entry) => entry.feature).map((entry) => entry.many
    ? `  ...Object.fromEntries(${entry.export}.map(({ manifest }) => [manifest.id, ${JSON.stringify(entry.feature)}])),`
    : `  [${entry.export}.manifest.id]: ${JSON.stringify(entry.feature)},`);
  const catalog = loadFeatures(root).filter(({ id }) => selected.has(id))
    .map(({ id, name, description, order, core, requires, planned, translations }) => ({ id, name, description, order, core, requires, planned, translations }));
  return [
    `const features: Record<string, { name: string; translations: Record<string, string> }> = ${JSON.stringify(features, null, 2)};`,
    "export const serviceLabels = { ...features,", ...rows, "};", "",
    "/** The feature each server module belongs to; a module of none is the platform's. */",
    "export const featureOf: Record<string, string> = {", ...owners, "};", "",
    "/** The features this copy has, as their module.json files describe them. */",
    `export const featureCatalog = ${JSON.stringify(catalog)};`, "",
  ];
}

/**
 * The two lists, and the entries' manifests when a module's package is missing from their dependencies. `selected`
 * names the features to list; a package outside `modules/` is always listed.
 */
export function moduleLists(root, selected) {
  const problems = [];
  const entries = { server: [], client: [], admin: [] };
  const all = { server: [], client: [], admin: [] };
  for (const dir of workspacePackages(root)) {
    const manifest = readManifest(root, dir);
    const described = manifest.openWorkspace;
    if (!described) continue;
    for (const side of Object.keys(described)) {
      if (!sides[side]) { problems.push(`${dir}: "openWorkspace" has "${side}", which is not "server", "client" or "admin".`); continue; }
      for (const item of described[side]) {
        const from = item.from && item.from !== "." ? `${manifest.name}/${item.from.replace(/^\.\//, "")}` : manifest.name;
        const exported = item.from && item.from !== "." ? item.from : ".";
        if (!manifest.exports?.[exported]) problems.push(`${dir}: "openWorkspace" names ${exported}, which the package does not export.`);
        if (!/^[A-Za-z_$][\w$]*$/.test(item.export ?? "")) problems.push(`${dir}: "openWorkspace" needs "export", the name of what the package exports.`);
        if (!Number.isFinite(item.order)) problems.push(`${dir}: "openWorkspace" gives ${item.export} no "order".`);
        const entry = { package: manifest.name, from, export: item.export, many: Boolean(item.many), order: item.order };
        all[side].push(entry);
        const feature = /^modules\/([^/]+)\//.exec(dir)?.[1] ?? item.feature;
        if (!feature || selected.has(feature)) entries[side].push({ ...entry, feature, display: item.display });
      }
    }
  }

  const written = [];
  // Two lists can share an entry (the page has its apps and its Admin pages), and its manifest is written once.
  const entryManifests = new Map();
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
      "// Written by scripts/modules.mjs from the `openWorkspace` field of each module's package.json and the features this",
      "// copy installs (`pnpm features`). Not committed: `pnpm install` and `pnpm check` write it again.",
      `import type { ${rules.type} } from "${rules.typeFrom}";`,
      ...imports,
      "",
      `/** ${rules.doc} */`,
      `export const ${rules.name}: ${rules.type}[] = [${list.map((entry) => entry.many ? `...${entry.export}` : entry.export).join(", ")}];`,
      "",
      ...(side === "server" ? serverLabels(root, selected, list) : []),
    ].join("\n");
    written.push({ file: rules.file, text });
    // The entry depends on every module's package, chosen or not, so that the lockfile is one for every choice.
    if (!entryManifests.has(rules.entry)) entryManifests.set(rules.entry, { manifest: readManifest(root, rules.entry), changed: false });
    const entryManifest = entryManifests.get(rules.entry);
    const missing = [...new Set(all[side].map((entry) => entry.package))].filter((name) => !entryManifest.manifest.dependencies?.[name]);
    if (missing.length) {
      entryManifest.manifest.dependencies = Object.fromEntries(Object.entries({ ...entryManifest.manifest.dependencies, ...Object.fromEntries(missing.map((name) => [name, "workspace:*"])) }).sort());
      entryManifest.changed = true;
    }
  }
  for (const [entry, { manifest, changed }] of entryManifests) {
    if (changed) written.push({ file: `${entry}/package.json`, text: `${JSON.stringify(manifest, null, 2)}\n` });
  }

  return { problems, written, serverEntries: entries.server, counts: { server: entries.server.length, client: entries.client.length, admin: entries.admin.length } };
}

/** Writes what is out of date and says what it wrote; throws with every problem the descriptions have. */
export function writeModuleLists(root, { check = false, quiet = false } = {}) {
  const { selected } = installedFeatures(root);
  const { problems, written, counts } = moduleLists(root, selected);
  if (problems.length) throw new Error(`The modules do not all say what they are:\n  ${problems.join("\n  ")}`);
  const stale = written.filter(({ file, text }) => { try { return readFileSync(join(root, file), "utf8") !== text; } catch { return true; } });
  if (check) {
    if (stale.length) throw new Error(`${stale.map(({ file }) => file).join(", ")} ${stale.length === 1 ? "is" : "are"} not what the modules say. Run \`pnpm modules\` and then \`pnpm install\`.`);
  } else {
    for (const { file, text } of stale) writeFileSync(join(root, file), text);
    if (stale.some(({ file }) => file.endsWith("package.json"))) console.log("A module's package is new to the server or the page: run `pnpm install` to link it.");
  }
  if (!quiet) console.log(`Modules registered: ${counts.server} on the server, ${counts.client} in the page, ${counts.admin} Admin ${counts.admin === 1 ? "page" : "pages"}.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    writeModuleLists(fileURLToPath(new URL("..", import.meta.url)), { check: process.argv.includes("--check") });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
