import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openBlobStores } from "@open-workspace/connector-storage";
import { CONTENT_KIND, routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";
import { accountsServer } from "./testing.ts";

/*
 * Shared storage (N1, AT-14): the same Drive on the data directory and on an S3-compatible object store, the gateway for cloud
 * qualification, otherwise the stand-in of tests/support. Uploading, reading whole and in a range, copying, opening with an
 * editor, saving over the bytes and deleting behave alike; what a person may do is the workspace's to say, whatever
 * the store's own key may reach; and the bytes a file no longer names leave the store.
 */

const standInPath = fileURLToPath(new URL("../../../tests/support/s3-server.mjs", import.meta.url));
let standIn: { url: string; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [standInPath], { stdio: ["ignore", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout! });
  const line = await new Promise<string>((resolve, reject) => {
    lines.once("line", resolve);
    child.once("error", reject);
    child.once("exit", (code) => reject(new Error(`The test object store exited with code ${code}.`)));
  });
  lines.close();
  standIn = { url: `http://127.0.0.1:${(JSON.parse(line) as { port: number }).port}`, stop: () => child.kill() };
});
after(() => standIn?.stop());

const s3 = () => ({
  WORKSPACE_STORAGE: "s3", WORKSPACE_S3_FORCE_PATH_STYLE: "true", WORKSPACE_S3_ENDPOINT: standIn.url, WORKSPACE_S3_BUCKET: "workspace", WORKSPACE_S3_PREFIX: `n1-${Date.now()}`,
  WORKSPACE_S3_ACCESS_KEY_ID: "stand-in-key", WORKSPACE_S3_SECRET_ACCESS_KEY: "stand-in-secret",
});

/** A server on one store, with what that store holds of Drive's bytes. */
async function on(context: TestContext, store: "local" | "s3") {
  const variables: Record<string, string> = store === "s3" ? s3() : {};
  if (store === "s3" && process.env.CLOUD_S3_TEST_PREFIX && process.env.WORKSPACE_TEST_S3_ENDPOINT) {
    Object.assign(variables, {
      WORKSPACE_S3_ENDPOINT: process.env.WORKSPACE_TEST_S3_ENDPOINT,
      WORKSPACE_S3_BUCKET: process.env.WORKSPACE_TEST_S3_BUCKET,
      WORKSPACE_S3_ACCESS_KEY_ID: process.env.WORKSPACE_TEST_S3_ACCESS_KEY_ID,
      WORKSPACE_S3_SECRET_ACCESS_KEY: process.env.WORKSPACE_TEST_S3_SECRET_ACCESS_KEY,
      WORKSPACE_S3_PREFIX: `${process.env.CLOUD_S3_TEST_PREFIX}/${randomUUID()}`,
    });
  }
  const server = await accountsServer(context, variables);
  const { stores } = openBlobStores(server.config.storage, server.data);
  context.after(() => stores.close());
  const held = async (): Promise<string[]> => {
    const keys: string[] = [];
    for await (const { key } of stores.area("blobs").list()) keys.push(key);
    return keys.sort();
  };
  return { ...server, held };
}

