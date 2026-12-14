import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LocalFileBlobStore } from "@univerjs-pro/collaboration-file-blob-local";
import { FileSource, UniverFileService } from "@univerjs-pro/collaboration-file-service";
import type { ClusterView, EnableReport, NodeView } from "@open-workspace/core/cluster";
import { localBlobStores, openBlobStores } from "@open-workspace/connector-storage";
import { openPostgres } from "@open-workspace/database/postgres/database";
import { workspaceMigrations } from "@open-workspace/database/schema";
import { moveToPostgres } from "@open-workspace/database/tools/move";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readNodeFile } from "@open-workspace/server-core/cluster/node-file";
import { readConfig } from "@open-workspace/server-core/config";
import { joinCluster, runCluster } from "./cluster-cli.ts";
import { checkTarget, enablePending, objectsEnvironment, pendingPath, targetEnvironment } from "./enable.ts";
import { installed, version } from "./server.ts";
import { accountsServer, PAGE, suiteDirectories, type Headers } from "./testing.ts";

/*
 * `cluster enable` (N2 with N0 and N1; docs/design/cluster.md, section 2): a one-machine installation on SQLite and its
 * data directory becomes the first machine of a cluster on PostgreSQL, an S3-compatible store and the bus, and a second
 * machine joins it (CL-13's share). Through the capability, the running server checks the stores and moves as it next
 * starts; on the command line, with the server stopped, the move is made at once. The stores are a PostgreSQL of the
 * tests, the S3 stand-in (tests/support/s3-server.mjs) and the RESP stand-in for Valkey (tests/support/resp-server.mjs).
 * With native SDK transfer, the second node also reopens a populated sheet, its attachment, both document types and
 * a slide. The scenario uses the real S3 gateway when WORKSPACE_TEST_S3_ENDPOINT is set. Live broadcasts across collab nodes require a
 * multi-node Univer license; collaboration-nodes.test.ts exercises that branch when available.
 */

const nativeTransfer = "transferSQLiteCollaboration" in await import("@univerjs-pro/collaboration-database-postgres");
const MODULES = "organization,authorization,admin";
const s3Path = fileURLToPath(new URL("../../../tests/support/s3-server.mjs", import.meta.url));
const respPath = fileURLToPath(new URL("../../../tests/support/resp-server.mjs", import.meta.url));
const { startRespServer } = await import(pathToFileURL(respPath).href) as { startRespServer(): Promise<{ url: string; close(): Promise<void> }> };
let s3: { url: string; stop(): void } | undefined;
let valkey: { url: string; close(): Promise<void> } | undefined;
before(async () => {
  const child = spawn(process.execPath, [s3Path], { stdio: ["ignore", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout! });
  const line = await new Promise<string>((resolve, reject) => { lines.once("line", resolve); child.once("error", reject); });
  lines.close();
  s3 = { url: `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`, stop: () => child.kill() };
  valkey = await startRespServer();
});
after(async () => {
  s3?.stop();
  await valkey?.close();
});

const features = installed.filter((module) => !module.manifest.testing).map((module) => module.manifest.id);
const objects = (prefix: string) => `s3://stand-in-key:stand-in-secret@workspace/${prefix}?endpoint=${encodeURIComponent(s3!.url)}&path-style=true`;
const freePort = () => new Promise<number>((resolve, reject) => {
  const server = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    server.close(() => resolve(port));
  });
});
const directory = suiteDirectories("workspace-enable-");

/** A one-machine installation with people, an administrator and a file in its data directory. */
async function alone(t: TestContext, modules = MODULES, settings: Record<string, string> = {}) {
  const data = directory("alone-");
  const app = await accountsServer(t, { WORKSPACE_DATA: data, WORKSPACE_MODULES: modules, WORKSPACE_TESTING: "1", ...settings });
  const hedy = await app.person("hedy", "owner", "default", 3_600_000);
  await app.database.accounts.addAdministrator("olga@example.com", Date.now());
  const olga = await app.person("olga", "admin", "default", 3_600_000);
  await app.database.accounts.claimAdministrator("olga@example.com", "olga");
  const grace = await app.person("grace", "member", "default", 3_600_000);
  const blobs = localBlobStores(data);
  const pending = await blobs.area("blobs").begin("report-1");
  await pending.write([Buffer.from("The quarterly report.")], { final: true });
  await pending.commit();
  for (const area of ["chat-emoji", "chat-avatars", "agent-voice", "recording-speech", "exports"]) {
    const writer = await blobs.area(area).begin("part-1");
    await writer.write([Buffer.from(area)], { final: true });
    await writer.commit();
  }
  await blobs.close();
  return { app, data, hedy, olga, grace };
}

