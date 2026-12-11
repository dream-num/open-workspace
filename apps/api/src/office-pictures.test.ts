import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { after, test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { UniverInstanceType, type IDocumentData } from "@univerjs/core";
import { UniverType } from "@univerjs/protocol";
import { LocalFileBlobStore } from "@univerjs-pro/collaboration-file-blob-local";
import { FileSource, UniverFileService } from "@univerjs-pro/collaboration-file-service";
import { importBuffer, importBufferToSnapshot } from "@univerjs-pro/exchange-node";
import { routes } from "@open-workspace/core/api";
import { filePartOperations, type FilePart } from "@open-workspace/core/file-parts";
import type { FileView } from "@open-workspace/core/files";
import type { PersonalStorageSummary } from "@open-workspace/core/storage-quota";
import type { DocumentWorktree } from "@open-workspace/core/office-review";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { PARTS_IN_USE, type PartsInUseReaders } from "@open-workspace/server-core/documents";
import type { ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Office's pictures as parts of their document's Drive file (OD2, step 3; decision 0093), through the composed server
 * on SQLite and PostgreSQL: the editors' uploads through the Univer SDK's file service, a tool's picture, reading
 * them under the file's access, a copy that owns its own, export, import, the move of pictures the SDK kept before,
 * and which parts a document's content and open drafts use. The adapter itself is in
 * modules/office/server/embedded-parts.test.ts.
 */

type Engine = "sqlite" | "postgres";
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
// Two pictures of 8 by 8 pixels, red and blue.
const RED = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4IyeHFTEMLQkAid1GAXiz9RcAAAAASUVORK5CYII=", "base64");
const BLUE = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGOQk7uDFTEMLQkAKt1GAadPUTUAAAAASUVORK5CYII=", "base64");
// A Word file with the red picture in it.
const WORD = readFileSync(new URL("./fixtures/office-picture.docx", import.meta.url));

/** The members of a ZIP whose names start with `prefix`, read from its central directory. */
function zipMembers(zip: Buffer, prefix: string): Buffer[] {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, "ZIP central directory is missing");
  const found: Buffer[] = [];
  let offset = zip.readUInt32LE(end + 16);
  while (zip.readUInt32LE(offset) === 0x02014b50) {
    const length = zip.readUInt16LE(offset + 28);
    const compressed = zip.readUInt32LE(offset + 20);
    if (zip.toString("utf8", offset + 46, offset + 46 + length).startsWith(prefix)) {
      const local = zip.readUInt32LE(offset + 42);
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const body = zip.subarray(start, start + compressed);
      found.push(zip.readUInt16LE(offset + 10) === 8 ? inflateRawSync(body) : Buffer.from(body));
    }
    offset += 46 + length + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
  }
  return found;
}

interface Stores { data: string; url?: string }

// Every scenario closes its servers as it ends, and what they kept goes once all have: a server whose database or
// directory went first waits for it.
let postgres: Promise<TestPostgres> | undefined;
const directories: string[] = [];
after(async () => {
  await (await postgres)?.stop();
  for (const directory of directories) removeTestDirectory(directory);
});

/** A database and a data directory, kept for the servers a scenario starts one after another. */
async function stores(engine: Engine): Promise<Stores> {
  const data = await mkdtemp(join(tmpdir(), "office-pictures-"));
  directories.push(data);
  if (engine === "sqlite") return { data };
  return { data, url: await (await (postgres ??= startTestPostgres())).database() };
}

async function on(context: TestContext, engine: Engine, where: Stores, settings: Record<string, string> = {}) {
  // A module that asks Drive which parts a document uses, as Drive's "free a file's space" will (OD2, step 4).
  let readers!: PartsInUseReaders;
  const asker: ServerModule = {
    manifest: { id: "partsinuse", version: "1.0.0", platform: 1, requires: [PARTS_IN_USE] },
    start(_host, services) { readers = services.get(PARTS_IN_USE); return {}; },
  };
  const server = await accountsServer(context, {
    WORKSPACE_DATA: where.data, WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(engine === "postgres" ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: where.url! } : {}), ...settings,
  }, [...installed, asker]);
  const address = await server.server.app.listen({ host: "127.0.0.1", port: 0 });
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const tool = async (name: string, input: object, who: Headers) => {
    const answer = (await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who)).body;
    const result = answer.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, JSON.stringify(answer));
    const text = result.content[0].text;
    return { refused: Boolean(result.isError), output: (() => { try { return JSON.parse(text); } catch { return text; } })() };
  };
  /** The editors' upload of a picture into a document, as the SDK's picture service sends it. */
  const upload = async (unit: string, bytes: Buffer, who: Headers, type = "image/png") => {
    const form = new FormData();
    form.set("file", new Blob([bytes], { type }), "photo.png");
    const response = await fetch(`${address}/universer-api/stream/file/upload?size=${bytes.length}&source=${FileSource.UnitEmbedded}&assign=${encodeURIComponent(unit)}`, {
      method: "POST", headers: { ...who, connection: "close" }, body: form,
    });
    return { status: response.status, body: await response.json() as { FileId: string; error?: { message: string } } };
  };
  /** A picture as the editors show it: its signed address, then its bytes there. */
  const picture = async (name: string, who: Headers, unit?: string) => {
    const signed = await fetch(`${address}/universer-api/file/${name}/sign-url${unit ? `?unitID=${unit}` : ""}`, { headers: { ...who, connection: "close" } });
    const answer = await signed.json() as { url: string };
    if (signed.status !== 200) return { status: signed.status, url: "", bytes: undefined };
    const read = await fetch(new URL(answer.url, address), { headers: { ...who, connection: "close" } });
    return { status: read.status, url: answer.url, bytes: read.status === 200 ? Buffer.from(await read.arrayBuffer()) : undefined };
  };
  const parts = async (id: string, who: Headers) => await ok(filePartOperations.list, { id }, who) as FilePart[];
  /** What Drive keeps of a document once its editors' copy reached it. */
  const content = async <T>(id: string, who: Headers, match: (snapshot: T) => boolean): Promise<T> => {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const response = await server.call("GET", routes.fileContent(id), undefined, who);
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const snapshot = (typeof response.body === "string" ? JSON.parse(response.body) : response.body) as T;
      if (match(snapshot) || Date.now() > deadline) return snapshot;
      await wait(100);
    }
  };
  const revision = async (id: string, who: Headers) => (await server.call("POST", routes.fileUnit(id), {}, who)).body.revision as number;
  /** A document exported to Word by `office.document.export`, as the bytes of the file it made. */
  const exported = async (id: string, who: Headers, format = "docx") => {
    const task = await ok("office.document.export", { id, format }, who) as { id: string };
    const deadline = Date.now() + 60_000;
    for (;;) {
      const state = await ok("workspace.task.get", { id: task.id }, who) as { state: string; output?: { id: string }; error?: unknown };
      if (state.state === "done") {
        const file = await server.server.app.inject({ method: "GET", url: routes.fileContent(state.output!.id), headers: { host: "127.0.0.1:4999", ...who } });
        assert.equal(file.statusCode, 200);
        return file.rawPayload;
      }
      assert.ok(state.state !== "failed" && Date.now() < deadline, JSON.stringify(state));
      await wait(100);
    }
  };
  return { ...server, address, ok, tool, upload, picture, parts, content, revision, exported, readers: () => readers };
}

