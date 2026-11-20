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
    ["exchange not_loaded", "covers not_loaded", "files not_loaded", "office not_loaded"]);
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
    assert.equal(error.message, "WORKSPACE_MODULES names nonsense, which this server does not have. It has exchange, covers, files, office, or none.");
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