test("preflight checks the existing PostgreSQL and refuses a conflicting bus without exposing its credentials", async () => {
  const config = readConfig({
    WORKSPACE_DATA: directory("existing-"), WORKSPACE_DATABASE: "postgres",
    WORKSPACE_DATABASE_URL: "postgres://127.0.0.1:1/unreachable", WORKSPACE_BUS: valkey!.url,
  });
  const checks = await checkTarget(config, {});
  assert.equal(checks.find(check => check.store === "database")?.ok, false);
  assert.throws(() => targetEnvironment(config, { objects: objects("existing"), bus: "redis://127.0.0.1:1" }), /same endpoints/);
});

test("cluster conversion refuses a destination claimed during the object copy", async t => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const url = await pg.database();
  const target = await openPostgres(url, workspaceMigrations);
  t.after(() => target.close());
  const { startS3StandIn } = await import(pathToFileURL(s3Path).href);
  let claimed = false;
  const port = await startS3StandIn({ async beforeRequest(_method: string, path: string) {
    if (claimed || !path.includes("report-1")) return;
    await target.pool.query("INSERT INTO workspaces(id, name, created_at, created_by) VALUES ('outside', 'Another installation', 1, 'system')");
    claimed = true;
  } });
  t.after(() => port.close());
  const destination = new URL(objects("change-during-copy"));
  destination.searchParams.set("endpoint", port.url);
  const { app, data, olga } = await alone(t);
  const scheduled = await app.capability("workspace.cluster.enable", { database: url, objects: destination.href, bus: valkey!.url }, olga);
  assert.equal(scheduled.status, 200);
  await app.server.close();
  const said: string[] = [];
  assert.equal(await enablePending(app.config, { version, features, log: line => said.push(line) }), false);
  assert.ok(claimed);
  assert.match(said.join("\n"), /now holds another workspace/);
  assert.equal(readNodeFile(data), undefined);
  assert.equal((await target.pool.query("SELECT name FROM workspaces WHERE id = 'outside'")).rows[0].name, "Another installation");
});

