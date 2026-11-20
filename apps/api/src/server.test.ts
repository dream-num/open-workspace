import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readConfig } from "@open-workspace/server-core/config";
import { ModuleError } from "@open-workspace/server-core/host";
import { SettingError } from "@open-workspace/server-core/module";
import { compose } from "./server.ts";

/* The server put together the way a deployment asks for it (server.ts). */

function settings(context: TestContext, env: Record<string, string>) {
  const data = mkdtempSync(join(tmpdir(), "workspace-server-"));
  context.after(() => rmSync(data, { recursive: true, force: true }));
  return readConfig({ WORKSPACE_DATA: data, ...env });
}

test("the host starts without Office and Drive, and offers what it has (AT-25)", async (context) => {
  const server = await compose(settings(context, { WORKSPACE_MODULES: "none" }));
  context.after(() => server.close());
  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const response = await server.app.inject({ method, url, payload });
    return { status: response.statusCode, body: response.json() };
  };
  assert.deepEqual(await call("GET", "/workspace-api/server"), { status: 200, body: { ok: true, modules: {} } });
  assert.equal((await call("GET", "/workspace-api/session")).body.principal.user.id, "local-user");
  const catalog = await call("GET", "/workspace-api/capabilities");
  assert.deepEqual(catalog.body.map((entry: { id: string; availability: { state: string } }) => `${entry.id} ${entry.availability.state}`),
    ["workspace.status.get ready", "workspace.module.list ready"]);
  const modules = await call("POST", "/workspace-api/capabilities/workspace.module.list", {});
  assert.deepEqual(modules.body.map((module: { id: string; state: string }) => `${module.id} ${module.state}`),
    ["exchange not_loaded", "covers not_loaded", "files not_loaded", "office not_loaded", "admin not_loaded"]);
  // What a module would have offered is not there at all.
  assert.equal((await call("POST", "/workspace-api/capabilities/drive.file.list", {})).status, 404);
  assert.equal((await call("GET", "/workspace-api/files")).status, 404);
});

test("a deployment that loads Drive alone gets Drive, and Office's tools are not there", async (context) => {
  const server = await compose(settings(context, { WORKSPACE_MODULES: "files" }));
  context.after(() => server.close());
  const catalog = (await server.app.inject({ method: "GET", url: "/workspace-api/capabilities" })).json() as { id: string }[];
  assert.ok(catalog.some((entry) => entry.id === "drive.folder.create"));
  assert.ok(!catalog.some((entry) => entry.id.startsWith("office.")));
});

test("a module whose needs nobody loaded stops the server, and says what is missing", async (context) => {
  await assert.rejects(compose(settings(context, { WORKSPACE_MODULES: "office" })), (error: Error) => {
    assert.ok(error instanceof ModuleError);
    assert.match(error.message, /office: needs the files, for the modules that work on what is inside them \(workspace\.documents\), and no module that is loaded provides it/);
    return true;
  });
  await assert.rejects(compose(settings(context, { WORKSPACE_MODULES: "files,nonsense" })), (error: Error) => {
    assert.ok(error instanceof SettingError);
    assert.equal(error.message, "WORKSPACE_MODULES names nonsense, which this server does not have. It has exchange, covers, files, office, admin, or none.");
    return true;
  });
});

