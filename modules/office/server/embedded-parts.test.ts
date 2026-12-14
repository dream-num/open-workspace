import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import {
  FileError, FileSource, UniverFileService, type FileRecord, type IFileBlobStore, type IFileDatabaseAdapter,
} from "@univerjs-pro/collaboration-file-service";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Caller, NewFilePart, StoredFilePart } from "@open-workspace/server-core/documents";
import { EXPORT_READS, exportReadsGuarded, partsFileStore, UNIT_HINT } from "./embedded-parts.ts";
import { pictureParts } from "./embedded-files.ts";
import { inlineBytes, inlinePicturesToParts, namedInHistory, partsToInline } from "./pictures.ts";
import { REMOVED_PICTURE } from "./removed-picture.ts";
import { forgetPicturesMoved, movePictures, MOVE_DONE } from "./pictures-move.ts";

/*
 * The Univer SDK's file service answered from Drive's parts (OD2), with the SDK's own service and fakes of Drive's port
 * and of the SDK's adapters, so that what the SDK calls, with which context, is seen. Through the composed server, on
 * both databases, the same is tested in apps/api/src/office-pictures.test.ts.
 */

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const context = (workspace = "default", user = "ada") => ({ workspace, actor: { id: user, name: user, kind: "person" }, scopes: [], channel: "page", requestId: "r" }) as unknown as ExecutionContext;

/** The SDK's own adapters, in memory, as the SQLite and PostgreSQL ones keep records. */
function sdkStore() {
  const records = new Map<string, FileRecord>();
  const blobs = new Map<string, Buffer>();
  const database: IFileDatabaseAdapter = {
    async create(record) { if (records.has(record.fileID)) throw new FileError("INVALID_REQUEST", "exists"); records.set(record.fileID, record); },
    async get(fileID) { return records.get(fileID) ?? null; },
    async delete(fileID) { const record = records.get(fileID); if (!record) return null; records.delete(fileID); return { record, releasedBlobKey: record.blobKey }; },
    async list(query) {
      const all = [...records.values()].filter((record) => record.source === query.source && (query.createdBefore === undefined || record.createdAt < query.createdBefore))
        .sort((a, b) => a.createdAt - b.createdAt || a.fileID.localeCompare(b.fileID));
      const from = query.cursor ? Number(query.cursor) : 0;
      const page = all.slice(from, from + query.limit);
      return { records: page, nextCursor: from + query.limit < all.length ? String(from + query.limit) : null };
    },
    async dispose() {},
  };
  const blobStore: IFileBlobStore = {
    async put(input) { const bytes = await buffer(Readable.from(input.content)); blobs.set(`sdk/${input.fileID}`, bytes); return { blobKey: `sdk/${input.fileID}`, size: bytes.length }; },
    async open(key) { const bytes = blobs.get(key); if (!bytes) throw new FileError("FILE_NOT_FOUND", key); return Readable.from([bytes]); },
    async delete(key) { blobs.delete(key); },
    async dispose() {},
  };
  return { records, blobs, database, blobStore };
}

