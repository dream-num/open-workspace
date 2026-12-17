import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { fileRef, type WorkspaceFile } from "@open-workspace/core/files";
import type { SourcePassage } from "@open-workspace/core/knowledge";
import type { Authorization, SearchTokenResolver } from "@open-workspace/server-core/authorization";
import type { CanonicalPassages } from "@open-workspace/server-core/knowledge";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { filesAccess } from "./access.ts";
import { drivePassages } from "./knowledge.ts";
import { memoryFiles } from "./memory.ts";

const context = (id: string, workspace = "studio"): ExecutionContext => ({
  workspace, actor: { id, name: id, kind: "person" }, role: "admin", channel: "http", requestId: "read", scopes: ["read"],
});
test("delegated search narrows the catalog but still checks each candidate with the original agent", async () => {
  const store = memoryFiles();
  const acting = context("ada");
  acting.actor = { ...acting.actor, agent: { id: "assistant", name: "Assistant" } };
  await store.put("studio", "ben", { id: "shared", name: "Proposal", kind: "doc", parentId: null, createdAt: 1, modifiedAt: 1 });
  let checks = 0;
  const authorization: Pick<Authorization, "register" | "registerSearchTokens" | "registerSearchMemberships" | "sharedWith" | "grantCandidates" | "reach"> = {
    register() {}, registerSearchTokens() {}, registerSearchMemberships() {},
    async sharedWith() { return assert.fail("The catalog already resolves placements for candidates."); },
    async grantCandidates(ctx) {
      assert.equal(ctx, acting);
      return ["shared"];
    },
    async reach(ctx, _type, placements) {
      assert.equal(ctx, acting);
      assert(placements.has("shared"));
      checks++;
      return new Map();
    },
  };
  const access = filesAccess({
    ...store,
    catalog: async () => assert.fail("Unexpected full directory read."),
    async catalogForReader(workspace, reader, ids) {
      assert.equal(reader, "ada");
      assert.deepEqual(ids, ["shared"]);
      return store.catalog(workspace, ids);
    },
  }, authorization as Authorization);
  const listing = await access.visible({ user: "ada", workspace: "studio", context: acting }, "listing");
  assert.equal(checks, 1);
  assert.deepEqual(listing.views, []);
});

test("search keeps shared Drive membership out of the file projection and indexes both label keys", async () => {
  const store = memoryFiles();
  let project: SearchTokenResolver | undefined;
  let memberships: ((context: ExecutionContext) => Promise<string[]>) | undefined;
  const authorization: Pick<Authorization, "register" | "registerSearchTokens" | "registerSearchMemberships"> = {
    register() {},
    registerSearchTokens(_type, resolver) { project = resolver; },
    registerSearchMemberships(provider) { memberships = provider; },
  };
  filesAccess(store, authorization as Authorization);
  assert.ok(project && memberships);
  const { workspace } = context("ada");
  const root: WorkspaceFile = { id: "team", name: "Team", kind: "project", parentId: null, createdAt: 1, modifiedAt: 1 };
  const ref = fileRef(workspace, "memo");
  await store.put(workspace, "ada", root);
  await store.createTeamDrive(workspace, root.id, "ada");
  await store.put(workspace, "ada", { ...root, id: ref.id, name: "Memo", kind: "doc", parentId: root.id });
  await store.createLabelDefinition(workspace, {
    id: "L1", name: "Confidential", description: "", fields: [], state: "active", version: 1,
    createdAt: 1, createdBy: "ada", updatedAt: 1, updatedBy: "ada",
  });
  await store.putFileLabel(workspace, { fileId: ref.id, labelId: "L1", values: {}, updatedAt: 1, updatedBy: "ada" });
  const initial = await project(ref);
  assert.deepEqual(initial, { allow: ["drive:team", "user:ada"], labels: ["label:l1", "label:confidential"], parents: ["team"] });
  assert.deepEqual(await memberships(context("bob")), []);
  await store.putTeamDriveMember(workspace, root.id, "bob", "viewer");
  assert.deepEqual(await memberships(context("bob")), ["drive:team"]);
  assert.deepEqual(await project(ref), initial);
  await store.putTeamDriveMember(workspace, root.id, "bob", null);
  assert.deepEqual(await memberships(context("bob")), []);
});

test("Drive rechecks live ownership, source namespace, ancestors, trash and current revision", async () => {
  const store = memoryFiles();
  const source = drivePassages(store, filesAccess(store, undefined), { register() {}, registerQuery() {}, registerProjection() {}, project() { return []; } });
  const folder: WorkspaceFile = { id: "root", name: "Offers", parentId: null, kind: "folder", createdAt: 1, modifiedAt: 1 };
  const file: WorkspaceFile = { ...folder, id: "doc", name: "Acme", parentId: "root", kind: "doc" };
  await store.put("studio", "ada", folder);
  await store.put("studio", "ada", file);
  const ref = fileRef("studio", "doc");
  const snapshot = await source.read(ref);
  assert.deepEqual(snapshot?.places, [fileRef("studio", "root")]);
  assert.equal(snapshot?.passages[0].text, "Acme");
  assert.deepEqual(await source.readableRevisions(context("ada"), [ref, { ...ref, source: { connection: "other", id: "x" } }]), [snapshot?.revision, undefined]);
  assert.deepEqual(await source.readableRevisions(context("bob"), [ref]), [undefined]);
  assert.deepEqual(await source.readableRevisions(context("ada", "other"), [ref]), [undefined]);
  await store.put("studio", "ada", { ...file, name: "New name" });
  const [renamed] = await source.readableRevisions(context("ada"), [ref]);
  assert.ok(renamed && renamed !== snapshot?.revision);
  await store.put("studio", "ada", { ...folder, trashedAt: 10 });
  assert.equal(await source.read(ref), undefined);
  assert.deepEqual(await source.readableRevisions(context("ada"), [ref]), [undefined]);
});

