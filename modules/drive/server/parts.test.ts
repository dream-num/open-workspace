import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { FILE_PART_SHA256, filePartAddedEvent } from "@open-workspace/core/file-parts";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import type { Caller } from "@open-workspace/server-core/documents";
import { filesAccess } from "./access.ts";
import { releasing, sweepBlobs, SWEEP_GRACE } from "./blobs.ts";
import { memoryFiles } from "./memory.ts";
import { partsOf, stageParts } from "./parts.ts";

/*
 * The parts of a file (OD1, decision 0093) on Drive's own rules, with the catalog and the store of bytes in memory.
 * Through HTTP and MCP, on both databases, with the authorization service, the quota, Trash, locks and copies of the
 * composed server, the same is tested in apps/api/src/file-parts.test.ts.
 */

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const ada: Caller = { workspace: "default", user: "ada" };
const grace: Caller = { workspace: "default", user: "grace" };
const elsewhere: Caller = { workspace: "other", user: "ada" };
const entry = (id: string, more: Partial<WorkspaceFile> = {}): WorkspaceFile => ({ id, name: id, kind: "doc", parentId: null, createdAt: 1, modifiedAt: 1, ...more });

async function refused(promise: Promise<unknown>) {
  try { await promise; } catch (error) {
    if (error instanceof WorkspaceError) return { code: error.code, message: error.message, detail: error.toBody().detail as Record<string, unknown> | undefined };
    throw error;
  }
  assert.fail("it was not refused");
}

async function* chunked(bytes: Uint8Array, size = 7) {
  for (let offset = 0; offset < bytes.length; offset += size) yield bytes.subarray(offset, offset + size);
}

async function setup(limits = { maxBytes: 1024, maxCount: 3 }) {
  const memory = memoryBlobStores().area("blobs");
  const base = memoryFiles();
  const release = async (keys: string[]) => {
    const named = new Set(await base.referencedBlobs(keys));
    for (const key of keys) if (!named.has(key)) await memory.remove(key);
  };
  const repository = releasing(base, release);
  const events: { type: string; data: Record<string, unknown>; subject: string }[] = [];
  const asked: { bytes: number; file?: string }[] = [];
  const state = { locked: false, held: false, quota: Infinity, clock: 1000 };
  const parts = partsOf({
    repository, access: filesAccess(repository, undefined), blobs: memory, release, limits: async () => limits,
    announce: async (_caller, type, data, subject) => { events.push({ type, data, subject }); },
    checkQuota: async (_caller, target, bytes) => {
      asked.push({ bytes, file: target.fileId });
      if (bytes > state.quota) throw new WorkspaceError("forbidden", "The storage is full.");
    },
    approvals: { assertUnlocked: async () => { if (state.locked) throw new WorkspaceError("conflict", "The file is locked."); } },
    heldForReview: async () => { if (state.held) throw new WorkspaceError("conflict", "Agent changes need review."); },
    now: () => state.clock++,
  });
  await base.put("default", "ada", entry("doc"));
  await base.put("default", "ada", entry("folder", { kind: "folder" }));
  const keys = async () => { const found: string[] = []; for await (const object of memory.list()) found.push(object.key); return found.sort(); };
  const bytesAt = async (key: string) => { const chunks: Buffer[] = []; for await (const chunk of await memory.read(key)) chunks.push(Buffer.from(chunk as Uint8Array)); return Buffer.concat(chunks); };
  return { parts, base, repository, memory, events, asked, state, keys, bytesAt, release };
}