async function populateLocalOffice(app: Awaited<ReturnType<typeof accountsServer>>, id: string, owner: Headers) {
  const content = { id, sheetOrder: ["s1"], sheets: { s1: { id: "s1", name: "Budget", cellData: { 3: { 0: { v: "Stored in the snapshot" } } } } } };
  const saved = await app.call("PUT", `/workspace-api/files/${id}/content`, { content, preview: "Stored in the snapshot" }, owner);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const bytes = Buffer.from([0, 12, 127, 128, 255]);
  // An attachment the Univer SDK kept itself, as every one was before pictures became parts of their file (OD2): it
  // moves with the SDK's records and files, and is still read from there.
  const sdk = await app.database.collaboration();
  const kept = new UniverFileService({ database: sdk.files, blobStore: new LocalFileBlobStore({ directory: join(app.data, "files") }), cleanup: false });
  const { fileID } = await kept.createFile({ name: "budget.bin", contentType: "application/octet-stream", source: FileSource.UnitEmbedded, assign: id, content: Readable.from([bytes]) }, { userID: "hedy" });
  await kept.dispose();
  assert.ok(fileID);
  // One placed by the editors now: a part of the sheet's Drive file, which moves with Drive's rows and bytes.
  const pictured = Buffer.from([137, 80, 78, 71, 1, 2, 3]);
  const form = new FormData();
  form.set("file", new Blob([pictured], { type: "image/png" }), "chart.png");
  const address = await app.server.app.listen({ host: "127.0.0.1", port: 0 });
  const upload = await fetch(`${address}/universer-api/stream/file/upload?source=${FileSource.UnitEmbedded}&assign=${encodeURIComponent(id)}`, {
    method: "POST", headers: { ...owner, connection: "close" }, body: form,
  });
  assert.equal(upload.status, 200);
  const { FileId: part } = await upload.json() as { FileId: string };
  assert.deepEqual((await app.capability("drive.file.part.list", { id }, owner)).body.map((each: { name: string }) => each.name), [part]);
  const written = await app.capability("office.sheet.write", { id, cell: "B3", rows: [["Before conversion", fileID]] }, owner);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  const ctx = { userID: "hedy", customData: {}, request: { unitID: id } };
  const unit = await sdk.database.getUnit(ctx, id);
  const snapshot = await sdk.database.getSnapshot(ctx, id);
  const blockID = snapshot?.workbook?.blockMeta.s1?.blocks[0];
  assert.ok(blockID);
  const block = await sdk.database.getSheetBlock(ctx, id, blockID);
  assert.ok(block?.data.length);
  const record = await sdk.files.get(fileID, { ...ctx, request: { fileID } });
  assert.ok(unit && unit.headRevision > 0);
  assert.ok(record && record.assign === id && record.source === FileSource.UnitEmbedded && record.size === bytes.length);
  const documents = [];
  for (const kind of ["doc", "smartdoc"] as const) {
    const text = `Before conversion: ${kind}`;
    const created = await app.capability("office.document.create", { kind, name: `Existing ${kind}`, text }, owner);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const read = await app.capability("office.doc.read", { id: created.body.id }, owner);
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(JSON.parse(read.body), text);
    documents.push({ id: created.body.id, text });
  }
  const deck = await app.capability("office.document.create", { kind: "slide", name: "Budget review" }, owner);
  assert.equal(deck.status, 200, JSON.stringify(deck.body));
  const added = await app.capability("office.slide.add", { id: deck.body.id, slides: [
    { title: "Quarterly results", body: "Revenue grew", notes: "Explain the seasonal change" },
  ] }, owner);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const slide = { id: deck.body.id, slideId: added.body.slides[0].id };
  const originalSlide = await app.capability("office.slide.read", slide, owner);
  assert.equal(originalSlide.status, 200, JSON.stringify(originalSlide.body));
  assert.equal(originalSlide.body.slides[0].notes, "Explain the seasonal change");
  assert.ok(originalSlide.body.slides[0].elements.some((element: { text?: string }) => element.text === "Revenue grew"));
  const units = [];
  for (const file of [...documents, slide]) {
    const opened = await app.call("POST", `/workspace-api/files/${file.id}/unit`, {}, owner);
    assert.equal(opened.status, 200);
    const context = { ...ctx, request: { unitID: file.id } };
    const saved = await sdk.database.getUnit(context, file.id);
    assert.ok(saved);
    units.push({ id: file.id, context, saved });
  }
  return { fileID, bytes, part, pictured, ctx, record, unit, sdk, blockID, block, documents, slide, originalSlide: originalSlide.body, units };
}

function sharedBucket() {
  const destination = new URL(objects(`enable-${Date.now()}`));
  if (process.env.WORKSPACE_TEST_S3_ENDPOINT) {
    destination.hostname = process.env.WORKSPACE_TEST_S3_BUCKET ?? "workspace";
    destination.username = process.env.WORKSPACE_TEST_S3_ACCESS_KEY_ID ?? "workspace";
    destination.password = process.env.WORKSPACE_TEST_S3_SECRET_ACCESS_KEY ?? "workspace-test-only";
    destination.searchParams.set("endpoint", process.env.WORKSPACE_TEST_S3_ENDPOINT);
  }
  return destination;
}

test("CL-13: a PostgreSQL installation keeps a populated Office sheet when moving only the files and bus", async t => {
  const pg = await startTestPostgres();
  try {
    const modules = MODULES + ",files,drive,exchange,office";
    const destination = sharedBucket();
    const settings = {
      WORKSPACE_S3_ENDPOINT: destination.searchParams.get("endpoint")!,
      WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database(),
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    };
    const { app, data, olga, hedy } = await alone(t, modules, settings);
    assert.deepEqual([app.config.storage.kind, app.config.bus.kind], ["local", "memory"]);
    const endpoint = await app.server.app.listen({ host: "127.0.0.1", port: 0 });
    const ready = await fetch(`${endpoint}/workspace-api/health/ready`);
    assert.equal(ready.status, 200);
    await ready.body?.cancel();
    const made = await app.call("POST", "/workspace-api/files", { kind: "sheet", name: "Forecast", parentId: null }, hedy);
    assert.equal(made.status, 201);
    const id = made.body.id;
    const write = await app.capability("office.sheet.write", { id, rows: [["Retained", 42]] }, hedy);
    assert.equal(write.status, 200);
    destination.searchParams.delete("endpoint");
    const input = { objects: destination.href, bus: process.env.WORKSPACE_TEST_REDIS_URL ?? valkey!.url, address: `127.0.0.1:${await freePort()}`, name: "pg-first" };
    const scheduled = await app.capability("workspace.cluster.enable", input, olga);
    assert.equal(scheduled.status, 200);
    await app.server.close();
    assert.equal(await enablePending(app.config, { version, features, log: () => {} }), true);
    assert.throws(() => readConfig({ ...settings, WORKSPACE_DATA: data, WORKSPACE_S3_ENDPOINT: "https://elsewhere.example" }), /S3 location/);
    const member = await accountsServer(t, { ...settings, WORKSPACE_DATA: data, WORKSPACE_MODULES: modules });
    assert.equal(member.config.databaseUrl === settings.WORKSPACE_DATABASE_URL, true);
    assert.deepEqual([member.config.storage.kind, member.config.bus.kind], ["s3", "redis"]);
    const sheet = await member.capability("office.sheet.read", { id, range: "A1:B1" }, hedy);
    assert.equal(sheet.status, 200);
    assert.deepEqual(sheet.body.values, [["Retained", 42]]);
  } finally {
    t.after(() => pg.stop());
  }
});

