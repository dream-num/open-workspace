import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { fileSpaceFreedEvent } from "@open-workspace/core/file-parts";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import type { Caller } from "@open-workspace/server-core/documents";
import { filesAccess } from "./access.ts";
import { releasing, sweepBlobs } from "./blobs.ts";
import { memoryFiles } from "./memory.ts";
import { partsOf, stageParts } from "./parts.ts";
import { partsInUseReaders, spaceOf } from "./space.ts";

/*
 * Freeing a file's space (OD2, step 4) on Drive's own rules, with the catalog and the store of bytes in memory, a
 * content module that keeps its content in a store of its own, as Office does, and a clock the test sets. What others
 * do in the middle of a freeing is run at the moment it would hurt. Through HTTP and MCP on both databases, with the
 * composed server, the scenarios are in apps/api/src/file-space.test.ts.
 */

const HOUR = 60 * 60 * 1000;
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const ada: Caller = { workspace: "default", user: "ada" };
const entry = (id: string, more: Partial<WorkspaceFile> = {}): WorkspaceFile => ({ id, name: id, kind: "doc", parentId: null, createdAt: 1, modifiedAt: 1, ...more });

async function refused(promise: Promise<unknown>) {
  try { await promise; } catch (error) {
    if (error instanceof WorkspaceError) return { code: error.code, detail: error.toBody().detail as Record<string, unknown> | undefined };
    throw error;
  }
  assert.fail("it was not refused");
}

async function setup() {
  const memory = memoryBlobStores().area("blobs");
  const base = memoryFiles();
  const release = async (keys: string[]) => {
    const named = new Set(await base.referencedBlobs(keys));
    for (const key of keys) if (!named.has(key)) await memory.remove(key);
  };
  const repository = releasing(base, release);
  const events: { type: string; data: Record<string, unknown>; by: string }[] = [];
  const state = { clock: 100 * HOUR, locked: false, held: false, hold: false, failing: false };
  /** The module's own store: each file's content now, its open drafts, and every name its history ever had. */
  const editor = new Map<string, { now: string[]; drafts: Record<string, string[]>; history: Set<string> }>();
  const at = (id: string) => { if (!editor.has(id)) editor.set(id, { now: [], drafts: {}, history: new Set() }); return editor.get(id)!; };
  /** What someone does at a moment of the freeing: before or after the content is read the first or the second time. */
  const meanwhile: { before: (() => Promise<unknown>)[]; after: (() => Promise<unknown>)[] } = { before: [], after: [] };
  const access = filesAccess(repository, undefined);
  const now = () => state.clock++;
  const inUse = partsInUseReaders(repository, now);
  inUse.register(["doc"], async (_workspace, id, { arrived }) => {
    await meanwhile.before.shift()?.();
    if (state.failing) throw new Error("the content cannot be read");
    const { now: names, drafts, history } = structuredClone(at(id));
    await meanwhile.after.shift()?.();
    return { names: [...names, ...Object.values(drafts).flat()], revision: 1, drafts: Object.keys(drafts), named: arrived.filter((name) => history.has(name)) };
  }, async (_kind, content) => (content as { pictures?: string[] } | null)?.pictures ?? []);
  /** What someone does as an event is told: for a freeing, after the second reading. */
  const announced: (() => Promise<unknown>)[] = [];
  const announce = async (caller: Caller, type: string, data: Record<string, unknown>) => { await announced.shift()?.(); events.push({ type, data, by: caller.user }); };
  const approvals = { assertUnlocked: async () => { if (state.locked) throw new WorkspaceError("conflict", "The file is locked.", { detail: { reason: "file_locked" } }); } };
  const heldForReview = async () => { if (state.held) throw new WorkspaceError("conflict", "Agent changes need review."); };
  const errors: unknown[] = [];
  const space = spaceOf({
    repository, access, inUse, announce, approvals, heldForReview, now, newFor: async () => 24 * HOUR,
    assertNoHold: async () => { if (state.hold) throw new WorkspaceError("forbidden", "Held for a case.", { detail: { reason: "LEGAL_HOLD" } }); },
    onError: (error) => { errors.push(error); },
  });
  const parts = partsOf({ repository, access, blobs: memory, release, announce, now, limits: async () => ({ maxBytes: 4096, maxCount: 20 }) });
  await base.put("default", "ada", entry("doc"));
  const put = async (bytes: Uint8Array, id = "doc") => (await parts.put(ada, id, { bytes, mediaType: "image/png" })).part;
  /** A change of the content in the module's own store, as a commit of Office's. */
  const show = (id: string, ...names: string[]) => { const doc = at(id); doc.now = names; for (const name of names) doc.history.add(name); };
  const names = async (id = "doc") => (await base.parts("default", id)).map((part) => part.name);
  const bytesOf = async (name: string, id = "doc") => {
    const part = await base.part("default", id, name);
    if (!part) return undefined;
    const chunks: Buffer[] = [];
    for await (const chunk of await memory.read(part.blob)) chunks.push(Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks);
  };
  const stored = async () => { let count = 0; for await (const _object of memory.list()) count += 1; return count; };
  const freed = () => events.filter((event) => event.type === fileSpaceFreedEvent.type);
  return { base, repository, parts, space, inUse, state, editor: at, show, put, names, bytesOf, stored, meanwhile, announced, events, freed, errors, memory };
}

