import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { test } from "node:test";
import { complete, loadFeatures, readSelection, resolveSelection, without, writeSelection } from "./features.mjs";
import { moduleLists, writeModuleLists } from "./modules.mjs";

/* scripts/features.mjs: what can be installed, and what one copy installs. */

const write = (root, file, value) => {
  mkdirSync(join(root, file, ".."), { recursive: true });
  writeFileSync(join(root, file), typeof value === "string" ? value : `${JSON.stringify(value, null, 2)}\n`);
};

/** A workspace of four modules: accounts and files are core, the editors need files, chat is planned. */
function workspace(context) {
  const root = mkdtempSync(join(tmpdir(), "features-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  write(root, "pnpm-workspace.yaml", "packages:\n  - modules/*/server\n  - modules/*/client\n  - apps/*\n");
  write(root, "apps/api/package.json", { name: "api", type: "module", dependencies: {} });
  write(root, "apps/web/package.json", { name: "web", dependencies: {} });
  const side = (id, which, exported, planned = false) => {
    const entry = which === "server" ? "index.ts" : "manifest.tsx";
    write(root, `modules/${id}/${which}/package.json`, { name: `@x/${id}-${which}`, type: "module", exports: { ".": `./${entry}` }, openWorkspace: { [which]: [{ export: exported, order: 1 }] } });
    write(root, `modules/${id}/${which}/${entry}`, planned ? `export const ${exported} = { state: "planned" };\n` : `export const ${exported} = {};\n`);
  };
  write(root, "modules/identity/module.json", { name: "Accounts", description: "Signing in.", order: 1, core: true });
  side("identity", "server", "accounts");
  write(root, "modules/drive/module.json", { name: "Drive", description: "Files.", order: 2, core: true, translations: { "zh-CN": { name: "云端硬盘" } } });
  side("drive", "server", "files");
  side("drive", "client", "drive");
  write(root, "modules/office/module.json", { name: "Office", description: "Editors.", order: 3, requires: ["drive"] });
  side("office", "server", "office");
  side("office", "client", "editors");
  write(root, "modules/chat/module.json", { name: "Chat", description: "Messages.", order: 4 });
  side("chat", "server", "chat", true);
  side("chat", "client", "chatApp", true);
  return root;
}

test("each module is a feature: core ones always installed, the others unless left out, planned ones marked", (context) => {
  const root = workspace(context);
  const features = loadFeatures(root);
  assert.deepEqual(features.map(({ id, core, planned }) => ({ id, core, planned })), [
    { id: "identity", core: true, planned: false }, { id: "drive", core: true, planned: false },
    { id: "office", core: false, planned: false }, { id: "chat", core: false, planned: true },
  ]);
  // Nobody asked yet: everything, and everything optional is still to be asked about.
  const first = resolveSelection(features, {});
  assert.deepEqual([...first.selected].sort(), ["chat", "drive", "identity", "office"]);
  assert.deepEqual(first.undecided, ["office", "chat"]);
  // The core cannot be left out, and leaving out what another needs leaves that out too.
  assert.deepEqual([...without(features, first.selected, "drive")].sort(), ["chat", "drive", "identity", "office"]);
  assert.deepEqual([...complete(features, ["office"])].sort(), ["drive", "identity", "office"]);
});

test("the choice is kept in the copy, a feature added later is installed and asked about, and the variable wins", (context) => {
  const root = workspace(context);
  const features = loadFeatures(root);
  writeSelection(root, features, complete(features, ["office"]));
  assert.deepEqual(readSelection(root), { chosen: ["office"], offered: ["office", "chat"] });
  assert.deepEqual([...resolveSelection(features, { stored: readSelection(root) }).selected].sort(), ["drive", "identity", "office"]);
  // A module that came with a later pull.
  write(root, "modules/mail/module.json", { name: "Mail", description: "Mail.", order: 5 });
  const later = resolveSelection(loadFeatures(root), { stored: readSelection(root) });
  assert.deepEqual([...later.selected].sort(), ["drive", "identity", "mail", "office"]);
  assert.deepEqual(later.undecided, ["mail"]);
  assert.deepEqual([...resolveSelection(features, { stored: readSelection(root), variable: "chat" }).selected].sort(), ["chat", "drive", "identity"]);
  assert.deepEqual([...resolveSelection(features, { variable: "all" }).selected].sort(), ["chat", "drive", "identity", "office"]);
  assert.throws(() => resolveSelection(features, { variable: "drive,video" }), /WORKSPACE_FEATURES names video, which is no feature/);
});

test("the generated lists import chosen public contributions without editing entry manifests or the lockfile", (context) => {
  const root = workspace(context);
  const { written } = moduleLists(root, complete(loadFeatures(root), []));
  const text = (file) => written.find((entry) => entry.file === file).text;
  assert.match(text("apps/api/src/modules.ts"), /export const installed: ServerModule\[\] = \[accounts, files\];/);
  assert.match(text("apps/api/src/modules.ts"), /\[files\.manifest\.id\]: features\["drive"\]/);
  assert.ok(text("apps/api/src/modules.ts").includes("云端硬盘"));
  assert.match(text("apps/web/src/apps/modules.ts"), /export const installedApps: AppManifest\[\] = \[drive\];/);
  assert.match(text("apps/web/src/apps/modules.ts"), /from "\.\.\/\.\.\/\.\.\/\.\.\/modules\/drive\/client\/manifest\.tsx"/);
  assert.deepEqual(written.map(entry => entry.file).sort(), ["apps/api/src/interfaces.ts", "apps/api/src/modules.ts", "apps/web/src/apps/admin.ts", "apps/web/src/apps/modules.ts", "apps/web/src/interfaces.ts"]);
  assert.deepEqual(JSON.parse(readFileSync(join(root, "apps/web/package.json"), "utf8")).dependencies, {});
  assert.doesNotMatch(readFileSync(join(root, "apps/api/package.json"), "utf8"), /office/);
});

test("a description that is wrong stops everything with every reason", (context) => {
  const root = workspace(context);
  write(root, "modules/drive/module.json", { name: "Drive", description: "Files.", order: 2, core: true, requires: ["office", "video"] });
  assert.throws(() => loadFeatures(root), (error) => {
    assert.match(error.message, /drive is core and requires office, which is not/);
    assert.match(error.message, /requires "video", which is no module/);
    return true;
  });
});

test("two independently registered connectors load through a fresh composition without changing either entry manifest", async context => {
  const root = workspace(context);
  const patterns = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  write(root, "pnpm-workspace.yaml", patterns + "  - connectors/*\n");
  write(root, "package.json", { type: "module" });
  for (const [id, name] of [["identity", "accounts"], ["drive", "files"]]) {
    write(root, `modules/${id}/server/index.ts`, `export const ${name} = { manifest: { id: "${id}" } };\n`);
  }
  for (const name of ["one", "two"]) {
    write(root, `connectors/${name}/package.json`, { name: `@x/${name}`, type: "module", exports: { "./provider": { require: "./not-selected.cjs", import: "./provider.ts", default: "./fallback.js" } },
      openWorkspace: { server: [{ export: name, from: "./provider", order: 5 }] } });
    write(root, `connectors/${name}/provider.ts`, `export const ${name} = { manifest: { id: "${name}" } };\n`);
  }
  const result = moduleLists(root, complete(loadFeatures(root), []));
  assert.deepEqual(result.problems, []);
  for (const item of result.written) write(root, item.file, item.text);
  const { installed } = await import(pathToFileURL(join(root, "apps/api/src/modules.ts")).href);
  assert.deepEqual(installed.map(entry => entry.manifest.id), ["identity", "drive", "one", "two"]);
  for (const app of ["api", "web"]) assert.deepEqual(JSON.parse(readFileSync(join(root, `apps/${app}/package.json`), "utf8")).dependencies, {});
});

test("registration honors client export conditions and refuses invalid public targets", context => {
  const root = workspace(context);
  const path = "modules/drive/client/package.json";
  const manifest = JSON.parse(readFileSync(join(root, path), "utf8"));
  const selected = complete(loadFeatures(root), []);
  const client = mode => moduleLists(root, selected, mode).written.find(entry => entry.file === "apps/web/src/apps/modules.ts").text;
  manifest.exports = { ".": { node: "./server.ts", browser: { development: "./dev.ts", default: "./browser.ts" }, default: "./fallback.ts" } };
  for (const name of ["dev", "browser"]) write(root, `modules/drive/client/${name}.ts`, "export const drive = {};\n");
  write(root, path, manifest);
  assert.match(client("development"), /drive\/client\/dev\.ts/);
  assert.match(client("production"), /drive\/client\/browser\.ts/);
  mkdirSync(join(root, "apps/api/src"), { recursive: true });
  mkdirSync(join(root, "apps/web/src/apps"), { recursive: true });
  const webRegistry = join(root, "apps/web/src/apps/modules.ts");
  writeModuleLists(root, { app: "web", mode: "development", quiet: true });
  writeModuleLists(root, { app: "api", mode: "production", quiet: true });
  assert.match(readFileSync(webRegistry, "utf8"), /drive\/client\/dev\.ts/);
  writeModuleLists(root, { mode: "production", quiet: true });
  assert.match(readFileSync(webRegistry, "utf8"), /drive\/client\/browser\.ts/);
  for (const invalid of ["./sub/../public.ts", "././public.ts", "./node_modules/public.ts", "./sub\\\\file.ts", "./%2e%2e/private.ts", "./a%2fb.ts"]) {
    write(root, path, { ...manifest, exports: { ".": invalid } });
    assert.equal(moduleLists(root, selected).problems.length, 1, invalid);
  }
});

test("features CLI --install installs everything without prompting and plain invocation lists choices", async () => {
  const { spawnSync } = await import("node:child_process");
  const script = fileURLToPath(new URL("./features.mjs", import.meta.url));
  const listed = spawnSync(process.execPath, [script], { encoding: "utf8", env: { ...process.env, CI: "" } });
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /Change features by command: pnpm features --all/);
});

test("AC3: interface packs install independently via pnpm features with lazy client descriptors and pure-data server metadata", (context) => {
  const root = workspace(context);
  const patterns = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8");
  write(root, "pnpm-workspace.yaml", patterns + "  - interfaces/*\n");
  for (const [id, order] of [["alpha", 10], ["beta", 20]]) {
    write(root, `interfaces/${id}/bundle.ts`, `export const pack = { id: "${id}" };\n`);
    write(root, `interfaces/${id}/preview.svg`, "<svg/>\n");
    write(root, `interfaces/${id}/package.json`, {
      name: `@x/interface-${id}`,
      type: "module",
      exports: { ".": "./bundle.ts", "./bundle": "./bundle.ts", "./preview.svg": "./preview.svg" },
      openWorkspace: {
        interface: {
          id,
          name: id,
          description: `${id} pack`,
          order,
          from: "./bundle",
          export: "pack",
          preview: "./preview.svg",
          defaultPalette: "default",
          palettes: [{ id: "default", label: "Default", swatch: "#112233" }],
          themeColor: { light: "#ffffff", dark: "#111111" },
        },
      },
    });
  }
  const features = loadFeatures(root);
  assert.deepEqual(features.filter((f) => f.kind === "interface").map((f) => f.id), ["interface-alpha", "interface-beta"]);
  // Leaving out alpha keeps beta alone; leaving out beta too is refused (at least one pack stays installed).
  const onlyBeta = without(features, complete(features, ["interface-alpha", "interface-beta"]), "interface-alpha");
  assert.equal(onlyBeta.has("interface-alpha"), false);
  assert.equal(onlyBeta.has("interface-beta"), true);
  assert.equal(without(features, onlyBeta, "interface-beta").has("interface-beta"), true, "cannot remove the last installed pack");

  const { problems, written } = moduleLists(root, onlyBeta);
  assert.deepEqual(problems, []);
  const webText = written.find((entry) => entry.file === "apps/web/src/interfaces.ts").text;
  const apiText = written.find((entry) => entry.file === "apps/api/src/interfaces.ts").text;
  assert.match(webText, /import\("\.\.\/\.\.\/\.\.\/interfaces\/beta\/bundle\.ts"\)/);
  assert.doesNotMatch(webText, /interfaces\/alpha/);
  assert.match(apiText, /"id": "beta"/);
  assert.doesNotMatch(apiText, /interfaces\/beta\/bundle/, "server interface catalog holds pure data only");
});
