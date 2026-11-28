import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import { openBlobStores } from "@open-workspace/connector-storage";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { sweepBlobs } from "@open-workspace/drive-server/blobs";
import { sweepUploads } from "@open-workspace/drive-server/uploads";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Resumable uploads (K4; ENT-003) through the composed server, on SQLite and PostgreSQL, with the data directory and
 * an S3-compatible store, the stand-in of tests/support started as a process of its own: an upload broken off at half
 * by a dropped connection goes on from there, a part sent twice is kept once, a wrong checksum is refused, and only
 * the caller who started an upload reaches it, over HTTP and as MCP tools. The rules themselves are in
 * modules/drive/server/uploads.test.ts.
 */

const UPLOADS = "/workspace-api/uploads";
const PART = 8 * 1024 * 1024;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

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

type Engine = "sqlite" | "postgres";
type Store = "local" | "s3";

async function on(context: TestContext, engine: Engine, store: Store, settings: Record<string, string> = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const variables: Record<string, string> = {
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    ...(store === "s3" ? {
      WORKSPACE_STORAGE: "s3", WORKSPACE_S3_FORCE_PATH_STYLE: "true", WORKSPACE_S3_ENDPOINT: standIn.url, WORKSPACE_S3_BUCKET: "workspace",
      WORKSPACE_S3_PREFIX: `k4-${Date.now()}-${randomBytes(3).toString("hex")}`, WORKSPACE_S3_ACCESS_KEY_ID: "stand-in-key", WORKSPACE_S3_SECRET_ACCESS_KEY: "stand-in-secret",
    } : {}),
  };
  const server = await accountsServer(context, { ...variables, ...settings });
  const json = (who: Headers) => ({ ...who, "content-type": "application/json" });
  /** A request with bytes, answered with its headers and its body as bytes. */
  const send = async (method: "PUT" | "PATCH" | "HEAD" | "GET" | "DELETE", url: string, who: Headers, headers: Headers = {}, payload?: Buffer) => {
    const response = await server.server.app.inject({ method, url, payload, headers: { host: "127.0.0.1:4999", ...who, ...headers } });
    const isJson = response.rawPayload.length > 0 && response.headers["content-type"]?.toString().split(";")[0] === "application/json";
    return { status: response.statusCode, headers: response.headers, raw: response.rawPayload, body: isJson ? response.json() : response.body };
  };
  const part = (url: string, who: Headers, offset: number, bytes: Buffer) =>
    send("PATCH", url, who, { "content-type": "application/offset+octet-stream", "upload-offset": String(offset) }, bytes);
  const start = async (who: Headers, input: object) => server.call("POST", UPLOADS, input, json(who));
  /** The store's own area of Drive's bytes, opened as the server opened it. */
  const area = () => openBlobStores(server.config.storage, server.config.data).stores.area("blobs");
  return { ...server, json, send, part, start, area };
}

