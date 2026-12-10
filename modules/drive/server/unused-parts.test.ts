import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { filePartsRemovedEvent } from "@open-workspace/core/file-parts";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import type { Caller } from "@open-workspace/server-core/documents";
import type { FilesRepository } from "./repository.ts";
import { filesAccess } from "./access.ts";
import { releasing } from "./blobs.ts";
import { memoryFiles } from "./memory.ts";
import { partsOf } from "./parts.ts";
import { UNKNOWN_REVISION, undeclaring, unusedPartsOf } from "./unused-parts.ts";

/*
 * Which parts a file's content uses, and the removal of those nothing uses (OD2), on Drive's own rules with the
 * catalog and the store of bytes in memory and a clock the test sets. Through HTTP and MCP on both databases, with
 * the authorization service and the quota of the composed server, the scenarios are in
 * apps/api/src/file-parts-unused.test.ts.
 */

const DAY = 24 * 60 * 60 * 1000;
const GRACE = 30 * DAY;
const ada: Caller = { workspace: "default", user: "ada" };
const grace: Caller = { workspace: "default", user: "grace" };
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
  const repository = undeclaring(releasing(base, release));
  const events: { type: string; data: Record<string, unknown>; by: string }[] = [];
  const state = { clock: 1_000_000, locked: false, hold: undefined as string | undefined, maxNames: 5, failing: undefined as string | undefined };
  const access = filesAccess(repository, undefined);
  const announce = async (caller: Caller, type: string, data: Record<string, unknown>) => { events.push({ type, data, by: caller.user }); };
  const errors: string[] = [];
  const unused = unusedPartsOf({
    repository, access, announce, now: () => state.clock,
    maxNames: async () => state.maxNames,
    grace: async () => GRACE,
    held: async (_context, file) => {
      if (state.failing === file.id) throw new Error("the retention service is away");
      return state.hold === file.id ? { reason: "Held for a case.", holdId: "hold-1" } : undefined;
    },
    approvals: { assertUnlocked: async () => { if (state.locked) throw new WorkspaceError("conflict", "The file is locked.", { detail: { reason: "file_locked" } }); } },
    onError: (_error, file) => { errors.push(file.id); },
  });
  // What another request does right after a part was read outside a transaction, as the pass may.
  const interleave = { afterPartRead: undefined as (() => Promise<unknown>) | undefined };
  const racing: FilesRepository = {
    ...repository,
    async part(workspace, fileId, name) {
      const found = await repository.part(workspace, fileId, name);
      const then = interleave.afterPartRead;
      interleave.afterPartRead = undefined;
      await then?.();
      return found;
    },
  };
  const parts = partsOf({
    repository: racing, access, blobs: memory, release, announce, arrived: unused.arrived, now: () => state.clock,
    limits: async () => ({ maxBytes: 4096, maxCount: 20 }),
  });
  await base.put("default", "ada", entry("doc"));
  /** A save of the file's content, as the page's or a module's: a new revision, and with `names` what it uses. */
  const save = async (id: string, names?: string[], more: { earlierVersions?: "kept"; fromPage?: boolean } = {}) => {
    state.clock += 1000;
    const declared = names && await unused.read(ada, { names, ...(more.earlierVersions ? { earlierVersions: more.earlierVersions } : {}) }, id);
    return repository.atomically(async (store) => {
      const file = (await store.catalog("default", [id])).find((found) => found.id === id)!;
      const { owner, ownerName: _name, ...bare } = file;
      const saved = { ...bare, savedAt: state.clock, modifiedAt: state.clock };
      await store.put("default", owner, saved);
      await store.putContent("default", id, { kind: "snapshot", body: JSON.stringify({ savedAt: state.clock }) });
      if (declared) await unused.declare(store, "default", { fileId: id, revision: state.clock, replaced: file.savedAt ?? file.createdAt, by: "ada", ...(more.fromPage ? { fromPage: true } : {}) }, declared, state.clock);
      return state.clock;
    });
  };
  const put = async (id: string, size = 100) => (await parts.put(ada, id, { bytes: randomBytes(size), mediaType: "image/png" })).part;
  const marks = async (id: string) => Object.fromEntries((await base.parts("default", id)).map((part) => [part.name, part.unusedSince]));
  const blobs = async () => { let count = 0; for await (const _object of memory.list()) count += 1; return count; };
  const removed = () => events.filter((event) => event.type === filePartsRemovedEvent.type);
  return { base, repository, unused, parts, state, events, errors, save, put, marks, blobs, removed, memory, interleave };
}

