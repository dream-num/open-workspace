import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

/* The dependency rules of the repository (scripts/boundaries.mjs), tried on a small workspace of their own. */

const script = fileURLToPath(new URL("./boundaries.mjs", import.meta.url));

function workspace(context, packages, files = {}) {
  const root = mkdtempSync(join(tmpdir(), "workspace-boundaries-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "pnpm-workspace.yaml"), `packages:\n${Object.keys(packages).map((dir) => `  - ${dir}`).join("\n")}\n`);
  for (const [dir, manifest] of Object.entries(packages)) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, "package.json"), JSON.stringify(manifest));
  }
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}
function check(root) {
  try {
    return { ok: true, output: execFileSync(process.execPath, [script, root], { encoding: "utf8", stdio: "pipe" }) };
  } catch (error) {
    return { ok: false, output: `${error.stdout}${error.stderr}` };
  }
}
const core = { name: "@open-workspace/core", exports: { "./api": "./src/api.ts" } };
const clientCore = { name: "@open-workspace/client-core", exports: { "./apps": "./src/apps.ts" }, dependencies: { "@open-workspace/core": "workspace:*" } };
const serverCore = { name: "@open-workspace/server-core", exports: { "./module": "./src/module.ts" }, dependencies: { "@open-workspace/core": "workspace:*" } };
const files = (more = {}) => ({ "platform/core/src/api.ts": "export const api = 1;\n", ...more });

test("a workspace that keeps the rules passes", (context) => {
  const root = workspace(context, {
    "platform/core": core, "platform/client-core": clientCore, "platform/server-core": serverCore,
    "modules/drive/server": { name: "@open-workspace/drive-server", exports: { ".": "./index.ts" }, dependencies: { "@open-workspace/server-core": "workspace:*" } },
  }, files({ "modules/drive/server/index.ts": 'import type { X } from "@open-workspace/server-core/module";\n' }));
  const { ok, output } = check(root);
  assert.ok(ok, output);
  assert.match(output, /4 packages/);
});

test("a client package that depends on a server package fails, and says which", (context) => {
  const root = workspace(context, {
    "platform/core": core, "platform/client-core": clientCore, "platform/server-core": serverCore,
    "modules/drive/client": { name: "@open-workspace/drive-client", dependencies: { "@open-workspace/server-core": "workspace:*" } },
  }, files({ "modules/drive/client/manifest.tsx": 'import { x } from "@open-workspace/server-core/module";\n' }));
  const { ok, output } = check(root);
  assert.equal(ok, false);
  assert.match(output, /@open-workspace\/drive-client \(module client\) depends on @open-workspace\/server-core \(server core\): a client package depends on a server package/);
});

test("only server modules and entries may use a self-contained native engine", context => {
  const engine = { name: "@open-workspace/engine-search", exports: { ".": "./index.ts" } };
  const packages = {
    "platform/core": core, "engines/search": engine,
    "modules/knowledge/server": { name: "@open-workspace/knowledge-server", dependencies: { [engine.name]: "workspace:*" } },
  };
  const valid = check(workspace(context, packages, files()));
  assert.ok(valid.ok, valid.output);
  const invalid = check(workspace(context, { ...packages,
    "engines/search": { ...engine, dependencies: { [core.name]: "workspace:*" } },
    "modules/drive/client": { name: "@open-workspace/drive-client", dependencies: { [engine.name]: "workspace:*" } },
  }, files()));
  assert.match(invalid.output, /an engine may not depend on a core/);
  assert.match(invalid.output, /a client package depends on a server package/);
});

test("a cycle fails, and is named", (context) => {
  const root = workspace(context, {
    "platform/core": core,
    "modules/a/server": { name: "@open-workspace/a-server", dependencies: { "@open-workspace/database": "workspace:*" } },
    "platform/database": { name: "@open-workspace/database", dependencies: { "@open-workspace/a-server": "workspace:*" } },
  }, files());
  const { ok, output } = check(root);
  assert.equal(ok, false);
  assert.match(output, /a cycle: @open-workspace\/(a-server|database) -> .* -> @open-workspace\/\1/);
});

test("one module reaching into another fails, through a package or a relative path", (context) => {
  const root = workspace(context, {
    "platform/core": core, "platform/server-core": serverCore,
    "modules/a/server": { name: "@open-workspace/a-server", dependencies: { "@open-workspace/b-server": "workspace:*" } },
    "modules/b/server": { name: "@open-workspace/b-server", exports: { ".": "./index.ts" } },
  }, files({
    "modules/a/server/index.ts": 'import { b } from "@open-workspace/b-server";\nimport { c } from "../../b/server/repository.ts";\n',
    "modules/b/server/index.ts": "export const b = 1;\n",
  }));
  const { ok, output } = check(root);
  assert.equal(ok, false);
  assert.match(output, /a module server may not depend on a module server/);
  assert.match(output, /imports \.\.\/\.\.\/b\/server\/repository\.ts, outside @open-workspace\/a-server/);
});

