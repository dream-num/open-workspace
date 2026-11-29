import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import type { BlobStorage, PendingBlob } from "@open-workspace/server-core/storage";
import type { Caller } from "@open-workspace/server-core/documents";
import { fileWriter } from "./projects.ts";
import { filesAccess } from "./access.ts";
import { releasing, sweepBlobs, SWEEP_GRACE, UPLOAD_LIFETIME } from "./blobs.ts";
import { memoryFiles } from "./memory.ts";
import { sweepUploads, uploadsOf } from "./uploads.ts";

/*
 * Resumable uploads (K4) on Drive's own rules, with the store in memory: as the data directory, which keeps every
 * byte it is sent, and as an object store, which keeps whole parts only until the last write. Through HTTP and MCP,
 * on both databases and on both real stores, the same is tested in apps/api/src/uploads.test.ts.
 */

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const ada: Caller = { workspace: "default", user: "ada" };
const grace: Caller = { workspace: "default", user: "grace" };
const elsewhere: Caller = { workspace: "other", user: "ada" };

/** An area that keeps whole parts of `granularity` bytes until the last write, as an S3 store does. */
function inParts(area: BlobStorage, granularity: number): BlobStorage {
  const wrap = (pending: PendingBlob): PendingBlob => ({
    get state() { return pending.state; },
    async write(bytes, options) {
      const kept: Uint8Array[] = [];
      let complete = false;
      try {
        for await (const chunk of bytes) kept.push(chunk);
        complete = true;
      } finally {
        // What broke off keeps the whole parts that arrived before it; the last write keeps everything.
        const all = Buffer.concat(kept);
        const last = Boolean(options?.final && complete);
        const whole = last ? all : all.subarray(0, Math.floor(all.length / granularity) * granularity);
        if (whole.length) await pending.write([whole], last ? options : undefined);
      }
      return pending.state;
    },
    commit: (expect) => pending.commit(expect),
    abort: () => pending.abort(),
  });
  return { ...area, granularity, begin: async (key) => wrap(await area.begin(key)), resume: async (state) => wrap(await area.resume(state)) };
}

async function* breaksOff(bytes: Uint8Array, after: number) {
  yield bytes.subarray(0, after);
  throw new Error("The connection dropped.");
}

async function refused(promise: Promise<unknown>) {
  try { await promise; } catch (error) {
    if (error instanceof WorkspaceError) return { code: error.code, message: error.message, detail: error.toBody().detail as Record<string, unknown> | undefined };
    throw error;
  }
  assert.fail("it was not refused");
}

function setup(granularity = 1, limit = 64 * 1024 * 1024) {
  const stores = memoryBlobStores();
  const memory = stores.area("blobs");
  const blobs = granularity === 1 ? memory : inParts(memory, granularity);
  const base = memoryFiles();
  const release = async (keys: string[]) => {
    const named = new Set(await base.referencedBlobs(keys));
    for (const key of keys) if (!named.has(key)) await memory.remove(key);
  };
  const repository = releasing(base, release);
  const events: { type: string; data: Record<string, unknown> }[] = [];
  const settings = { limit };
  const access = filesAccess(repository, undefined);
  const uploads = uploadsOf({ putNewFile: fileWriter(async () => true), repository, access, blobs, release, largest: async () => settings.limit, announce: async (_caller, type, data) => { events.push({ type, data }); } });
  const keys = async () => { const found: string[] = []; for await (const object of memory.list()) found.push(object.key); return found; };
  const bytesOf = async (id: string) => {
    const stored = await base.content("default", id);
    const chunks: Buffer[] = [];
    for await (const chunk of await memory.read(stored!.blob!)) chunks.push(Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks);
  };
  return { uploads, repository: base, blobs, memory, events, settings, keys, bytesOf };
}