test(nativeTransfer
  ? "CL-13: two editors open a migrated native sheet and its embedded attachment from another machine"
  : "CL-13: two editors keep their access and edits on a cataloged sheet after cluster conversion", async (t) => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const modules = MODULES + ",files,drive,exchange,office";
  const { app, data, hedy, olga, grace } = await alone(t, modules, nativeTransfer ? { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" } : {});
  const alan = await app.person("alan", "member", "default", 3_600_000);
  const made = await app.call("POST", "/workspace-api/files", { kind: "sheet", name: "Quarterly budget", parentId: null }, hedy);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.id;
  assert.equal((await app.capability("drive.access.grant", { id, subject: { kind: "user", id: "grace" }, role: "editor" }, hedy)).status, 200);
  const native = nativeTransfer ? await populateLocalOffice(app, id, hedy) : undefined;
  const before = (await app.capability("workspace.cluster.get", {}, olga)).body as ClusterView;
  assert.deepEqual([before.stores.database, before.stores.objects, before.stores.shared, before.nodes], ["sqlite", "local", false, []]);
  const address = `127.0.0.1:${await freePort()}`;
  const destination = sharedBucket();
  const bus = process.env.WORKSPACE_TEST_REDIS_URL ?? valkey!.url;
  const input = { database: await pg.database(), objects: destination.href, bus, address, name: "first" };

  // Only the deployment's administrators; a target that names no bus is refused with what to name.
  assert.equal((await app.capability("workspace.cluster.enable", { ...input, check: true }, grace)).status, 403);
  assert.equal((await app.capability("workspace.cluster.enable", { ...input, check: true }, hedy)).status, 403, "an organization's owner does not administer the deployment");
  const noBus = await app.capability("workspace.cluster.enable", { ...input, bus: undefined, check: true }, olga);
  assert.deepEqual([noBus.status, /bus/.test(noBus.body.message)], [400, true]);
  const unreachable = await app.capability("workspace.cluster.enable", { ...input, bus: "redis://127.0.0.1:9", check: true }, olga);
  assert.equal(unreachable.status, 200);
  assert.deepEqual((unreachable.body as EnableReport).checks.filter((check) => !check.ok).map((check) => check.store), ["bus"]);

  // Checked: every store answers, and nothing changed.
  const checked = (await app.capability("workspace.cluster.enable", { ...input, check: true }, olga)).body as EnableReport;
  assert.equal(checked.state, "checked");
  assert.deepEqual(checked.checks.map((check) => [check.store, check.ok]), [["settings", true], ["database", true], ["objects", true], ["bus", true], ["documents", true]]);
  assert.ok(!JSON.stringify(checked).includes(decodeURIComponent(destination.password)) && !JSON.stringify(checked).includes(input.database), "the answer names no secret");
  assert.equal(existsSync(pendingPath(data)), false);

  // Over MCP, where the organization opened administration to apps (decision 0024), as every cluster capability.
  const program = await app.app("Olga's console", olga, "read write administer");
  const own = ((await app.capability("admin.setting.list", { scope: "organization" }, hedy)).body as { key: string; own?: { version: number } }[]).find((entry) => entry.key === "workspace.mcpAdministration")?.own;
  assert.equal((await app.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: own?.version ?? 0 }, hedy)).status, 200);
  const viaMcp = (await app.mcp("tools/call", { name: "workspace_cluster_enable", arguments: { ...input, check: true } }, program.headers)).body.result;
  assert.ok(!viaMcp.isError, JSON.stringify(viaMcp));
  assert.equal(JSON.parse(viaMcp.content[0].text).state, "checked");

  // Asked for: kept, sealed, for the next start; nothing moves while the server runs.
  const scheduled = await app.capability("workspace.cluster.enable", input, olga);
  assert.equal(scheduled.status, 200, JSON.stringify(scheduled.body));
  assert.equal((scheduled.body as EnableReport).state, "scheduled");
  assert.ok(existsSync(pendingPath(data)));
  assert.ok(!readFileSync(pendingPath(data), "utf8").includes(decodeURIComponent(destination.password)), "kept sealed");
  const events = ((await app.capability("admin.event.list", { limit: 50 }, hedy)).body as { type: string }[]).map((event) => event.type);
  assert.ok(events.includes("workspace.cluster.enable.scheduled"));
  assert.equal((await app.capability("workspace.cluster.get", {}, olga)).body.stores.database, "sqlite");

  // The server stops and starts again: it moves first, then starts as the cluster's first machine.
  await app.server.close();
  const said: string[] = [];
  assert.equal(await enablePending(app.config, { version, features, log: (line) => said.push(line) }), true, said.join("\n"));
  assert.equal(existsSync(pendingPath(data)), false);
  const file = readNodeFile(data)!;
  assert.deepEqual([file.name, file.address, file.roles, file.environment.WORKSPACE_DATABASE, file.environment.WORKSPACE_STORAGE, file.environment.WORKSPACE_BUS],
    ["first", address, ["api", "collab", "worker"], "postgres", "s3", bus]);
  const settings = { WORKSPACE_MODULES: modules, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" };
  const first = await accountsServer(t, { ...settings, WORKSPACE_DATA: data });
  assert.deepEqual([first.config.database, first.config.storage.kind, first.config.bus.kind, first.config.node?.name], ["postgres", "s3", "redis", "first"]);

  // Every account is there, signed in as before; the cluster is the one it was alone, and this machine is its first.
  const cluster = (await first.capability("workspace.cluster.get", {}, olga)).body as ClusterView;
  assert.deepEqual([cluster.id, cluster.fingerprint, cluster.stores.shared], [before.id, before.fingerprint, true]);
  assert.deepEqual(cluster.nodes.map((node) => [node.name, node.state, node.reachable]), [["first", "active", true]]);
  assert.equal((await first.capability("workspace.cluster.get", {}, grace)).status, 403, "grace is there, and still no administrator");
  // Every file is there, in the object store.
  const { stores, objects: sharedObjects } = openBlobStores(first.config.storage, data);
  t.after(() => stores.close());
  const read: Buffer[] = [];
  for await (const chunk of await stores.area("blobs").read("report-1")) read.push(chunk as Buffer);
  assert.equal(Buffer.concat(read).toString(), "The quarterly report.");
  for (const area of ["chat-emoji", "chat-avatars", "agent-voice", "recording-speech", "exports"]) {
    assert.equal(await text(await stores.area(area).read("part-1")), area);
  }
  const kept = ((await first.capability("admin.event.list", { limit: 50 }, hedy)).body as { type: string }[]).map((event) => event.type);
  assert.ok(kept.includes("workspace.cluster.enabled") && kept.includes("workspace.cluster.enable.scheduled"), "the events moved with the data");
  // Asked again, it is a member already.
  assert.equal((await first.capability("workspace.cluster.enable", { ...input, check: true }, olga)).status, 409);

  // A second machine joins with a token for the roles that share the stores, and is given them.
  const token = ((await first.capability("workspace.cluster.token.create", { roles: ["api", "collab", "worker"] }, olga)).body as { token: string }).token;
  const secondData = directory("second-");
  const ingress = await first.server.app.listen({ host: "127.0.0.1", port: 0 });
  const joined = await joinCluster({ url: ingress, token, roles: ["api", "collab", "worker"], name: "second", address: `127.0.0.1:${await freePort()}`, data: secondData, version: cluster.version, features: cluster.features });
  assert.equal(joined.given.environment.WORKSPACE_BUS, bus);
  const second = await accountsServer(t, { ...settings, WORKSPACE_DATA: secondData });
  assert.equal((await second.capability("workspace.cluster.get", {}, olga)).status, 200, "signed in on the second machine too");
  if (native) {
    const { fileID, bytes, ctx, unit, record } = native;
    assert.equal(existsSync(join(secondData, "files", fileID)), false);
    const target = await second.database.collaboration(sharedObjects);
    assert.deepEqual(await target.database.getUnit(ctx, id), unit);
    for (const file of native.units) assert.deepEqual(await target.database.getUnit(file.context, file.id), file.saved);
    assert.deepEqual(await target.database.getSheetBlock(ctx, id, native.blockID), native.block);
    assert.deepEqual(await target.files.get(fileID, { ...ctx, request: { fileID } }), record);
    const opened = await second.call("POST", `/workspace-api/files/${id}/unit`, {}, grace);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    const read = await second.capability("office.sheet.read", { id, range: "B3:C3" }, grace);
    assert.deepEqual(read.body.values, [["Before conversion", fileID]]);
    const origin = await second.server.app.listen({ host: "127.0.0.1", port: 0 });
    const downloaded = await fetch(`${origin}/universer-api/file/${fileID}/download`, { headers: { ...grace, connection: "close" } });
    assert.equal(downloaded.status, 200);
    assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
    // The picture placed as a part moved with Drive's rows and bytes, and is read with its sheet named.
    const picture = await fetch(`${origin}/universer-api/file/${native.part}/download?unitID=${id}`, { headers: { ...grace, connection: "close" } });
    assert.equal(picture.status, 200);
    assert.deepEqual(Buffer.from(await picture.arrayBuffer()), native.pictured);
    for (const document of native.documents) {
      const read = await second.capability("office.doc.read", { id: document.id }, hedy);
      assert.equal(read.status, 200, JSON.stringify(read.body));
      assert.equal(JSON.parse(read.body), document.text);
      const privateRead = await second.capability("office.doc.read", { id: document.id }, grace);
      assert.ok([403, 404].includes(privateRead.status));
    }
    const slide = await second.capability("office.slide.read", native.slide, hedy);
    assert.equal(slide.status, 200, JSON.stringify(slide.body));
    assert.deepEqual(slide.body, native.originalSlide);
  }
  const roster = (await first.capability("workspace.cluster.get", {}, olga)).body as ClusterView;
  assert.deepEqual(roster.nodes.map((node: NodeView) => [node.name, node.reachable]), [["first", true], ["second", true]]);

  // The two signed-in people and the existing grant came from SQLite. Each edits through a different node.
  assert.equal((await first.call("POST", `/workspace-api/files/${id}/unit`, {}, hedy)).status, 200);
  const effective = await second.capability("admin.setting.list", { scope: "organization" }, hedy);
  assert.equal(effective.status, 200);
  assert.equal(effective.body.find((entry: { key: string }) => entry.key === "workspace.mcpAdministration")?.own?.value, true);
  const writes = await Promise.all([
    first.capability("office.sheet.write", { id, cell: "A1", rows: [["Opening"]] }, hedy),
    second.capability("office.sheet.write", { id, cell: "A2", rows: [["Closing"]] }, grace),
  ]);
  for (const written of writes) assert.equal(written.status, 200, JSON.stringify(written.body));
  const denied = await second.capability("office.sheet.write", { id, cell: "A1", rows: [["Replaced"]] }, alan);
  assert.ok([403, 404].includes(denied.status), JSON.stringify(denied.body));
  const range = { id, range: "A1:A2" };
  assert.deepEqual((await first.capability("office.sheet.read", range, hedy)).body.values, [["Opening"], ["Closing"]]);
  assert.deepEqual((await second.capability("office.sheet.read", range, grace)).body.values, [["Opening"], ["Closing"]]);
  const subject = { kind: "user", id: "grace" };
  assert.equal((await first.capability("drive.access.revoke", { id, subject }, hedy)).status, 200);
  const revoked = await second.capability("office.sheet.read", range, grace);
  assert.ok([403, 404].includes(revoked.status), "a warm peer respects a revocation before serving another read");
  assert.equal((await first.capability("drive.access.grant", { id, subject, role: "viewer" }, hedy)).status, 200);
  await first.server.close();
  assert.deepEqual((await second.capability("office.sheet.read", range, grace)).body.values, [["Opening"], ["Closing"]]);
  const demoted = await second.capability("office.sheet.write", { id, cell: "A1", rows: [["Replaced"]] }, grace);
  assert.ok([403, 404].includes(demoted.status), "the remaining machine cannot reuse a past editor grant");
  if (native) {
    assert.deepEqual(await native.sdk.database.getUnit(native.ctx, id), native.unit);
    assert.deepEqual(await native.sdk.database.getSheetBlock(native.ctx, id, native.blockID), native.block);
    assert.deepEqual(readFileSync(join(data, "files", native.fileID)), native.bytes);
  }
});