/** Drive's port, in memory: a part per (workspace, file, name), written under the caller's edit access. */
function drive(options: { editors?: string[]; maxBytes?: number; full?: boolean } = {}) {
  const parts = new Map<string, StoredFilePart>();
  const bytes = new Map<string, Buffer>();
  const files = new Set(["default/doc", "default/copy"]);
  const put: { caller: Caller; id: string; part: Omit<NewFilePart, "bytes"> }[] = [];
  const at = (workspace: string, id: string, name: string) => `${workspace}/${id}/${name}`;
  const documents = {
    async partEntry(workspace: string, id: string, name: string) { return parts.get(at(workspace, id, name)); },
    async putPart(caller: Caller, id: string, part: NewFilePart) {
      put.push({ caller, id, part: { ...part, bytes: undefined } as Omit<NewFilePart, "bytes"> });
      if (!files.has(`${caller.workspace}/${id}`)) throw new WorkspaceError("not_found", "There is no such file.");
      if (!(options.editors ?? ["ada"]).includes(caller.user)) throw new WorkspaceError("forbidden", "You may not edit this file.");
      if (options.full) throw new WorkspaceError("forbidden", "Storage quota exceeded. Delete unused files or empty Trash to free space.", { detail: { reason: "STORAGE_QUOTA_EXCEEDED", scope: "user" } });
      if (options.maxBytes !== undefined && (part.size ?? 0) > options.maxBytes) {
        throw new WorkspaceError("invalid_input", "The part is too large.", { detail: { reason: "too_large", limit: options.maxBytes } });
      }
      const all = part.bytes instanceof Uint8Array ? Buffer.from(part.bytes) : await buffer(Readable.from(part.bytes));
      const name = part.name ?? sha256(all);
      const stored: StoredFilePart = { name, sha256: sha256(all), size: all.length, mediaType: part.mediaType, ...(part.fileName ? { fileName: part.fileName } : {}), createdAt: 5, key: `blob-${id}-${name}` };
      parts.set(at(caller.workspace, id, name), stored);
      bytes.set(stored.key, all);
      return stored;
    },
    async adoptPart(workspace: string, id: string, part: NewFilePart & { name: string; by: string; createdAt?: number }) {
      if (!files.has(`${workspace}/${id}`)) return undefined;
      const all = part.bytes instanceof Uint8Array ? Buffer.from(part.bytes) : await buffer(Readable.from(part.bytes));
      const stored: StoredFilePart = { name: part.name, sha256: sha256(all), size: all.length, mediaType: part.mediaType, ...(part.fileName ? { fileName: part.fileName } : {}), createdAt: part.createdAt ?? 0, key: `blob-${id}-${part.name}` };
      parts.set(at(workspace, id, part.name), stored);
      bytes.set(stored.key, all);
      return stored;
    },
  };
  const blobs = { async read(key: string) { const found = bytes.get(key); if (!found) throw new Error(`no ${key}`); return Readable.from([found]); } };
  return { parts, bytes, files, put, documents, blobs, copy(from: string, to: string) {
    for (const [key, part] of [...parts]) if (key.startsWith(`default/${from}/`)) parts.set(`default/${to}/${part.name}`, part);
  } };
}

async function service(options: Parameters<typeof drive>[0] = {}) {
  const sdk = sdkStore();
  const fake = drive(options);
  const store = partsFileStore({ legacy: sdk, documents: fake.documents, blobs: fake.blobs, now: () => 1000 });
  const files = new UniverFileService({ ...store, cleanup: false });
  return { sdk, fake, files };
}

const upload = (files: UniverFileService, unit: string, bytes: Buffer, who = context(), size: number | undefined = bytes.length) =>
  files.upload({ name: "photo.png", contentType: "image/png", source: FileSource.UnitEmbedded, assign: unit, flate: false, ...(size === undefined ? {} : { size }), content: Readable.from([bytes]) },
    { userID: who.actor.id, customData: { context: who } });