test("OD2: which parts a file's content uses is asked of the reader of its kind, with what Drive keeps itself, and nothing answers for what cannot be read", async () => {
  const base = memoryFiles();
  for (const [id, kind] of [["doc", "doc"], ["sheet", "sheet"], ["book", "base"], ["upload", "base"]] as const) await base.put("default", "ada", entry(id, { kind }));
  const readers = partsInUseReaders(base, () => 1000);
  const asked: string[] = [], nothing = { parts: [], arrived: [] };
  readers.register(["doc", "smartdoc"], async (workspace, id, { parts, arrived }) => { asked.push(`${workspace}/${id}/${parts.join()}/${arrived.join()}`); return { names: ["a"], revision: 3, drafts: ["w"] }; });
  assert.throws(() => readers.register(["smartdoc", "slide"], async () => undefined), /smartdoc/);
  assert.deepEqual(await readers.inUse("default", "doc", { parts: ["old", "new"], arrived: ["new"] }), { names: ["a"], revision: 3, drafts: ["w"], keptDrafts: [], readAt: 1000 });
  assert.equal(await readers.inUse("default", "sheet", nothing), undefined);
  assert.equal(await readers.inUse("default", "missing", nothing), undefined);
  assert.deepEqual(asked, ["default/doc/old,new/new"]);
  // A person's draft Drive keeps and the content it has saved are read by the content's module: their names are in use too.
  await base.putDraft("default", { fileId: "doc", owner: "grace", body: "{}", preview: "", reason: "conflict", keptAt: 1 });
  assert.equal(await readers.inUse("default", "doc", nothing), undefined, "a module that reads no content handed over cannot answer for a file with a kept draft");
  readers.register(["base"], async () => ({ names: ["a"], revision: 4, drafts: [] }), async (_kind, content) => (content as { pictures?: string[] }).pictures);
  await base.putContent("default", "book", { kind: "snapshot", body: JSON.stringify({ pictures: ["c"] }) });
  await base.putDraft("default", { fileId: "book", owner: "grace", body: JSON.stringify({ pictures: ["b"] }), preview: "", reason: "failed", keptAt: 1 });
  const answer = await readers.inUse("default", "book", nothing);
  assert.deepEqual({ ...answer, names: answer?.names.sort() }, { names: ["a", "b", "c"], revision: 4, drafts: [], keptDrafts: ["grace"], readAt: 1000 });
  await base.putDraft("default", { fileId: "book", owner: "lee", body: "not json", preview: "", reason: "failed", keptAt: 1 });
  assert.equal(await readers.inUse("default", "book", nothing), undefined, "a draft that cannot be read cannot be judged");
  await base.removeDraft("default", "book", "lee");
  await base.putContent("default", "book", { kind: "snapshot", body: JSON.stringify({ unknown: true }) });
  assert.equal(await readers.inUse("default", "book", nothing), undefined, "nor can a content the module does not know");
  await base.putContent("default", "upload", { kind: "bytes", blob: "upload.k", size: 4 });
  assert.equal(await readers.inUse("default", "upload", nothing), undefined, "nor an upload no editor opened yet");
});

