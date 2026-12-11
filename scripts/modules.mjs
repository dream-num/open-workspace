// Writes the lists of modules the server and the page are put together from, out of what each module says of
// itself, so that adding a module edits no list somewhere else (modules/AGENTS.md). A side of a module says it in the
// `openWorkspace` field of its package.json:
//
//   "openWorkspace": { "server": [{ "export": "files", "order": 30 }] }                        // modules/drive/server
//   "openWorkspace": { "client": [{ "export": "office", "many": true, "order": 20 }] }        // modules/office/client
//
// `export` names what the package (or its subpath `from`) exports: a ServerModule, an AppManifest or, under "admin",
// an AdminPage (platform/client-core/src/admin.ts), or with `many` an array of them. `order` places it: the server starts and reports modules in that order, and the launcher shows
// apps in it. Only the features this copy installs are listed (scripts/features.mjs); only the generated lists import their public entry points. The lists, apps/api/src/modules.ts and apps/web/src/apps/modules.ts, are written
// after `pnpm install` and by `pnpm check`, and are not committed: they follow each copy's choice.
//
// Usage: node scripts/modules.mjs          writes them
//        node scripts/modules.mjs --check  fails when they are not what the modules and the choice say
//        --web or --server writes only the consuming app; --development selects the dev server's browser exports.
import { readFileSync, writeFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { installedFeatures, loadFeatures } from "./features.mjs";
import { buildMode, contributionSource, readManifest, workspacePackages } from "./workspace.mjs";

const sides = {
  server: { file: "apps/api/src/modules.ts", type: "ServerModule", typeFrom: "@open-workspace/server-core/module", name: "installed",
    doc: "The modules this server has, in the order they start and report. WORKSPACE_MODULES chooses which a deployment loads." },
  client: { file: "apps/web/src/apps/modules.ts", type: "AppManifest", typeFrom: "@open-workspace/client-core/apps", name: "installedApps",
    doc: "The apps of this workspace, in the order the launcher shows them." },
  admin: { file: "apps/web/src/apps/admin.ts", type: "AdminPage", typeFrom: "@open-workspace/client-core/admin", name: "installedAdminPages",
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

/** Only the generated composition entry may import the public file registered for its side. */
export function registeredImport(file, target, dir, manifest) {
  return Object.entries(sides).some(([side, rules]) => rules.file === file &&
    manifest.openWorkspace?.[side]?.some(item => ["development", "production"].some(mode => contributionSource(dir, manifest, item, side, mode) === target)));
}

/** The server, client and Admin registries for one selection; tracked manifests and the lockfile belong to pnpm. */
export function moduleLists(root, selected, mode = buildMode()) {
  const problems = [];
  const entries = { server: [], client: [], admin: [] };
  for (const dir of workspacePackages(root)) {
    const manifest = readManifest(root, dir);
    const described = manifest.openWorkspace;
    if (!described) continue;
    for (const side of Object.keys(described)) {
      if (side === "engine" && dir.startsWith("engines/")) continue;
      if (!sides[side]) { problems.push(`${dir}: "openWorkspace" has "${side}", which is not "server", "client" or "admin".`); continue; }
      for (const item of described[side]) {
        const source = contributionSource(dir, manifest, item, side, mode);
        if (!source) { problems.push(`${dir}: "openWorkspace" names ${item.from ?? "."}, which must export a file in its package.`); continue; }
        if (!/^[A-Za-z_$][\w$]*$/.test(item.export ?? "")) problems.push(`${dir}: "openWorkspace" needs "export", the name of what the package exports.`);
        if (!Number.isFinite(item.order)) problems.push(`${dir}: "openWorkspace" gives ${item.export} no "order".`);
        const entry = { package: manifest.name, source, export: item.export, many: Boolean(item.many), order: item.order };
        const feature = /^modules\/([^/]+)\//.exec(dir)?.[1] ?? item.feature;
        if (!feature || selected.has(feature)) entries[side].push({ ...entry, feature, display: item.display });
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
    const imports = [...new Set(list.map(entry => entry.source))].sort().map(source => {
      const specifier = posix.relative(posix.dirname(rules.file), source);
      const names = list.filter(entry => entry.source === source).map(entry => entry.export).sort();
      return `import { ${names.join(", ")} } from "${specifier.startsWith(".") ? specifier : "./" + specifier}";`;
    });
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
  }

  return { problems, written, serverEntries: entries.server, counts: { server: entries.server.length, client: entries.client.length, admin: entries.admin.length } };
}

/** Writes what is out of date and says what it wrote; throws with every problem the descriptions have. */
export function writeModuleLists(root, { check = false, quiet = false, app, mode } = {}) {
  const { selected } = installedFeatures(root);
  const { problems, written, counts } = moduleLists(root, selected, mode);
  if (problems.length) throw new Error(`The modules do not all say what they are:\n  ${problems.join("\n  ")}`);
  const outputs = app ? written.filter(({ file }) => file.startsWith(`apps/${app}/`)) : written;
  const stale = outputs.filter(({ file, text }) => { try { return readFileSync(join(root, file), "utf8") !== text; } catch { return true; } });
  if (check) {
    if (stale.length) throw new Error(`${stale.map(({ file }) => file).join(", ")} ${stale.length === 1 ? "is" : "are"} not what the modules say. Run \`pnpm modules\`.`);
  } else {
    for (const { file, text } of stale) writeFileSync(join(root, file), text);
  }
  if (!quiet) console.log(`Modules registered: ${counts.server} on the server, ${counts.client} in the page, ${counts.admin} Admin ${counts.admin === 1 ? "page" : "pages"}.`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const app = process.argv.includes("--server") ? "api" : process.argv.includes("--web") ? "web" : undefined;
    const mode = process.env.NODE_ENV ?? (process.argv.includes("--development") ? "development" : undefined);
    writeModuleLists(fileURLToPath(new URL("..", import.meta.url)), { check: process.argv.includes("--check"), app, mode });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