test("OD2: a picture the editors upload is a part of its document's file, named by the SDK's id, and nothing of it is kept by the SDK", async () => {
  const { sdk, fake, files } = await service();
  const picture = randomBytes(300);
  const record = await upload(files, "doc", picture);
  assert.equal(record.source, FileSource.UnitEmbedded);
  assert.equal(record.assign, "doc");
  assert.equal(record.size, 300);
  const part = fake.parts.get(`default/doc/${record.fileID}`);
  assert.ok(part, "the part is named by the SDK's own id");
  assert.equal(part.fileName, "photo.png");
  assert.deepEqual(fake.put.map(({ caller, id, part: given }) => [caller.workspace, caller.user, id, given.name, given.size, given.mediaType]),
    [["default", "ada", "doc", record.fileID, 300, "image/png"]], "written as the person who uploads, with the size the page announced");
  assert.equal(sdk.records.size, 0);
  assert.equal(sdk.blobs.size, 0);

  // Signed and read with the document named: the address of its bytes names it again.
  const as = { userID: "ada", customData: { context: context(), [UNIT_HINT]: "doc" } };
  const signed = await files.signUrl({ fileID: record.fileID }, as);
  assert.equal(signed.record.assign, "doc");
  assert.deepEqual(signed.direct, { url: `/universer-api/file/${record.fileID}/download?${UNIT_HINT}=doc`, expiresAt: 1000 + 5 * 60_000 });
  assert.deepEqual(await buffer(Readable.from((await files.openDownload({ fileID: record.fileID }, as)).content)), picture);
  // Without the document, or with another, the name is nobody's: a copy owns the same names under its own access.
  await assert.rejects(files.signUrl({ fileID: record.fileID }, { userID: "ada", customData: { context: context() } }), { code: "FILE_NOT_FOUND" });
  await assert.rejects(files.signUrl({ fileID: record.fileID }, { userID: "ada", customData: { context: context(), [UNIT_HINT]: "copy" } }), { code: "FILE_NOT_FOUND" });
  fake.copy("doc", "copy");
  assert.equal((await files.getFile(record.fileID, { userID: "ada", customData: { context: context(), [UNIT_HINT]: "copy" } }))?.assign, "copy");
  // Another organization's file of the same id is not this one.
  await assert.rejects(files.signUrl({ fileID: record.fileID }, { userID: "ada", customData: { context: context("other"), [UNIT_HINT]: "doc" } }), { code: "FILE_NOT_FOUND" });

  // A part goes only with its file: the SDK's delete takes nothing.
  assert.equal(await files.deleteFile(record.fileID, as), false);
  assert.ok(fake.parts.get(`default/doc/${record.fileID}`));
});

test("OD2: a picture someone freed is shown as removed, whatever the SDK still keeps of it, and an attachment is not found", async () => {
  const { sdk, fake, files } = await service();
  const as = { userID: "ada", customData: { context: context(), [UNIT_HINT]: "doc" } };
  const freed = new Map([["picture", "image/jpeg"], ["notes", "text/plain"]]);
  Object.assign(fake.documents, {
    freedPart: async (_workspace: string, id: string, name: string) => id === "doc" && freed.has(name)
      ? { name, sha256: "0".repeat(64), size: 300, mediaType: freed.get(name)!, createdAt: 5, freedAt: 9 } : undefined,
  });
  // The SDK's own record of before parts is still there: it does not bring the picture back.
  const old = { name: "old.jpg", size: 300, contentType: "image/jpeg", source: FileSource.UnitEmbedded, assign: "doc", createdAt: 5 };
  for (const fileID of freed.keys()) {
    await sdk.database.create({ ...old, fileID, blobKey: `sdk/${fileID}` }, { ...as, request: { fileID } } as never);
    sdk.blobs.set(`sdk/${fileID}`, randomBytes(300));
  }
  const shown = await files.openDownload({ fileID: "picture" }, as);
  assert.deepEqual(await buffer(Readable.from(shown.content)), REMOVED_PICTURE);
  assert.deepEqual([shown.record.contentType, shown.record.size], ["image/png", REMOVED_PICTURE.length]);
  assert.deepEqual((await files.signUrl({ fileID: "picture" }, as)).direct?.url, `/universer-api/file/picture/download?${UNIT_HINT}=doc`);
  await assert.rejects(files.openDownload({ fileID: "notes" }, as), { code: "FILE_NOT_FOUND" });
});

test("OD2: the newest changes of a document say which of the parts that came lately its content has named", async () => {
  const name = (digit: string) => digit.repeat(64);
  const asked: [number, number][] = [];
  const changes = new Map([[3, name("a")], [700, name("b")], [701, "short"]]);
  const database = { async getChangesets(_context: unknown, unit: string, { from, to }: { from: number; to: number }) {
    assert.equal(unit, "doc");
    asked.push([from, to]);
    return [...changes].filter(([revision]) => revision > from && revision <= to).map(([, data]) => ({ mutations: [{ id: "m", data: JSON.stringify({ source: data }) }] }));
  } } as unknown as Parameters<typeof namedInHistory>[0];
  assert.deepEqual((await namedInHistory(database, "doc", 720, [name("a"), name("b"), name("c"), "short"])).sort(), [name("a"), name("b")], "a short name may stand in a change by chance");
  assert.deepEqual(asked, [[470, 720], [220, 470], [0, 220]], "the newest first, down to the first");
  asked.length = 0;
  assert.deepEqual(await namedInHistory(database, "doc", 720, [name("b")]), [name("b")]);
  assert.equal(asked.length, 1, "no more than it takes");
  assert.deepEqual(await namedInHistory(database, "doc", 90_000, [name("a")]), [], "nor farther back than some days of edits");
  assert.equal(asked.length, 21);
});