test("OD2: what only older versions use is freed with its bytes and told once; the current content and open drafts keep theirs", async () => {
  const { space, put, show, editor, names, stored, freed, state, parts } = await setup();
  const [kept, drafted, old, older] = [randomBytes(30), randomBytes(40), randomBytes(50), randomBytes(60)];
  for (const bytes of [kept, drafted, old, older]) await put(bytes);
  show("doc", ...[kept, drafted, old, older].map(sha256));
  show("doc", sha256(kept));
  editor("doc").drafts.w = [sha256(drafted)];
  // The pictures came minutes ago, but the content showed them since: what it no longer shows can go at once.
  assert.deepEqual(await space.read(ada, "doc"), { id: "doc", bytes: 180, parts: { count: 4, bytes: 180 }, unused: { count: 2, bytes: 110 }, waiting: { count: 0, bytes: 0 }, judged: true });
  const answer = await space.free(ada, "doc");
  assert.deepEqual({ ...answer, removed: answer.removed.map((part) => part.name) }, { id: "doc", removed: [sha256(old), sha256(older)], bytes: 110, judged: true });
  assert.deepEqual(await names(), [sha256(kept), sha256(drafted)]);
  assert.equal(await stored(), 2);
  assert.deepEqual(freed(), [{ type: "files.file.space.freed", by: "ada", data: { id: "doc", kind: "doc", names: [sha256(old), sha256(older)], bytes: 110 } }]);
  // It stays known what they were, for older versions, and a program that asks for one is told why it is gone.
  const { freedAt, ...was } = (await parts.port.freedPart("default", "doc", sha256(old)))!;
  assert.deepEqual({ name: was.name, size: was.size, mediaType: was.mediaType }, { name: sha256(old), size: 50, mediaType: "image/png" });
  assert.ok(freedAt < state.clock);
  assert.deepEqual(await refused(parts.get(ada, "doc", sha256(old))), { code: "not_found", detail: { reason: "part_freed" } });
  assert.equal(await parts.port.partEntry("default", "doc", sha256(old)), undefined);
  assert.equal(await parts.port.freedPart("default", "doc", sha256(kept)), undefined);
  // Again: nothing to do, and nobody is told.
  assert.deepEqual(await space.free(ada, "doc"), { id: "doc", removed: [], bytes: 0, judged: true });
  assert.equal(freed().length, 1);
});

test("OD2: a picture whose bytes came and that no content has named yet is on its way: it waits, and goes when nothing ever named it", async () => {
  const { space, put, show, names, state } = await setup();
  const [arriving, shown] = [randomBytes(30), randomBytes(40)];
  await put(shown);
  show("doc", sha256(shown));
  await put(arriving);
  show("doc");
  const read = await space.read(ada, "doc");
  assert.deepEqual([read.unused, read.waiting], [{ count: 1, bytes: 40 }, { count: 1, bytes: 30 }]);
  assert.deepEqual((await space.free(ada, "doc")).removed.map((part) => part.name), [sha256(shown)]);
  assert.deepEqual(await names(), [sha256(arriving)]);
  state.clock += 24 * HOUR;
  assert.deepEqual((await space.free(ada, "doc")).removed.map((part) => part.name), [sha256(arriving)]);
});

test("OD2: the same picture handed in again before the freeing waits for the content to name it, though the history names it already", async () => {
  const { space, put, show, names, state, bytesOf } = await setup();
  const picture = randomBytes(30), name = sha256(picture);
  await put(picture);
  show("doc", name);
  show("doc");
  state.clock += 48 * HOUR;
  // Its bytes are answered as there already; the change that names it has not been committed yet.
  assert.equal((await put(picture)).name, name);
  assert.deepEqual((await space.free(ada, "doc")).removed, []);
  show("doc", name);
  assert.deepEqual(await names(), [name]);
  assert.deepEqual(await bytesOf(name), picture);
  // Freed once and handed in anew, it waits the same way.
  show("doc");
  state.clock += 48 * HOUR;
  assert.equal((await space.free(ada, "doc")).removed.length, 1);
  await put(picture);
  assert.deepEqual((await space.free(ada, "doc")).removed, []);
  assert.deepEqual(await bytesOf(name), picture);
});