test("the database is SQLite or PostgreSQL, and PostgreSQL needs its address", async (context) => {
  await assert.rejects(compose(settings(context, { WORKSPACE_DATABASE: "mysql" })), (error: Error) => {
    assert.ok(error instanceof SettingError);
    assert.match(error.message, /WORKSPACE_DATABASE=mysql is not a database this server has/);
    return true;
  });
  await assert.rejects(compose(settings(context, { WORKSPACE_DATABASE: "postgres" })), /WORKSPACE_DATABASE=postgres needs WORKSPACE_DATABASE_URL/);
  // An address nothing answers at stops the server with the driver's reason, and without the address itself.
  await assert.rejects(compose(settings(context, { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: "postgres://someone:secret@127.0.0.1:9/none" })), (error: Error) => {
    assert.ok(error instanceof SettingError);
    assert.match(error.message, /^The PostgreSQL database WORKSPACE_DATABASE_URL names could not be opened: /);
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
});

test("Admin shows every module's settings to an administrator, changes the organization's, and is not offered to MCP clients (AT-39, AT-45)", async (context) => {
  const server = await compose(settings(context, { WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES: "100", WORKSPACE_UNKNOWN_THING: "1" }));
  context.after(() => server.close());
  const call = async (id: string, input: object) => {
    const response = await server.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload: input });
    return { status: response.statusCode, body: response.json() };
  };
  const listed = await call("admin.setting.list", { scope: "organization" });
  assert.equal(listed.status, 200);
  const uploads = listed.body.find((setting: { key: string }) => setting.key === "files.maxUploadMegabytes");
  // The files module declared it; Admin found it without being told.
  assert.deepEqual({ module: uploads.module, variable: uploads.variable, effective: uploads.effective, own: uploads.own },
    { module: "files", variable: "WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES", effective: { key: "files.maxUploadMegabytes", value: 100, source: "environment" }, own: { version: 0 } });
  const database = (await call("admin.setting.list", { scope: "deployment" })).body.find((setting: { key: string }) => setting.key === "workspace.databaseUrl");
  assert.deepEqual(database.effective, { key: "workspace.databaseUrl", source: "default", set: false });
  assert.equal(database.default, undefined);

  const changed = await call("admin.setting.change", { key: "files.maxUploadMegabytes", value: 10, expectedVersion: 0 });
  assert.equal(changed.status, 200);
  assert.deepEqual(changed.body.effective, { key: "files.maxUploadMegabytes", value: 10, source: "organization" });
  const stale = await call("admin.setting.change", { key: "files.maxUploadMegabytes", value: 20, expectedVersion: 0 });
  assert.deepEqual([stale.status, stale.body.code], [409, "conflict"]);
  const wider = await call("admin.setting.preview", { key: "files.maxUploadMegabytes", value: 500, expectedVersion: 1 });
  assert.deepEqual([wider.status, wider.body.code], [403, "forbidden"]);
  const deploymentOnly = await call("admin.setting.change", { key: "workspace.database", value: "postgres", expectedVersion: 0 });
  assert.deepEqual([deploymentOnly.status, deploymentOnly.body.code], [403, "forbidden"]);
  const history = await call("admin.setting.history", { key: "files.maxUploadMegabytes" });
  assert.deepEqual(history.body.map((entry: { value: number; changedBy: string }) => [entry.value, entry.changedBy]), [[10, "local-user"]]);

  // A variable no setting reads is said when the server starts.
  assert.ok((await server.notes()).includes("WORKSPACE_UNKNOWN_THING is not a setting of this server."));
  // MCP clients are not offered Admin's capabilities.
  const tools = await server.app.inject({ method: "POST", url: "/workspace-api/mcp", headers: { Accept: "application/json, text/event-stream" }, payload: { jsonrpc: "2.0", id: 1, method: "tools/list" } });
  assert.ok(!tools.body.includes("admin_setting"));
});

test("the first administrator is named once, and a second run makes nobody an administrator (AT-49)", async (context) => {
  const { nameFirstAdministrator } = await import("./first-administrator.ts");
  const local = settings(context, {});
  await assert.rejects(nameFirstAdministrator(local, "ada@example.com"), /its one person administers it/);
  const accounts = readConfig({ WORKSPACE_DATA: local.data, WORKSPACE_AUTH: "oidc" });
  await assert.rejects(nameFirstAdministrator(accounts, "not an address"), /is not an address to sign in with/);
  assert.match(await nameFirstAdministrator(accounts, "Ada@Example.com"), /^ada@example.com is the workspace's first administrator/);
  await assert.rejects(nameFirstAdministrator(accounts, "eve@example.com"), /has an administrator already/);
});