test("OD2: Drive's refusals reach the editors as the SDK's: too large is 413, no right to edit is 403, and nothing is left behind", async () => {
  const { sdk, fake, files } = await service({ maxBytes: 100, editors: ["ada"] });
  await assert.rejects(upload(files, "doc", randomBytes(200)), (error: FileError) => error.code === "PAYLOAD_TOO_LARGE");
  await assert.rejects(upload(files, "doc", randomBytes(20), context("default", "lee")), (error: FileError) => error.code === "PERMISSION_DENIED");
  await assert.rejects(upload(files, "nowhere", randomBytes(20)), (error: FileError) => error.code === "PERMISSION_DENIED");
  await assert.rejects(files.upload({ name: "p.png", contentType: "image/png", source: FileSource.UnitEmbedded, assign: "doc", flate: false, content: Readable.from([Buffer.from("x")]) }, { userID: "ada" }),
    (error: FileError) => error.code === "UNAUTHENTICATED");
  assert.equal(fake.parts.size, 0);
  assert.equal(sdk.records.size, 0);
  // A refused upload is read to its end all the same: whoever still sends it would lose the answer with the connection.
  let sent = 0;
  const content = (async function* () { for (; sent < 5; sent += 1) yield randomBytes(100); })();
  await assert.rejects(files.upload({ name: "p.png", contentType: "image/png", size: 500, source: FileSource.UnitEmbedded, assign: "doc", flate: false, content }, { userID: "ada", customData: { context: context() } }),
    (error: FileError) => error.code === "PAYLOAD_TOO_LARGE");
  assert.equal(sent, 5);
  // A full storage is no matter of access: the editors are told 413, with Drive's words.
  const full = await service({ full: true });
  await assert.rejects(upload(full.files, "doc", randomBytes(20)), (error: FileError) => error.code === "PAYLOAD_TOO_LARGE" && /Storage quota exceeded/.test(error.message));
});

test("OD2: a conversion's files stay with the SDK, which sweeps them, and a picture of before parts is still read from there", async () => {
  const { sdk, fake, files } = await service();
  const as = { userID: "ada", customData: { context: context() } };
  const imported = await files.upload({ name: "a.docx", contentType: "application/octet-stream", source: FileSource.HttpImport, assign: "", flate: false, content: Readable.from([Buffer.from("docx")]) }, as);
  const result = await files.createFile({ name: "a.json", contentType: "application/json", source: FileSource.HttpExport, assign: "ada", content: Readable.from([Buffer.from("{}")]) }, as);
  assert.deepEqual([...sdk.records.keys()].sort(), [imported.fileID, result.fileID].sort());
  assert.equal(fake.parts.size, 0, "a conversion's file is no part");
  assert.deepEqual(await buffer(Readable.from((await files.openDownload({ fileID: result.fileID }, as)).content)), Buffer.from("{}"));

  // A picture the SDK kept before parts: answered from its record, with or without the document named.
  const old = await new UniverFileService({ ...sdk, cleanup: false }).createFile({ name: "old.png", contentType: "image/png", source: FileSource.UnitEmbedded, assign: "doc", content: Readable.from([Buffer.from("old")]) }, as);
  for (const customData of [as.customData, { ...as.customData, [UNIT_HINT]: "doc" }]) {
    const signed = await files.signUrl({ fileID: old.fileID }, { userID: "ada", customData });
    assert.equal(signed.record.assign, "doc");
    assert.equal(signed.direct, undefined, "the SDK's own download address");
    assert.deepEqual(await buffer(Readable.from((await files.openDownload({ fileID: old.fileID }, { userID: "ada", customData })).content)), Buffer.from("old"));
  }

  // The sweep reaches what a conversion left, through the adapters answered here, and never a picture.
  // The sweep compares timestamps strictly. Both transfers can otherwise share its millisecond.
  for (const id of [imported.fileID, result.fileID]) sdk.records.set(id, { ...sdk.records.get(id)!, createdAt: 1 });
  const swept = await files.cleanupExpiredFiles({ retentionMs: 0 }, { userID: "system" });
  assert.equal(swept.deleted, 2);
  assert.deepEqual([...sdk.records.keys()], [old.fileID]);
});