test("OD1: a part is written once under the hash of its bytes, whole or as a stream, and the same bytes again answer it", async () => {
  const { parts, events, asked, keys, bytesAt } = await setup();
  const picture = randomBytes(300);
  const first = await parts.put(ada, "doc", { bytes: picture, mediaType: "Image/PNG; q=1", fileName: "C:\\pictures\\logo.png" });
  assert.equal(first.added, true);
  assert.equal(first.part.name, sha256(picture));
  assert.ok(FILE_PART_SHA256.test(first.part.name));
  assert.deepEqual({ ...first.part, blob: "" }, { fileId: "doc", name: sha256(picture), sha256: sha256(picture), size: 300, mediaType: "image/png", fileName: "logo.png", blob: "", createdBy: "ada", createdAt: 1000 });
  assert.deepEqual(await bytesAt(first.part.blob), picture);
  assert.deepEqual(events, [{ type: filePartAddedEvent.type, subject: "doc", data: { id: "doc", kind: "doc", name: sha256(picture), sha256: sha256(picture), size: 300, mediaType: "image/png" } }]);
  assert.deepEqual(asked, [{ bytes: 300, file: "doc" }]);

  // The same bytes again, whole and as a stream of unknown length: the part there is, nothing stored, nobody told.
  for (const bytes of [picture, chunked(picture)]) {
    const again = await parts.put(ada, "doc", { bytes, mediaType: "image/jpeg", fileName: "other.jpg" });
    assert.equal(again.added, false);
    assert.deepEqual(again.part, first.part, "what the part was written with stays");
  }
  assert.equal(events.length, 1);
  assert.equal(asked.length, 1, "bytes the file has cost nothing");
  assert.deepEqual(await keys(), [first.part.blob]);

  // Other bytes are another part, named by their own hash; a stream is counted as it arrives.
  const second = randomBytes(64);
  const streamed = await parts.put(ada, "doc", { bytes: chunked(second), mediaType: "" });
  assert.equal(streamed.added, true);
  assert.equal(streamed.part.name, sha256(second));
  assert.equal(streamed.part.size, 64);
  assert.equal(streamed.part.mediaType, "application/octet-stream");
  assert.equal(streamed.part.fileName, undefined);
  assert.deepEqual(await bytesAt(streamed.part.blob), second);
  assert.deepEqual(asked.at(-1), { bytes: 64, file: "doc" }, "bytes that were not announced are asked of the quota once counted");
  assert.deepEqual((await parts.list(ada, "doc")).map((part) => part.name), [sha256(picture), sha256(second)]);
  assert.deepEqual(Object.keys((await parts.list(ada, "doc"))[0]).sort(), ["createdAt", "fileName", "mediaType", "name", "sha256", "size"], "the key of the bytes and who wrote them are not told");
  assert.equal((await parts.get(ada, "doc", sha256(second))).blob, streamed.part.blob);
  assert.equal((await refused(parts.get(ada, "doc", "f".repeat(64)))).code, "not_found");
  assert.equal((await refused(parts.get(ada, "doc", "../doc"))).code, "not_found");
});

test("OD1: a name a server module gave is written once too: the same bytes answer it, other bytes are refused", async () => {
  const { parts, keys } = await setup();
  const [bytes, other] = [randomBytes(40), randomBytes(41)];
  const named = await parts.port.putPart(ada, "doc", { bytes, mediaType: "image/png", name: "4f0d9d0c-6d6b-4c53-9a0e-3d2f6f0a8a11" });
  assert.equal(named.name, "4f0d9d0c-6d6b-4c53-9a0e-3d2f6f0a8a11");
  assert.equal(named.sha256, sha256(bytes));
  assert.deepEqual(await parts.port.putPart(ada, "doc", { bytes: chunked(bytes), mediaType: "image/png", name: named.name }), named);
  for (const again of [other, chunked(other)]) {
    const conflict = await refused(parts.port.putPart(ada, "doc", { bytes: again, mediaType: "image/png", name: named.name }));
    assert.equal(conflict.code, "conflict");
    assert.deepEqual(conflict.detail, { reason: "part_exists" });
  }
  assert.equal((await keys()).length, 1, "the refused bytes are not kept");
  // The same bytes under their hash are a second part of the file, with bytes of its own.
  assert.equal((await parts.port.putPart(ada, "doc", { bytes, mediaType: "image/png" })).name, sha256(bytes));
  assert.equal((await keys()).length, 2);
  // A name of the shape of a hash is the hash of the bytes, whole or as a stream; nothing of a refused one is kept.
  for (const again of [bytes, chunked(bytes)]) {
    const misnamed = await refused(parts.port.putPart(ada, "doc", { bytes: again, mediaType: "image/png", name: "f".repeat(64) }));
    assert.equal(misnamed.code, "invalid_input");
    assert.deepEqual(misnamed.detail, { reason: "name_not_hash" });
  }
  assert.equal((await parts.port.putPart(ada, "doc", { bytes: chunked(bytes), mediaType: "image/png", name: sha256(bytes) })).name, sha256(bytes));
  assert.equal((await keys()).length, 2);
  for (const name of ["", ".hidden", "a/b", "x".repeat(129)]) {
    assert.equal((await refused(parts.port.putPart(ada, "doc", { bytes, mediaType: "image/png", name }))).code, "invalid_input", name);
  }
  // The port answers the part with the key of its bytes, and nothing for a name the file does not have.
  const read = await parts.port.part(ada, "doc", named.name);
  assert.deepEqual({ ...read, key: "" }, { ...named, key: "" });
  assert.ok(read?.key);
  assert.equal(await parts.port.part(ada, "doc", "no-such-part"), undefined);
  assert.equal(await parts.port.part(ada, "doc", "a/b"), undefined);
});