test("an Office upload with more passages than the engine's argument limit is indexed once", async () => {
  const store = memoryFiles(), ref = fileRef("studio", "original");
  await store.put("studio", "ada", { id: ref.id, kind: "upload", name: "Budget.xls", parentId: null, createdAt: 1, modifiedAt: 2 });
  await store.putContent("studio", ref.id, { kind: "bytes", size: 1 });
  const cell: SourcePassage = { key: "first", text: "Budget", anchor: { kind: "cell", sheetId: "s", row: 0, column: 0 }, language: "en" };
  let reads = 0;
  const source = drivePassages(store, filesAccess(store, undefined), {
    register() {}, registerQuery() {}, registerProjection() {}, project: () => [],
  }, {
    blobs: memoryBlobStores().area("blobs"),
    port: {
      officeFormat: () => "xls", async version() { return "1"; },
      async read() {
        reads++;
        const cells = Array<SourcePassage>(238_728).fill(cell);
        cells[cells.length - 1] = { ...cell, key: "last", text: "Total" };
        return cells;
      },
    },
  });
  const indexed = await source.read(ref);
  assert.ok(indexed?.checkpoint);
  assert.equal(indexed.passages.length, 238_729);
  assert.equal(indexed.passages[0].key, "name");
  assert.equal(indexed.passages.at(-1)?.key, "last");
  assert.deepEqual((await source.read(ref, indexed.checkpoint))?.changedKeys, []);
  assert.equal(reads, 1);
});

test("Drive requests only the main-revision delta and never opens a mirrored blob for native content", async t => {
  const store = memoryFiles();
  const ref = fileRef("studio", "sheet");
  const file: WorkspaceFile = { id: ref.id, kind: "sheet", name: "Budget", parentId: null, createdAt: 1, modifiedAt: 2 };
  await store.put("studio", "ada", file);
  const content = t.mock.method(store, "content");
  let version = "1";
  const cell = (key: string): SourcePassage => ({ key, text: key, language: "en", anchor: { kind: "cell", sheetId: "s", row: 0, column: 0 } });
  const native = {
    events: ["office.revision.committed"],
    async revisions() { return new Map([[ref.id, version]]); },
    async read(_ref, at) { assert.equal(at, version); return [cell("a"), cell("b")]; },
    async changes(_ref, from, to) { return from === "1" && to === "2" ? { keys: ["a", "b"], passages: [cell("b")] } : undefined; },
  } satisfies CanonicalPassages;
  const full = t.mock.method(native, "read"), delta = t.mock.method(native, "changes");
  const source = drivePassages(store, filesAccess(store, undefined), { register() {}, registerQuery() {}, registerProjection() {},
    canonical: () => native, projectionEvents: () => native.events, project() { assert.fail("native content went through the Drive mirror"); } });
  const first = await source.read(ref);
  assert.ok(first?.checkpoint);
  assert.equal((await source.metadata?.(ref))?.revision, first.revision);
  assert.equal((await source.metadata?.(ref))?.revision, first.revision);
  assert.equal(full.mock.callCount(), 1, "checking a source twice does not project its contents again");
  assert.doesNotMatch(first.checkpoint, /Budget|ada/);
  assert.deepEqual(first.passages.map(p => p.key), ["name", "a", "b"]);
  version = "2";
  const second = await source.read(ref, first.checkpoint);
  assert.deepEqual(second?.changedKeys, ["a", "b"]);
  assert.deepEqual(second?.passages.map(p => p.key), ["b"]);
  assert.ok(second?.checkpoint && second.checkpoint !== first.checkpoint);
  assert.deepEqual((await source.read(ref, second.checkpoint))?.changedKeys, []);
  assert.deepEqual(await source.readableRevisions(context("ada"), [ref]), [second.revision]);
  assert.deepEqual(await source.readableRevisions(context("bob"), [ref]), [undefined]);
  assert.equal(full.mock.callCount(), 1);
  assert.equal(delta.mock.callCount(), 1);
  version = "4";
  assert.equal((await source.read(ref, second.checkpoint))?.changedKeys, undefined);
  await store.put("studio", "ada", { ...file, name: "Forecast" });
  assert.deepEqual((await source.read(ref, second.checkpoint))?.passages.map(p => p.text), ["Forecast", "a", "b"]);
  assert.equal((await source.read(ref, "old-format"))?.changedKeys, undefined);
  assert.equal(full.mock.callCount(), 4);
  assert.equal(delta.mock.callCount(), 2);
  assert.equal(content.mock.callCount(), 0);
  const fullOnly = drivePassages(store, filesAccess(store, undefined), { register() {}, registerQuery() {}, registerProjection() {}, project: () => [],
    canonical: () => ({ ...native, changes: undefined }) });
  const complete = await fullOnly.read(ref);
  assert.equal(full.mock.callCount(), 5);
  assert.deepEqual((await fullOnly.read(ref, complete?.checkpoint))?.changedKeys, []);
  assert.equal(full.mock.callCount(), 5);
});