test("OD2: the move puts each picture the SDK kept onto a part of its document's file under the same name, once, without reading it again", async () => {
  const { sdk, fake, files } = await service();
  const as = { userID: "ada", customData: { context: context() } };
  const sdkOnly = new UniverFileService({ ...sdk, cleanup: false });
  const first = await sdkOnly.createFile({ name: "a.png", contentType: "image/png", source: FileSource.UnitEmbedded, assign: "doc", content: Readable.from([Buffer.from("aaa")]) }, as);
  const second = await sdkOnly.createFile({ name: "b.png", contentType: "image/png", source: FileSource.UnitEmbedded, assign: "copy", content: Readable.from([Buffer.from("bbb")]) }, as);
  const orphan = await sdkOnly.createFile({ name: "c.png", contentType: "image/png", source: FileSource.UnitEmbedded, assign: "gone", content: Readable.from([Buffer.from("ccc")]) }, as);
  await sdkOnly.createFile({ name: "r.xlsx", contentType: "application/octet-stream", source: FileSource.HttpExport, assign: "ada", content: Readable.from([Buffer.from("r")]) }, as);
  // A minute apart, as the SDK lists them: the oldest first.
  const kept = (fileID: string, createdAt: number) => { sdk.records.set(fileID, { ...sdk.records.get(fileID)!, createdAt }); };
  [first, second, orphan].forEach((record, index) => kept(record.fileID, first.createdAt + index * 60_000));
  const workspaceOf = async (unit: string) => unit === "gone" ? undefined : "default";
  const opened: string[] = [];
  const legacy = { database: sdk.database, blobStore: { ...sdk.blobStore, open: async (key: string, ctx: Parameters<IFileBlobStore["open"]>[1]) => { opened.push(key); return sdk.blobStore.open(key, ctx); } } };

  assert.deepEqual(await movePictures({ legacy, documents: fake.documents, workspaceOf, pageSize: 2 }), { scanned: 3, moved: 2, present: 0, orphans: 1, failed: 0 });
  const moved = fake.parts.get(`default/doc/${first.fileID}`);
  assert.deepEqual(moved && { name: moved.name, fileName: moved.fileName, mediaType: moved.mediaType, createdAt: moved.createdAt }, { name: first.fileID, fileName: "a.png", mediaType: "image/png", createdAt: first.createdAt });
  assert.ok(fake.parts.get(`default/copy/${second.fileID}`));
  // Now answered from the part, the document named.
  const signed = await files.signUrl({ fileID: first.fileID }, { userID: "ada", customData: { ...as.customData, [UNIT_HINT]: "doc" } });
  assert.match(signed.direct!.url, new RegExp(`/file/${first.fileID}/download\\?${UNIT_HINT}=doc$`));
  // Run again: it goes on from the last page the mark names, and reads no bytes; the SDK's records stay, read-only, for
  // copies made before parts.
  opened.length = 0;
  assert.deepEqual(await movePictures({ legacy, documents: fake.documents, workspaceOf, pageSize: 2 }), { scanned: 1, moved: 0, present: 0, orphans: 1, failed: 0, resumed: true });
  // A server of an older version kept a picture after the pass had finished, as in a rolling upgrade: it is moved too.
  const late = await sdkOnly.createFile({ name: "late.png", contentType: "image/png", source: FileSource.UnitEmbedded, assign: "doc", content: Readable.from([Buffer.from("ddd")]) }, as);
  kept(late.fileID, first.createdAt + 3 * 60_000);
  assert.deepEqual(await movePictures({ legacy, documents: fake.documents, workspaceOf, pageSize: 2 }), { scanned: 2, moved: 1, present: 0, orphans: 1, failed: 0, resumed: true });
  assert.ok(fake.parts.get(`default/doc/${late.fileID}`));
  await sdk.database.delete(late.fileID, { ...as, request: { fileID: late.fileID } });
  opened.length = 0;
  assert.deepEqual(opened, []);
  assert.ok(sdk.records.has(first.fileID) && sdk.records.has(orphan.fileID));
  // Without the mark, as after a start without parts, the pass reads the records again, and passes over what is moved.
  await forgetPicturesMoved(sdk.database);
  assert.deepEqual(await movePictures({ legacy, documents: fake.documents, workspaceOf }), { scanned: 3, moved: 0, present: 2, orphans: 1, failed: 0 });
  assert.deepEqual(opened, []);
  // A pass with a failure leaves no mark, so the next start tries again; an empty store gets none either.
  await forgetPicturesMoved(sdk.database);
  const failing = { database: sdk.database, blobStore: { ...sdk.blobStore, open: async () => { throw new Error("unreadable"); } } };
  fake.parts.clear();
  assert.equal((await movePictures({ legacy: failing, documents: fake.documents, workspaceOf })).failed, 2);
  assert.equal(await sdk.database.get(MOVE_DONE, { userID: "x", customData: {}, request: { fileID: MOVE_DONE } }), null);
  const empty = sdkStore();
  await movePictures({ legacy: empty, documents: fake.documents, workspaceOf });
  assert.equal(empty.records.size, 0);
});