test("OD1: a part is held to the largest part, to the most parts of a file and to the quota, and a refused one leaves nothing", async () => {
  const { parts, state, events, keys, asked } = await setup({ maxBytes: 100, maxCount: 2 });
  for (const bytes of [randomBytes(101), chunked(randomBytes(101))]) {
    const large = await refused(parts.put(ada, "doc", { bytes, mediaType: "image/png" }));
    assert.equal(large.code, "invalid_input");
    assert.deepEqual(large.detail, { reason: "too_large", limit: 100 });
  }
  // A stream announced larger than the limit is refused before its first byte.
  let read = false;
  const announced = await refused(parts.put(ada, "doc", { bytes: (async function* () { read = true; yield randomBytes(4); })(), size: 101, mediaType: "image/png" }));
  assert.deepEqual(announced.detail, { reason: "too_large", limit: 100 });
  assert.equal(read, false);
  assert.equal((await refused(parts.put(ada, "doc", { bytes: chunked(randomBytes(10)), size: 11, mediaType: "image/png" }))).code, "invalid_input", "the bytes are as many as were announced");
  assert.equal((await refused(parts.put(ada, "doc", { bytes: new Uint8Array(0), mediaType: "image/png" }))).code, "invalid_input");
  assert.equal((await refused(parts.put(ada, "doc", { bytes: chunked(new Uint8Array(0)), mediaType: "image/png" }))).code, "invalid_input");
  assert.deepEqual(await keys(), []);
  assert.deepEqual(asked, [{ bytes: 11, file: "doc" }], "only what could be taken was asked of the quota");

  // The quota refuses before the bytes when they are announced, and after them when they are not.
  state.quota = 50;
  assert.equal((await refused(parts.put(ada, "doc", { bytes: randomBytes(60), mediaType: "image/png" }))).code, "forbidden");
  assert.equal((await refused(parts.put(ada, "doc", { bytes: chunked(randomBytes(60)), mediaType: "image/png" }))).code, "forbidden");
  assert.equal((await refused(parts.put(ada, "doc", { bytes: chunked(randomBytes(60)), size: 60, mediaType: "image/png" }))).code, "forbidden");
  assert.deepEqual(await keys(), []);
  assert.deepEqual(events, []);
  // Bytes the file already has cost nothing, so they are answered with the storage full, however they arrive.
  state.quota = Infinity;
  const had = randomBytes(60);
  const kept = await parts.put(ada, "doc", { bytes: had, mediaType: "image/png" });
  state.quota = 0;
  for (const bytes of [had, chunked(had)]) assert.deepEqual((await parts.put(ada, "doc", { bytes, mediaType: "image/png" })).part, kept.part);
  assert.deepEqual(await parts.put(ada, "doc", { bytes: chunked(had), size: 60, mediaType: "image/png" }), { part: kept.part, added: false });
  assert.deepEqual(await keys(), [kept.part.blob]);
  state.quota = Infinity;

  const [one, two] = [had, randomBytes(1)];
  await parts.put(ada, "doc", { bytes: chunked(two), mediaType: "image/png" });
  for (const bytes of [randomBytes(5), chunked(randomBytes(5))]) {
    const many = await refused(parts.put(ada, "doc", { bytes, mediaType: "image/png" }));
    assert.equal(many.code, "conflict");
    assert.deepEqual(many.detail, { reason: "too_many_parts", limit: 2 });
  }
  // A full file still answers the parts it has.
  assert.equal((await parts.put(ada, "doc", { bytes: one, mediaType: "image/png" })).added, false);
  assert.equal((await parts.put(ada, "doc", { bytes: chunked(two), mediaType: "image/png" })).added, false);
  assert.equal((await keys()).length, 2);
  assert.equal(events.length, 2);
});