test("OD2: what a save declares is read whole or refused whole", async () => {
  const { unused, state } = await setup();
  assert.equal(await unused.read(ada, undefined), undefined);
  assert.deepEqual(await unused.read(ada, { names: [] }), { names: [] });
  assert.deepEqual(await unused.read(ada, { names: ["b", "a", "b"] }), { names: ["b", "a"] });
  assert.deepEqual(await unused.read(ada, { names: ["a"], earlierVersions: "kept" }), { names: ["a"], earlierVersions: "kept" });
  for (const names of ["a", { 0: "a" }, ["a", 1], ["a/b"], [".."], [""]]) {
    assert.deepEqual(await refused(unused.read(ada, { names })), { code: "invalid_input", detail: { reason: "parts_not_names" } });
  }
  assert.equal((await refused(unused.read(ada, { names: ["a"], earlierVersions: "forgotten" as "kept" }))).code, "invalid_input");
  state.maxNames = 2;
  assert.deepEqual(await refused(unused.read(ada, { names: ["a", "b", "c"] })), { code: "invalid_input", detail: { reason: "too_many_parts", limit: 2 } });
  assert.deepEqual(await unused.read(ada, { names: ["a", "b", "a"] }), { names: ["a", "b"] });
});

test("OD2: the limit is for adding parts: a file that owns more than it now allows is saved naming all it owns", async () => {
  const { unused, state, put } = await setup();
  const owned = [(await put("doc")).name, (await put("doc")).name, (await put("doc")).name];
  // An administrator lowered the most parts of one file to two since the three were added.
  state.maxNames = 2;
  assert.deepEqual((await unused.read(ada, { names: owned }, "doc"))?.names, owned);
  assert.deepEqual(await refused(unused.read(ada, { names: [...owned, "a".repeat(64)] }, "doc")), { code: "invalid_input", detail: { reason: "too_many_parts", limit: 3 } });
  // Without a file, as for one made with its content, the limit is the setting's.
  assert.deepEqual(await refused(unused.read(ada, { names: owned })), { code: "invalid_input", detail: { reason: "too_many_parts", limit: 2 } });
});

test("OD2: a part a save stopped naming is marked from that save, removed once the period has passed since, and its bytes go with it", async () => {
  const { unused, state, save, put, marks, blobs, removed, base } = await setup();
  const [kept, dropped] = [await put("doc"), await put("doc", 250)];
  // Before the content ever declares, nothing is judged.
  assert.deepEqual(await marks("doc"), { [kept.name]: undefined, [dropped.name]: undefined });
  assert.deepEqual(await unused.sweep(state.clock + 1000 * DAY), { files: 0, parts: 0, bytes: 0 });
  await save("doc", [kept.name, dropped.name]);
  const left = await save("doc", [kept.name]);
  assert.deepEqual(await marks("doc"), { [kept.name]: undefined, [dropped.name]: left });
  // To the millisecond: not before the period has passed since the mark.
  assert.deepEqual(await unused.sweep(left + GRACE - 1), { files: 0, parts: 0, bytes: 0 });
  assert.equal(await blobs(), 2);
  assert.deepEqual(await unused.sweep(left + GRACE), { files: 1, parts: 1, bytes: 250 });
  assert.deepEqual(await marks("doc"), { [kept.name]: undefined });
  assert.equal(await blobs(), 1, "the bytes left the store once the removal committed");
  assert.deepEqual(await base.partTotals("default", "doc"), { count: 1, bytes: 100 });
  // The removal is the workspace's own work, told once, with what went.
  assert.deepEqual(removed(), [{ type: "files.file.part.removed", by: "system", data: { id: "doc", kind: "doc", reason: "expired", names: [dropped.name], bytes: 250 } }]);
});