for (const store of ["local", "s3"] as const) {
  test(`AT-14 on the ${store === "local" ? "data directory" : "object store"}: uploads are kept, read, copied, converted, replaced and deleted the same`, async (context) => {
    const { call, capability, mcp, person, held } = await on(context, store);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const json = (who: Record<string, string>) => ({ ...who, "content-type": "application/json" });
    const octets = (who: Record<string, string>) => ({ ...who, "content-type": "application/octet-stream" });

    // An upload, kept with its size and hash, read whole and in a range.
    const text = "Measurements of the north field, taken on Monday.";
    const notes = (await call("POST", routes.files, { kind: "upload", name: "Notes.txt", mediaType: "text/plain", parentId: null }, json(ada))).body as FileView;
    const stored = await call("PUT", routes.fileBytes(notes.id), text, octets(ada));
    assert.equal(stored.status, 200, JSON.stringify(stored.body));
    assert.equal((stored.body as FileView).size, text.length);
    const firstRevision = (stored.body as FileView).savedAt;
    assert.ok(firstRevision && firstRevision > notes.createdAt);
    assert.equal((await held()).length, 1);
    const whole = await call("GET", routes.fileContent(notes.id), undefined, ada);
    assert.equal(whole.status, 200);
    assert.equal(whole.body, text);
    assert.equal(whole.headers["content-length"], String(text.length));
    const part = await call("GET", routes.fileContent(notes.id), undefined, { ...ada, range: "bytes=0-11" });
    assert.equal(part.status, 206);
    assert.equal(part.body, "Measurements");
    assert.equal(part.headers["content-range"], `bytes 0-11/${text.length}`);
    assert.equal((await call("GET", routes.fileContent(notes.id), undefined, { ...ada, range: "bytes=900-" })).status, 416);
    // A program reads it the same way, over HTTP and MCP.
    assert.equal(JSON.parse((await capability("drive.file.read", { id: notes.id }, ada)).body), text);
    const overMcp = await mcp("tools/call", { name: "drive_file_read", arguments: { id: notes.id } }, ada);
    assert.equal(overMcp.body.result.content[0].text, text);

    // What a person may do is the workspace's to say: the store's key reaches every object, Grace reaches none of Ada's.
    assert.equal((await call("GET", routes.fileContent(notes.id), undefined, grace)).status, 404);
    const deniedRange = await call("GET", routes.fileContent(notes.id), undefined, { ...grace, range: "bytes=0-11" });
    assert.equal(deniedRange.status, 404);
    assert.equal(deniedRange.headers["content-range"], undefined);
    assert.equal((await capability("drive.file.read", { id: notes.id }, grace)).status, 404);
    assert.equal((await call("PUT", routes.fileBytes(notes.id), "Forged", octets(grace))).status, 404);
    assert.equal((await call("GET", routes.fileContent(notes.id), undefined, ada)).body, text);

    // A copy has bytes of its own.
    const copy = await capability("drive.file.copy", { id: notes.id }, ada);
    assert.equal(copy.status, 200, JSON.stringify(copy.body));
    assert.equal((await call("GET", routes.fileContent(copy.body.id), undefined, ada)).body, text);
    assert.equal((await held()).length, 2);

    // New bytes replace the old ones, which leave the store.
    const before = await held();
    const replaced = await call("PUT", routes.fileBytes(notes.id), "Second reading", octets(ada));
    assert.equal(replaced.status, 200);
    assert.ok((replaced.body as FileView).savedAt! > firstRevision);
    assert.equal((await call("GET", routes.fileContent(notes.id), undefined, ada)).body, "Second reading");
    const after = await held();
    assert.equal(after.length, 2);
    assert.notDeepEqual(after, before);

    // An Office file opened with an editor holds the upload's bytes until its editor saves the converted content.
    const workbook = (await call("POST", routes.files, { kind: "upload", name: "Budget.xlsx", mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", parentId: null }, json(ada))).body as FileView;
    assert.equal((await call("PUT", routes.fileBytes(workbook.id), "PK-not-really-a-workbook", octets(ada))).status, 200);
    const sheet = await call("POST", routes.fileConversion(workbook.id), { kind: "sheet" }, json(ada));
    assert.equal(sheet.status, 201, JSON.stringify(sheet.body));
    const waiting = await call("GET", routes.fileContent(sheet.body.id), undefined, ada);
    assert.equal(waiting.headers[CONTENT_KIND.toLowerCase()], "bytes");
    assert.equal(waiting.body, "PK-not-really-a-workbook");
    assert.equal((await held()).length, 4);
    const converted = await call("PUT", routes.fileContent(sheet.body.id), { content: { id: sheet.body.id, sheets: {} }, preview: "Budget" }, json(ada));
    assert.equal(converted.status, 200, JSON.stringify(converted.body));
    assert.equal((await held()).length, 3, "the bytes the editor file held went with its first save");

    // Deleted for good, a file's bytes leave the store; in Trash they stay.
    assert.equal((await call("PATCH", routes.file(copy.body.id), { trashedAt: Date.now() }, json(ada))).status, 200);
    assert.equal((await held()).length, 3);
    assert.equal((await call("DELETE", routes.file(copy.body.id), undefined, ada)).status, 200);
    assert.equal((await held()).length, 2);
  });
}

test("replacing a file preserves the old bytes when another organization still references them", async (context) => {
  const { call, person, held, database, organization } = await on(context, "local");
  await organization("other", "Other organization");
  await person("lin", "member", "other");
  const ada = await person("ada", "member");
  const made = await call("POST", routes.files, { kind: "upload", name: "Notes", parentId: null }, { ...ada, "content-type": "application/json" });
  const { id } = made.body as FileView;
  const send = (text: string) => call("PUT", routes.fileBytes(id), text, { ...ada, "content-type": "application/octet-stream" });
  assert.equal((await send("First")).status, 200);
  const previous = await database.files.content("default", id);
  assert.ok(previous?.blob);
  await database.files.put("other", "lin", { id: "retained", name: "Retained", kind: "upload", parentId: null, createdAt: 1, modifiedAt: 1 });
  await database.files.putContent("other", "retained", previous);
  assert.equal((await send("Second")).status, 200);
  const current = await database.files.content("default", id);
  assert.ok(current?.blob);
  assert.deepEqual(await held(), [previous.blob, current.blob].sort());
});

test("two simultaneous replacements publish one complete file and release the other bytes", async (context) => {
  const { call, person, held, database } = await on(context, "s3");
  const ada = await person("ada", "member");
  const made = await call("POST", routes.files, { kind: "upload", name: "Notes", parentId: null }, { ...ada, "content-type": "application/json" });
  const { id } = made.body as FileView;
  const send = (text: string) => call("PUT", routes.fileBytes(id), text, { ...ada, "content-type": "application/octet-stream" });
  const texts = ["first body".repeat(100), "second body".repeat(100)];
  const responses = await Promise.all(texts.map(send));
  assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
  const content = await database.files.content("default", id);
  assert.ok(content?.blob);
  assert.deepEqual(await held(), [content.blob]);
  const read = await call("GET", routes.fileContent(id), undefined, ada);
  assert.ok(texts.includes(read.body));
  assert.equal(content.sha256, createHash("sha256").update(read.body).digest("hex"));
});

test("an upload whose bytes are not all there is refused and leaves nothing (DRV-09)", async (context) => {
  const { server, person, call, held } = await on(context, "s3");
  const ada = await person("ada", "member");
  const notes = (await call("POST", routes.files, { kind: "upload", name: "Notes.txt", mediaType: "text/plain", parentId: null }, { ...ada, "content-type": "application/json" })).body as FileView;
  // The request says ten bytes and sends five: what arrived is not the file.
  const short = await server.app.inject({
    method: "PUT", url: routes.fileBytes(notes.id), payload: Buffer.from("short"),
    headers: { ...ada, host: "127.0.0.1:4999", "content-type": "application/octet-stream", "content-length": "10" },
  });
  assert.equal(short.statusCode, 400);
  assert.match(short.body, /5 bytes arrived where 10 were announced/);
  assert.deepEqual(await held(), []);
  assert.equal((await call("GET", routes.fileContent(notes.id), undefined, ada)).status, 204);
});

test("on PostgreSQL with an object store, a sheet's blocks are objects, and read back after a restart", async (context) => {
  const postgres = await startTestPostgres();
  const url = await postgres.database();
  const data = mkdtempSync(join(tmpdir(), "workspace-blocks-"));
  let running: Awaited<ReturnType<typeof compose>> | undefined;
  context.after(async () => {
    try { await running?.close(); } finally {
      try { await postgres.stop(); } finally { rmSync(data, { recursive: true, force: true }); }
    }
  });
  const variables = { ...s3(), WORKSPACE_DATA: data, WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url, WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" };
  const call = async (server: Awaited<ReturnType<typeof compose>>, method: "GET" | "POST", path: string, payload?: object) => {
    const response = await server.app.inject({ method, url: path, payload });
    return { status: response.statusCode, body: response.body ? JSON.parse(response.body) : undefined };
  };
  const blocks = async () => Object.keys(await (await fetch(`${standIn.url}/_stand-in/objects?bucket=workspace`)).json() as Record<string, number>)
    .filter((key) => key.startsWith(`${variables.WORKSPACE_S3_PREFIX}/univer/blocks/`));

  running = await compose(readConfig(variables));
  const made = await call(running, "POST", "/workspace-api/files", { kind: "sheet", name: "Budget", parentId: null });
  const id = made.body.id as string;
  assert.equal((await call(running, "POST", `/workspace-api/files/${id}/unit`, {})).status, 200);
  const written = await call(running, "POST", "/workspace-api/capabilities/office.sheet.write", { id, rows: [["Item", "Cost"], ["Paper", 12]] });
  assert.equal(written.status, 200, JSON.stringify(written.body));
  // The service keeps a snapshot every 50 revisions, with the cells in blocks.
  for (let round = 0; round < 55; round += 1) {
    assert.equal((await call(running, "POST", "/workspace-api/capabilities/office.sheet.write", { id, cell: "C1", rows: [[round]] })).status, 200);
  }
  assert.ok((await blocks()).length > 0, "the sheet's blocks are objects in the store");
  assert.deepEqual(await running.notes().then((notes) => notes.filter((note) => /blocks of sheets/.test(note))), []);
  await running.close();
  running = undefined;

  running = await compose(readConfig(variables));
  const read = await call(running, "POST", "/workspace-api/capabilities/office.sheet.read", { id, range: "A1:C2" });
  assert.equal(read.status, 200, JSON.stringify(read.body));
  assert.deepEqual(read.body.values, [["Item", "Cost", 54], ["Paper", 12, null]]);
});

test("a database whose sheet blocks are objects does not start without its object store", async (context) => {
  const postgres = await startTestPostgres();
  context.after(() => postgres.stop());
  const url = await postgres.database();
  const data = mkdtempSync(join(tmpdir(), "workspace-blocks-"));
  context.after(() => rmSync(data, { recursive: true, force: true }));
  const base = { WORKSPACE_DATA: data, WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: url, WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process", WORKSPACE_WORKER: "off" };
  // Made before the deployment had an object store: the blocks stay in PostgreSQL, and the server says so.
  await (await compose(readConfig(base))).close();
  const withStore = await compose(readConfig({ ...base, ...s3() }));
  assert.ok((await withStore.notes()).some((note) => /blocks of sheets stay in PostgreSQL/.test(note)));
  await withStore.close();

  const other = await postgres.database();
  const objects = { ...base, ...s3(), WORKSPACE_DATABASE_URL: other };
  await (await compose(readConfig(objects))).close();
  await assert.rejects(compose(readConfig({ ...base, WORKSPACE_DATABASE_URL: other })), /WORKSPACE_STORAGE=s3/);
});