test("CL-13: a populated local Office sheet remains editable when conversion cannot preserve its revisions", { skip: nativeTransfer }, async (t) => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const modules = MODULES + ",files,drive,exchange,office";
  const data = directory("populated-");
  const app = await accountsServer(t, { WORKSPACE_DATA: data, WORKSPACE_MODULES: modules, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
  const owner = await app.person("olga", "owner");
  await app.database.accounts.addAdministrator("olga@example.com", Date.now());
  await app.database.accounts.claimAdministrator("olga@example.com", "olga");
  const made = await app.call("POST", "/workspace-api/files", { kind: "sheet", name: "Quarterly budget", parentId: null }, owner);
  assert.equal(made.status, 201, JSON.stringify(made.body));
  const id = made.body.id;
  const written = await app.capability("office.sheet.write", { id, rows: [["Before conversion", 37]] }, owner);
  assert.equal(written.status, 200, JSON.stringify(written.body));
  const target = { database: await pg.database(), objects: objects("populated"), bus: valkey!.url, address: `127.0.0.1:${await freePort()}`, name: "first" };
  const checked = await app.capability("workspace.cluster.enable", { ...target, check: true }, owner);
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  assert.deepEqual((checked.body as EnableReport).checks.filter((check) => !check.ok).map((check) => check.store), ["documents"]);
  const refused = await app.capability("workspace.cluster.enable", target, owner);
  assert.equal(refused.status, 412, JSON.stringify(refused.body));
  assert.equal(existsSync(pendingPath(data)), false);
  assert.equal(readNodeFile(data), undefined);
  const continued = await app.capability("office.sheet.write", { id, cell: "B2", rows: [[41]] }, owner);
  assert.equal(continued.status, 200, JSON.stringify(continued.body));
  assert.deepEqual((await app.capability("office.sheet.read", { id, range: "A1:B2" }, owner)).body.values, [["Before conversion", 37], [null, 41]]);
});

test("CL-13: a local SDK file alone stops cluster check and conversion and leaves the source available", { skip: nativeTransfer }, async t => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const { app, data, olga } = await alone(t, MODULES + ",files,drive,exchange,office");
  const sdk = await app.database.collaboration();
  const target = { database: await pg.database(), objects: objects("sdk-attachment"), bus: valkey!.url };
  const check = () => app.capability("workspace.cluster.enable", { ...target, check: true }, olga);
  const empty = await check();
  assert.equal(empty.status, 200);
  assert.ok((empty.body as EnableReport).checks.every(item => item.ok));

  const port = await app.server.app.listen({ host: "127.0.0.1", port: 0 });
  const form = new FormData();
  form.set("file", new Blob(["A private pending import"]), "brief.txt");
  const upload = await fetch(port + "/universer-api/stream/file/upload?source=1&assign=olga", { method: "POST", headers: { ...olga, connection: "close" }, body: form });
  assert.equal(upload.status, 200);
  const { FileId } = await upload.json() as { FileId: string };
  assert.ok(FileId);
  const ctx = { userID: "olga", customData: {}, request: { fileID: FileId } };
  const file = await sdk.files.get(FileId, ctx);
  assert.equal(file?.name, "brief.txt");
  const checked = await check();
  assert.equal(checked.status, 200);
  assert.deepEqual((checked.body as EnableReport).checks.filter(item => !item.ok).map(item => item.store), ["documents"]);
  assert.match((checked.body as EnableReport).checks.find(item => item.store === "documents")!.detail, /contains SDK data/);
  assert.equal((await app.capability("workspace.cluster.enable", target, olga)).status, 412);
  assert.equal(existsSync(pendingPath(data)), false);
  assert.equal(readNodeFile(data), undefined);
  assert.deepEqual(await sdk.files.get(FileId, ctx), file);
  const download = await fetch(port + "/universer-api/file/" + FileId + "/download", { headers: { ...olga, connection: "close" } });
  assert.equal(download.status, 200);
  assert.equal(await download.text(), "A private pending import");

  await app.server.close();
  const args = ["cluster", "enable", "--database", "postgres://127.0.0.1:1/unopened", "--objects", target.objects, "--bus", target.bus];
  const env = { WORKSPACE_DATA: data, WORKSPACE_URL: PAGE };
  const output: string[] = [];
  const terminal = { out: (line: string) => output.push(line), err: (line: string) => output.push(line),
    fetch: (async () => { throw new Error("The source server has stopped."); }) as typeof fetch };
  assert.equal(await runCluster([...args, "--check"], env, terminal), 3);
  assert.ok(output.some(line => line.includes("contains SDK data")));
  assert.ok(output.every(line => !line.includes("PostgreSQL did not answer")));
  await assert.rejects(runCluster(args, env, terminal), /contains SDK data/);
  assert.equal(readNodeFile(data), undefined);
  assert.deepEqual(await sdk.files.get(FileId, ctx), file);
});