test("OD2: a save racing with the removal wins: the rule is asked again in the transaction that removes", async () => {
  const { unused, state, save, put, marks, base } = await setup();
  const picture = await put("doc");
  await save("doc", [picture.name]);
  const left = await save("doc", []);
  assert.equal((await marks("doc"))[picture.name], left);
  // The pass has found the file by its mark; before it removes, a save names the part again. Here the names are
  // written without the marks being brought in line, which is the worst a pass could meet.
  state.clock = left + GRACE + 5;
  await base.usePartNames("default", "doc", left, [picture.name]);
  assert.equal((await marks("doc"))[picture.name], left, "the mark is still there when the pass arrives");
  assert.deepEqual(await unused.sweep(state.clock), { files: 0, parts: 0, bytes: 0 });
  assert.deepEqual(await marks("doc"), { [picture.name]: undefined }, "the pass took the mark away instead of the part");
  // And the same at once: nothing in use is cleaned.
  assert.deepEqual(await unused.clean(ada, "doc"), { id: "doc", removed: [], bytes: 0 });
});

test("OD2: a part put and not yet named has the whole period from when it was put, or put again, and clean leaves it", async () => {
  const { unused, state, save, put, parts, marks } = await setup();
  const declaredAt = await save("doc", []);
  state.clock = declaredAt + 10 * DAY;
  const bytes = randomBytes(64);
  const arriving = (await parts.put(ada, "doc", { bytes, mediaType: "image/png" })).part;
  assert.equal(arriving.unusedSince, state.clock, "unused from the moment it was put");
  assert.deepEqual(await unused.clean(ada, "doc"), { id: "doc", removed: [], bytes: 0 });
  assert.deepEqual(await unused.sweep(state.clock + GRACE - 1), { files: 0, parts: 0, bytes: 0 });
  // The same bytes handed in again, as a picture pasted again: the period starts anew.
  state.clock += 20 * DAY;
  const again = await parts.put(ada, "doc", { bytes, mediaType: "image/png" });
  assert.deepEqual([again.added, again.part.unusedSince], [false, state.clock]);
  assert.deepEqual(await unused.sweep(arriving.unusedSince! + GRACE + 1), { files: 0, parts: 0, bytes: 0 });
  // A machine whose clock is behind the save's still marks the part later than the declaration.
  state.clock = declaredAt - 5000;
  const behind = await put("doc");
  assert.equal(behind.unusedSince, declaredAt + 1);
  state.clock = declaredAt + 40 * DAY;
  // The save that names both arrives: in use, whatever time passes.
  await save("doc", [arriving.name, behind.name]);
  assert.deepEqual(await marks("doc"), { [arriving.name]: undefined, [behind.name]: undefined });
  assert.deepEqual(await unused.sweep(state.clock + 1000 * DAY), { files: 0, parts: 0, bytes: 0 });
  // A part never named goes after the period, and clean takes what a save judged.
  const never = await put("doc");
  const judged = await save("doc", [arriving.name]);
  assert.deepEqual((await unused.clean(ada, "doc")).removed.map((part) => part.name).sort(), [behind.name, never.name].sort());
  assert.ok(judged);
});

test("OD2: the same bytes handed in while the pass removes their part are added again, never answered as a part that is gone", async () => {
  const { unused, state, save, parts, base, memory, interleave } = await setup();
  for (const how of ["whole", "streamed"] as const) {
    const id = `doc-${how}`;
    await base.put("default", "ada", entry(id));
    const bytes = randomBytes(80);
    const first = (await parts.put(ada, id, { bytes, mediaType: "image/png" })).part;
    await save(id, [first.name]);
    const left = await save(id, []);
    state.clock = left + GRACE + 10;
    // The pass runs right after the part was read, outside any transaction, and removes it: the worst moment.
    interleave.afterPartRead = async () => assert.deepEqual(await unused.sweep(state.clock), { files: 1, parts: 1, bytes: 80 }, how);
    const input = how === "whole" ? { bytes, mediaType: "image/png" } : { bytes: (async function* () { yield bytes; })(), size: bytes.byteLength, mediaType: "image/png" };
    const answer = await parts.put(ada, id, input);
    assert.equal(interleave.afterPartRead, undefined, `${how}: the pass ran between the read and the answer`);
    // The bytes were added again: the file has the part, unused from now until a save names it, with its bytes.
    assert.equal(answer.added, true, how);
    const there = await base.part("default", id, first.name);
    assert.ok(there, how);
    assert.deepEqual([there.blob, there.unusedSince], [answer.part.blob, state.clock], how);
    const read: Buffer[] = [];
    for await (const chunk of await memory.read(there.blob)) read.push(Buffer.from(chunk));
    assert.deepEqual(Buffer.concat(read), bytes, how);
    await save(id, [first.name]);
  }
});

