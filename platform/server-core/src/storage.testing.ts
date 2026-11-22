import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { BlobStorage, BlobStores, PendingBlob } from "./storage.ts";

/*
 * What every store of bytes must do, as tests (CON-04): the data directory and the object store of connectors/storage
 * run them, and so does the store in memory (storage.memory.ts). A store that cannot pass one is not a store the
 * workspace can be given, whatever its configuration says.
 */

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
async function* pieces(bytes: Buffer, size = 64 * 1024) {
  for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
}
/** Bytes that break off after `after` of them, as a request does when its connection drops. */
async function* brokenOff(bytes: Buffer, after: number) {
  yield* pieces(bytes.subarray(0, after));
  throw new Error("the connection dropped");
}
async function bytesOf(stream: AsyncIterable<Uint8Array>) {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}
async function codeOf(work: Promise<unknown>) {
  try { await work; } catch (error) { return isWorkspaceError(error) ? error.code : `not a refusal: ${String(error)}`; }
  return "not refused";
}
const keys = async (area: BlobStorage) => { const found: string[] = []; for await (const { key } of area.list()) found.push(key); return found.sort(); };
/** Sends `bytes` the way an uploader does: chunk after chunk, each again from the offset the store says it kept. */
async function send(area: BlobStorage, key: string, bytes: Buffer, chunk: number) {
  let pending: PendingBlob = await area.begin(key);
  for (let rounds = 0; pending.state.offset < bytes.length; rounds += 1) {
    assert.ok(rounds < 1000, "the upload makes no progress");
    const from = pending.state.offset;
    const to = Math.min(bytes.length, from + chunk);
    // Every chunk in a request of its own: the next one picks the upload up from what was recorded.
    pending = await area.resume(pending.state);
    await pending.write(pieces(bytes.subarray(from, to)), { final: to === bytes.length });
  }
  return pending;
}