test("OD1: a part is read and written under its file's own access, and a locked, held or trashed file, a folder and another organization take none", async () => {
  const { parts, base, state, keys } = await setup();
  const bytes = randomBytes(20);
  const made = await parts.put(ada, "doc", { bytes, mediaType: "image/png" });

  // Someone the file is not shared with, and the same person in another organization, reach nothing of it.
  for (const stranger of [grace, elsewhere]) {
    for (const attempt of [parts.put(stranger, "doc", { bytes: randomBytes(5), mediaType: "image/png" }), parts.list(stranger, "doc"), parts.get(stranger, "doc", made.part.name), parts.readable(stranger, "doc")]) {
      assert.ok(["forbidden", "not_found"].includes((await refused(attempt)).code));
    }
    assert.deepEqual(await parts.port.parts(stranger, "doc"), []);
    assert.equal(await parts.port.part(stranger, "doc", made.part.name), undefined);
    assert.ok(["forbidden", "not_found"].includes((await refused(parts.port.putPart(stranger, "doc", { bytes: randomBytes(5), mediaType: "image/png" }))).code));
  }
  assert.ok(["forbidden", "not_found"].includes((await refused(parts.put(ada, "no-such-file", { bytes, mediaType: "image/png" }))).code));

  // A folder owns no parts, and neither does a file kept at an outside source, which only reads here.
  assert.equal((await refused(parts.put(ada, "folder", { bytes, mediaType: "image/png" }))).code, "invalid_input");
  await base.put("default", "ada", entry("mounted", { kind: "upload", source: { provider: "nextcloud", id: "remote-1" } }));
  assert.equal((await refused(parts.put(ada, "mounted", { bytes, mediaType: "image/png" }))).code, "forbidden");

  // A locked file and one whose agent changes need review take no part, and still show the parts they have.
  state.locked = true;
  assert.equal((await refused(parts.put(ada, "doc", { bytes: randomBytes(5), mediaType: "image/png" }))).message, "The file is locked.");
  assert.equal((await parts.list(ada, "doc")).length, 1);
  state.locked = false;
  state.held = true;
  assert.equal((await refused(parts.put(ada, "doc", { bytes: randomBytes(5), mediaType: "image/png" }))).message, "Agent changes need review.");
  state.held = false;
  // Put under review while the bytes arrive, it takes none either, and nothing of them is kept.
  const arriving = (async function* () { yield randomBytes(5); state.held = true; })();
  assert.equal((await refused(parts.put(ada, "doc", { bytes: arriving, mediaType: "image/png" }))).message, "Agent changes need review.");
  state.held = false;
  assert.equal((await keys()).length, 1);

  // In Trash, directly or inside a folder that is, a file takes no part and shows none; restored, it has them all.
  await base.put("default", "ada", entry("inside", { parentId: "folder" }));
  const inside = await parts.put(ada, "inside", { bytes, mediaType: "image/png" });
  await base.put("default", "ada", entry("doc", { trashedAt: 5 }));
  await base.put("default", "ada", entry("folder", { kind: "folder", trashedAt: 5 }));
  for (const [file, name] of [["doc", made.part.name], ["inside", inside.part.name]] as const) {
    for (const attempt of [parts.put(ada, file, { bytes: randomBytes(5), mediaType: "image/png" }), parts.put(ada, file, { bytes, mediaType: "image/png" }), parts.list(ada, file), parts.get(ada, file, name)]) {
      const trashed = await refused(attempt);
      assert.equal(trashed.code, "conflict");
      assert.deepEqual(trashed.detail, { reason: "trashed" });
    }
    assert.deepEqual(await parts.port.parts(ada, file), []);
    assert.equal(await parts.port.part(ada, file, name), undefined);
  }
  assert.equal((await keys()).length, 2, "Trash keeps the bytes");
  await base.put("default", "ada", entry("doc"));
  assert.deepEqual((await parts.list(ada, "doc")).map((part) => part.name), [made.part.name]);
});