test("OD2: a kept version keeps its parts until the content's owner releases it, so no version that can be restored lacks a part", async () => {
  const { unused, state, save, put, marks, base } = await setup();
  const [one, two, three] = [await put("doc"), await put("doc"), await put("doc")];
  const first = await save("doc", [one.name], { earlierVersions: "kept" });
  const second = await save("doc", [two.name], { earlierVersions: "kept" });
  const third = await save("doc", [three.name], { earlierVersions: "kept" });
  // Every version is kept: nothing is unused, and no pass at any time removes a part.
  assert.deepEqual(await marks("doc"), { [one.name]: undefined, [two.name]: undefined, [three.name]: undefined });
  assert.deepEqual(await unused.sweep(state.clock + 10_000 * DAY), { files: 0, parts: 0, bytes: 0 });
  assert.deepEqual(await unused.clean(ada, "doc"), { id: "doc", removed: [], bytes: 0 });
  assert.deepEqual(await base.partDeclaration("default", "doc"), { fileId: "doc", revision: third, keptFrom: first, keepsVersions: true, declaredBy: "ada", declaredAt: third });

  // The page's save, or a program saving as the page, cannot give up what the module keeps.
  await save("doc", [], { fromPage: true });
  assert.deepEqual(await marks("doc"), { [one.name]: undefined, [two.name]: undefined, [three.name]: undefined });
  assert.equal((await base.partDeclaration("default", "doc"))?.keepsVersions, true);

  // Retention prunes the first version: only what it alone named is released. Asking again changes nothing.
  state.clock += 1000;
  await unused.release("default", "doc", second);
  await unused.release("default", "doc", first);
  assert.deepEqual(await marks("doc"), { [one.name]: state.clock, [two.name]: undefined, [three.name]: undefined });
  assert.equal((await base.partDeclaration("default", "doc"))?.keptFrom, second);
  // The second version is restored: saved again, it names its part, which is there because it was never unused.
  const restored = await save("doc", [two.name], { earlierVersions: "kept" });
  assert.ok(await base.part("default", "doc", two.name));
  // The current content is always kept, whatever a release names.
  await unused.release("default", "doc", Number.MAX_SAFE_INTEGER);
  assert.equal((await base.partDeclaration("default", "doc"))?.keptFrom, restored);
  assert.deepEqual(Object.entries(await marks("doc")).filter(([, mark]) => mark === undefined).map(([name]) => name), [two.name]);
  await assert.rejects(unused.release("default", "doc", Number.NaN), /content revision/);
  await unused.release("default", "no-such-file", 5);

  // A module that stops keeping versions keeps only what it saves now.
  const flat = await save("doc", [three.name]);
  assert.deepEqual(await base.partUses("default", "doc"), [{ name: three.name, revision: flat }]);
  assert.equal((await base.partDeclaration("default", "doc"))?.keepsVersions, false);
});

test("OD2: a release judges only what the released versions named: clean leaves a part added since the last save", async () => {
  const { unused, state, save, put, marks, base } = await setup();
  const [one, two] = [await put("doc"), await put("doc")];
  await save("doc", [one.name], { earlierVersions: "kept" });
  const second = await save("doc", [two.name], { earlierVersions: "kept" });
  state.clock += 1000;
  const arriving = await put("doc");
  state.clock += 1000;
  await unused.release("default", "doc", second);
  // The first version's picture is judged unused by the release; the part on its way in is not.
  assert.deepEqual((await unused.clean(ada, "doc")).removed.map((part) => part.name), [one.name]);
  assert.ok(await base.part("default", "doc", arriving.name));
  const mark = (await marks("doc"))[arriving.name]!;
  assert.ok(mark > (await base.partDeclaration("default", "doc"))!.declaredAt, "still later than any judgment");
  // It still goes after the period if no save names it, counted from the release at the latest.
  assert.deepEqual(await unused.sweep(mark + GRACE - 1), { files: 0, parts: 0, bytes: 0 });
  assert.deepEqual(await unused.sweep(mark + GRACE), { files: 1, parts: 1, bytes: 100 });
});

