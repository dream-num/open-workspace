import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { routes } from "@open-workspace/core/api";
import type { CatalogEntry } from "@open-workspace/core/capability";
import type { ExtensionManifest } from "@open-workspace/core/extensions";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { changeExtension } from "@open-workspace/server-core/extension-installation";
import { accountsServer } from "./testing.ts";

const manifest: ExtensionManifest = {
  id: "northstar", apiVersion: 1, version: "1.0.0", name: { "en-US": "Northstar" },
  fileActions: [{
    id: "northstar.review.copy", operation: "copy", label: { "en-US": "Review copy" }, copyNamePrefix: { "en-US": "Review" },
    description: "Creates a copy of an eligible document for review.", allowedKinds: ["doc"],
  }],
};

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": an outside extension shares file authorization and survives upgrade and uninstall (AT-11/12/22/26)", async t => {
  const data = await mkdtemp(join(tmpdir(), "outside-module-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const variables = {
    WORKSPACE_DATA: data, WORKSPACE_DATABASE: engine, WORKSPACE_MODULES: "organization,authorization,files,northstar",
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  };
  await changeExtension(data, { operation: "install", manifest });
  const action = manifest.fileActions![0].id;
  let copyId = "", ownerId = "", uploadedPackageId = "";
  await t.test("file actions share normal Drive and organization permissions across protocols", async stage => {
    const { call, capability, person, database, app, mcp, organization } = await accountsServer(stage, variables);
    const ada = await person("ada", "owner"), bob = await person("bob", "member");
    await organization("other", "Other organization");
    const cy = await person("cy", "owner", "other");
    const make = async (kind: string) => (await call("POST", routes.files, { kind, name: "Quarterly plan", parentId: null }, ada)).body.id as string;
    ownerId = await make("doc");
    const sheet = await make("sheet");
    const published = await call("GET", "/workspace-api/capabilities", undefined, ada);
    assert.equal(published.status, 200);
    const entries = published.body as CatalogEntry[];
    assert.deepEqual(entries.find(entry => entry.id === action)?.acts, [{ act: "copy", resource: "drive.file", undo: "drive.file.trash" }]);
    assert.deepEqual((await call("GET", routes.session, undefined, ada)).body.extensions, [manifest]);
    assert.equal((await capability(action, { id: sheet }, ada)).status, 403);
    assert.equal((await capability(action, { id: ownerId }, bob)).status, 404);
    assert.equal((await capability("drive.file.copy", { id: ownerId, expectedKind: "sheet" }, ada)).status, 409);
    const made = await capability(action, { id: ownerId }, ada);
    assert.equal(made.status, 200, JSON.stringify(made.body));
    assert.equal(made.body.name, "Review Quarterly plan");
    copyId = made.body.id;

    const grant = await app("Review client", ada, "read write");
    const catalog = await mcp("tools/list", {}, grant.headers, "/workspace-api/mcp/northstar");
    assert.ok(catalog.body.result.tools.some((tool: { name: string }) => tool.name === "northstar_review_copy"));
    // A tenant can store an ordinary package archive as a file. Only the deployment operator controls the module journal.
    const packageDir = await mkdtemp(join(tmpdir(), "tenant-extension-"));
    stage.after(() => rm(packageDir, { recursive: true, force: true }));
    await writeFile(join(packageDir, "package.json"), JSON.stringify({ name: "tenantplugin", version: "1.0.0", main: "index.js" }));
    await writeFile(join(packageDir, "index.js"), "module.exports = {};\n");
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npm, ["pack", "--offline", "--ignore-scripts", "--silent"], { cwd: packageDir });
    const packageName = "tenantplugin-1.0.0.tgz";
    const upload = await call("POST", routes.files, { kind: "upload", name: packageName, parentId: null }, bob);
    assert.equal(upload.status, 201);
    uploadedPackageId = upload.body.id;
    const bytes = await readFile(join(packageDir, packageName));
    assert.equal((await call("PUT", routes.fileBytes(uploadedPackageId), bytes, { ...bob, "content-type": "application/octet-stream" })).status, 200);
    const bad = await call("POST", "/workspace-api/extensions/install", { id: "tenantplugin", apiVersion: 1 }, bob);
    assert.equal(bad.status, 404);
    const audit = await database.work.audit.list({ workspace: "default", actor: "ada", capability: action, limit: 10 });
    assert.ok(audit.some(row => row.outcome === "done"));

    assert.equal((await capability("workspace.module.turn", { module: manifest.id, on: false }, ada)).status, 200);
    assert.equal((await call("GET", routes.session, undefined, ada)).body.extensions, undefined);
    assert.equal((await capability(action, { id: ownerId }, ada)).body.code, "not_enabled");
    assert.deepEqual((await call("GET", routes.session, undefined, cy)).body.extensions, [manifest]);
    assert.equal((await capability("workspace.module.turn", { module: manifest.id, on: true }, ada)).status, 200);
  });

  const updated = structuredClone(manifest);
  updated.version = "1.1.0";
  updated.fileActions![0].copyNamePrefix = { "en-US": "Updated" };
  await changeExtension(data, { operation: "upgrade", expectedVersion: "1.0.0", manifest: updated });
  await t.test("upgrade applies new metadata and leaves the previous copy readable", async stage => {
    const { call, capability, person } = await accountsServer(stage, variables);
    const ada = await person("ada", "owner"), bob = await person("bob", "member");
    const session = (await call("GET", routes.session, undefined, ada)).body;
    assert.deepEqual(session.extensions, [updated]);
    const catalog = (await capability("workspace.module.list", {}, ada)).body as { id: string }[];
    assert.ok(!catalog.some(module => module.id === "tenantplugin"));
    assert.ok((await capability("drive.file.list", {}, bob)).body.some((file: { id: string }) => file.id === uploadedPackageId));
    assert.equal((await capability(action, { id: ownerId }, ada)).body.name, "Updated Quarterly plan");
    assert.ok((await capability("drive.file.list", {}, ada)).body.some((file: { id: string }) => file.id === copyId));
  });

  await changeExtension(data, { operation: "uninstall", id: manifest.id, expectedVersion: "1.1.0" });
  await t.test("uninstall preserves files and an explicit deployment selection can still start", async stage => {
    const { call, capability, person } = await accountsServer(stage, variables);
    const ada = await person("ada", "owner");
    assert.equal((await call("GET", routes.session, undefined, ada)).body.extensions, undefined);
    assert.equal((await capability(action, { id: ownerId }, ada)).status, 404);
    assert.ok((await capability("drive.file.list", {}, ada)).body.some((file: { id: string }) => file.id === copyId));
  });
});