test("CL-13: a matching cluster id cannot authorize reuse of an earlier SQLite copy", async t => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const { app, data, olga } = await alone(t);
  assert.equal((await app.capability("workspace.cluster.get", {}, olga)).status, 200);
  await app.server.close();
  const url = await pg.database();
  await moveToPostgres({ directory: data, url });
  // Simulate a source edit without changing the row count between two offline moves.
  await app.database.accounts.putUser({ id: "olga", name: "Edited", email: "olga@example.com" }, Date.now(), true);
  const config = readConfig({ WORKSPACE_DATA: data });
  const checks = await checkTarget(config, { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url });
  assert.ok(checks.some(check => check.store === "database" && !check.ok && check.detail.includes("previous copy")));
  assert.equal(readNodeFile(data), undefined);
});

test("on the command line, with the server stopped, the move is made at once; a server that runs is not moved under it", async (t) => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const { app, data, olga } = await alone(t);
  const id = ((await app.capability("workspace.cluster.get", {}, olga)).body as ClusterView).id;
  const env = { WORKSPACE_DATA: data, WORKSPACE_URL: PAGE, WORKSPACE_AUTH: "oidc", WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9", WORKSPACE_OIDC_CLIENT_ID: "workspace" };
  const output: string[] = [];
  const terminal = (running: boolean) => ({
    out: (line: string) => output.push(line), err: (line: string) => output.push(line),
    fetch: (async () => { if (running) return new Response("{}", { status: 200 }); throw new Error("Nothing listens."); }) as typeof fetch,
  });
  const destination = objects(`cli-${Date.now()}`);
  const args = ["cluster", "enable", "--database", await pg.database(), "--objects", destination, "--bus", valkey!.url, "--address", `127.0.0.1:${await freePort()}`, "--name", "only"];

  assert.equal(await runCluster([...args, "--check"], env, terminal(true)), 0, output.join("\n"));
  assert.ok(output.every((line) => !line.includes("stand-in-secret")));
  await assert.rejects(runCluster(args, env, terminal(true)), /stop it first/);
  assert.equal(readNodeFile(data), undefined);

  await app.server.close();

  // A resumed move must recognize the contents of a file already in the bucket before the node switches stores.
  const { stores } = openBlobStores(readConfig({ ...env, ...objectsEnvironment(destination) }).storage, data);
  t.after(() => stores.close());
  const blobs = stores.area("blobs");
  const put = async (contents: string) => {
    const writer = await blobs.begin("report-1");
    await writer.write([Buffer.from(contents)], { final: true });
    await writer.commit();
  };
  const original = "The quarterly report.", stale = "Old quarterly report.";
  await put(stale);
  await assert.rejects(runCluster(args, env, terminal(false)), /Verification failed for destination blob report-1/);
  assert.equal(readNodeFile(data), undefined);
  assert.equal(readFileSync(join(data, "blobs", "report-1"), "utf8"), original);
  assert.equal(await text(await blobs.read("report-1")), stale);

  await blobs.remove("report-1");
  await put(original);
  output.length = 0;
  assert.equal(await runCluster(args, env, terminal(false)), 0, output.join("\n"));
  assert.match(output.join("\n"), new RegExp(`first of cluster ${id}`));
  assert.ok(output.includes(`Files of blobs: 1 (${Buffer.byteLength(original)} bytes) in the object store.`));
  assert.deepEqual([readNodeFile(data)?.name, readNodeFile(data)?.environment.WORKSPACE_DATABASE], ["only", "postgres"]);
  // A machine of a cluster is not enabled twice.
  await assert.rejects(runCluster(args, env, terminal(false)), /in cluster .* already/);
});