test("OD2: after a save that said nothing of parts nothing is removed, and the next declaration counts the period from itself", async () => {
  const { unused, state, save, put, marks } = await setup();
  const [kept, dropped] = [await put("doc"), await put("doc")];
  await save("doc", [kept.name, dropped.name]);
  const left = await save("doc", [kept.name]);
  // An editor of before saves: what was declared stays, and Drive no longer knows what the content uses.
  await save("doc");
  assert.deepEqual(await marks("doc"), { [kept.name]: undefined, [dropped.name]: left });
  assert.deepEqual(await unused.sweep(left + 100 * GRACE), { files: 0, parts: 0, bytes: 0 });
  assert.deepEqual(await unused.clean(ada, "doc"), { id: "doc", removed: [], bytes: 0 });
  // The next save that says so is believed, but the part may have been in use until now: unused from now.
  state.clock = left + 2 * GRACE;
  const again = await save("doc", [kept.name]);
  assert.deepEqual(await marks("doc"), { [kept.name]: undefined, [dropped.name]: again });
  assert.deepEqual(await unused.sweep(again + GRACE - 1), { files: 0, parts: 0, bytes: 0 });
  assert.deepEqual(await unused.sweep(again + GRACE), { files: 1, parts: 1, bytes: 100 });
});

test("OD2: content written without a word of parts and without a new revision makes the declaration unknown, and the same content written again does not", async () => {
  const { unused, state, save, put, marks, base, repository } = await setup();
  const [kept, dropped] = [await put("doc"), await put("doc")];
  await save("doc", [kept.name, dropped.name]);
  const left = await save("doc", [kept.name]);
  const write = (body: string, more: { sha256?: string } = {}) => repository.atomically((store) => store.putContent("default", "doc", { kind: "snapshot", body, ...more }));
  // The content there, written again with its hash as verify.ts does: the declaration holds.
  await write(JSON.stringify({ savedAt: left }), { sha256: "0".repeat(64) });
  assert.equal((await base.partDeclaration("default", "doc"))?.revision, left);
  // Other content, the file keeping its revision, as an imported snapshot is stored: nothing is known any more.
  await write(JSON.stringify({ imported: true }));
  assert.equal((await base.partDeclaration("default", "doc"))?.revision, UNKNOWN_REVISION);
  assert.deepEqual(await marks("doc"), { [kept.name]: undefined, [dropped.name]: left }, "the marks wait as they were");
  assert.deepEqual(await unused.sweep(left + 100 * GRACE), { files: 0, parts: 0, bytes: 0 });
  assert.deepEqual(await unused.clean(ada, "doc"), { id: "doc", removed: [], bytes: 0 });
  // A copy of it has nothing to go by.
  await base.put("default", "grace", entry("copy", { savedAt: left }));
  await repository.atomically(async (store) => unused.inherit(store, "default", (await store.catalog("default", ["doc"]))[0], { id: "copy", savedAt: left, createdAt: 1 }, "grace"));
  assert.equal(await base.partDeclaration("default", "copy"), undefined);
  // The next save that declares is believed, and what it leaves unused is unused from it.
  state.clock = left + 2 * GRACE;
  const again = await save("doc", [kept.name]);
  assert.equal((await base.partDeclaration("default", "doc"))?.revision, again);
  assert.deepEqual(await marks("doc"), { [kept.name]: undefined, [dropped.name]: again });
  assert.deepEqual(await unused.sweep(again + GRACE - 1), { files: 0, parts: 0, bytes: 0 });
  assert.deepEqual(await unused.sweep(again + GRACE), { files: 1, parts: 1, bytes: 100 });
  // A save that moves the revision and says nothing leaves the declaration behind, which no longer holds either.
  const silent = await save("doc");
  assert.equal((await base.partDeclaration("default", "doc"))?.revision, again);
  assert.notEqual(silent, again);
});