test("OD1: parts go with their file and only with it, and the cleanup of the store of bytes keeps what a part names", async () => {
  const { parts, base, repository, memory, keys } = await setup();
  const first = await parts.put(ada, "doc", { bytes: randomBytes(30), mediaType: "image/png" });
  const second = await parts.put(ada, "doc", { bytes: randomBytes(31), mediaType: "image/png" });
  await base.put("default", "ada", entry("other"));
  const kept = await parts.put(ada, "other", { bytes: randomBytes(32), mediaType: "image/png" });
  // Bytes nothing names, left by a process that ended at the wrong moment.
  const stray = await memory.begin("doc.stray");
  await stray.write([randomBytes(3)], { final: true });
  await stray.commit();

  // Long after they were written, the sweep removes the stray bytes and no part's.
  const swept = await sweepBlobs({ repository: base, blobs: memory, now: Date.now() + 10 * SWEEP_GRACE });
  assert.equal(swept.removed, 1);
  assert.deepEqual(await keys(), [first.part.blob, second.part.blob, kept.part.blob].sort());

  // Deleted for good, the file takes its parts' rows and bytes along; another file's stay.
  await repository.atomically(async (store) => { await store.remove("default", ["doc"]); });
  assert.deepEqual(await base.parts("default", "doc"), []);
  assert.deepEqual(await keys(), [kept.part.blob]);
  // A removal that fails removes nothing.
  await assert.rejects(repository.atomically(async (store) => { await store.remove("default", ["other"]); throw new Error("the change failed"); }), /the change failed/);
  assert.deepEqual(await keys(), [kept.part.blob]);
  assert.equal((await parts.list(ada, "other")).length, 1);
});

test("OD1: a copy of a file owns copies of its parts, under keys of its own, unless the source gained a part meanwhile", async () => {
  const { parts, base, repository, memory, keys, bytesAt, release } = await setup();
  const [one, two] = [randomBytes(30), randomBytes(31)];
  const first = await parts.put(ada, "doc", { bytes: one, mediaType: "image/png", fileName: "one.png" });
  await parts.port.putPart(ada, "doc", { bytes: two, mediaType: "image/jpeg", name: "second" });
  await base.put("default", "grace", entry("copy"));
  const source = await base.parts("default", "doc");
  const staged = await stageParts({ blobs: memory, workspace: "default", source, sourceId: "doc", target: "copy", by: "grace" });
  assert.equal(staged.keys.length, 2);
  await repository.atomically((store) => staged.commit(store));
  const copied = await base.parts("default", "copy");
  assert.deepEqual(copied.map(({ name, sha256: hash, size, mediaType, fileName, createdBy, createdAt }) => ({ name, hash, size, mediaType, fileName, createdBy, createdAt })), [
    { name: first.part.name, hash: sha256(one), size: 30, mediaType: "image/png", fileName: "one.png", createdBy: "grace", createdAt: 1000 },
    { name: "second", hash: sha256(two), size: 31, mediaType: "image/jpeg", fileName: undefined, createdBy: "grace", createdAt: 1001 },
  ]);
  assert.deepEqual(await bytesAt(copied[0].blob), one);
  assert.ok(source.every((part) => !staged.keys.includes(part.blob)), "no two rows name one object");
  // The original deleted, the copy still reads its parts.
  await repository.atomically(async (store) => { await store.remove("default", ["doc"]); });
  assert.deepEqual(await bytesAt(copied[1].blob), two);
  assert.deepEqual(await keys(), staged.keys.slice().sort());

  // A source that gained a part between the reading and the copy's transaction refuses the copy, which then leaves nothing.
  await base.put("default", "grace", entry("late"));
  const before = await base.parts("default", "copy");
  const late = await stageParts({ blobs: memory, workspace: "default", source: before, sourceId: "copy", target: "late", by: "grace" });
  await parts.put(grace, "copy", { bytes: randomBytes(9), mediaType: "image/png" });
  const changed = await refused(repository.atomically((store) => late.commit(store)));
  assert.equal(changed.code, "conflict");
  await release(late.keys);
  assert.deepEqual(await base.parts("default", "late"), []);
  assert.equal((await keys()).length, 3);
});