for (const [store, granularity] of [["the data directory", 1], ["an object store", 4096]] as const) {
  test(`K4 on ${store}: an upload broken off at half goes on from there`, async () => {
    const { uploads, events, bytesOf, keys } = setup(granularity);
    const bytes = randomBytes(granularity * 6 + 1234);
    const session = await uploads.start(ada, { name: "Survey.bin", mediaType: "application/octet-stream", size: bytes.length, sha256: sha256(bytes) });
    assert.equal(session.offset, 0);
    assert.equal(session.partSize, granularity);
    assert.equal(session.finished, false);
    assert.match(session.id, /^[A-Za-z0-9_-]{43}$/);

    // The whole file as one part, broken off just past the half.
    const half = Math.floor(bytes.length / 2) + 7;
    await assert.rejects(uploads.append(ada, session.id, 0, bytes.length, breaksOff(bytes, half)), /dropped/);
    const after = await uploads.status(ada, session.id);
    assert.equal(after.offset, granularity === 1 ? half : Math.floor(half / granularity) * granularity);
    assert.ok(after.offset > 0);

    // The rest, from where the server says it stopped: nothing before it is sent again.
    const done = await uploads.append(ada, session.id, after.offset, bytes.length - after.offset, [bytes.subarray(after.offset)] as unknown as AsyncIterable<Uint8Array>);
    assert.equal(done.session.finished, true);
    assert.equal(done.session.offset, bytes.length);
    assert.ok(done.file);
    assert.equal(done.file.name, "Survey.bin");
    assert.equal(done.file.size, bytes.length);
    assert.equal(done.file.id, session.fileId);
    assert.deepEqual(await bytesOf(session.fileId), bytes);
    assert.deepEqual(events.map((event) => event.type), ["files.file.created", "files.file.saved"]);
    assert.equal((await keys()).length, 1);
  });

  test(`K4 on ${store}: a part sent twice is kept once, and the last part sent again makes the file once`, async () => {
    const { uploads, events, repository, bytesOf } = setup(granularity);
    const bytes = randomBytes(granularity * 4 + 10);
    const part = granularity * 2;
    const session = await uploads.start(ada, { name: "Twice.bin", size: bytes.length, sha256: sha256(bytes) });
    const first = await uploads.append(ada, session.id, 0, part, [bytes.subarray(0, part)] as unknown as AsyncIterable<Uint8Array>);
    assert.equal(first.session.offset, part);
    // The answer was lost and the part comes again: refused with the offset kept, and nothing is written twice.
    const again = await refused(uploads.append(ada, session.id, 0, part, [bytes.subarray(0, part)] as unknown as AsyncIterable<Uint8Array>));
    assert.equal(again.code, "conflict");
    assert.deepEqual(again.detail, { reason: "offset", offset: part });
    assert.equal((await uploads.status(ada, session.id)).offset, part);
    const rest = bytes.subarray(part);
    const done = await uploads.append(ada, session.id, part, rest.length, [rest] as unknown as AsyncIterable<Uint8Array>);
    const repeated = await uploads.append(ada, session.id, part, rest.length, [rest] as unknown as AsyncIterable<Uint8Array>);
    assert.equal(repeated.file?.id, done.file?.id);
    assert.equal((await repository.list("default", "ada")).length, 1);
    assert.equal(events.filter((event) => event.type === "files.file.created").length, 1);
    assert.deepEqual(await bytesOf(session.fileId), bytes);
  });

  test(`K4 on ${store}: a wrong checksum or size is refused, and nothing of it is kept`, async () => {
    const { uploads, repository, keys } = setup(granularity);
    const bytes = randomBytes(granularity * 2 + 5);
    const session = await uploads.start(ada, { name: "Wrong.bin", size: bytes.length, sha256: sha256(randomBytes(10)) });
    const wrong = await refused(uploads.append(ada, session.id, 0, bytes.length, [bytes] as unknown as AsyncIterable<Uint8Array>));
    assert.equal(wrong.code, "invalid_input");
    assert.match(wrong.message, /SHA-256/);
    assert.equal((await refused(uploads.status(ada, session.id))).code, "not_found");
    assert.deepEqual(await repository.list("default", "ada"), []);
    assert.deepEqual(await keys(), []);

    const sized = await uploads.start(ada, { name: "Sized.bin", size: bytes.length, sha256: sha256(bytes) });
    assert.equal((await refused(uploads.append(ada, sized.id, 0, bytes.length + 1, [bytes] as unknown as AsyncIterable<Uint8Array>))).code, "invalid_input");
    // A part that says more than it carries ends early, and is not the file.
    const short = await refused(uploads.append(ada, sized.id, 0, bytes.length, [bytes.subarray(0, granularity)] as unknown as AsyncIterable<Uint8Array>));
    assert.equal(short.code, "invalid_input");
    // What arrived of it is kept, a whole part on an object store.
    assert.equal((await uploads.status(ada, sized.id)).offset, granularity);
    if (granularity > 1) {
      const odd = await refused(uploads.append(ada, sized.id, 0, granularity + 1, [bytes.subarray(0, granularity + 1)] as unknown as AsyncIterable<Uint8Array>));
      assert.match(odd.message, new RegExp(`multiple of ${granularity} bytes`));
    }
  });
}