export function blobStorageContract(name: string, open: () => Promise<{ stores: BlobStores; done?(): Promise<void> }>) {
  async function area(run: (area: BlobStorage, stores: BlobStores) => Promise<void>) {
    const { stores, done } = await open();
    try { await run(stores.area(`contract-${randomUUID().slice(0, 8)}`), stores); } finally { await stores.close(); await done?.(); }
  }

  test(`${name}: bytes are read back once committed, and not before`, () => area(async (blobs, stores) => {
    await stores.ping();
    const bytes = randomBytes(300_000);
    const pending = await blobs.begin("a.1");
    await pending.write(pieces(bytes), { final: true });
    assert.equal(pending.state.offset, bytes.length);
    assert.equal(await blobs.stat("a.1"), undefined);
    assert.deepEqual(await keys(blobs), []);
    assert.deepEqual(await pending.commit({ size: bytes.length, sha256: sha256(bytes) }), { size: bytes.length, sha256: sha256(bytes) });
    assert.deepEqual(await bytesOf(await blobs.read("a.1")), bytes);
    assert.equal((await blobs.stat("a.1"))?.size, bytes.length);
    assert.deepEqual(await keys(blobs), ["a.1"]);
    assert.deepEqual(await bytesOf(await blobs.read("a.1", { start: 10, end: 19 })), bytes.subarray(10, 20));
    assert.deepEqual(await bytesOf(await blobs.read("a.1", { start: bytes.length - 5 })), bytes.subarray(bytes.length - 5));
  }));

  test(`${name}: only the first commit or copy to a key wins`, () => area(async (blobs) => {
    const first = await blobs.begin("fixed");
    const retry = await blobs.begin("fixed");
    await first.write([Buffer.from("original")], { final: true });
    await retry.write([Buffer.from("retry")], { final: true });
    await first.commit();
    assert.equal(await codeOf(retry.commit()), "conflict");
    const source = await blobs.begin("source");
    await source.commit();
    assert.equal(await codeOf(blobs.copy("source", "fixed")), "conflict");
    assert.equal((await bytesOf(await blobs.read("fixed"))).toString(), "original");
  }));

  test(`${name}: byte ranges use valid inclusive offsets`, () => area(async (blobs) => {
    const upload = await blobs.begin("range");
    await upload.write([Buffer.from("1234")], { final: true });
    await upload.commit();
    for (const range of [{ start: -1 }, { start: 4 }, { start: 2, end: 1 }, { start: 0.5 }]) {
      assert.equal(await codeOf(blobs.read("range", range)), "invalid_input");
    }
    assert.equal((await bytesOf(await blobs.read("range", { start: 2, end: 10 }))).toString(), "34");
  }));

  test(`${name}: an empty object is an object`, () => area(async (blobs) => {
    const pending = await blobs.begin("empty");
    await pending.write(pieces(Buffer.alloc(0)), { final: true });
    assert.equal((await pending.commit({ size: 0 })).size, 0);
    assert.deepEqual(await bytesOf(await blobs.read("empty")), Buffer.alloc(0));
  }));

  test(`${name}: bytes that are not the ones announced are refused and leave nothing`, () => area(async (blobs) => {
    const bytes = randomBytes(1000);
    const short = await blobs.begin("wrong-size");
    await short.write(pieces(bytes), { final: true });
    assert.equal(await codeOf(short.commit({ size: 1001 })), "invalid_input");
    const other = await blobs.begin("wrong-hash");
    await other.write(pieces(bytes), { final: true });
    assert.equal(await codeOf(other.commit({ sha256: sha256(randomBytes(10)) })), "invalid_input");
    assert.deepEqual(await keys(blobs), []);
    assert.equal(await codeOf(blobs.read("wrong-hash")), "not_found");
  }));

  test(`${name}: an upload in chunks goes on from what was kept, in another request`, () => area(async (blobs) => {
    // Larger than an object store's part, so that parts are uploaded on their own and put together.
    const bytes = randomBytes(blobs.granularity * 2 + 123_457);
    const chunk = Math.max(blobs.granularity, 256 * 1024);
    const pending = await send(blobs, "chunked", bytes, chunk);
    assert.deepEqual(await pending.commit({ size: bytes.length, sha256: sha256(bytes) }), { size: bytes.length, sha256: sha256(bytes) });
    assert.deepEqual(await bytesOf(await blobs.read("chunked")), bytes);
  }));

  test(`${name}: a write that breaks off keeps what it says, and the rest follows from there`, () => area(async (blobs) => {
    const bytes = randomBytes(blobs.granularity * 2 + 5000);
    const first = await blobs.begin("broken");
    const half = Math.floor(bytes.length / 2) + 7;
    await assert.rejects(first.write(brokenOff(bytes, half)), /dropped/);
    const kept = first.state.offset;
    assert.ok(kept <= half, `kept ${kept} of the ${half} bytes that arrived`);
    assert.equal(kept % blobs.granularity, 0);
    // The rest, from another request, from what the store says it kept.
    const again = await blobs.resume(first.state);
    assert.equal(again.state.offset, kept);
    await again.write(pieces(bytes.subarray(kept)), { final: true });
    assert.equal((await again.commit({ size: bytes.length, sha256: sha256(bytes) })).sha256, sha256(bytes));
    assert.deepEqual(await bytesOf(await blobs.read("broken")), bytes);
  }));

  test(`${name}: an object is copied, removed, and a missing one is already removed`, () => area(async (blobs) => {
    const bytes = randomBytes(5000);
    const pending = await blobs.begin("source");
    await pending.write(pieces(bytes), { final: true });
    await pending.commit();
    assert.equal((await blobs.copy("source", "copy"))?.size, bytes.length);
    assert.equal(await blobs.copy("nothing", "copy-of-nothing"), undefined);
    await blobs.remove("source");
    await blobs.remove("source");
    await blobs.remove("never-there");
    assert.deepEqual(await bytesOf(await blobs.read("copy")), bytes);
    assert.equal(await codeOf(blobs.read("source")), "not_found");
    assert.deepEqual(await keys(blobs), ["copy"]);
  }));

  test(`${name}: an upload given up, or abandoned, is gone`, () => area(async (blobs) => {
    const given = await blobs.begin("given-up");
    await given.write(pieces(randomBytes(blobs.granularity)));
    await given.abort();
    assert.equal(await codeOf(blobs.resume(given.state)), "not_found");
    const left = await blobs.begin("left");
    await left.write(pieces(randomBytes(blobs.granularity)));
    assert.equal(await blobs.abandon(Date.now() - 60_000), 0);
    assert.ok(await blobs.abandon(Date.now() + 60_000) >= 1);
    assert.equal(await codeOf(blobs.resume(left.state)), "not_found");
    assert.deepEqual(await keys(blobs), []);
  }));

  test(`${name}: a key is a plain name, never a path`, () => area(async (blobs) => {
    for (const key of ["../escape", "a/b", ".hidden", "", "a b"]) {
      assert.equal(await codeOf(blobs.begin(key)), "invalid_input", key);
      assert.equal(await codeOf(blobs.read(key)), "invalid_input", key);
    }
  }));

  test(`${name}: areas keep apart`, () => area(async (blobs, stores) => {
    const pending = await blobs.begin("mine");
    await pending.write(pieces(randomBytes(10)), { final: true });
    await pending.commit();
    const other = stores.area(`contract-other-${randomUUID().slice(0, 8)}`);
    assert.equal(await other.stat("mine"), undefined);
    assert.deepEqual(await keys(other), []);
  }));
}