test("OD2: bytes a module kept for a file before parts move onto a part under their name, whatever the file's state, once", async () => {
  const { parts, base, events, asked, state, keys, bytesAt } = await setup({ maxBytes: 16, maxCount: 1 });
  const picture = randomBytes(40);
  const name = "6f9619ff-8b86-d011-b42d-00cf4fc964ff";
  // A locked file over its limits, in Trash, takes the bytes all the same: they were the file's already.
  state.locked = true;
  state.quota = 0;
  await base.put("default", "ada", entry("trashed", { trashedAt: 5 }));
  const adopted = await parts.port.adoptPart("default", "trashed", { bytes: chunked(picture), mediaType: "image/png", name, fileName: "a.png", by: "workspace", createdAt: 77 });
  assert.deepEqual(adopted, { name, sha256: sha256(picture), size: 40, mediaType: "image/png", fileName: "a.png", createdAt: 77 });
  assert.deepEqual(events, [], "nobody is told of stored data moving forward");
  assert.deepEqual(asked, [], "no quota is asked");
  const found = await parts.port.partEntry("default", "trashed", name);
  assert.ok(found);
  assert.deepEqual(await bytesAt(found.key), picture);
  // Again: the part there is; other bytes under the name are refused; nothing is left behind either way.
  assert.deepEqual(await parts.port.adoptPart("default", "trashed", { bytes: picture, mediaType: "image/png", name, by: "workspace" }), adopted);
  assert.equal((await refused(parts.port.adoptPart("default", "trashed", { bytes: randomBytes(40), mediaType: "image/png", name, by: "workspace" }))).code, "conflict");
  assert.deepEqual(await keys(), [found.key]);
  // A file the organization does not have takes nothing; a name of a hash must be the hash of the bytes.
  assert.equal(await parts.port.adoptPart("other", "trashed", { bytes: picture, mediaType: "image/png", name: "x1", by: "workspace" }), undefined);
  assert.equal((await refused(parts.port.adoptPart("default", "doc", { bytes: picture, mediaType: "image/png", name: sha256(randomBytes(3)), by: "workspace" }))).code, "invalid_input");
  assert.deepEqual(await keys(), [found.key]);
  // Whoever may see it: the entry grants nothing, and answers nothing for a name the file has not or another organization.
  assert.equal(await parts.port.partEntry("default", "doc", name), undefined);
  assert.equal(await parts.port.partEntry("other", "trashed", name), undefined);
  assert.equal(await parts.port.partEntry("default", "trashed", "../x"), undefined);
});

test("OD2: an agent's part for content kept in a worktree is taken although agent changes need review, and nothing else is waived", async () => {
  const { parts, state } = await setup();
  state.held = true;
  const picture = randomBytes(30);
  assert.equal((await refused(parts.put(ada, "doc", { bytes: picture, mediaType: "image/png" }))).code, "conflict", "held for review, as before");
  const kept = await parts.put(ada, "doc", { bytes: picture, mediaType: "image/png", forDraft: true });
  assert.equal(kept.added, true);
  state.locked = true;
  assert.equal((await refused(parts.put(ada, "doc", { bytes: randomBytes(30), mediaType: "image/png", forDraft: true }))).code, "conflict", "a lock still holds");
  state.locked = false;
  state.quota = 0;
  assert.equal((await refused(parts.put(ada, "doc", { bytes: randomBytes(30), mediaType: "image/png", forDraft: true }))).code, "forbidden", "the quota still holds");
});

test("OD2: which parts a file's content uses is asked of the reader of its kind, and nothing answers for a kind nobody reads", async () => {
  const { base } = await setup();
  await base.put("default", "ada", entry("sheet", { kind: "sheet" }));
  const { partsInUseReaders } = await import("./parts.ts");
  const kept: { owner: string; body: string }[] = [];
  const readers = partsInUseReaders(async (workspace, id) => (await base.catalog(workspace, [id])).find((file) => file.id === id)?.kind, async () => kept, () => 1000);
  const asked: string[] = [];
  readers.register(["doc", "smartdoc"], async (workspace, id) => { asked.push(`${workspace}/${id}`); return { names: ["a"], revision: 3, drafts: ["w"] }; });
  assert.throws(() => readers.register(["smartdoc", "slide"], async () => undefined), /smartdoc/);
  assert.deepEqual(await readers.inUse("default", "doc"), { names: ["a"], revision: 3, drafts: ["w"], keptDrafts: [], readAt: 1000 });
  assert.equal(await readers.inUse("default", "sheet"), undefined);
  assert.equal(await readers.inUse("default", "missing"), undefined);
  assert.deepEqual(asked, ["default/doc"]);
  // A person's draft Drive keeps is read by the content's module: its names are in use too.
  kept.push({ owner: "grace", body: JSON.stringify({ picture: "b" }) });
  assert.equal(await readers.inUse("default", "doc"), undefined, "a module that reads no content handed over cannot answer for a file with a kept draft");
  readers.register(["sheet"], async () => ({ names: ["a"], revision: 4, drafts: [] }), async (kind, content) => kind === "sheet" ? [(content as { picture: string }).picture] : []);
  await base.put("default", "ada", entry("book", { kind: "sheet" }));
  assert.deepEqual(await readers.inUse("default", "book"), { names: ["a", "b"], revision: 4, drafts: [], keptDrafts: ["grace"], readAt: 1000 });
  kept.push({ owner: "lee", body: "not json" });
  assert.equal(await readers.inUse("default", "book"), undefined, "a draft that cannot be read cannot be judged");
});