test("K4: only the caller who started an upload finds it, adds to it or gives it up", async () => {
  const { uploads } = setup();
  const bytes = randomBytes(100);
  const session = await uploads.start(ada, { name: "Mine.bin", size: bytes.length, sha256: sha256(bytes) });
  for (const someone of [grace, elsewhere]) {
    assert.equal((await refused(uploads.status(someone, session.id))).code, "not_found");
    assert.equal((await refused(uploads.append(someone, session.id, 0, bytes.length, [bytes] as unknown as AsyncIterable<Uint8Array>))).code, "not_found");
    assert.equal((await refused(uploads.cancel(someone, session.id))).code, "not_found");
  }
  assert.equal((await refused(uploads.status(ada, "not-an-upload"))).code, "not_found");
  // Ids are 256 random bits, never the same twice.
  const other = await uploads.start(ada, { name: "Mine.bin", size: bytes.length, sha256: sha256(bytes) });
  assert.notEqual(other.id, session.id);
  assert.equal(Buffer.from(other.id, "base64url").length, 32);
  // Cancelled, it is gone and what was sent goes with it.
  await uploads.append(ada, session.id, 0, 50, [bytes.subarray(0, 50)] as unknown as AsyncIterable<Uint8Array>);
  assert.deepEqual(await uploads.cancel(ada, session.id), { id: session.id, cancelled: true });
  assert.equal((await refused(uploads.status(ada, session.id))).code, "not_found");
});

test("K4: one request writes to an upload at a time", async () => {
  const { uploads, repository } = setup();
  const bytes = randomBytes(100);
  const session = await uploads.start(ada, { name: "Busy.bin", size: bytes.length, sha256: sha256(bytes) });
  assert.equal(await repository.claimUpload("default", session.id, "another-request", Date.now(), Date.now() + 60_000), true);
  const busy = await refused(uploads.append(ada, session.id, 0, bytes.length, [bytes] as unknown as AsyncIterable<Uint8Array>));
  assert.equal(busy.code, "conflict");
  assert.deepEqual(busy.detail, { reason: "locked" });
  await repository.recordUpload("default", session.id, "another-request", { received: 0, pending: (await repository.upload("default", session.id))!.pending });
  assert.equal((await uploads.append(ada, session.id, 0, bytes.length, [bytes] as unknown as AsyncIterable<Uint8Array>)).session.finished, true);
});

test("K4: the largest upload is asked when an upload starts and again before it becomes the file's", async () => {
  const { uploads, settings, repository, keys } = setup(1, 1000);
  const bytes = randomBytes(800);
  const tooLarge = await refused(uploads.start(ada, { name: "Big.bin", size: 1001, sha256: sha256(bytes) }));
  assert.deepEqual([tooLarge.code, tooLarge.detail?.reason], ["invalid_input", "too_large"]);
  const session = await uploads.start(ada, { name: "Big.bin", size: bytes.length, sha256: sha256(bytes) });
  await uploads.append(ada, session.id, 0, 400, [bytes.subarray(0, 400)] as unknown as AsyncIterable<Uint8Array>);
  settings.limit = 500;
  const lowered = await refused(uploads.append(ada, session.id, 400, 400, [bytes.subarray(400)] as unknown as AsyncIterable<Uint8Array>));
  assert.equal(lowered.detail?.reason, "too_large");
  assert.equal((await refused(uploads.status(ada, session.id))).code, "not_found");
  assert.deepEqual(await repository.list("default", "ada"), []);
  assert.deepEqual(await keys(), []);
});

