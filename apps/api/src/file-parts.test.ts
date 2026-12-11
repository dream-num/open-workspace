import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import { filePartAddedEvent, filePartOperations, type FilePart, type FilePartContent } from "@open-workspace/core/file-parts";
import type { FileView } from "@open-workspace/core/files";
import type { PersonalStorageSummary } from "@open-workspace/core/storage-quota";
import { teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { openBlobStores } from "@open-workspace/connector-storage";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { DOCUMENTS, type Documents } from "@open-workspace/server-core/documents";
import type { ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The parts of a file (OD1, decision 0093) through the composed server, over HTTP and as MCP tools, on SQLite and
 * PostgreSQL: a part is written once under its hash, read by whoever may read its file and written by whoever may
 * edit it, counted in the file's storage, copied with the file and gone with it, and reached by server modules
 * through the documents port. The rules themselves are in modules/drive/server/parts.test.ts.
 */

type Engine = "sqlite" | "postgres";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const PART_ADDED = filePartAddedEvent.type;

async function on(context: TestContext, engine: Engine, settings: Record<string, string> = {}) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  // A module that asks for the documents port, as Office and the image editor do.
  let documents!: Documents;
  const reader: ServerModule = {
    manifest: { id: "partsreader", version: "1.0.0", platform: 1, requires: [DOCUMENTS] },
    start(_host, services) { documents = services.get(DOCUMENTS); return {}; },
  };
  const server = await accountsServer(context, { ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}), ...settings }, [...installed, reader]);
  /** A request with bytes, answered with its headers and its body as bytes. */
  const send = async (method: "GET" | "HEAD" | "POST" | "PUT", url: string, who: Headers, headers: Headers = {}, payload?: Buffer) => {
    const response = await server.server.app.inject({ method, url, payload, headers: { host: "127.0.0.1:4999", ...who, ...headers } });
    const isJson = response.rawPayload.length > 0 && response.headers["content-type"]?.toString().split(";")[0] === "application/json";
    return { status: response.statusCode, headers: response.headers, raw: response.rawPayload, body: isJson ? response.json() : response.body };
  };
  /** The page's way of adding a part: the bytes as the body, their type and name in the query. */
  const add = (file: string, who: Headers, bytes: Buffer, type = "image/png", fileName?: string) =>
    send("POST", `${routes.fileParts(file)}?type=${encodeURIComponent(type)}${fileName ? `&fileName=${encodeURIComponent(fileName)}` : ""}`, who, { "content-type": "application/octet-stream" }, bytes);
  /** An MCP tool's answer, as its JSON, or its refusal. */
  const tool = async (name: string, input: object, who: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body };
    if (result.isError) return { refused: true, body: result.structuredContent ?? result.content?.[0]?.text };
    const text = result.content[0].text as string;
    try { return { refused: false, body: JSON.parse(text) }; } catch { return { refused: false, body: text }; }
  };
  const file = async (who: Headers, name: string, kind = "doc", parentId: string | null = null) => {
    const made = await server.call("POST", routes.files, { kind, name, parentId }, who);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    return made.body as FileView;
  };
  const share = async (id: string, user: string, role: "viewer" | "editor", who: Headers) =>
    assert.equal((await server.capability("drive.access.grant", { id, subject: { kind: "user", id: user }, role }, who)).status, 200);
  const published = async (type: string) => (await server.database.work.outbox.list({ workspace: "default", type, limit: 100 })).map((event) => event.data as Record<string, unknown>);
  /** The keys of Drive's area of the store of bytes, opened as the server opened it. */
  const stored = async () => {
    const keys: string[] = [];
    for await (const object of openBlobStores(server.config.storage, server.config.data).stores.area("blobs").list()) keys.push(object.key);
    return keys;
  };
  const bytesAt = async (key: string) => {
    const chunks: Buffer[] = [];
    for await (const chunk of await openBlobStores(server.config.storage, server.config.data).stores.area("blobs").read(key)) chunks.push(Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks);
  };
  const used = async (who: Headers) => {
    const summary = await server.capability("drive.storage.summary", {}, who);
    assert.equal(summary.status, 200, JSON.stringify(summary.body));
    return (summary.body as PersonalStorageSummary).byApp.drive;
  };
  return { ...server, send, add, tool, file, share, published, stored, bytesAt, used, documents: () => documents };
}