/** Sends `bytes` as one part on a connection of its own, and drops the connection once `cut` bytes went out. */
async function dropped(app: { server: { address(): AddressInfo | string | null } }, url: string, who: Headers, bytes: Buffer, cut: number) {
  const { port } = app.server.address() as AddressInfo;
  await new Promise<void>((resolve) => {
    const request = httpRequest({
      host: "127.0.0.1", port, method: "PATCH", path: url,
      headers: { ...who, host: "127.0.0.1:4999", "content-type": "application/offset+octet-stream", "upload-offset": "0", "content-length": String(bytes.length) },
    });
    request.on("error", () => resolve());
    request.on("response", () => resolve());
    request.write(bytes.subarray(0, cut), async () => {
      // Long enough for the server to have read what went out.
      await wait(1000);
      request.destroy();
      resolve();
    });
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  for (const store of ["local", "s3"] as const) {
    const where = `${engine === "sqlite" ? "SQLite" : "PostgreSQL"} and ${store === "local" ? "the data directory" : "an object store"}`;

    test(`K4 on ${where}: an upload broken off at half goes on from there, and a part sent twice is kept once`, async (context) => {
      const server = await on(context, engine, store);
      const { call, part, send, start, person } = server;
      const ada = await person("ada", "member");
      const grace = await person("grace", "member");
      const bytes = randomBytes(2 * PART + 123_457);
      bytes.write("{!", 0); // Binary content can begin with punctuation used by JSON.

      const started = await start(ada, { name: "Survey.mp4", mediaType: "video/mp4", size: bytes.length, sha256: sha256(bytes) });
      assert.equal(started.status, 201, JSON.stringify(started.body));
      const session = started.body as { id: string; url: string; partSize: number; offset: number; fileId: string };
      assert.equal(started.headers.location, session.url);
      assert.equal(session.url, `${UPLOADS}/${session.id}`);
      assert.equal(session.partSize, store === "local" ? 1 : PART);
      assert.equal(started.headers["upload-offset"], "0");
      assert.equal(started.headers["upload-length"], String(bytes.length));
      assert.ok(Date.parse(String(started.headers["upload-expires"])) > Date.now() + 6 * 24 * 60 * 60 * 1000);

      // The whole file as one part; the connection drops past the half.
      await server.server.app.listen({ port: 0, host: "127.0.0.1" });
      const half = Math.floor(bytes.length / 2) + 4096;
      await dropped(server.server.app, session.url, ada, bytes, half);
      let offset = 0;
      for (let tries = 0; tries < 50 && offset === 0; tries++) {
        const head = await send("HEAD", session.url, ada);
        assert.equal(head.status, 200);
        offset = Number(head.headers["upload-offset"]);
        if (!offset) await wait(200);
      }
      assert.ok(offset > 0 && offset <= half, `kept ${offset} of the ${half} bytes sent`);
      if (store === "s3") assert.equal(offset % PART, 0);

      // The first bytes again are refused with the offset kept: nothing is written twice.
      const twice = await part(session.url, ada, 0, bytes.subarray(0, store === "local" ? 1000 : PART));
      assert.equal(twice.status, 409, JSON.stringify(twice.body));
      assert.equal(twice.headers["upload-offset"], String(offset));
      // Nobody else reaches the upload, by any way in.
      assert.equal((await send("HEAD", session.url, grace)).status, 404);
      assert.equal((await part(session.url, grace, offset, bytes.subarray(offset))).status, 404);
      assert.equal((await send("GET", session.url, grace)).status, 404);
      assert.equal((await send("DELETE", session.url, grace)).status, 404);
      assert.equal((await call("POST", "/workspace-api/capabilities/drive.upload.get", { upload: session.id }, grace)).status, 404);

      // The rest, from there.
      const rest = await part(session.url, ada, offset, bytes.subarray(offset));
      assert.equal(rest.status, 200, JSON.stringify(rest.body));
      const file = rest.body as FileView;
      assert.equal(rest.headers["upload-offset"], String(bytes.length));
      assert.deepEqual([file.id, file.name, file.size, file.kind], [session.fileId, "Survey.mp4", bytes.length, "upload"]);
      // The last part again, as a client that lost the answer sends it: the same file, made once.
      const again = await part(session.url, ada, offset, bytes.subarray(offset));
      assert.equal(again.status, 200);
      assert.equal((again.body as FileView).id, file.id);
      const mine = (await call("GET", routes.files, undefined, ada)).body as FileView[];
      assert.deepEqual(mine.map((entry) => entry.name), ["Survey.mp4"]);
      const content = await send("GET", routes.fileContent(file.id), ada);
      assert.equal(content.status, 200);
      assert.equal(sha256(content.raw), sha256(bytes));
      const status = await call("POST", "/workspace-api/capabilities/drive.upload.get", { upload: session.id }, ada);
      assert.deepEqual([status.body.finished, status.body.offset], [true, bytes.length]);
    });

    test(`K4 on ${where}: programs start, follow and give up uploads as tools, and a wrong checksum is refused`, async (context) => {
      const server = await on(context, engine, store);
      const { app, capability, mcp, part, person, send, start, area } = server;
      const hedy = await person("hedy", "owner");
      const ada = await person("ada", "member");
      const grace = await person("grace", "member");
      const program = await app("Uploader", ada);
      const other = await app("Uploader", grace);
      const tool = async (name: string, input: object, who = program) => {
        const { body } = await mcp("tools/call", { name, arguments: input }, who.headers);
        assert.ok(body.result, JSON.stringify(body));
        return { refused: Boolean(body.result.isError), body: body.result.isError ? body.result.structuredContent : JSON.parse(body.result.content[0].text) };
      };

      // A program starts as a tool and sends the parts over HTTP with its token.
      const text = Buffer.from("Measurements of the north field, taken on Monday and again on Friday.");
      const started = await tool("drive_upload_start", { name: "Field.txt", mediaType: "text/plain", size: text.length, sha256: sha256(text) });
      assert.equal(started.refused, false, JSON.stringify(started.body));
      const session = started.body as { id: string; url: string; offset: number; finished: boolean };
      assert.deepEqual([session.offset, session.finished], [0, false]);
      if (store === "local") {
        assert.equal((await part(session.url, program.headers, 0, text.subarray(0, 20))).status, 204);
        assert.equal((await tool("drive_upload_get", { upload: session.id })).body.offset, 20);
      }
      const offset = store === "local" ? 20 : 0;
      const done = await part(session.url, program.headers, offset, text.subarray(offset));
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(JSON.parse((await capability("drive.file.read", { id: (done.body as FileView).id }, ada)).body), text.toString());
      // Someone else's program finds nothing.
      assert.equal((await tool("drive_upload_get", { upload: session.id }, other)).body.code, "not_found");
      assert.equal((await tool("drive_upload_cancel", { upload: session.id }, other)).body.code, "not_found");

      // A wrong checksum is refused when the last byte arrives, and nothing of it is kept.
      const wrong = await tool("drive_upload_start", { name: "Wrong.txt", size: text.length, sha256: sha256(Buffer.from("something else")) });
      const refused = await part(wrong.body.url, program.headers, 0, text);
      assert.equal(refused.status, 400);
      assert.equal(refused.body.code, "invalid_input");
      assert.equal((await tool("drive_upload_get", { upload: wrong.body.id })).body.code, "not_found");
      assert.deepEqual((await server.call("GET", routes.files, undefined, ada)).body.map((file: FileView) => file.name), ["Field.txt"]);

      // Given up: what was sent goes, and no file is made.
      const left = await tool("drive_upload_start", { name: "Left.txt", size: text.length, sha256: sha256(text) });
      if (store === "local") assert.equal((await part(left.body.url, program.headers, 0, text.subarray(0, 10))).status, 204);
      assert.deepEqual((await tool("drive_upload_cancel", { upload: left.body.id })).body, { id: left.body.id, cancelled: true });
      assert.equal((await send("HEAD", left.body.url, ada)).status, 404);

      // A part that names no offset, has no length or comes as another type is refused.
      const small = await start(ada, { name: "Small.txt", size: 4, sha256: sha256(Buffer.from("abcd")) });
      assert.equal((await send("PATCH", small.body.url, ada, { "content-type": "application/offset+octet-stream" }, Buffer.from("abcd"))).status, 400);
      assert.equal((await send("PATCH", small.body.url, ada, { "content-type": "text/plain", "upload-offset": "0" }, Buffer.from("abcd"))).status, 415);
      assert.equal((await part(small.body.url, ada, 0, Buffer.from("abcde"))).status, 400);

      // The sweep gives up what expired, and leaves the bytes of every file.
      const abandoned = await start(ada, { name: "Abandoned.bin", size: PART + 10, sha256: sha256(Buffer.alloc(PART + 10)) });
      assert.equal((await part(abandoned.body.url, ada, 0, Buffer.alloc(PART))).status, 204);
      const later = Date.now() + 8 * 24 * 60 * 60 * 1000;
      const blobs = area();
      assert.ok(await sweepUploads({ repository: server.database.files, blobs, now: later }) >= 2);
      assert.equal((await send("HEAD", abandoned.body.url, ada)).status, 404);
      await sweepBlobs({ repository: server.database.files, blobs, now: later + 24 * 60 * 60 * 1000, pendingBefore: later });
      assert.equal(JSON.parse((await capability("drive.file.read", { id: (done.body as FileView).id }, ada)).body), text.toString());
      // The largest upload is asked at the start, and again before the bytes become the file's.
      const pending = await start(ada, { name: "Large.bin", size: 2 * 1024 * 1024, sha256: sha256(Buffer.alloc(2 * 1024 * 1024, 7)) });
      assert.equal(pending.status, 201);
      assert.equal((await capability("admin.setting.change", { key: "files.maxUploadMegabytes", value: 1, expectedVersion: 0 }, hedy)).status, 200);
      const tooLarge = await start(ada, { name: "Large.bin", size: 2 * 1024 * 1024, sha256: sha256(Buffer.alloc(2 * 1024 * 1024, 7)) });
      assert.equal(tooLarge.status, 413);
      assert.equal((await tool("drive_upload_start", { name: "Large.bin", size: 2 * 1024 * 1024, sha256: sha256(Buffer.alloc(2 * 1024 * 1024, 7)) })).body.code, "invalid_input");
      const late = await part(pending.body.url, ada, 0, Buffer.alloc(2 * 1024 * 1024, 7));
      assert.equal(late.status, 413, JSON.stringify(late.body));
      assert.equal((await send("HEAD", pending.body.url, ada)).status, 404);

    });
  }
}

test("K4: an upload's address asks who is calling, and is gone once given up", async (context) => {
  const { person, start, send } = await on(context, "sqlite", "local");
  const ada = await person("ada", "member");
  const made = await start(ada, { name: "Notes.txt", size: 3, sha256: sha256(Buffer.from("abc")) });
  assert.match(made.body.id, /^[A-Za-z0-9_-]{43}$/);
  assert.equal((await send("HEAD", made.body.url, {})).status, 401);
  assert.equal((await send("HEAD", `${UPLOADS}/${"A".repeat(43)}`, ada)).status, 404);
  assert.equal((await send("DELETE", made.body.url, ada)).status, 204);
  assert.equal((await send("HEAD", made.body.url, ada)).status, 404);
});

for (const engine of ["sqlite", "postgres"] as const) test(`FR3 on ${engine}: only a direct personal upload can supply its source event`, async context => {
  const { app, call, capability, mcp, part, person, send, start } = await on(context, engine, "local", { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
  const ada = await person("ada", "owner");
  const uploader = await app("Uploader", ada);
  const data = Buffer.from("quarterly data");
  const input = { name: "Report.bin", size: data.length, sha256: sha256(data) };
  const marked = async (id: string) => {
    const answer = await capability("admin.event.list", { type: "files.file.saved", limit: 100 }, ada);
    assert.equal(answer.status, 200);
    return (answer.body as { subject: string; data: { personalUpload?: true } }[]).filter(event => event.subject === id).map(event => event.data.personalUpload);
  };
  async function create(starter: Headers, first: Headers, rest: Headers, kind = "upload") {
    const initiated = await start(starter, { ...input, kind });
    assert.equal(initiated.status, 201, JSON.stringify(initiated.body));
    const { url, fileId } = initiated.body;
    assert.deepEqual(await marked(fileId), []);
    assert.equal((await part(url, first, 0, data.subarray(0, 3))).status, 204);
    assert.deepEqual(await marked(fileId), []);
    assert.equal((await part(url, rest, 3, data.subarray(3))).status, 200);
    assert.equal((await part(url, rest, 3, data.subarray(3))).status, 200);
    return marked(fileId);
  }
  assert.deepEqual(await create(ada, ada, ada), [true]);
  assert.deepEqual(await create(ada, uploader.headers, ada), [undefined]);
  assert.deepEqual(await create(ada, ada, uploader.headers), [undefined]);
  assert.deepEqual(await create(ada, ada, ada, "doc"), [undefined]);
  const delegated = await mcp("tools/call", { name: "drive_upload_start", arguments: input }, uploader.headers);
  assert.ok(delegated.body.result && !delegated.body.result.isError, JSON.stringify(delegated.body));
  const byApp = JSON.parse(delegated.body.result.content[0].text);
  assert.equal((await part(byApp.url, ada, 0, data)).status, 200);
  assert.deepEqual(await marked(byApp.fileId), [undefined], "finishing a session started by a program cannot establish personal origin");

  for (const [who, expected] of [[ada, true], [uploader.headers, undefined]] as const) {
    const made = await call("POST", routes.files, { kind: "upload", name: "Report.bin", parentId: null }, ada);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const id = made.body.id as string;
    assert.deepEqual(await marked(id), []);
    const headers = { "content-type": "application/octet-stream" };
    assert.equal((await send("PUT", routes.fileBytes(id), who, headers, data)).status, 200);
    assert.deepEqual(await marked(id), [expected]);
    assert.equal((await send("PUT", routes.fileBytes(id), ada, headers, data)).status, 200);
    assert.deepEqual((await marked(id)).filter(Boolean), expected ? [true] : [], "replacing bytes does not become a second first upload");
  }

  const sheet = await capability("office.document.create", { kind: "sheet", name: "Report" }, ada);
  assert.equal(sheet.status, 200, JSON.stringify(sheet.body));
  const exported = await capability("office.document.export", { id: sheet.body.id, format: "csv" }, ada);
  assert.equal(exported.status, 200, JSON.stringify(exported.body));
  const deadline = Date.now() + 30_000;
  let task = exported.body;
  while (!["done", "failed", "cancelled"].includes(task.state)) {
    assert.ok(Date.now() < deadline, `The export stayed ${task.state}.`);
    await wait(40);
    task = (await capability("workspace.task.get", { id: exported.body.id }, ada)).body;
  }
  assert.equal(task.state, "done", JSON.stringify(task.error));
  const artifact = task.output.id as string;
  const metadata = await call("GET", routes.file(artifact), undefined, ada);
  assert.equal(metadata.status, 200);
  assert.equal(metadata.body.savedAt, undefined);
  assert.equal((await send("PUT", routes.fileBytes(artifact), ada, { "content-type": "application/octet-stream" }, data)).status, 200);
  assert.deepEqual(await marked(artifact), [undefined], "replacing the bytes of a native export cannot make it a personal upload");
});