test("OD2: the pictures a content carries inline, as an import makes them, become parts, wherever each kind keeps them", async () => {
  const red = Buffer.from("red-bytes");
  const dataUrl = `data:image/png;base64,${red.toString("base64")}`;
  const sheetDrawings = { sheet1: { data: { d1: { imageSourceType: "UUID", source: "sheet-float" }, d2: { imageSourceType: "BASE64", source: dataUrl } }, order: ["d1", "d2"] } };
  const snapshot = {
    drawings: { a: { imageSourceType: "UUID", source: "doc-picture" }, c: { imageSourceType: "BASE64", source: dataUrl } },
    resources: [{ name: "SHEET_DRAWING_PLUGIN", data: JSON.stringify(sheetDrawings) }, { name: "OTHER", data: "not json" }],
    slides: { s: { elements: { m: { type: "media", source: `data:video/mp4;base64,${red.toString("base64")}` } } } },
  };
  const put: string[] = [];
  const moved = await inlinePicturesToParts(snapshot, async (bytes, mediaType) => { put.push(`${mediaType}:${Buffer.from(bytes).toString()}`); return sha256(bytes); });
  assert.equal(moved, 2, "both inline pictures name the part now");
  assert.deepEqual(put, ["image/png:red-bytes"], "the same bytes are put once, and a media element's are left as they are");
  assert.deepEqual(snapshot.drawings.c, { imageSourceType: "UUID", source: sha256(red) });
  const written = JSON.parse(snapshot.resources[0].data) as typeof sheetDrawings;
  assert.deepEqual(written.sheet1.data.d2, { imageSourceType: "UUID", source: sha256(red) });
  assert.equal(snapshot.resources[1].data, "not json");
  // A picture Drive refuses stays inline.
  const refused = { drawings: { a: { imageSourceType: "BASE64", source: dataUrl } } };
  assert.equal(await inlinePicturesToParts(refused, async () => undefined), 0);
  assert.equal(refused.drawings.a.source, dataUrl);
});