test("the deployment CLI rejects reserved IDs before install and permits recovery of an old conflicting entry", async t => {
  const data = await mkdtemp(join(tmpdir(), "extension-collision-"));
  t.after(() => rm(data, { recursive: true, force: true }));
  const conflicting = { ...manifest, id: "files", fileActions: [] };
  const path = join(data, "files.json");
  await writeFile(path, JSON.stringify(conflicting));
  const cli = (...args: string[]) => execFileSync(process.execPath, [
    "--experimental-strip-types", "scripts/extensions.ts", args[0], "--data", data, ...args.slice(1),
  ], { stdio: "pipe", encoding: "utf8" });
  assert.throws(() => cli("install", path), /files is reserved by the host/);
  assert.equal(cli("list"), "");

  // Simulate a journal created before the CLI check existed.
  await changeExtension(data, { operation: "install", manifest: conflicting });
  assert.match(cli("disable", "files", "1.0.0"), /disabled/);
  assert.throws(() => cli("enable", "files", "1.0.0"), /files is reserved by the host/);
  assert.match(cli("uninstall", "files", "1.0.0"), /uninstalled/);
  const { call, person } = await accountsServer(t, { WORKSPACE_DATA: data, WORKSPACE_MODULES: "organization,authorization,files" });
  const owner = await person("ada", "owner");
  assert.equal((await call("GET", routes.session, undefined, owner)).body.extensions, undefined);
  assert.equal((await call("GET", routes.files, undefined, owner)).status, 200);
});
