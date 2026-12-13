import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect, Socket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readConfig } from "@open-workspace/server-core/config";
import { ModuleError } from "@open-workspace/server-core/host";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, SettingError, type ServerModule } from "@open-workspace/server-core/module";
import { localAgents } from "@open-workspace/identity-server";
import { compose, installed } from "./server.ts";
import { suiteDirectories } from "./testing.ts";

/* The server put together the way a deployment asks for it (server.ts). */

// What a deployment has: the modules made for the tests are left out unless the server runs for them.
const shipped = installed.filter((module) => !module.manifest.testing);
// The modules whose place is made and which are not built yet: listed, never started (scripts/new-module.mjs).
const planned = installed.filter((module) => module.manifest.state === "planned").map((module) => module.manifest.id);

const directory = suiteDirectories("workspace-server-");

function settings(env: Record<string, string>) {
  const data = directory("data-");
  // Documents are worked on in this thread: a worker still loading when the test ends would take Node down (exchange.ts).
  return readConfig({ WORKSPACE_DATA: data, WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", ...env });
}

test("shutdown releases a browser preconnection and lets an active HTTP response finish", async () => {
  const server = await compose(settings({ WORKSPACE_MODULES: "none", WORKSPACE_WORKER: "off" }));
  let preconnectionClosed: Promise<unknown>;
  server.app.get("/draining", async () => {
    await preconnectionClosed;
    return "finished";
  });
  const origin = await server.app.listen({ host: "127.0.0.1", port: 0 });
  const idle = connect(Number(new URL(origin).port), "127.0.0.1");
  let draining: Promise<void> | undefined;
  try {
    await once(idle, "connect");
    preconnectionClosed = once(idle, "close", { signal: AbortSignal.timeout(5000) });
    const started = once(server.app.server, "request");
    const response = fetch(origin + "/draining", { headers: { connection: "close" } });
    await started;
    draining = server.close();
    assert.equal(await (await response).text(), "finished");
  } finally {
    idle.destroy();
    await (draining ?? server.close());
  }
});

test("a browser preconnection that arrives while a module drains cannot delay shutdown", async () => {
  const server = await compose(settings({ WORKSPACE_MODULES: "none", WORKSPACE_WORKER: "off" }));
  const incoming = new Socket();
  let port: number;
  server.app.addHook("preClose", async () => {
    const accepted = once(server.app.server, "connection");
    incoming.connect(port, "127.0.0.1");
    await accepted;
  });
  port = Number(new URL(await server.app.listen({ host: "127.0.0.1", port: 0 })).port);
  let expired = false;
  const deadline = setTimeout(() => { expired = true; incoming.destroy(); }, 5000);
  try {
    await server.close();
    assert.equal(expired, false, "The server must close connections accepted during its shutdown hooks.");
  } finally {
    clearTimeout(deadline);
    incoming.destroy();
  }
});

test("selecting an unavailable S3 bucket refuses startup, including storage selected by deployment file", async (t) => {
  const requests: string[] = [];
  // Report a missing bucket immediately on hosts that silently drop traffic to a closed port.
  const storage = createServer((request, response) => {
    requests.push(`${request.method} ${request.url?.split("?")[0]}`);
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => storage.listen(0, "127.0.0.1", resolve));
  t.after(() => storage[Symbol.asyncDispose]());
  const endpoint = `http://127.0.0.1:${(storage.address() as AddressInfo).port}`;
  const config = settings({
    WORKSPACE_STORAGE: "s3", WORKSPACE_S3_BUCKET: "files", WORKSPACE_S3_ENDPOINT: endpoint,
    WORKSPACE_S3_ACCESS_KEY_ID: "test-key", WORKSPACE_S3_SECRET_ACCESS_KEY: "test-secret",
  });
  const unavailable = (error: unknown) => error instanceof SettingError && /S3 bucket did not answer/.test(error.message)
    && !error.message.includes("test-secret");
  await assert.rejects(compose(config, []), unavailable);
  const file = join(config.data, "deployment.json");
  writeFileSync(file, JSON.stringify({ "workspace.storage": "s3", "workspace.s3.bucket": "from-file", "workspace.s3.endpoint": endpoint, "workspace.s3.pathStyle": false }));
  const selected = settings({ WORKSPACE_CONFIG_FILE: file, WORKSPACE_S3_BUCKET: "overridden", WORKSPACE_S3_ACCESS_KEY_ID: "test-key", WORKSPACE_S3_SECRET_ACCESS_KEY: "test-secret" });
  assert.equal(selected.storage.kind, "s3");
  assert.equal(selected.storage.s3.bucket, "overridden");
  assert.equal(selected.storage.s3.pathStyle, false);
  await assert.rejects(compose(selected, []), unavailable);
  assert.deepEqual(requests, ["HEAD /files/", "HEAD /overridden/"]);
  const local = settings({ WORKSPACE_CONFIG_FILE: file, WORKSPACE_STORAGE: "local" });
  const running = await compose(local, []);
  await running.close();
});

test("the host starts without Office and Drive, and offers what it has (AT-25)", async (context) => {
  const server = await compose(settings({ WORKSPACE_MODULES: "none" }));
  context.after(() => server.close());
  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const response = await server.app.inject({ method, url, payload });
    return { status: response.statusCode, body: response.json() };
  };
  assert.deepEqual(await call("GET", "/workspace-api/server"), {
    status: 200,
    body: { ok: true, modules: {}, interface: { pack: "google", defaultPalette: "default", installed: ["google", "slack"] } },
  });
  assert.equal((await call("GET", "/workspace-api/session")).body.principal.user.id, "local-user");
  const catalog = await call("GET", "/workspace-api/capabilities");
  assert.deepEqual(catalog.body.map((entry: { id: string; availability: { state: string } }) => `${entry.id} ${entry.availability.state}`),
    ["workspace.status.get ready", "workspace.module.list ready", "workspace.eventtype.list ready", "workspace.module.turn ready", "workspace.embed.issue not_enabled", "workspace.task.get ready", "workspace.task.list ready", "workspace.task.cancel ready",
      // Requests and their decisions are the host's, beside the tasks that wait for them (AP3).
      ...["list", "get", "cancel", "decide"].map((id) => `workspace.request.${id} ready`),
      // Outside subscriptions are the host's, as tasks are (X1).
      ...["subscription.create", "subscription.list", "subscription.get", "subscription.update", "subscription.delete", "subscription.rotate", "subscription.test",
        "delivery.list", "event.list"].map((id) => `workspace.${id} ready`),
      // The last restore with its hold, and the journal of revocations, are the deployment's own (EN3).
      "workspace.restore.get ready", "workspace.restore.release ready", "workspace.journal.check ready",
      // The cluster is the host's too (N2): its machines and join tokens, for the deployment's administrators.
      ...["cluster.get", "cluster.token.create", "cluster.token.list", "cluster.token.revoke", "cluster.node.remove", "cluster.enable"].map((id) => `workspace.${id} ready`),
      "workspace.https.get ready",
      ...["configure", "issue", "enroll", "trust", "disable"].map((id) => `workspace.https.${id} not_enabled`),
      // The skills agents read, and the rest of an answer MCP cut, are the host's too (X7).
      "workspace.skills.list ready", "workspace.skills.get ready", "workspace.result.continue ready",
      // Without accounts, the one person still reads and undoes what their agents did in My agents (AP4, AGP-040).
      ...["agent.list", "agent.pause", "agent.resume", "activity.list", "activity.undo", "serviceaccount.activity.list"].map((id) => `identity.${id} ready`)]);
  const modules = await call("POST", "/workspace-api/capabilities/workspace.module.list", {});
  assert.deepEqual(modules.body.map((module: { id: string; state: string }) => `${module.id} ${module.state}`),
    // In the order the server has them: the built ones this deployment left out, and the planned ones; then My agents
    // for the one person, which a workspace without accounts loads in identity's place.
    [...shipped.map(({ manifest }) => `${manifest.id} ${planned.includes(manifest.id) ? "planned" : "not_loaded"}`), "identity running"]);
  // What a module would have offered is not there at all.
  assert.equal((await call("POST", "/workspace-api/capabilities/drive.file.list", {})).status, 404);
  assert.equal((await call("GET", "/workspace-api/files")).status, 404);
});

test("a deployment that loads Drive alone gets Drive, and Office's tools are not there", async (context) => {
  const server = await compose(settings({ WORKSPACE_MODULES: "files" }));
  context.after(() => server.close());
  const catalog = (await server.app.inject({ method: "GET", url: "/workspace-api/capabilities" })).json() as { id: string }[];
  assert.ok(catalog.some((entry) => entry.id === "drive.folder.create"));
  assert.ok(!catalog.some((entry) => entry.id.startsWith("office.")));
});

test("a module whose needs nobody loaded stops the server, and says what is missing", async () => {
  await assert.rejects(compose(settings({ WORKSPACE_MODULES: "office" })), (error: Error) => {
    assert.ok(error instanceof ModuleError);
    assert.match(error.message, /office: needs the files, for the modules that work on what is inside them \(workspace\.documents\), and no module that is loaded provides it/);
    return true;
  });
  await assert.rejects(compose(settings({ WORKSPACE_MODULES: "files,nonsense" })), (error: Error) => {
    assert.ok(error instanceof SettingError);
    const buildable = shipped.filter(({ manifest }) => manifest.state !== "planned").map(({ manifest }) => manifest.id).join(", ");
    assert.equal(error.message, `WORKSPACE_MODULES names nonsense, which this server does not have. It has ${buildable}, or none.`);
    return true;
  });
});

test("a planned module is listed and never started, and naming one stops the server", async (context) => {
  // No module of the workspace is planned any more (media was the last), so one stands in for the next whose place is made.
  const sketch: ServerModule = {
    manifest: { id: "sketch", version: "0.0.0", platform: PLATFORM_API, state: "planned" },
    start() { throw new Error("sketch is planned and not built yet."); },
  };
  const available = [...installed, sketch], listed = [...planned, "sketch"];
  await assert.rejects(compose(settings({ WORKSPACE_MODULES: "files,sketch" }), available), (error: Error) => {
    assert.ok(error instanceof SettingError);
    assert.equal(error.message, "WORKSPACE_MODULES names sketch, which is planned and not built yet.");
    return true;
  });
  // Every module loaded: the planned ones are still only listed.
  const server = await compose(settings({}), available);
  context.after(() => server.close());
  const modules = (await server.app.inject({ method: "POST", url: "/workspace-api/capabilities/workspace.module.list", payload: {} })).json() as { id: string; state: string }[];
  assert.deepEqual(modules.filter((module) => module.state === "planned").map((module) => module.id), listed);
  assert.ok(modules.filter((module) => module.state !== "planned").every((module) => module.state === "running"));
  assert.deepEqual(Object.keys((await server.app.inject({ method: "GET", url: "/workspace-api/server" })).json().modules).filter((id) => listed.includes(id)), []);
});

test("the database is SQLite or PostgreSQL, and PostgreSQL needs its address", async () => {
  await assert.rejects(compose(settings({ WORKSPACE_DATABASE: "mysql" })), (error: Error) => {
    assert.ok(error instanceof SettingError);
    assert.match(error.message, /WORKSPACE_DATABASE=mysql is not a database this server has/);
    return true;
  });
  await assert.rejects(compose(settings({ WORKSPACE_DATABASE: "postgres" })), /WORKSPACE_DATABASE=postgres needs WORKSPACE_DATABASE_URL/);
  // An address nothing answers at stops the server with the driver's reason, and without the address itself.
  await assert.rejects(compose(settings({ WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: "postgres://someone:secret@127.0.0.1:9/none" })), (error: Error) => {
    assert.ok(error instanceof SettingError);
    assert.match(error.message, /^The PostgreSQL database WORKSPACE_DATABASE_URL names could not be opened: /);
    assert.doesNotMatch(error.message, /secret/);
    return true;
  });
});

test("Admin shows every module's settings to an administrator, changes the organization's, and is not offered to MCP clients (AT-39, AT-45)", async (context) => {
  const server = await compose(settings({ WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES: "100", WORKSPACE_UNKNOWN_THING: "1" }));
  context.after(() => server.close());
  const call = async (id: string, input: object) => {
    const response = await server.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload: input });
    return { status: response.statusCode, body: response.json() };
  };
  const listed = await call("admin.setting.list", { scope: "organization" });
  assert.equal(listed.status, 200);
  // A workspace of one's own has one person, the owner of its organization, as the organization's pages show.
  const members = await call("organization.member.list", {});
  assert.deepEqual(members.body.map(({ userId, role, state }: { userId: string; role: string; state: string }) => ({ userId, role, state })),
    [{ userId: "local-user", role: "owner", state: "active" }]);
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

test("the first administrator is named once, and a second run makes nobody an administrator (AT-49)", async () => {
  const { nameFirstAdministrator } = await import("./first-administrator.ts");
  const local = settings({});
  await assert.rejects(nameFirstAdministrator(local, "ada@example.com"), /its one person administers it/);
  const accounts = readConfig({ WORKSPACE_DATA: local.data, WORKSPACE_AUTH: "oidc" });
  await assert.rejects(nameFirstAdministrator(accounts, "not an address"), /is not an address to sign in with/);
  assert.match(await nameFirstAdministrator(accounts, "Ada@Example.com"), /^ada@example.com is the workspace's first administrator/);
  await assert.rejects(nameFirstAdministrator(accounts, "eve@example.com"), /has an administrator already/);
});

test("whatever runs the server asks whether it lives and is ready, without signing in, and every answer names its request", async (context) => {
  const server = await compose(settings({ WORKSPACE_MODULES: "none", WORKSPACE_AUTH: "oidc", WORKSPACE_OIDC_ISSUER: "https://id.example.com", WORKSPACE_OIDC_CLIENT_ID: "workspace", WORKSPACE_OIDC_CLIENT_SECRET: "secret", WORKSPACE_URL: "https://workspace.example.com" }));
  context.after(() => server.close());
  const live = await server.app.inject({ method: "GET", url: "/workspace-api/health/live" });
  assert.equal(live.statusCode, 200);
  assert.deepEqual(live.json(), { live: true });
  const ready = await server.app.inject({ method: "GET", url: "/workspace-api/health/ready" });
  assert.equal(ready.statusCode, 200);
  assert.deepEqual(ready.json(), { ready: true });
  assert.equal(ready.headers["cache-control"], "no-store");
  // The workspace itself still asks who is calling.
  assert.equal((await server.app.inject({ method: "GET", url: "/workspace-api/capabilities" })).statusCode, 401);
  // A proxy's request id is kept; one that could be confused with something else is replaced.
  const kept = await server.app.inject({ method: "GET", url: "/workspace-api/health/live", headers: { "x-request-id": "edge-42.a:b" } });
  assert.equal(kept.headers["x-request-id"], "edge-42.a:b");
  const replaced = await server.app.inject({ method: "GET", url: "/workspace-api/health/live", headers: { "x-request-id": "two words; and more" } });
  assert.match(String(replaced.headers["x-request-id"]), /^[0-9a-f-]{36}$/);
  assert.match(String(live.headers["x-request-id"]), /^[0-9a-f-]{36}$/);
});

test("the module list says which events each module declares", async (context) => {
  const listed = [...shipped, localAgents].map(({ manifest }) => ({ id: manifest.id, events: (manifest.events ?? []).map((event) => event.type) }));
  const server = await compose(settings({ WORKSPACE_MODULES: "none" }));
  context.after(() => server.close());
  const modules = (await server.app.inject({ method: "POST", url: "/workspace-api/capabilities/workspace.module.list", payload: {} })).json() as { id: string; events: string[] }[];
  assert.deepEqual(modules.map(({ id, events }) => ({ id, events })), listed);
});

test("a module made for the tests is there only when the server runs for them", async (context) => {
  const fixture: ServerModule = { manifest: { id: "fixture", version: "0.0.0", platform: PLATFORM_API, testing: true }, start: () => ({ status: () => ({ ready: true }) }) };
  const ids = async (env: Record<string, string>) => {
    const server = await compose(settings({ WORKSPACE_MODULES: "none", ...env }), [...installed, fixture]);
    context.after(() => server.close());
    return ((await server.app.inject({ method: "POST", url: "/workspace-api/capabilities/workspace.module.list", payload: {} })).json() as { id: string }[]).map(({ id }) => id);
  };
  assert.ok(!(await ids({})).includes("fixture"));
  await assert.rejects(compose(settings({ WORKSPACE_MODULES: "fixture" }), [...installed, fixture]), /WORKSPACE_MODULES names fixture, which this server does not have/);
  assert.ok((await ids({ WORKSPACE_TESTING: "1" })).includes("fixture"));
});

test("a server given the built page hands it out at /, with its API beside it", async (context) => {
  const web = mkdtempSync(join(tmpdir(), "workspace-web-"));
  context.after(() => rmSync(web, { recursive: true, force: true }));
  mkdirSync(join(web, "assets"));
  writeFileSync(join(web, "index.html"), "<!doctype html><title>Workspace</title>");
  writeFileSync(join(web, "assets", "index-abc123.js"), "export {};");
  const server = await compose(settings({ WORKSPACE_MODULES: "none", WORKSPACE_WEB_ROOT: web }));
  context.after(() => server.close());
  const page = await server.app.inject({ method: "GET", url: "/" });
  assert.equal(page.statusCode, 200);
  assert.match(page.body, /<title>Workspace<\/title>/);
  assert.equal(page.headers["cache-control"], "no-cache");
  const script = await server.app.inject({ method: "GET", url: "/assets/index-abc123.js" });
  assert.equal(script.statusCode, 200);
  assert.equal(script.headers["cache-control"], "public, max-age=31536000, immutable");
  // Nothing outside the folder, and the API is still the API.
  assert.equal((await server.app.inject({ method: "GET", url: "/../package.json" })).statusCode, 404);
  assert.equal((await server.app.inject({ method: "GET", url: "/assets/missing.js" })).statusCode, 404);
  assert.equal((await server.app.inject({ method: "GET", url: "/workspace-api/health/live" })).json().live, true);
  // Without the setting there is no page.
  const alone = await compose(settings({ WORKSPACE_MODULES: "none" }));
  context.after(() => alone.close());
  assert.equal((await alone.app.inject({ method: "GET", url: "/" })).statusCode, 404);
});

test("a file's link leads to the page, and the files Apple and Android read name the deployment's apps", async (context) => {
  const fingerprint = Array.from({ length: 32 }, (_, index) => index.toString(16).padStart(2, "0")).join(":");
  const server = await compose(settings({
    WORKSPACE_MODULES: "none", WORKSPACE_APPLE_APPS: "ABCDE12345.com.example.workspace", WORKSPACE_ANDROID_APPS: `com.example.workspace@${fingerprint}`,
  }));
  context.after(() => server.close());
  const link = await server.app.inject({ method: "GET", url: "/d/file-1" });
  assert.equal(link.statusCode, 302);
  assert.equal(link.headers.location, "/#/open/file-1");
  assert.equal((await server.app.inject({ method: "GET", url: "/d/not%20an%20id" })).statusCode, 400);
  const apple = (await server.app.inject({ method: "GET", url: "/.well-known/apple-app-site-association" })).json();
  assert.deepEqual(apple.applinks.details[0].appIDs, ["ABCDE12345.com.example.workspace"]);
  assert.deepEqual(apple.applinks.details[0].components, [{ "/": "/d/*", comment: "A file of the workspace" }]);
  const android = (await server.app.inject({ method: "GET", url: "/.well-known/assetlinks.json" })).json();
  assert.equal(android[0].target.package_name, "com.example.workspace");
  assert.deepEqual(android[0].target.sha256_cert_fingerprints, [fingerprint.toUpperCase()]);
  // Without apps named, there is nothing to claim the links.
  const plain = await compose(settings({ WORKSPACE_MODULES: "none" }));
  context.after(() => plain.close());
  assert.equal((await plain.app.inject({ method: "GET", url: "/.well-known/apple-app-site-association" })).statusCode, 404);
  assert.equal((await plain.app.inject({ method: "GET", url: "/.well-known/assetlinks.json" })).statusCode, 404);
});

test("a flow runs another module's capability when an event happens, once, and does not set itself off again (AT-33, AT-34)", async (context) => {
  const server = await compose(settings({ WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: "files,office,organization,automation,admin" }));
  context.after(() => server.close());
  const call = async (id: string, input: object) => {
    const response = await server.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload: input });
    return { status: response.statusCode, body: response.json() };
  };
  // Its starter and its step come from the registry; something else is refused with the reason.
  assert.deepEqual((await call("automation.flow.create", { name: "x", starter: { event: "files.file.invented" }, step: { capability: "office.document.create", input: {} } })).body.code, "invalid_input");
  assert.match((await call("automation.flow.create", { name: "x", starter: { event: "files.file.created" }, step: { capability: "admin.setting.list", input: {} } })).body.message, /not offered to automation/);
  const made = await call("automation.flow.create", {
    name: "Notes for every new file", starter: { event: "files.file.created" },
    step: { capability: "office.document.create", input: { kind: "doc", name: "Notes for {{event.data.name}}" } },
  });
  assert.equal(made.status, 200, JSON.stringify(made.body));

  const created = await server.app.inject({ method: "POST", url: "/workspace-api/files", payload: { kind: "sheet", name: "Budget", parentId: null } });
  assert.equal(created.statusCode, 201);
  const names = async () => (await server.app.inject({ method: "GET", url: "/workspace-api/files" })).json().map((file: { name: string }) => file.name).sort();
  const until = async (done: () => Promise<boolean>) => {
    for (let tries = 0; tries < 200 && !await done(); tries++) await new Promise((resolve) => setTimeout(resolve, 50));
  };
  await until(async () => (await call("automation.run.list", {})).body.some((run: { state: string }) => run.state === "suppressed"));
  // The document the step made set the flow off again, in the run's own chain: that run was stopped, with the reason.
  const runs = (await call("automation.run.list", {})).body;
  assert.deepEqual(runs.map((run: { state: string; reason?: string }) => run.reason ?? run.state).sort(), ["done", "loop"]);
  assert.deepEqual(await names(), ["Budget", "Notes for Budget", "Notes for every new file"]);
  // The step ran as the flow's owner, through the pipeline: the audit log has it, in the event's chain.
  const records = await call("admin.audit.list", {});
  const step = records.body.find((record: { capability: string; channel: string }) => record.capability === "office.document.create");
  assert.deepEqual([step?.channel, step?.outcome, step?.actor.id], ["automation", "done", "local-user"]);

  // Switched off, it is set off by nothing.
  await call("automation.flow.update", { id: made.body.id, enabled: false });
  await server.app.inject({ method: "POST", url: "/workspace-api/files", payload: { kind: "sheet", name: "Ledger", parentId: null } });
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(await names(), ["Budget", "Ledger", "Notes for Budget", "Notes for every new file"]);
});

test("a change is kept when handing on its event fails, and the event is handed on again until it is taken (AT-21)", async (context) => {
  const seen: string[] = [];
  let failures = 1;
  const probe: ServerModule = {
    manifest: { id: "probe", version: "0.0.0", platform: PLATFORM_API, requires: [EVENTS] },
    start(_context, services) {
      services.get(EVENTS).subscribe({
        name: "probe.listener", types: ["files.*"],
        async handle(event) {
          if (failures-- > 0) throw new Error("The listener is down.");
          seen.push(`${event.type} ${(event.data as { name?: string }).name}`);
        },
      });
      return {};
    },
  };
  const server = await compose(settings({ WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MODULES: "files,admin,probe" }), [...installed, probe]);
  context.after(() => server.close());
  const created = await server.app.inject({ method: "POST", url: "/workspace-api/files", payload: { kind: "folder", name: "Plans", parentId: null } });
  assert.equal(created.statusCode, 201);
  // The folder is there at once, whatever becomes of its event.
  assert.deepEqual((await server.app.inject({ method: "GET", url: "/workspace-api/files" })).json().map((file: { name: string }) => file.name), ["Plans"]);
  for (let tries = 0; tries < 100 && !seen.length; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(seen, ["files.file.created Plans"]);
  // The delivery failed once, waited and was tried again; it is a task like any other.
  const tasks = (await server.app.inject({ method: "POST", url: "/workspace-api/capabilities/admin.task.list", payload: { queue: "events" } })).json();
  assert.deepEqual(tasks.map((task: { state: string; attempts: number }) => [task.state, task.attempts]), [["done", 2]]);
});