const refusedAsNoAccess = (status: number) => assert.ok([403, 404].includes(status), `expected 403 or 404, got ${status}`);

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`OD4-AT-01 on ${where}: an Office file keeps a chosen Drive image as its own part`, async (context) => {
    const { call, file, person, send, tool } = await on(context, engine);
    const ada = await person("ada", "member");
    const doc = await file(ada, "Report");
    const image = await call("POST", routes.files, { kind: "upload", name: "Chart.png", mediaType: "image/png", parentId: null }, ada);
    assert.equal(image.status, 201);
    const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jCioAAAAASUVORK5CYII=", "base64");
    assert.equal((await send("PUT", routes.fileBytes(image.body.id), ada, { "content-type": "application/octet-stream" }, bytes)).status, 200);
    const answer = await tool("drive.file.part.fromimage", { id: doc.id, source: image.body.id }, ada);
    assert.equal(answer.refused, false, JSON.stringify(answer.body));
    assert.equal(answer.body.name, sha256(bytes));
    await call("PATCH", routes.file(image.body.id), { trashedAt: Date.now() }, ada);
    assert.deepEqual((await send("GET", routes.filePart(doc.id, answer.body.name), ada)).raw, bytes);
  });

  test(`OD1-AT-01 and OD1-AT-04 on ${where}: a part is written once under its hash, read by whoever may read the file and written by whoever may edit it, over HTTP and MCP`, async (context) => {
    const { add, call, capability, file, person, published, send, share, stored, tool } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const lee = await person("lee", "member");
    const plan = await file(ada, "Plan");
    const picture = randomBytes(2000);
    const name = sha256(picture);

    // Added by the page: named by the SHA-256 of its bytes, with what it was sent with.
    const added = await add(plan.id, ada, picture, "image/png", "logo.png");
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const part = added.body as FilePart;
    assert.deepEqual({ ...part, createdAt: 0 }, { name, sha256: name, size: 2000, mediaType: "image/png", fileName: "logo.png", createdAt: 0 });
    assert.equal(added.headers.location, routes.filePart(plan.id, name));
    assert.equal(added.headers["cache-control"], "private, no-store");

    // Written once: the same bytes again, by the page and by a program, answer the part there is.
    const again = await add(plan.id, ada, picture, "image/jpeg", "renamed.jpg");
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.deepEqual(again.body, part);
    const overMcp = await tool(filePartOperations.put, { id: plan.id, data: picture.toString("base64"), mediaType: "image/png" }, ada);
    assert.equal(overMcp.refused, false, JSON.stringify(overMcp.body));
    assert.deepEqual(overMcp.body, part);
    assert.deepEqual((await capability(filePartOperations.put, { id: plan.id, data: picture.toString("base64"), mediaType: "image/png" }, ada)).body, part);
    assert.equal((await stored()).length, 1, "the bytes are kept once");
    // The event tells of the part once, by name and hash, without its bytes.
    assert.deepEqual(await published(PART_ADDED), [{ id: plan.id, kind: "doc", name, sha256: name, size: 2000, mediaType: "image/png" }]);
    // Adding a part is not a save: the file's content has no new revision.
    assert.equal(((await call("GET", routes.file(plan.id), undefined, ada)).body as FileView).savedAt, plan.savedAt);

    // Listed and read, over the page's routes, the capabilities and MCP alike.
    const listed = await send("GET", routes.fileParts(plan.id), ada);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body, [part]);
    assert.equal(listed.headers["cache-control"], "private, no-store");
    assert.deepEqual((await capability(filePartOperations.list, { id: plan.id }, ada)).body, [part]);
    assert.deepEqual((await tool(filePartOperations.list, { id: plan.id }, ada)).body, [part]);
    const read = await send("GET", routes.filePart(plan.id, name), ada);
    assert.equal(read.status, 200);
    assert.deepEqual(read.raw, picture);
    assert.equal(read.headers["content-type"], "image/png");
    assert.equal(read.headers.etag, `"${name}"`);
    assert.equal(read.headers["content-length"], "2000");
    assert.equal(read.headers["cache-control"], "private, no-store");
    assert.equal(read.headers["x-content-type-options"], "nosniff");
    assert.equal(read.headers["content-security-policy"], "default-src 'none'; sandbox");
    assert.equal(read.headers["content-disposition"], undefined);
    const ranged = await send("GET", routes.filePart(plan.id, name), ada, { range: "bytes=10-19" });
    assert.equal(ranged.status, 206);
    assert.equal(ranged.headers["content-range"], "bytes 10-19/2000");
    assert.deepEqual(ranged.raw, picture.subarray(10, 20));
    assert.equal((await send("GET", routes.filePart(plan.id, name), ada, { range: "bytes=5000-" })).status, 416);
    const head = await send("HEAD", routes.filePart(plan.id, name), ada);
    assert.equal(head.status, 200);
    assert.equal(head.headers["content-length"], "2000");
    assert.equal(head.headers.etag, `"${name}"`);
    assert.equal(head.raw.length, 0);
    const got = await capability(filePartOperations.get, { id: plan.id, name }, ada);
    assert.equal(got.status, 200, JSON.stringify(got.body));
    assert.deepEqual(got.body, { ...part, url: routes.filePart(plan.id, name), data: picture.toString("base64") });
    assert.deepEqual((await tool(filePartOperations.get, { id: plan.id, name }, ada)).body, got.body);
    // Two requests that bring the same new bytes at once name one part and keep its bytes once.
    const twin = randomBytes(700);
    const together = await Promise.all([add(plan.id, ada, twin), add(plan.id, ada, twin), tool(filePartOperations.put, { id: plan.id, data: twin.toString("base64"), mediaType: "image/png" }, ada)]);
    // Whichever came first added it; the others are answered the same part.
    assert.ok([together[0].status, together[1].status].every((status) => status === 200 || status === 201), JSON.stringify([together[0].body, together[1].body]));
    assert.ok([together[0].status, together[1].status].filter((status) => status === 201).length <= 1);
    assert.equal(together[2].refused, false, JSON.stringify(together[2].body));
    assert.deepEqual(together[0].body, together[1].body);
    assert.deepEqual(together[2].body, together[0].body);
    assert.equal(((await send("GET", routes.fileParts(plan.id), ada)).body as FilePart[]).filter((entry) => entry.name === sha256(twin)).length, 1);
    assert.equal((await stored()).length, 2);
    assert.equal((await published(PART_ADDED)).filter((event) => event.name === sha256(twin)).length, 1);
    // A picture is answered as what it is. What a page could load as its script or its stylesheet is answered as
    // bytes of no stated kind, though the listing still says what it was stored as.
    const script = Buffer.from("alert(1)");
    assert.equal(((await add(plan.id, ada, script, "text/javascript")).body as FilePart).mediaType, "text/javascript");
    const asBytes = await send("GET", routes.filePart(plan.id, sha256(script)), ada);
    assert.equal(asBytes.headers["content-type"], "application/octet-stream");
    assert.deepEqual(asBytes.raw, script);
    assert.equal((await send("HEAD", routes.filePart(plan.id, sha256(script)), ada)).headers["content-type"], "application/octet-stream");
    // A part that could be run where it is opened is saved instead.
    const drawing = Buffer.from("<svg xmlns=\"http://www.w3.org/2000/svg\"><script>alert(1)</script></svg>");
    assert.equal((await add(plan.id, ada, drawing, "image/svg+xml")).status, 201);
    assert.equal((await send("GET", routes.filePart(plan.id, sha256(drawing)), ada)).headers["content-disposition"], "attachment");

    // What is not a part is refused as such.
    assert.equal((await send("GET", routes.filePart(plan.id, "f".repeat(64)), ada)).status, 404);
    assert.equal((await send("GET", `${routes.fileParts(plan.id)}/${encodeURIComponent("a b")}`, ada)).status, 400);
    assert.equal((await capability(filePartOperations.get, { id: plan.id, name: "f".repeat(64) }, ada)).status, 404);
    assert.equal((await call("POST", routes.fileParts(plan.id), { data: "not bytes" }, { ...ada, "content-type": "application/json" })).status, 415);
    assert.equal((await capability(filePartOperations.put, { id: plan.id, data: "not base64!", mediaType: "image/png" }, ada)).status, 400);
    assert.equal((await add(plan.id, ada, Buffer.alloc(0))).status, 400);
    const folder = await file(ada, "Folder", "folder");
    assert.equal((await add(folder.id, ada, picture)).status, 400);

    // Someone the file is not shared with reaches nothing of it, on any way in.
    refusedAsNoAccess((await send("GET", routes.fileParts(plan.id), grace)).status);
    refusedAsNoAccess((await send("GET", routes.filePart(plan.id, name), grace)).status);
    refusedAsNoAccess((await send("HEAD", routes.filePart(plan.id, name), grace)).status);
    refusedAsNoAccess((await add(plan.id, grace, randomBytes(10))).status);
    refusedAsNoAccess((await capability(filePartOperations.list, { id: plan.id }, grace)).status);
    refusedAsNoAccess((await capability(filePartOperations.get, { id: plan.id, name }, grace)).status);
    refusedAsNoAccess((await capability(filePartOperations.put, { id: plan.id, data: "AAAA", mediaType: "image/png" }, grace)).status);
    for (const [operation, input] of [[filePartOperations.list, { id: plan.id }], [filePartOperations.get, { id: plan.id, name }], [filePartOperations.put, { id: plan.id, data: "AAAA", mediaType: "image/png" }]] as const) {
      assert.equal((await tool(operation, input, grace)).refused, true, operation);
    }
    // Nobody signed in reaches nothing, on each of the four routes.
    assert.equal((await send("GET", routes.fileParts(plan.id), {})).status, 401);
    assert.equal((await send("GET", routes.filePart(plan.id, name), {})).status, 401);
    assert.equal((await send("HEAD", routes.filePart(plan.id, name), {})).status, 401);
    assert.equal((await add(plan.id, {}, randomBytes(10))).status, 401);

    // A viewer reads the parts and adds none; an editor adds one, which the owner reads.
    await share(plan.id, "grace", "viewer", ada);
    assert.deepEqual((await send("GET", routes.filePart(plan.id, name), grace)).raw, picture);
    assert.equal(((await capability(filePartOperations.list, { id: plan.id }, grace)).body as FilePart[]).length, 4);
    assert.equal((await add(plan.id, grace, randomBytes(10))).status, 403);
    assert.equal((await tool(filePartOperations.put, { id: plan.id, data: "AAAA", mediaType: "image/png" }, grace)).refused, true);
    await share(plan.id, "lee", "editor", ada);
    const chart = randomBytes(300);
    const byEditor = await tool(filePartOperations.put, { id: plan.id, data: chart.toString("base64"), mediaType: "image/jpeg", fileName: "chart.jpg" }, lee);
    assert.equal(byEditor.refused, false, JSON.stringify(byEditor.body));
    assert.equal((byEditor.body as FilePart).name, sha256(chart));
    assert.deepEqual((await send("GET", routes.filePart(plan.id, sha256(chart)), ada)).raw, chart);
    assert.deepEqual((await published(PART_ADDED)).map((event) => event.name).sort(), [name, sha256(twin), sha256(script), sha256(drawing), sha256(chart)].sort());
    // Access taken away is taken away from the parts at once.
    assert.equal((await capability("drive.access.revoke", { id: plan.id, subject: { kind: "user", id: "grace" } }, ada)).status, 200);
    refusedAsNoAccess((await send("GET", routes.filePart(plan.id, name), grace)).status);
  });

  test(`OD1-AT-03 on ${where}: a part counts in its file's storage and is held to the quota, the largest part and the most parts of a file`, async (context) => {
    const { add, capability, file, person, published, stored, tool, used } = await on(context, engine, { WORKSPACE_FILES_MAX_PART_MEGABYTES: "1", WORKSPACE_FILES_MAX_PARTS_PER_FILE: "2" });
    const ada = await person("ada", "member");
    const hedy = await person("hedy", "admin");
    const plan = await file(ada, "Plan");

    // The limits are settings the deployment sets by its WORKSPACE_ variables, and an administrator sees them.
    const settings = (await capability("admin.setting.list", { scope: "organization" }, hedy)).body as { key: string; effective: { value?: number; source: string } }[];
    const setting = (key: string) => settings.find((entry) => entry.key === key)?.effective;
    assert.deepEqual(setting("files.maxPartMegabytes"), { key: "files.maxPartMegabytes", value: 1, source: "environment" });
    assert.deepEqual(setting("files.maxPartsPerFile"), { key: "files.maxPartsPerFile", value: 2, source: "environment" });

    // Larger than the largest part: refused over HTTP with 413 and over MCP, and nothing is kept.
    const large = randomBytes(1024 * 1024 + 1);
    const refused = await add(plan.id, ada, large);
    assert.equal(refused.status, 413, JSON.stringify(refused.body));
    assert.deepEqual(refused.body.detail, { reason: "too_large", limit: 1024 * 1024 });
    assert.equal((await tool(filePartOperations.put, { id: plan.id, data: large.toString("base64"), mediaType: "image/png" }, ada)).refused, true);
    assert.deepEqual(await stored(), []);

    // A part counts in full where its file counts: in its owner's storage.
    const before = await used(ada);
    const first = randomBytes(3000);
    assert.equal((await add(plan.id, ada, first)).status, 201);
    assert.equal(await used(ada), before + 3000);
    assert.equal((await add(plan.id, ada, first)).status, 200);
    assert.equal(await used(ada), before + 3000, "bytes the file has are counted once");

    // With the owner's storage nearly full, a part that does not fit is refused as any upload is, and leaves nothing.
    const limited = await capability("admin.storage.limits.set", { userLimit: { userId: "ada", limitBytes: before + 3000 + 500 } }, hedy);
    assert.equal(limited.status, 200, JSON.stringify(limited.body));
    const full = await add(plan.id, ada, randomBytes(2000));
    assert.equal(full.status, 403, JSON.stringify(full.body));
    assert.equal(full.body.detail?.reason, "STORAGE_QUOTA_EXCEEDED");
    assert.equal((await tool(filePartOperations.put, { id: plan.id, data: randomBytes(2000).toString("base64"), mediaType: "image/png" }, ada)).refused, true);
    assert.equal((await add(plan.id, ada, first)).status, 200, "the part the file has is still answered");
    assert.equal((await stored()).length, 1);
    assert.equal((await capability("admin.storage.limits.set", { userLimit: { userId: "ada", limitBytes: null } }, hedy)).status, 200);

    // A file takes as many parts as the setting says and no more; a file that is full still answers the parts it has.
    assert.equal((await add(plan.id, ada, randomBytes(100))).status, 201);
    const many = await add(plan.id, ada, randomBytes(100));
    assert.equal(many.status, 409, JSON.stringify(many.body));
    assert.deepEqual(many.body.detail, { reason: "too_many_parts", limit: 2 });
    assert.equal((await tool(filePartOperations.put, { id: plan.id, data: randomBytes(100).toString("base64"), mediaType: "image/png" }, ada)).refused, true);
    assert.equal((await add(plan.id, ada, first)).status, 200);
    assert.equal((await stored()).length, 2);
    assert.equal((await published(PART_ADDED)).length, 2);
    // Another file of the same person has room of its own.
    const other = await file(ada, "Other");
    assert.equal((await add(other.id, ada, first)).status, 201);
    assert.equal(await used(ada), before + 3000 + 100 + 3000, "the same bytes in two files count for each");
  });

  test(`OD1-AT-03 on ${where}: parts count where a file is moved to, where a draft is kept as a copy, and for a shared drive, whose readers read them only if they may take a copy`, async (context) => {
    const { add, call, capability, file, person, send, tool, used } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const hedy = await person("hedy", "admin");
    const limit = async (limits: object) => {
      const set = await capability("admin.storage.limits.set", limits, hedy);
      assert.equal(set.status, 200, JSON.stringify(set.body));
    };
    const overQuota = (answer: { status: number; body: any }) => {
      assert.equal(answer.status, 403, JSON.stringify(answer.body));
      assert.equal(answer.body.detail?.reason, "STORAGE_QUOTA_EXCEEDED");
    };
    const driveUsed = async (id: string) => {
      const report = await capability("drive.drive.storage.get", { id }, ada);
      assert.equal(report.status, 200, JSON.stringify(report.body));
      return (report.body as { usedBytes: number }).usedBytes;
    };

    // A document whose bytes are all in a part: nothing saved as content, 3,000 bytes beside it.
    const assets = (await capability(teamDriveOperations.create.id, { name: "Assets" }, ada)).body as TeamDrive;
    const poster = await file(ada, "Poster");
    const picture = randomBytes(3000);
    assert.equal((await add(poster.id, ada, picture)).status, 201);
    const personal = await used(ada);

    // Moved into a shared drive it does not fit, it is refused as the same bytes of content are; with room, it moves,
    // and its part then counts for the drive and no longer for its person.
    await limit({ driveLimit: { driveId: assets.id, limitBytes: 1000 } });
    overQuota(await capability("drive.file.update", { id: poster.id, folder: assets.id }, ada));
    assert.equal((await tool("drive.file.update", { id: poster.id, folder: assets.id }, ada)).refused, true);
    assert.equal(await driveUsed(assets.id), 0);
    await limit({ driveLimit: { driveId: assets.id, limitBytes: 5000 } });
    assert.equal((await capability("drive.file.update", { id: poster.id, folder: assets.id }, ada)).status, 200);
    assert.equal(await driveUsed(assets.id), 3000, "the drive's own report counts parts as its quota does");
    assert.equal(await used(ada), personal - 3000);
    // The drive is as full as its quota says: a second part that does not fit is refused there.
    overQuota(await add(poster.id, ada, randomBytes(2500)));
    // Moved back out into a person's storage that has no room for it, it is refused too.
    await limit({ userLimit: { userId: "ada", limitBytes: personal - 3000 + 500 } });
    overQuota(await capability("drive.file.update", { id: poster.id, folder: null }, ada));
    assert.equal(await driveUsed(assets.id), 3000);
    await limit({ userLimit: { userId: "ada", limitBytes: null } });
    assert.equal((await capability("drive.file.update", { id: poster.id, folder: null }, ada)).status, 200);
    assert.equal(await driveUsed(assets.id), 0);
    assert.equal(await used(ada), personal);

    // A draft kept as a copy takes the original's parts along, and asks the quota for them as a copy of the file does:
    // with no room for the part, neither way makes a copy.
    const plan = await file(ada, "Plan");
    assert.equal((await call("PUT", routes.fileContent(plan.id), { content: { id: plan.id, body: { dataStream: "Plan\r\n" } }, preview: "Plan" }, ada)).status, 200);
    const chart = randomBytes(3000);
    assert.equal((await add(plan.id, ada, chart, "image/png", "chart.png")).status, 201);
    assert.equal((await capability("drive.draft.keep", { id: plan.id, content: { id: plan.id, body: { dataStream: "Mine\r\n" } }, reason: "conflict" }, ada)).status, 200);
    const before = await used(ada);
    await limit({ userLimit: { userId: "ada", limitBytes: before + 500 } });
    overQuota(await capability("drive.file.copy", { id: plan.id }, ada));
    overQuota(await capability("drive.draft.copy", { id: plan.id }, ada));
    assert.equal((await tool("drive.draft.copy", { id: plan.id }, ada)).refused, true);
    assert.equal(await used(ada), before, "a refused copy leaves nothing");
    assert.equal(((await capability("drive.draft.list", { id: plan.id }, ada)).body as unknown[]).length, 1, "and the draft is still kept");
    await limit({ userLimit: { userId: "ada", limitBytes: null } });
    const kept = await capability("drive.draft.copy", { id: plan.id }, ada);
    assert.equal(kept.status, 200, JSON.stringify(kept.body));
    const mine = kept.body as FileView;
    assert.deepEqual(((await send("GET", routes.fileParts(mine.id), ada)).body as FilePart[]).map(({ name, size, mediaType, fileName }) => ({ name, size, mediaType, fileName })),
      [{ name: sha256(chart), size: 3000, mediaType: "image/png", fileName: "chart.png" }]);
    assert.deepEqual((await send("GET", routes.filePart(mine.id, sha256(chart)), ada)).raw, chart);
    assert.ok(await used(ada) >= before + 3000, "the copy's part counts for the copy");

    // In a shared drive a part counts for the drive, and a reader reads it only while readers may take a copy there,
    // as the file's content is held (`drive.file.read`).
    await limit({ driveLimit: { driveId: assets.id, limitBytes: null } });
    const logo = await file(ada, "Logo", "doc", assets.id);
    const mark = randomBytes(800);
    const beforeDrive = await used(ada);
    assert.equal((await add(logo.id, ada, mark)).status, 201);
    assert.equal(await driveUsed(assets.id), 800);
    assert.equal(await used(ada), beforeDrive, "what is in a shared drive counts for nobody's own storage");
    assert.equal((await capability(teamDriveOperations.addMember.id, { id: assets.id, userId: "grace", role: "viewer" }, ada)).status, 200);
    assert.deepEqual((await send("GET", routes.filePart(logo.id, sha256(mark)), grace)).raw, mark);
    assert.equal((await add(logo.id, grace, randomBytes(10))).status, 403);
    const settings = await capability("drive.access.settings.update", { id: logo.id, key: "take_out", value: "editor", expectedVersion: 0 }, ada);
    assert.equal(settings.status, 200, JSON.stringify(settings.body));
    assert.equal((await send("GET", routes.filePart(logo.id, sha256(mark)), grace)).status, 403);
    assert.equal((await send("GET", routes.fileParts(logo.id), grace)).status, 403);
    assert.equal((await tool(filePartOperations.get, { id: logo.id, name: sha256(mark) }, grace)).refused, true);
    assert.deepEqual((await send("GET", routes.filePart(logo.id, sha256(mark)), ada)).raw, mark);
  });

  test(`OD1-AT-02 on ${where}: a part is copied with its file and goes with it, and a file in Trash, a locked file and a protected place are respected`, async (context) => {
    const { add, bytesAt, call, capability, documents, file, person, send, stored, tool, used } = await on(context, engine);
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const hedy = await person("hedy", "admin");
    const plan = await file(ada, "Plan");
    assert.equal((await call("PUT", routes.fileContent(plan.id), { content: { id: plan.id, body: { dataStream: "Plan\r\n" } }, preview: "Plan" }, ada)).status, 200);
    const [picture, chart] = [randomBytes(1500), randomBytes(700)];
    assert.equal((await add(plan.id, ada, picture, "image/png", "logo.png")).status, 201);
    assert.equal((await add(plan.id, ada, chart, "image/jpeg")).status, 201);
    const original = (await send("GET", routes.fileParts(plan.id), ada)).body as FilePart[];
    const before = await used(ada);

    // A copy made by a program and a copy made on the page each own copies of the parts, with bytes of their own.
    const copied = await capability("drive.file.copy", { id: plan.id, name: "Plan, second" }, ada);
    assert.equal(copied.status, 200, JSON.stringify(copied.body));
    const second = copied.body as FileView;
    const third = (await call("POST", routes.fileCopy(plan.id), { name: "Plan, third" }, ada)).body as FileView;
    for (const copy of [second, third]) {
      const parts = (await send("GET", routes.fileParts(copy.id), ada)).body as FilePart[];
      assert.deepEqual(parts.map(({ name, sha256: hash, size, mediaType, fileName }) => ({ name, hash, size, mediaType, fileName })),
        original.map(({ name, sha256: hash, size, mediaType, fileName }) => ({ name, hash, size, mediaType, fileName })));
      assert.deepEqual((await send("GET", routes.filePart(copy.id, sha256(picture)), ada)).raw, picture);
    }
    assert.equal((await stored()).length, 6);
    assert.ok(await used(ada) >= before + 2 * 2200, "a copy's parts count for the copy");
    // What is added to a copy is the copy's alone.
    const extra = randomBytes(50);
    assert.equal((await add(second.id, ada, extra)).status, 201);
    assert.equal((await send("GET", routes.filePart(plan.id, sha256(extra)), ada)).status, 404);
    assert.equal(((await send("GET", routes.fileParts(third.id), ada)).body as FilePart[]).length, 2);

    // Server modules reach the same parts through the documents port, under the same access.
    const [asAda, asGrace] = [{ workspace: "default", user: "ada" }, { workspace: "default", user: "grace" }];
    const port = documents();
    assert.deepEqual(await port.parts!(asAda, plan.id), original);
    const found = await port.part!(asAda, plan.id, sha256(picture));
    assert.ok(found);
    assert.deepEqual(await bytesAt(found.key), picture);
    assert.deepEqual(await port.parts!(asGrace, plan.id), []);
    assert.equal(await port.part!(asGrace, plan.id, sha256(picture)), undefined);
    await assert.rejects(port.putPart!(asGrace, plan.id, { bytes: randomBytes(5), mediaType: "image/png" }));
    // A module may name a part by an id of its own; the name is written once all the same.
    const source = randomBytes(900);
    const named = await port.putPart!(asAda, third.id, { bytes: source, mediaType: "image/png", name: "source" });
    assert.deepEqual({ ...named, createdAt: 0 }, { name: "source", sha256: sha256(source), size: 900, mediaType: "image/png", createdAt: 0 });
    assert.deepEqual(await port.putPart!(asAda, third.id, { bytes: source, mediaType: "image/png", name: "source" }), named);
    await assert.rejects(port.putPart!(asAda, third.id, { bytes: randomBytes(900), mediaType: "image/png", name: "source" }), /written once/);
    assert.deepEqual((await send("GET", routes.filePart(third.id, "source"), ada)).raw, source);
    // A name of the shape of a hash is the hash of its bytes, whoever gives it: the page could otherwise never add those bytes.
    await assert.rejects(port.putPart!(asAda, third.id, { bytes: source, mediaType: "image/png", name: "f".repeat(64) }), /SHA-256 of its bytes/);
    assert.equal((await port.putPart!(asAda, third.id, { bytes: source, mediaType: "image/png", name: sha256(source) })).name, sha256(source));

    // A locked file takes no part and still shows the parts it has.
    assert.equal((await capability("drive.file.lock", { id: third.id, reason: "Final" }, ada)).status, 200);
    const locked = await add(third.id, ada, randomBytes(20));
    assert.equal(locked.status, 409, JSON.stringify(locked.body));
    assert.equal(locked.body.detail?.reason, "file_locked");
    assert.equal((await tool(filePartOperations.put, { id: third.id, data: "AAAA", mediaType: "image/png" }, ada)).refused, true);
    assert.equal(((await send("GET", routes.fileParts(third.id), ada)).body as FilePart[]).length, 4);

    // In Trash a file takes no part and shows none, on any way in; restored, it has them all.
    assert.equal((await capability("drive.file.trash", { id: plan.id }, ada)).status, 200);
    for (const answer of [await send("GET", routes.fileParts(plan.id), ada), await send("GET", routes.filePart(plan.id, sha256(picture)), ada), await add(plan.id, ada, randomBytes(20)), await add(plan.id, ada, picture)]) {
      assert.equal(answer.status, 409, JSON.stringify(answer.body));
      assert.equal(answer.body.detail?.reason, "trashed");
    }
    assert.equal((await tool(filePartOperations.list, { id: plan.id }, ada)).refused, true);
    assert.equal((await tool(filePartOperations.get, { id: plan.id, name: sha256(picture) }, ada)).refused, true);
    assert.deepEqual(await port.parts!(asAda, plan.id), []);
    assert.equal(await port.part!(asAda, plan.id, sha256(picture)), undefined);
    assert.equal((await stored()).length, 9, "Trash keeps the bytes");
    assert.equal((await capability("drive.file.restore", { id: plan.id }, ada)).status, 200);
    assert.deepEqual((await send("GET", routes.fileParts(plan.id), ada)).body, original);

    // Deleted for good, the file takes its parts and their bytes along; its copies keep theirs.
    assert.equal((await capability("drive.file.trash", { id: plan.id }, ada)).status, 200);
    assert.equal((await call("DELETE", routes.file(plan.id), undefined, ada)).status, 200);
    refusedAsNoAccess((await send("GET", routes.fileParts(plan.id), ada)).status);
    refusedAsNoAccess((await send("GET", routes.filePart(plan.id, sha256(picture)), ada)).status);
    assert.equal((await stored()).length, 7);
    assert.ok(!(await stored()).includes(found.key));
    assert.deepEqual((await send("GET", routes.filePart(second.id, sha256(chart)), ada)).raw, chart);

    // A protected place's parts are its content: refused where its content is, to people and to programs.
    const finance = (await capability(teamDriveOperations.create.id, { name: "Finance" }, ada)).body as TeamDrive;
    const budget = await file(ada, "Budget", "sheet", finance.id);
    const figure = randomBytes(400);
    assert.equal((await add(budget.id, ada, figure)).status, 201);
    assert.deepEqual((await send("GET", routes.filePart(budget.id, sha256(figure)), ada)).raw, figure);
    assert.equal((await capability("authorization.protection.set", { resource: { type: "drive.file", id: finance.id } }, hedy)).status, 200);
    assert.equal((await send("GET", routes.fileParts(budget.id), ada)).status, 403);
    assert.equal((await send("GET", routes.filePart(budget.id, sha256(figure)), ada)).status, 403);
    assert.equal((await add(budget.id, ada, randomBytes(20))).status, 403);
    assert.equal((await tool(filePartOperations.get, { id: budget.id, name: sha256(figure) }, ada)).refused, true);
    assert.equal((await tool(filePartOperations.put, { id: budget.id, data: "AAAA", mediaType: "image/png" }, ada)).refused, true);
    await assert.rejects(port.part!(asAda, budget.id, sha256(figure)));
    void grace;
  });

  test(`OD1-AT-05 on ${where}: what an app reads of a part is recorded as a copy that left, and an app without the grant reads none`, async (context) => {
    const { add, app, capability, file, person, send, tool } = await on(context, engine);
    const ada = await person("ada", "member");
    const hedy = await person("hedy", "admin");
    const plan = await file(ada, "Plan");
    const picture = randomBytes(1200);
    assert.equal((await add(plan.id, ada, picture)).status, 201);
    const start = Date.now() - 1;
    const downloads = async () => ((await capability("admin.audit.list", { kind: "drive.file.download", resource: plan.id, from: start }, hedy)).body as unknown[]).length;
    // The page draws a part inside the file it has open: no copy taken.
    assert.deepEqual((await send("GET", routes.filePart(plan.id, sha256(picture)), ada)).raw, picture);
    assert.equal(await downloads(), 0);

    // An app signed in for Ada reads the part over the route and as a tool: each is a copy that left, recorded.
    const reader = await app("Reader", ada, "read");
    const overRoute = await send("GET", routes.filePart(plan.id, sha256(picture)), reader.headers);
    assert.equal(overRoute.status, 200, JSON.stringify(overRoute.body));
    assert.deepEqual(overRoute.raw, picture);
    assert.equal(await downloads(), 1);
    const overTool = await tool(filePartOperations.get, { id: plan.id, name: sha256(picture) }, reader.headers);
    assert.equal(overTool.refused, false, JSON.stringify(overTool.body));
    assert.equal((overTool.body as FilePartContent).data, picture.toString("base64"));
    assert.equal(await downloads(), 2);
    // Asking what the part is takes no copy.
    assert.equal((await send("HEAD", routes.filePart(plan.id, sha256(picture)), reader.headers)).status, 200);
    assert.equal((await tool(filePartOperations.list, { id: plan.id }, reader.headers)).refused, false);
    assert.equal(await downloads(), 2);
    // An app that may only read adds no part, by the route or by the tool.
    assert.equal((await add(plan.id, reader.headers, randomBytes(30))).status, 403);
    assert.equal((await tool(filePartOperations.put, { id: plan.id, data: "AAAA", mediaType: "image/png" }, reader.headers)).refused, true);
  });
}