test("OD2: a file in Trash, a locked file and a file under a legal hold lose nothing, and one file that fails does not stop the pass", async () => {
  const { unused, state, save, put, marks, base, errors, events } = await setup();
  await base.put("default", "ada", entry("other"));
  const [picture, another] = [await put("doc"), await put("other")];
  await save("doc", [picture.name]);
  await save("other", [another.name]);
  const left = await save("doc", []);
  const leftOther = await save("other", []);
  const due = leftOther + GRACE;

  // In Trash: the pass leaves it, and clean is refused as every reach for a trashed file's parts is.
  await base.put("default", "ada", { ...entry("doc"), savedAt: left, trashedAt: left + 1 });
  assert.deepEqual(await unused.sweep(due), { files: 1, parts: 1, bytes: 100 }, "the other file is cleaned");
  assert.deepEqual(await refused(unused.clean(ada, "doc")), { code: "conflict", detail: { reason: "trashed" } });
  await base.put("default", "ada", { ...entry("doc"), savedAt: left });

  // Locked: left by the pass, refused to clean.
  await base.putFileLock("default", { fileId: "doc", locked: true, lockedBy: "ada", lockedAt: left, lockReason: "manual" });
  state.locked = true;
  assert.deepEqual(await unused.sweep(due), { files: 0, parts: 0, bytes: 0 });
  assert.deepEqual(await refused(unused.clean(ada, "doc")), { code: "conflict", detail: { reason: "file_locked" } });
  await base.putFileLock("default", { fileId: "doc", locked: false });
  state.locked = false;

  // Held: left by the pass, refused to clean with the hold named.
  state.hold = "doc";
  assert.deepEqual(await unused.sweep(due), { files: 0, parts: 0, bytes: 0 });
  // The hold is asked for a call that says who asks, as every capability's does.
  const asking: Caller = { ...ada, context: { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["write"], channel: "http", requestId: "r-1" } };
  assert.deepEqual(await refused(unused.clean(asking, "doc")), { code: "forbidden", detail: { reason: "LEGAL_HOLD", holdId: "hold-1", fileId: "doc" } });
  state.hold = undefined;

  // A file the pass cannot ask about is left for the next pass, and said.
  state.failing = "doc";
  assert.deepEqual(await unused.sweep(due), { files: 0, parts: 0, bytes: 0 });
  assert.deepEqual(errors, ["doc"]);
  state.failing = undefined;

  // Through all of it the mark waited: restored, unlocked and released, the part goes at the next pass.
  assert.equal((await marks("doc"))[picture.name], left);
  assert.deepEqual(await unused.sweep(due), { files: 1, parts: 1, bytes: 100 });
  assert.equal(events.filter((event) => event.type === filePartsRemovedEvent.type).length, 2);
});

test("OD2: only who may delete the file cleans it, and a copy starts with what the source's content declared", async () => {
  const { unused, save, put, marks, base, repository, removed } = await setup();
  const [kept, dropped] = [await put("doc"), await put("doc")];
  await save("doc", [kept.name, dropped.name]);
  const left = await save("doc", [kept.name]);
  // Someone else is refused, and another organization does not learn that the file exists.
  for (const stranger of [grace, { workspace: "other", user: "ada" }]) assert.ok(["forbidden", "not_found"].includes((await refused(unused.clean(stranger, "doc"))).code));
  assert.equal((await marks("doc"))[dropped.name], left);

  // A copy whose content is the source's current content: the names in use come along, the rest is unused in it.
  const source = (await base.catalog("default", ["doc"]))[0];
  await base.put("default", "grace", entry("copy", { savedAt: left }));
  for (const part of await base.parts("default", "doc")) await base.putPart("default", { ...part, fileId: "copy", blob: `copy.${part.name}` });
  await repository.atomically((store) => unused.inherit(store, "default", source, { id: "copy", savedAt: left, createdAt: 1 }, "grace"));
  assert.deepEqual(await base.partUses("default", "copy"), [{ name: kept.name, revision: left }]);
  assert.equal((await marks("copy"))[kept.name], undefined);
  assert.equal(typeof (await marks("copy"))[dropped.name], "number");
  // A copy of a source whose content was saved since without a word of parts has nothing to go by: undeclared.
  await save("doc");
  const stale = (await base.catalog("default", ["doc"]))[0];
  await base.put("default", "grace", entry("late"));
  await repository.atomically((store) => unused.inherit(store, "default", stale, { id: "late", createdAt: 1 }, "grace"));
  assert.equal(await base.partDeclaration("default", "late"), undefined);

  // The owner cleans: what a save left unused goes at once, and is told as cleaned by them.
  await save("doc", [kept.name]);
  const cleaned = await unused.clean(ada, "doc");
  assert.deepEqual({ ...cleaned, removed: cleaned.removed.map((part) => part.name) }, { id: "doc", removed: [dropped.name], bytes: 100 });
  assert.deepEqual(removed().map((event) => [event.by, event.data.reason]), [["ada", "cleaned"]]);
  assert.equal((await refused(unused.clean(ada, "no-such-file"))).code, "not_found");
});