test("OD2: the picture that fills a shape, a background and a placeholder's image move both ways, and a place without a type only into a template", async () => {
  const red = Buffer.from("red-bytes"), name = sha256(red), dataUrl = `data:image/png;base64,${red.toString("base64")}`;
  const fill = (source: string, type?: string) => ({ shapeData: { shapeType: "rect", fill: { fillType: 5, fillImageSource: source, ...(type ? { fillImageSourceType: type } : {}) } } });
  /** Every place an editor keeps a picture in, with the picture named or inline. */
  const content = (source: string, type: string) => ({
    slides: { s: {
      background: { type: "image", source },
      elements: {
        shape: { type: "shape", ...fill(source, type) }, untyped: { type: "shape", ...fill(source) },
        holder: { type: "placeholder", content: { kind: "image", source } },
        framed: { type: "image", source, imageSourceType: type, ...fill(source, type) },
      },
    } },
    text: { textStyle: { textFill: { type: "picture", picture: { source, sourceType: type } } } },
    resources: [{ name: "SMART_ART", data: JSON.stringify({ art: { presentation: { shapes: { p1: fill(source, type) } } } }) }],
    // Places that have no type of their own.
    video: { type: "media", source: "https://example.com/film.mp4", poster: source },
    bullet: { listId: "l", image: { source } },
  });
  const places = 8, untyped = 2;
  assert.equal(await inlineBytes(content(name, "UUID"), async (part) => part === name ? red.length : undefined), red.length * (places + untyped));
  const template = content(name, "UUID");
  assert.equal(await partsToInline(template, async (part) => part === name ? { bytes: red, mediaType: "image/png" } : undefined), places + untyped);
  assert.ok(!JSON.stringify(template).includes(name), "nothing in the template names the source's part");
  assert.deepEqual(template.slides.s.elements.shape, { type: "shape", ...fill(dataUrl, "BASE64") });
  assert.deepEqual(template.video, { type: "media", source: "https://example.com/film.mp4", poster: dataUrl });
  // The document made from it has the picture as its own part; a place that cannot say its address is a name keeps it inline.
  const made = structuredClone(template);
  assert.equal(await inlinePicturesToParts(made, async (bytes) => sha256(bytes)), places);
  assert.deepEqual(made.slides.s.elements.shape, { type: "shape", ...fill(name, "UUID") });
  assert.deepEqual(made.slides.s.elements.untyped, { type: "shape", ...fill(name, "UUID") }, "the type is said once the address is a name");
  assert.deepEqual([made.video.poster, made.bullet.image.source], [dataUrl, dataUrl]);
  assert.ok(made.resources[0].data.includes(name));
  // Text that is under the same key and is no part of the file stays as it is.
  const link = { links: [{ source: "Coal", target: "Power" }] };
  assert.equal(await partsToInline(link, async () => undefined, { requirePictures: true }), 0);
  await assert.rejects(partsToInline(content(name, "UUID"), async () => undefined, { requirePictures: true }), /unavailable for printing/);
  assert.deepEqual(link, { links: [{ source: "Coal", target: "Power" }] });
});

test("OD2: a template carries its source's part pictures inline, which become parts of each document made from it", async () => {
  const red = Buffer.from("red-bytes");
  const name = sha256(red);
  const template = {
    drawings: { a: { imageSourceType: "UUID", source: name }, b: { imageSourceType: "UUID", source: "kept-by-the-sdk" } },
    resources: [{ name: "DOC_DRAWING_PLUGIN", data: JSON.stringify({ data: { a: { imageSourceType: "UUID", source: name } } }) }],
  };
  const read: string[] = [];
  const carried = await partsToInline(template, async (part) => { read.push(part); return part === name ? { bytes: red, mediaType: "image/png" } : undefined; });
  assert.equal(carried, 2, "the drawing and its copy in the resource");
  assert.deepEqual(read.sort(), ["kept-by-the-sdk", name].sort(), "each name is read once");
  assert.deepEqual(template.drawings.a, { imageSourceType: "BASE64", source: `data:image/png;base64,${red.toString("base64")}` });
  assert.deepEqual(template.drawings.b, { imageSourceType: "UUID", source: "kept-by-the-sdk" }, "a picture that is no part of the source stays named");
  // A document made from it: the picture becomes its own part, under the same name.
  const made = structuredClone(template);
  assert.equal(await inlinePicturesToParts(made, async (bytes) => sha256(bytes)), 2);
  assert.deepEqual(made.drawings.a, { imageSourceType: "UUID", source: name });
});