for (const [when, hook, turn] of [
  ["before the content is read", "before", 0], ["after the content was read and before the part is taken", "after", 0],
  ["after the part is taken and before the content is read again", "before", 1],
] as const) {
  test(`OD2: an undo, a pasted picture, an upload and a kept draft ${when} leave no picture missing`, async () => {
    const rig = await setup();
    const { space, put, show, editor, names, bytesOf, stored, meanwhile, freed, state, repository } = rig;
    const [undone, pasted, uploaded, drafted, merged, old] = Array.from({ length: 6 }, (_, index) => randomBytes(30 + index));
    for (const bytes of [undone, pasted, drafted, merged, old]) await put(bytes);
    show("doc", ...[undone, pasted, drafted, merged, old].map(sha256));
    show("doc");
    editor("doc").drafts.w = [sha256(merged)];
    state.clock += 48 * HOUR;
    const others = async () => {
      // An undo names the picture without handing its bytes in; a pasted one is handed in first, and answered.
      assert.equal((await put(pasted)).name, sha256(pasted));
      assert.equal((await put(uploaded)).name, sha256(uploaded));
      delete editor("doc").drafts.w;
      show("doc", sha256(undone), sha256(merged));
      await repository.putDraft("default", { fileId: "doc", owner: "ada", body: JSON.stringify({ pictures: [sha256(drafted)] }), preview: "", reason: "failed", keptAt: state.clock });
    };
    meanwhile[hook].push(...Array.from({ length: turn }, () => async () => undefined), others);
    const answer = await space.free(ada, "doc");
    // The change that names the pasted and the uploaded picture is committed last, after the freeing.
    show("doc", ...[undone, merged, pasted, uploaded].map(sha256));
    assert.deepEqual(answer.removed.map((part) => part.name), [sha256(old)]);
    assert.deepEqual((await names()).sort(), [undone, pasted, uploaded, drafted, merged].map(sha256).sort());
    for (const bytes of [undone, pasted, uploaded, drafted, merged]) assert.deepEqual(await bytesOf(sha256(bytes)), bytes);
    assert.equal(await stored(), 5, "no bytes are left behind either");
    assert.deepEqual(freed().map((event) => event.data.names), [[sha256(old)]]);
  });
}

test("OD2: an undo after the second reading shows the picture as removed, and handing its bytes in again brings it back", async () => {
  const { space, put, show, names, bytesOf, freed, stored, state, parts, announced } = await setup();
  const picture = randomBytes(30), name = sha256(picture);
  await put(picture);
  show("doc", name);
  show("doc");
  state.clock += 48 * HOUR;
  // The undo is committed after the content was read again and as the parts go: no reading can see it any more.
  announced.push(async () => { show("doc", name); });
  assert.deepEqual((await space.free(ada, "doc")).removed.map((part) => part.name), [name]);
  assert.deepEqual([await names(), await stored(), freed().length], [[], 0, 1]);
  assert.deepEqual(await refused(parts.get(ada, "doc", name)), { code: "not_found", detail: { reason: "part_freed" } });
  assert.deepEqual((await space.read(ada, "doc")).parts, { count: 0, bytes: 0 });
  // The same picture placed again is a new part under the same name, so the place that names it shows it again.
  assert.equal((await put(picture)).name, name);
  assert.deepEqual(await bytesOf(name), picture);
  assert.equal(await parts.port.freedPart("default", "doc", name), undefined);
});

test("OD2: a name in a place the content's module does not know keeps its part, in the saved content and in a kept draft", async () => {
  const { space, put, show, names, state, base } = await setup();
  const [filled, drafted, old] = [randomBytes(30), randomBytes(40), randomBytes(50)];
  for (const bytes of [filled, drafted, old]) await put(bytes);
  show("doc", ...[filled, drafted, old].map(sha256));
  show("doc");
  state.clock += 48 * HOUR;
  // Neither is under `pictures`, the only place the module of this test answers for.
  await base.putContent("default", "doc", { kind: "snapshot", body: JSON.stringify({ resources: [{ data: JSON.stringify({ fill: { fillImageSource: sha256(filled) } }) }] }) });
  await base.putDraft("default", { fileId: "doc", owner: "grace", body: JSON.stringify({ shape: { fillImageSource: sha256(drafted) } }), preview: "", reason: "failed", keptAt: 1 });
  assert.deepEqual((await space.read(ada, "doc")).unused, { count: 1, bytes: 50 });
  assert.deepEqual((await space.free(ada, "doc")).removed.map((part) => part.name), [sha256(old)]);
  assert.deepEqual((await names()).sort(), [filled, drafted].map(sha256).sort());
});