/** A document whose one picture names a file of the SDK's file service by `name`, as the editors write one. */
async function documentWith(name: string): Promise<IDocumentData> {
  const snapshot = await importBuffer(WORD, { type: UniverInstanceType.UNIVER_DOC, fileName: "report.docx" });
  // The picture is in the drawings and again in the drawing plugin's resource, which is JSON text.
  const [inline] = Object.values(snapshot.drawings ?? {}) as unknown as { source: string }[];
  return JSON.parse(JSON.stringify(snapshot).split(inline.source).join(name).replaceAll("BASE64", "UUID")) as IDocumentData;
}

/**
 * The Word file's snapshot for `unit` as the exchange client sends one to export, with its picture inline or naming a
 * file of the SDK's file service by `name`.
 */
async function snapshotJson(unit: string, name?: string): Promise<Buffer> {
  const placeholder = "od2-unit-to-replace";
  const { snapshot } = await importBufferToSnapshot(WORD, { type: UniverInstanceType.UNIVER_DOC, fileName: "report.docx", unitId: placeholder });
  const meta = new TextDecoder().decode(snapshot.doc!.originalMeta);
  const [inline] = Object.values((JSON.parse(meta) as IDocumentData).drawings ?? {}) as unknown as { source: string }[];
  const swap = (text: string) => (name ? text.split(inline.source).join(name).replaceAll("BASE64", "UUID") : text).replaceAll(placeholder, unit);
  const doc = { ...snapshot.doc!, unitID: unit, resources: snapshot.doc!.resources.map((resource) => ({ ...resource, data: swap(resource.data) })), originalMeta: Buffer.from(swap(meta)).toString("base64") };
  return Buffer.from(JSON.stringify({ snapshot: { ...snapshot, unitID: unit, doc }, sheetBlocks: {} }));
}