test("OD2: a tool's picture is for a draft only when an agent's change to the document is held for review", async () => {
  const { fake } = await service();
  const agent: ReturnType<typeof context> = { ...context(), actor: { ...context().actor, kind: "agent" } };
  const held = async () => ({ reason: "review" });
  const picture = { unitId: "doc", name: "red.png", contentType: "image/png", bytes: new Uint8Array(randomBytes(20)) };
  const asked = async (who: ReturnType<typeof context>, holds?: Parameters<typeof pictureParts>[1]) => {
    fake.put.length = 0;
    await pictureParts(fake.documents, holds)({ ...picture, context: who });
    return fake.put[0].part.forDraft;
  };
  assert.equal(await asked(agent, held), true);
  assert.equal(await asked(agent, async () => undefined), undefined, "its change goes into the document, so the hold is asked");
  assert.equal(await asked(agent, async () => { throw new Error("no answer"); }), undefined, "nor when the hold cannot be read");
  assert.equal(await asked(agent), undefined);
  assert.equal(await asked(context(), held), undefined, "a person's change is no worktree's");
});

test("OD2: how much a content's pictures take inline is known from their sizes, each counted as often as the content holds it", async () => {
  const name = sha256(Buffer.from("red"));
  const content = {
    drawings: { a: { imageSourceType: "UUID", source: name }, b: { imageSourceType: "BASE64", source: `data:image/png;base64,${Buffer.alloc(30).toString("base64")}` }, c: { imageSourceType: "UUID", source: "no-such-part" } },
    resources: [{ name: "DOC_DRAWING_PLUGIN", data: JSON.stringify({ data: { a: { imageSourceType: "UUID", source: name } } }) }],
  };
  const before = structuredClone(content);
  const asked: string[] = [];
  assert.equal(await inlineBytes(content, async (part) => { asked.push(part); return part === name ? 100 : undefined; }), 230);
  assert.deepEqual(asked.sort(), ["no-such-part", name].sort(), "each is asked once");
  assert.deepEqual(content, before);
});

test("OD2: an export without a document reads only pictures the caller may read", async () => {
  const sdk = sdkStore();
  const picture = (fileID: string, assign: string, source = FileSource.UnitEmbedded): FileRecord =>
    ({ fileID, name: `${fileID}.png`, size: 1, contentType: "image/png", source, assign, blobKey: `sdk/${fileID}`, createdAt: 1 });
  for (const record of [picture("mine", "doc"), picture("theirs", "elsewhere"), picture("upload", "ada", FileSource.HttpImport)]) await sdk.database.create(record, { userID: "x", customData: {}, request: { fileID: record.fileID } });
  const asked: string[] = [];
  const database = exportReadsGuarded(sdk.database, async (customData, unit) => {
    asked.push(unit);
    return (customData.context as ExecutionContext).workspace === "default" && unit === "doc";
  });
  const get = async (fileID: string, customData: Record<string, unknown>) => (await database.get(fileID, { userID: "ada", customData, request: { fileID } }))?.fileID ?? null;
  const ada = context();
  // Not an export: as before, under the file service's middleware.
  assert.equal(await get("theirs", { context: ada }), "theirs");
  // An export that named a document it checked: that document's pictures, as before.
  assert.equal(await get("mine", { context: ada, [EXPORT_READS]: "doc" }), "mine");
  assert.deepEqual(asked, []);
  // An export without one: each picture by its own document, and nothing of one the caller may not export.
  assert.equal(await get("mine", { context: ada, [EXPORT_READS]: "" }), "mine");
  assert.equal(await get("theirs", { context: ada, [EXPORT_READS]: "" }), null);
  assert.equal(await get("theirs", { context: ada, [EXPORT_READS]: "doc" }), null);
  assert.equal(await get("mine", { context: context("other", "eve"), [EXPORT_READS]: "" }), null);
  // A conversion's own files are the caller's transfer, checked by the SDK's owner rule.
  assert.equal(await get("upload", { context: ada, [EXPORT_READS]: "" }), "upload");
  assert.deepEqual(asked, ["doc", "elsewhere", "elsewhere", "doc"]);
});