test("OD2: what cannot be read is not judged: nothing is freed, and what was taken goes back when the content cannot be read again", async () => {
  const { space, put, show, names, bytesOf, freed, state, meanwhile, base, errors } = await setup();
  const picture = randomBytes(30), name = sha256(picture);
  await put(picture);
  show("doc", name);
  show("doc");
  // The module fails at the second reading.
  meanwhile.before.push(async () => undefined, async () => { state.failing = true; });
  assert.deepEqual(await space.free(ada, "doc"), { id: "doc", removed: [], bytes: 0, judged: false });
  assert.equal(errors.length, 1);
  assert.deepEqual(await names(), [name]);
  assert.deepEqual(await bytesOf(name), picture);
  assert.deepEqual(await base.freedParts("default", "doc"), []);
  state.failing = false;
  // A kind no module reads: its parts are counted and stay.
  await base.put("default", "ada", entry("photo", { kind: "upload", size: 7 }));
  await put(picture, "photo");
  assert.deepEqual(await space.read(ada, "photo"), { id: "photo", bytes: 37, parts: { count: 1, bytes: 30 }, unused: { count: 0, bytes: 0 }, waiting: { count: 0, bytes: 0 }, judged: false });
  assert.deepEqual(await space.free(ada, "photo"), { id: "photo", removed: [], bytes: 0, judged: false });
  assert.deepEqual(freed(), []);
});

test("OD2: a freeing that a process ended in the middle of is ended by the sweep, and until then no bytes are lost and no copy is made", async () => {
  const { space, put, show, names, bytesOf, stored, freed, state, base, repository, memory, parts } = await setup();
  const [undone, old] = [randomBytes(30), randomBytes(40)];
  for (const bytes of [undone, old]) await put(bytes);
  show("doc", sha256(undone), sha256(old));
  // The parts were taken, and the process ended; someone undid the removal of one.
  await repository.freeParts("default", "doc", [sha256(undone), sha256(old)], "ada", state.clock);
  show("doc", sha256(undone));
  assert.equal((await parts.port.partEntry("default", "doc", sha256(undone)))?.size, 30, "its bytes are still read meanwhile");
  assert.equal((await sweepBlobs({ repository, blobs: memory, now: Date.now() + 1000 * HOUR })).removed, 0, "the sweep of unnamed bytes leaves them");
  const staged = await stageParts({ blobs: memory, workspace: "default", source: await base.parts("default", "doc"), sourceId: "doc", target: "copy", by: "ada" });
  assert.equal((await refused(staged.commit(base))).code, "conflict", "a copy made now could lack a picture its content names");
  assert.equal(await space.finish(), 0, "a freeing at work is left to itself");
  state.clock += HOUR;
  assert.equal(await space.finish(), 1);
  assert.deepEqual(await names(), [sha256(undone)]);
  assert.deepEqual(await bytesOf(sha256(undone)), undone);
  assert.equal(await stored(), 1);
  assert.deepEqual(freed().map((event) => event.data), [{ id: "doc", kind: "doc", names: [sha256(old)], bytes: 40 }]);
  assert.equal(await space.finish(), 0);
});

test("OD2: a file in Trash, a locked file, a file under a legal hold, an agent's call on a document held for review and a folder are refused", async () => {
  const { space, put, show, names, state, base, meanwhile } = await setup();
  const picture = randomBytes(30);
  await put(picture);
  show("doc", sha256(picture));
  show("doc");
  state.locked = true;
  assert.deepEqual(await refused(space.free(ada, "doc")), { code: "conflict", detail: { reason: "file_locked" } });
  state.locked = false;
  // Locked while the content was read: asked again under the lock the parts are taken in.
  meanwhile.after.push(async () => { state.locked = true; });
  assert.equal((await refused(space.free(ada, "doc"))).code, "conflict");
  state.locked = false;
  state.held = true;
  assert.equal((await refused(space.free(ada, "doc"))).code, "conflict");
  state.held = false;
  state.hold = true;
  assert.deepEqual((await refused(space.free(ada, "doc"))).detail, { reason: "LEGAL_HOLD" });
  state.hold = false;
  await base.put("default", "ada", entry("doc", { trashedAt: 5 }));
  for (const asked of [space.free(ada, "doc"), space.read(ada, "doc")]) assert.deepEqual((await refused(asked)).detail, { reason: "trashed" });
  await base.put("default", "ada", entry("folder", { kind: "folder" }));
  assert.equal((await refused(space.read(ada, "folder"))).code, "invalid_input");
  assert.notEqual((await refused(space.free(ada, "missing"))).code, "internal");
  assert.deepEqual(await names(), [sha256(picture)]);
});

test("OD2: what a module kept from before parts does not bring a freed part back", async () => {
  const { space, put, show, names, parts } = await setup();
  const picture = randomBytes(30), name = sha256(picture);
  await put(picture);
  show("doc", name);
  show("doc");
  await space.free(ada, "doc");
  assert.equal((await parts.port.adoptPart("default", "doc", { bytes: picture, mediaType: "image/png", name, by: "ada", createdAt: 1 }))?.name, name);
  assert.deepEqual(await names(), []);
});