test("an import that is not declared, or not exported, fails", (context) => {
  const root = workspace(context, { "platform/core": core, "platform/client-core": clientCore }, files({
    "platform/client-core/src/a.ts": 'import { api } from "@open-workspace/core/files";\n',
    "platform/client-core/src/b.ts": 'import { x } from "@open-workspace/server-core/module";\n',
  }));
  const { ok, output } = check(root);
  assert.equal(ok, false);
  assert.match(output, /imports @open-workspace\/core\/files, which @open-workspace\/core does not export/);
  assert.match(output, /imports @open-workspace\/server-core\/module, and there is no package @open-workspace\/server-core/);
});

test("the Intl runtime may be used from either side, and itself uses only the core", (context) => {
  const intl = { name: "@open-workspace/intl", exports: { "./format": "./src/format.ts" }, dependencies: { "@open-workspace/core": "workspace:*" } };
  const fine = workspace(context, {
    "platform/core": core, "platform/intl": intl, "platform/server-core": serverCore,
    "modules/drive/client": { name: "@open-workspace/drive-client", dependencies: { "@open-workspace/intl": "workspace:*" } },
    "modules/drive/server": { name: "@open-workspace/drive-server", dependencies: { "@open-workspace/intl": "workspace:*", "@open-workspace/server-core": "workspace:*" } },
  }, files({ "modules/drive/client/a.ts": 'import { formatters } from "@open-workspace/intl/format";\n' }));
  assert.ok(check(fine).ok, check(fine).output);
  const wrong = workspace(context, {
    "platform/core": core, "platform/server-core": serverCore,
    "platform/intl": { ...intl, dependencies: { "@open-workspace/server-core": "workspace:*" } },
  }, files());
  const { ok, output } = check(wrong);
  assert.equal(ok, false);
  assert.match(output, /@open-workspace\/intl \(intl\) depends on @open-workspace\/server-core \(server core\): an intl may not depend on a server core/);
});

test("a connector answers the server core's interfaces, and only a server entry puts it in place", (context) => {
  const connector = { name: "@open-workspace/connector-storage", exports: { ".": "./index.ts" }, dependencies: { "@open-workspace/server-core": "workspace:*" } };
  const passing = workspace(context, {
    "platform/core": core, "platform/server-core": serverCore, "connectors/storage": connector,
    "apps/api": { name: "@open-workspace/api", dependencies: { "@open-workspace/connector-storage": "workspace:*" } },
  }, files({ "connectors/storage/index.ts": 'import type { X } from "@open-workspace/server-core/module";\n', "apps/api/src/server.ts": 'import { open } from "@open-workspace/connector-storage";\n' }));
  const kept = check(passing);
  assert.ok(kept.ok, kept.output);
  const failing = workspace(context, {
    "platform/core": core, "platform/server-core": serverCore, "connectors/storage": connector,
    "modules/drive/server": { name: "@open-workspace/drive-server", dependencies: { "@open-workspace/connector-storage": "workspace:*" } },
  }, files({ "connectors/storage/index.ts": 'import { x } from "../../platform/core/src/api.ts";\n' }));
  const { ok, output } = check(failing);
  assert.equal(ok, false);
  assert.match(output, /@open-workspace\/drive-server \(module server\) depends on @open-workspace\/connector-storage \(connector\): a module server may not depend on a connector/);
  assert.match(output, /connectors\/storage\/index.ts: imports \.\.\/\.\.\/platform\/core\/src\/api.ts, outside @open-workspace\/connector-storage/);
});

test("only a generated registry can import the matching side's registered public source", context => {
  const connector = { name: "@open-workspace/connector-test", exports: { "./provider": "./src/public.ts" }, openWorkspace: { server: [{ export: "provider", from: "./provider", order: 1 }] } };
  const root = workspace(context, {
    "apps/api": { name: "@open-workspace/api" }, "connectors/test": connector,
  }, { "apps/api/src/modules.ts": 'import { provider } from "../../../connectors/test/src/public.ts";\n', "connectors/test/src/public.ts": "export const provider = {};\n" });
  assert.ok(check(root).ok);
  writeFileSync(join(root, "apps/api/src/other.ts"), 'import { provider } from "../../../connectors/test/src/public.ts";\n');
  writeFileSync(join(root, "apps/api/src/modules.ts"), 'import { privateState } from "../../../connectors/test/src/private.ts";\n');
  const { ok, output } = check(root);
  assert.equal(ok, false);
  assert.match(output, /other\.ts: imports .*public\.ts, outside/);
  assert.match(output, /modules\.ts: imports .*private\.ts, outside/);
});