for (const engine of ["sqlite", "postgres"] as const) {
  const where = engine === "sqlite" ? "SQLite" : "PostgreSQL";

  test(`OD2-AT-11, OD2-AT-12 and OD2-AT-13 on ${where}: a picture placed in a document is a part of its file, read under its access, copied with it and exported`, async (context) => {
    const server = await on(context, engine, await stores(engine), { WORKSPACE_FILES_MAX_PART_MEGABYTES: "1" });
    const { ok, tool, upload, picture, parts, person, content, exported } = server;
    const ada = await person("ada", "member");
    const grace = await person("grace", "member");
    const lee = await person("lee", "member");
    const doc = await ok("office.document.create", { kind: "doc", name: "Field report", text: "Findings" }, ada) as FileView;
    const sheet = await ok("office.document.create", { kind: "sheet", name: "Budget" }, ada) as FileView;
    await ok("drive.access.grant", { id: doc.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada);

    // OD2-AT-11. The editors' upload, as Docs, Sheets and Slides send it: a part of the file, named by the SDK's id.
    const placed = await upload(doc.id, BLUE, ada);
    assert.equal(placed.status, 200, JSON.stringify(placed.body));
    const name = placed.body.FileId;
    const listed = await parts(doc.id, ada);
    assert.deepEqual(listed.map(({ name, sha256, size, mediaType, fileName }) => ({ name, sha256, size, mediaType, fileName })),
      [{ name, sha256: sha256(BLUE), size: BLUE.length, mediaType: "image/png", fileName: "photo.png" }]);
    const overMcp = await tool(filePartOperations.list, { id: doc.id }, ada);
    assert.deepEqual((overMcp.output as FilePart[]).map((part) => part.name), [name]);
    const inSheet = await upload(sheet.id, RED, ada);
    assert.equal(inSheet.status, 200, JSON.stringify(inSheet.body));
    assert.deepEqual((await parts(sheet.id, ada)).map((part) => part.name), [inSheet.body.FileId]);
    // Read with the document named, by whoever may read the document: Ada and Grace, who may only view it.
    for (const who of [ada, grace]) {
      const seen = await picture(name, who, doc.id);
      assert.equal(seen.status, 200);
      assert.deepEqual(seen.bytes, BLUE);
      assert.match(seen.url, new RegExp(`^/universer-api/file/${name}/download\\?unitID=${doc.id}$`));
    }
    // Lee may not read the document: neither the signed address nor the bytes at it reach him.
    assert.equal((await picture(name, lee, doc.id)).status, 403);
    const direct = await fetch(`${server.address}/universer-api/file/${name}/download?unitID=${doc.id}`, { headers: { ...lee, connection: "close" } });
    assert.equal(direct.status, 403);
    // A name is nobody's without its document; a viewer adds none; a picture larger than the largest part is refused.
    assert.equal((await picture(name, ada)).status, 404);
    assert.equal((await upload(doc.id, RED, grace)).status, 403);
    // The reason arrives although the refusal is known before the bytes are: they are read to their end.
    const tooLarge = await upload(doc.id, randomBytes(8 * 1024 * 1024), ada);
    assert.equal(tooLarge.status, 413);
    assert.equal(tooLarge.body.error?.message, "The part is larger than 1 MB, the largest part a file here takes.");
    assert.deepEqual((await parts(doc.id, ada)).map((part) => part.name), [name], "a refused picture leaves no part");

    // A tool's picture is a part too, named by the SHA-256 of its bytes, which the document names.
    const before = await server.revision(doc.id, ada);
    const tooled = await ok("office.doc.image.place", { id: doc.id, expectedRevision: before, data: RED.toString("base64"), mediaType: "image/png", alt: "Red square" }, ada) as { fileId: string; drawingId: string; sourceType: string };
    assert.equal(tooled.sourceType, "UUID");
    assert.equal(tooled.fileId, sha256(RED));
    assert.deepEqual((await parts(doc.id, ada)).map((part) => part.name).sort(), [name, sha256(RED)].sort());
    const saved = await content<IDocumentData>(doc.id, ada, (snapshot) => Boolean(snapshot.drawings?.[tooled.drawingId]));
    assert.equal((saved.drawings?.[tooled.drawingId] as unknown as { source: string }).source, sha256(RED));

    // OD2-AT-12. A copy owns copies of the parts, under the same names, read under the copy's own access.
    const copy = await ok("drive.file.copy", { id: doc.id }, ada) as FileView;
    assert.deepEqual((await parts(copy.id, ada)).map((part) => part.name).sort(), [name, sha256(RED)].sort());
    await ok("drive.access.grant", { id: copy.id, subject: { kind: "user", id: "lee" }, role: "viewer" }, ada);
    const throughCopy = await picture(sha256(RED), lee, copy.id);
    assert.equal(throughCopy.status, 200);
    assert.deepEqual(throughCopy.bytes, RED);
    assert.equal((await picture(sha256(RED), lee, doc.id)).status, 403, "the copy's access opens the copy's picture, not the original's");
    // Opened in its editor, the copy names the same pictures, which are its own.
    assert.equal((await server.call("POST", routes.fileUnit(copy.id), {}, lee)).status, 200);

    // OD2-AT-13. Exported to Word, the original and the copy carry the picture.
    for (const id of [doc.id, copy.id]) {
      const media = zipMembers(await exported(id, ada), "word/media/");
      assert.ok(media.some((bytes) => bytes.equals(RED)), `the export of ${id === doc.id ? "the original" : "the copy"} holds the picture`);
    }
  });

  test(`OD2-AT-14 on ${where}: an imported file's pictures become parts of the new document, and a conversion's files are no parts`, async (context) => {
    const server = await on(context, engine, await stores(engine));
    const { ok, upload, picture, parts, person, content, exported, address } = server;
    const ada = await person("ada", "member");

    // The page converts a Word file through the SDK's exchange: the file and the result are the SDK's, swept after two hours.
    const form = new FormData();
    form.set("file", new Blob([WORD]), "report.docx");
    const sent = await fetch(`${address}/universer-api/stream/file/upload?size=${WORD.length}&source=${FileSource.HttpImport}`, { method: "POST", headers: { ...ada, connection: "close" }, body: form });
    const { FileId: source } = await sent.json() as { FileId: string };
    assert.equal(sent.status, 200);
    const sdk = await server.database.collaboration();
    const as = { userID: "ada", customData: {}, request: {} };
    assert.equal((await sdk.files.get(source, { ...as, request: { fileID: source } }))?.source, FileSource.HttpImport);
    /** A conversion as the page asks for it, and how its task ended. */
    const converted = async (outputType: number) => {
      const asked = await fetch(`${address}/universer-api/exchange/${UniverType.UNIVER_DOC}/import`, {
        method: "POST", headers: { ...ada, "content-type": "application/json", connection: "close" }, body: JSON.stringify({ fileID: source, outputType }),
      });
      const { taskID } = await asked.json() as { taskID: string };
      if (!taskID) return { status: "refused" };
      for (const deadline = Date.now() + 60_000; ; await wait(100)) {
        const state = await (await fetch(`${address}/universer-api/exchange/task/${taskID}`, { headers: { ...ada, connection: "close" } })).json() as { status: string; import?: { jsonID: string } };
        if (state.status !== "pending") return state;
        assert.ok(Date.now() < deadline, JSON.stringify(state));
      }
    };
    // Into a unit the SDK would make itself, a picture would belong to no Drive file: refused.
    assert.notEqual((await converted(1)).status, "done");
    const done = await converted(2);
    assert.equal(done.status, "done", JSON.stringify(done));
    const jsonID = (done as { import: { jsonID: string } }).import.jsonID;
    // The file it converted is gone once it was converted; its result waits, the SDK's, until the sweep.
    assert.equal(await sdk.files.get(source, { ...as, request: { fileID: source } }), null);
    assert.equal((await sdk.files.get(jsonID, { ...as, request: { fileID: jsonID } }))?.source, FileSource.HttpExport);

    // What the conversion gives the page carries the picture inline; the page keeps it as a new document's content.
    const snapshot = await importBuffer(WORD, { type: UniverInstanceType.UNIVER_DOC, fileName: "report.docx" });
    const inline = Object.values(snapshot.drawings ?? {}) as unknown as { imageSourceType: string; source: string }[];
    assert.equal(inline[0]?.imageSourceType, "BASE64");
    const made = await server.call("POST", routes.files, { kind: "doc", name: "Report", parentId: null }, ada);
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const id = (made.body as FileView).id;
    assert.equal((await server.call("PUT", routes.fileContent(id), { content: snapshot, preview: "" }, ada)).status, 200);
    assert.deepEqual(await parts(id, ada), [], "nothing is a part before the document is opened");
    // Opened in its editor: the picture is the document's part, and its content names it.
    assert.equal((await server.call("POST", routes.fileUnit(id), {}, ada)).status, 200);
    assert.deepEqual((await parts(id, ada)).map(({ name, mediaType }) => ({ name, mediaType })), [{ name: sha256(Buffer.from(inline[0].source.split(",")[1], "base64")), mediaType: "image/png" }]);
    const name = (await parts(id, ada))[0].name;
    const named = await content<IDocumentData>(id, ada, (snapshot) => Object.values(snapshot.drawings ?? {}).some((drawing) => (drawing as unknown as { source: string }).source === name));
    assert.deepEqual(Object.values(named.drawings ?? {}).map((drawing) => { const { imageSourceType, source } = drawing as unknown as { imageSourceType: string; source: string }; return { imageSourceType, source }; }), [{ imageSourceType: "UUID", source: name }]);
    assert.deepEqual((await picture(name, ada, id)).bytes, RED);
    assert.ok(zipMembers(await exported(id, ada), "word/media/").some((bytes) => bytes.equals(RED)));
    // None of the conversion's files became a part of any file.
    assert.equal((await upload(id, BLUE, ada)).status, 200);
    assert.equal((await parts(id, ada)).length, 2);
  });

  test(`OD2-AT-15 on ${where}: pictures the SDK kept before parts render before the move, move onto their file's parts as the server starts, and render after`, async (context) => {
    const place = await stores(engine);
    const first = await on(context, engine, place);
    const ada = await first.person("ada", "member");
    const lee = await first.person("lee", "member");
    const doc = await first.ok("office.document.create", { kind: "doc", name: "Old report", text: "Kept" }, ada) as FileView;
    // Its editor opened it, as one does before placing a picture: its unit says which organization it is in.
    await first.revision(doc.id, ada);
    // The old way: the SDK's own record and bytes, assigned to the document's unit, which its content names.
    const sdk = await first.database.collaboration();
    const old = new UniverFileService({ database: sdk.files, blobStore: new LocalFileBlobStore({ directory: join(place.data, "files") }), cleanup: false });
    const record = await old.createFile({ name: "old.png", contentType: "image/png", source: FileSource.UnitEmbedded, assign: doc.id, content: Readable.from([RED]) }, { userID: "ada" });
    await old.dispose();
    const fresh = await first.call("POST", routes.files, { kind: "doc", name: "Old drawing", parentId: null }, ada);
    const drawn = (fresh.body as FileView).id;
    const oldAgain = new UniverFileService({ database: sdk.files, blobStore: new LocalFileBlobStore({ directory: join(place.data, "files") }), cleanup: false });
    const drawing = await oldAgain.createFile({ name: "old-blue.png", contentType: "image/png", source: FileSource.UnitEmbedded, assign: drawn, content: Readable.from([BLUE]) }, { userID: "ada" });
    await oldAgain.dispose();
    assert.equal((await first.call("PUT", routes.fileContent(drawn), { content: await documentWith(drawing.fileID), preview: "" }, ada)).status, 200);
    assert.equal((await first.call("POST", routes.fileUnit(drawn), {}, ada)).status, 200);

    // Before the move: the pictures render from the SDK's records, with or without their document named, under its access.
    for (const [name, unit, bytes] of [[record.fileID, doc.id, RED], [drawing.fileID, drawn, BLUE]] as const) {
      for (const named of [unit, undefined]) assert.deepEqual((await first.picture(name, ada, named)).bytes, bytes);
      assert.equal((await first.picture(name, lee, unit)).status, 403);
    }
    assert.ok(zipMembers(await first.exported(drawn, ada), "word/media/").some((bytes) => bytes.equals(BLUE)), "an export finds a picture of before parts");
    assert.deepEqual(await first.parts(doc.id, ada), []);
    const savedBefore = await first.content<IDocumentData>(drawn, ada, (snapshot) => Object.keys(snapshot.drawings ?? {}).length > 0);
    await first.server.close();

    // The server starts again: where the worker runs, the pictures move onto parts of their documents' files.
    const second = await on(context, engine, place);
    for (const deadline = Date.now() + 30_000; (await second.parts(drawn, ada)).length === 0 || (await second.parts(doc.id, ada)).length === 0; await wait(100)) {
      assert.ok(Date.now() < deadline, "the pictures were not moved");
    }
    const moved = await second.parts(doc.id, ada);
    assert.deepEqual(moved.map(({ name, sha256: hash, size, mediaType, fileName, createdAt }) => ({ name, hash, size, mediaType, fileName, createdAt })),
      [{ name: record.fileID, hash: sha256(RED), size: RED.length, mediaType: "image/png", fileName: "old.png", createdAt: record.createdAt }]);
    // Nothing of the documents was rewritten: the content names the picture as it did.
    const savedAfter = await second.content<IDocumentData>(drawn, ada, () => true);
    assert.deepEqual(savedAfter.drawings, savedBefore.drawings);
    // After the move: answered from the part, with its document named, under its access, and exported.
    const after = await second.picture(drawing.fileID, ada, drawn);
    assert.deepEqual(after.bytes, BLUE);
    assert.match(after.url, new RegExp(`\\?unitID=${drawn}$`), "the address of a part names its document");
    assert.equal((await second.picture(drawing.fileID, lee, drawn)).status, 403);
    assert.ok(zipMembers(await second.exported(drawn, ada), "word/media/").some((bytes) => bytes.equals(BLUE)));
    // The SDK's record stays, read-only, for a copy made before parts, which names the original's picture.
    const kept = await second.database.collaboration();
    assert.equal((await kept.files.get(record.fileID, { userID: "ada", customData: {}, request: { fileID: record.fileID } }))?.assign, doc.id);
    // The finished pass left its mark in the SDK's store, so the next start goes on from there.
    for (const deadline = Date.now() + 10_000; !await kept.files.get("open-workspace.pictures-moved.v2", { userID: "ada", customData: {}, request: { fileID: "open-workspace.pictures-moved.v2" } }); await wait(100)) {
      assert.ok(Date.now() < deadline, "the finished move left no mark");
    }
  });

  test(`OD2-AT-16 on ${where}: Office answers which parts a presentation's content and its open drafts use, for Drive to free a file's space`, async (context) => {
    const server = await on(context, engine, await stores(engine));
    const { ok, person, readers } = server;
    const ada = await person("ada", "admin");
    await server.database.accounts.addAdministrator("ada@example.com", Date.now());
    await server.database.accounts.claimAdministrator("ada@example.com", "ada");
    const deck = await ok("office.document.create", { kind: "slide", name: "Review", slides: [{ layout: "title_and_body", title: "Quarter", body: "Numbers" }] }, ada) as FileView;
    const read = async () => await ok("office.slide.read", { id: deck.id }, ada) as { slides: { id: string; elements: { id: string; type: string }[] }[] };
    const slide = (await read()).slides[0].id;
    const placed = await ok("office.slide.image.place", { id: deck.id, slideId: slide, expectedRevision: await server.revision(deck.id, ada), data: RED.toString("base64"), mediaType: "image/png", alt: "Red" }, ada) as { element: { id: string; fileId: string } };
    assert.equal(placed.element.fileId, sha256(RED));
    const asked = { parts: [sha256(RED), sha256(BLUE)], arrived: [] };
    const used = await readers().inUse("default", deck.id, asked);
    assert.deepEqual(used && { names: used.names, drafts: used.drafts }, { names: [sha256(RED)], drafts: [] });

    // An agent's change is held for review in its worktree, which branches from the presentation with the picture.
    await ok("admin.setting.change", { key: "features.worktree.enabled", value: true, expectedVersion: 0 }, ada);
    await ok("office.review.update", { id: deck.id, expectedVersion: 0, enabled: true }, ada);
    const assistant = await server.app("Slides assistant", ada);
    const drafted = await server.tool("office.slide.change", { id: deck.id, slide, change: "set_title", text: "Quarter, drafted" }, assistant.headers);
    assert.equal(drafted.refused, false, JSON.stringify(drafted.output));
    const [worktree] = await ok("office.worktree.list", { id: deck.id }, ada) as DocumentWorktree[];
    assert.ok(worktree);
    // Ada takes the picture out of the presentation: only the open draft still names it, so it stays in use.
    await ok("office.slide.change", { id: deck.id, slide, change: "delete_element", element: placed.element.id }, ada);
    assert.ok(!(await read()).slides[0].elements.some((element) => element.id === placed.element.id));
    const held = await readers().inUse("default", deck.id, asked);
    assert.deepEqual(held && { names: held.names, drafts: held.drafts }, { names: [sha256(RED)], drafts: [worktree.id] });
    assert.equal(held?.revision, await server.revision(deck.id, ada));
    // Once the draft is discarded nothing names it: it is no longer in use, though it stays a part until freed.
    await ok("office.worktree.discard", { id: deck.id, worktree: worktree.id }, ada);
    // Drive reads the content it has saved too, which follows the presentation a moment later.
    await server.content(deck.id, ada, (saved) => !JSON.stringify(saved).includes(sha256(RED)));
    const freed = await readers().inUse("default", deck.id, asked);
    assert.deepEqual(freed && { names: freed.names, drafts: freed.drafts, keptDrafts: freed.keptDrafts }, { names: [], drafts: [], keptDrafts: [] });
    assert.deepEqual((await server.parts(deck.id, ada)).map((part) => part.name), [sha256(RED)]);
    // A person's draft Drive keeps after a save failed (EN1) names the picture: it is in use again while the draft is kept.
    const before = Date.now();
    const deckContent = await server.content<{ slides: Record<string, { elements: Record<string, unknown> }> }>(deck.id, ada, () => true);
    deckContent.slides[slide].elements[placed.element.id] = { id: placed.element.id, type: "image", source: sha256(RED), imageSourceType: "UUID" };
    await ok("drive.draft.keep", { id: deck.id, content: deckContent, reason: "failed" }, ada);
    const withDraft = await readers().inUse("default", deck.id, asked);
    assert.deepEqual(withDraft && { names: withDraft.names, keptDrafts: withDraft.keptDrafts }, { names: [sha256(RED)], keptDrafts: ["ada"] });
    assert.ok((withDraft?.readAt ?? 0) >= before, "the answer says when its reading began");

    // A document whose editor never opened it is read from what Drive keeps; another organization's or kind's has no answer.
    const made = await server.call("POST", routes.files, { kind: "doc", name: "Unopened", parentId: null }, ada);
    const unopened = (made.body as FileView).id;
    assert.equal((await server.call("PUT", routes.fileContent(unopened), { content: await documentWith("named-before-opening"), preview: "" }, ada)).status, 200);
    const fromDrive = await readers().inUse("default", unopened, { parts: ["named-before-opening", "not-named-there"], arrived: [] });
    assert.deepEqual(fromDrive?.names, ["named-before-opening"]);
    assert.equal(await readers().inUse("elsewhere", deck.id, asked), undefined);
    const folder = await server.call("POST", routes.files, { kind: "folder", name: "Folder", parentId: null }, ada);
    assert.equal(await readers().inUse("default", (folder.body as FileView).id, asked), undefined);
  });

  test(`OD2-AT-18 and OD2-AT-19 on ${where}: a document made from an organization template, or translated, owns the pictures it shows`, async (context) => {
    const server = await on(context, engine, await stores(engine));
    const { ok, picture, parts, person } = server;
    await server.database.accounts.addAdministrator("ada@example.com", Date.now());
    const ada = await person("ada", "admin");
    await server.database.accounts.claimAdministrator("ada@example.com", "ada");
    const lee = await person("lee", "member");
    const name = sha256(RED);
    const doc = await ok("office.document.create", { kind: "doc", name: "Letterhead", text: "Header" }, ada) as FileView;
    await ok("office.doc.image.place", { id: doc.id, expectedRevision: await server.revision(doc.id, ada), data: RED.toString("base64"), mediaType: "image/png", alt: "Logo" }, ada);

    // OD2-AT-19. A translated copy owns copies of its source's parts and shows the picture under its own access.
    const stub = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], { stdio: ["ignore", "pipe", "inherit"] });
    context.after(() => { stub.kill(); });
    const port = await new Promise<number>((resolve) => createInterface({ input: stub.stdout! }).once("line", (line) => resolve(JSON.parse(line).port)));
    const connection = await ok("models.connection.create", { preset: "deepl", name: "DeepL", address: `http://127.0.0.1:${port}/v2`, key: "stub-key-for-tests" }, ada) as { id: string };
    await ok("models.connection.test", { id: connection.id }, ada);
    const { features } = await ok("models.feature.list", {}, ada) as { features: { id: string; version: number }[] };
    const feature = features.find((entry) => entry.id === "translation.documents")!;
    await ok("models.feature.enable", { feature: feature.id, expectedVersion: feature.version, uses: [{ use: "translation.document", model: { connection: connection.id, model: "deepl-translation" } }] }, ada);
    const queued = await ok("translation.document.create", { id: doc.id, to: "fr", name: "Letterhead (fr)" }, ada) as { id: string };
    let translated: string | undefined;
    for (const deadline = Date.now() + 60_000; !translated; await wait(100)) {
      const task = await ok("workspace.task.get", { id: queued.id }, ada) as { state: string; output?: { id: string }; error?: unknown };
      assert.ok(task.state !== "failed" && Date.now() < deadline, JSON.stringify(task));
      if (task.state === "done") translated = task.output!.id;
    }
    assert.deepEqual((await parts(translated, ada)).map((part) => part.name), [name]);
    assert.equal((await server.call("POST", routes.fileUnit(translated), {}, ada)).status, 200);
    assert.deepEqual((await picture(name, ada, translated)).bytes, RED);
    assert.equal((await picture(name, lee, translated)).status, 403);

    // OD2-AT-18. A template carries its source's pictures; each document made from it owns its own once opened.
    const template = await ok("office.template.org.publish", { title: "Letterhead", sourceFileId: doc.id }, ada) as { id: string };
    const made = await ok("office.template.org.use", { id: template.id, name: "From the template" }, ada) as FileView;
    assert.equal((await server.call("POST", routes.fileUnit(made.id), {}, ada)).status, 200);
    assert.deepEqual((await parts(made.id, ada)).map((part) => part.name), [name]);
    const seen = await picture(name, ada, made.id);
    assert.equal(seen.status, 200);
    assert.deepEqual(seen.bytes, RED);
    assert.equal((await picture(name, lee, made.id)).status, 403);
    // A list of templates carries no content, and a template with more pictures than one may hold is refused in words.
    const [listed] = await ok("office.template.org.list", {}, ada) as Record<string, unknown>[];
    assert.ok(listed && listed.id === template.id && !("snapshot" in listed));
    await ok("admin.setting.change", { key: "office.template.maxPictureMegabytes", value: 1, expectedVersion: 0 }, ada);
    const large = await ok("office.document.create", { kind: "doc", name: "Photo book", text: "Photos" }, ada) as FileView;
    // A document holds each picture twice: 600 KB of it are over a megabyte in a template.
    const photo = Buffer.concat([BLUE, randomBytes(600 * 1024)]);
    await ok("office.doc.image.place", { id: large.id, expectedRevision: await server.revision(large.id, ada), data: photo.toString("base64"), mediaType: "image/png", alt: "Photo" }, ada);
    const over = await server.capability("office.template.org.publish", { title: "Photo book", sourceFileId: large.id }, ada);
    assert.equal(over.status, 400, JSON.stringify(over.body));
    assert.match(over.body.message, /^The pictures take 1\.2 MB in a template, and one template may hold 1 MB of them\./);
    assert.deepEqual(over.body.detail, { reason: "template_pictures_too_large", limit: 1024 * 1024, bytes: photo.length * 2 });
    assert.equal((await ok("office.template.org.list", {}, ada) as unknown[]).length, 1);
    // It does not lean on the source: with the source in Trash, a new document from the template still shows it.
    await ok("drive.file.trash", { id: doc.id }, ada);
    const later = await ok("office.template.org.use", { id: template.id, name: "After the source went" }, ada) as FileView;
    assert.equal((await server.call("POST", routes.fileUnit(later.id), {}, ada)).status, 200);
    assert.deepEqual((await picture(name, ada, later.id)).bytes, RED);
  });

  test(`OD2-AT-27 on ${where}: a template carries the picture that fills a shape, and a document made from it owns it`, async (context) => {
    const server = await on(context, engine, await stores(engine));
    const { ok, upload, picture, parts, person, content } = server;
    await server.database.accounts.addAdministrator("ada@example.com", Date.now());
    const ada = await person("ada", "admin");
    await server.database.accounts.claimAdministrator("ada@example.com", "ada");
    type Deck = { slideOrder: string[]; slides: Record<string, { elementOrder: string[]; elements: Record<string, { shapeData?: { fill: Record<string, unknown> } }> }> };
    const seed = await ok("office.document.create", { kind: "slide", name: "Seed", slides: [{ layout: "title_and_body", title: "Quarter", body: "Numbers" }] }, ada) as FileView;
    const plain = await content<Deck>(seed.id, ada, (snapshot) => Boolean(snapshot?.slideOrder));
    const source = (await server.call("POST", routes.files, { kind: "slide", name: "Filled", parentId: null }, ada)).body as FileView;
    const name = (await upload(source.id, RED, ada)).body.FileId;
    const filled = JSON.parse(JSON.stringify(plain).replaceAll(seed.id, source.id)) as Deck;
    const slide = filled.slides[filled.slideOrder[0]];
    slide.elementOrder.push("filled");
    slide.elements.filled = {
      id: "filled", type: "shape", name: "Filled", transform: { left: 300, top: 200, width: 200, height: 150, rotation: 0 },
      shapeData: { shapeType: "rect", fill: { fillType: 5, fillImageSource: name, fillImageSourceType: "UUID", imageFillMode: 1 } },
    } as object;
    assert.equal((await server.call("PUT", routes.fileContent(source.id), { content: filled, preview: "" }, ada)).status, 200);
    await server.revision(source.id, ada);
    const template = await ok("office.template.org.publish", { title: "Filled", sourceFileId: source.id }, ada) as { id: string };
    // The source goes: nothing made from the template leans on it.
    await ok("drive.file.trash", { id: source.id }, ada);
    const made = await ok("office.template.org.use", { id: template.id, name: "From the template" }, ada) as FileView;
    await server.revision(made.id, ada);
    const [part, ...others] = await parts(made.id, ada);
    assert.deepEqual([part?.sha256, others], [sha256(RED), []]);
    assert.deepEqual((await picture(part.name, ada, made.id)).bytes, RED);
    const shows = await content<Deck>(made.id, ada, (snapshot) => JSON.stringify(snapshot).includes(part.name));
    const { fillImageSource, fillImageSourceType } = shows.slides[shows.slideOrder[0]].elements.filled.shapeData!.fill;
    assert.deepEqual({ fillImageSource, fillImageSourceType }, { fillImageSource: part.name, fillImageSourceType: "UUID" });
    // With the storage full, the shape panel's upload is refused as too large, in Drive's words, and leaves nothing.
    const { byApp } = await ok("drive.storage.summary", {}, ada) as PersonalStorageSummary;
    await ok("admin.storage.limits.set", { userLimit: { userId: "ada", limitBytes: Object.values(byApp).reduce((sum, bytes) => sum + bytes, 0) + 10 } }, ada);
    const full = await upload(made.id, BLUE, ada);
    assert.equal(full.status, 413, JSON.stringify(full.body));
    assert.match(JSON.stringify(full.body), /Your storage quota .* is full/);
    assert.equal((await parts(made.id, ada)).length, 1);
  });

  test(`OD2 on ${where}: an export without a document reads only pictures the caller may read`, async (context) => {
    const place = await stores(engine);
    const server = await on(context, engine, place);
    const { upload, person, address } = server;
    const ada = await person("ada", "member");
    await server.organization("other", "Other");
    const eve = await person("eve", "member", "other");
    const doc = await server.ok("office.document.create", { kind: "doc", name: "Report", text: "Kept" }, ada) as FileView;
    await server.revision(doc.id, ada);
    // One picture the SDK kept before parts and one part, both of ada's document.
    const old = new UniverFileService({ database: (await server.database.collaboration()).files, blobStore: new LocalFileBlobStore({ directory: join(place.data, "files") }), cleanup: false });
    const kept = (await old.createFile({ name: "old.png", contentType: "image/png", source: FileSource.UnitEmbedded, assign: doc.id, content: Readable.from([RED]) }, { userID: "ada" })).fileID;
    await old.dispose();
    const placed = await upload(doc.id, BLUE, ada);
    assert.equal(placed.status, 200);
    /** A snapshot exported as the exchange client exports one: uploaded deflated, converted, and the result's pictures. */
    const exportedBy = async (json: Buffer, who: Headers) => {
      const form = new FormData();
      form.set("file", new Blob([deflateRawSync(json)], { type: "application/json" }), "file.json");
      const sent = await fetch(`${address}/universer-api/stream/file/upload?size=${json.length}&source=${FileSource.HttpImport}&flate=true`, { method: "POST", headers: { ...who, connection: "close" }, body: form });
      const { FileId: jsonID } = await sent.json() as { FileId: string };
      assert.equal(sent.status, 200);
      const asked = await fetch(`${address}/universer-api/exchange/${UniverType.UNIVER_DOC}/export`, {
        method: "POST", headers: { ...who, "content-type": "application/json", connection: "close" }, body: JSON.stringify({ jsonID, format: "docx" }),
      });
      const { taskID } = await asked.json() as { taskID?: string };
      assert.ok(taskID);
      for (const deadline = Date.now() + 60_000; ; await wait(100)) {
        const state = await (await fetch(`${address}/universer-api/exchange/task/${taskID}`, { headers: { ...who, connection: "close" } })).json() as { status: string; export?: { fileID: string } };
        if (state.status === "pending") { assert.ok(Date.now() < deadline, JSON.stringify(state)); continue; }
        assert.equal(state.status, "done", JSON.stringify(state));
        const signed = await (await fetch(`${address}/universer-api/file/${state.export!.fileID}/sign-url`, { headers: { ...who, connection: "close" } })).json() as { url: string };
        const result = await fetch(new URL(signed.url, address), { headers: { ...who, connection: "close" } });
        assert.equal(result.status, 200);
        return zipMembers(Buffer.from(await result.arrayBuffer()), "word/media/");
      }
    };
    const has = (pictures: Buffer[], bytes: Buffer) => pictures.some((picture) => picture.equals(bytes));
    // A snapshot of a document the caller may read: its pictures, kept by the SDK or parts.
    assert.ok(has(await exportedBy(await snapshotJson(doc.id, kept), ada), RED));
    assert.ok(has(await exportedBy(await snapshotJson(doc.id, placed.body.FileId), ada), BLUE));
    // Someone of another organization whose snapshot names those pictures: the export has none of them.
    assert.ok(!has(await exportedBy(await snapshotJson(doc.id, kept), eve), RED));
    assert.ok(!has(await exportedBy(await snapshotJson(doc.id, placed.body.FileId), eve), BLUE));
    // A snapshot whose pictures are inline exports them, whoever exports it.
    assert.ok(has(await exportedBy(await snapshotJson("eve-draft"), eve), RED));
  });
}