test("K4: an upload replaces the bytes of a file its caller may edit, and is refused one they may not", async () => {
  const { uploads, repository, bytesOf, events } = setup();
  await repository.put("default", "ada", { id: "notes", name: "Notes.txt", kind: "upload", parentId: null, createdAt: 1, modifiedAt: 1, mediaType: "text/plain" });
  await repository.put("default", "ada", { id: "plans", name: "Plans", kind: "folder", parentId: null, createdAt: 1, modifiedAt: 1 });
  const bytes = Buffer.from("Second reading of the north field.");
  assert.equal((await refused(uploads.start(grace, { file: "notes", size: bytes.length, sha256: sha256(bytes) }))).code, "not_found");
  assert.equal((await refused(uploads.start(ada, { file: "plans", size: 1, sha256: sha256(bytes) }))).code, "invalid_input");
  assert.equal((await refused(uploads.start(ada, { file: "notes", name: "Other", size: 1, sha256: sha256(bytes) }))).code, "invalid_input");
  assert.equal((await refused(uploads.start(grace, { name: "In Ada's folder", folder: "plans", size: 1, sha256: sha256(bytes) }))).code, "not_found");
  const session = await uploads.start(ada, { file: "notes", size: bytes.length, sha256: sha256(bytes) });
  assert.equal(session.fileId, "notes");
  const done = await uploads.append(ada, session.id, 0, bytes.length, [bytes] as unknown as AsyncIterable<Uint8Array>);
  assert.equal(done.file?.size, bytes.length);
  assert.ok(done.file?.savedAt);
  assert.deepEqual(await bytesOf("notes"), bytes);
  assert.deepEqual(events.map((event) => event.type), ["files.file.saved"]);
  // A new file in a folder of one's own.
  const inFolder = await uploads.start(ada, { name: "Inside.txt", folder: "plans", size: bytes.length, sha256: sha256(bytes) });
  const made = await uploads.append(ada, inFolder.id, 0, bytes.length, [bytes] as unknown as AsyncIterable<Uint8Array>);
  assert.equal(made.file?.parentId, "plans");
});

test("K4: the sweep gives up expired uploads and their bytes, and never removes the bytes of a file", async () => {
  const { uploads, repository, memory, keys, bytesOf } = setup();
  const bytes = randomBytes(300);
  const finished = await uploads.start(ada, { name: "Kept.bin", size: bytes.length, sha256: sha256(bytes) });
  await uploads.append(ada, finished.id, 0, bytes.length, [bytes] as unknown as AsyncIterable<Uint8Array>);
  const abandoned = await uploads.start(ada, { name: "Left.bin", size: bytes.length, sha256: sha256(bytes) });
  await uploads.append(ada, abandoned.id, 0, 100, [bytes.subarray(0, 100)] as unknown as AsyncIterable<Uint8Array>);
  const pending = (await repository.upload("default", abandoned.id))!.pending;

  assert.equal(await sweepUploads({ repository, blobs: memory, now: Date.now() }), 0);
  const later = Date.now() + UPLOAD_LIFETIME + 1000;
  assert.equal(await sweepUploads({ repository, blobs: memory, now: later }), 2);
  assert.equal(await repository.upload("default", abandoned.id), undefined);
  assert.equal(await repository.upload("default", finished.id), undefined);
  await assert.rejects(memory.resume(pending), { code: "not_found" });
  // The store's own sweep, a day and a week on, leaves the file's bytes, which a row names.
  await sweepBlobs({ repository, blobs: memory, now: later + SWEEP_GRACE, pendingBefore: later });
  assert.equal((await keys()).length, 1);
  assert.deepEqual(await bytesOf(finished.fileId), bytes);
});
