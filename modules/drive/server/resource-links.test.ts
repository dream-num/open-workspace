import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { FileCapabilities, Role } from "@open-workspace/core/access";
import type { Authorization, Placement, Reach } from "@open-workspace/server-core/authorization";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ModelService } from "@open-workspace/server-core/models";
import { createResourceLinks } from "@open-workspace/server-core/resource-links";
import { filesAccess } from "./access.ts";
import { memoryFiles } from "./memory.ts";
import { driveResourceLinkResolver } from "./resource-links.ts";

const ORIGIN = "https://workspace.example.test";

const ctx = (userId: string, name = userId, workspace = "org-1"): ExecutionContext => ({
  workspace,
  actor: { id: userId, name, kind: "person" },
  role: "member",
  scopes: ["read", "write"],
  channel: "page",
  requestId: "req-1",
});

function capabilitiesFor(role: Role): FileCapabilities {
  return {
    canRead: true,
    canComment: role !== "viewer",
    canEdit: role === "editor" || role === "manager",
    canCreateChild: role === "editor" || role === "manager",
    canMove: role === "manager",
    canTrash: role === "manager",
    canDelete: role === "manager",
    canSeeAccess: true,
    canShare: role === "editor" || role === "manager",
    canManageAccess: role === "manager",
    canCopy: true,
    canDuplicate: true,
    canPrint: true,
    canDownload: true,
    canExport: true,
    canReadHistory: role === "editor" || role === "manager",
  };
}

function fakeAuthorization(
  grants: Map<string, Map<string, Role>>,
  protectedSet = new Set<string>(),
): Authorization {
  return {
    register() {},
    async check() {},
    async reach(context: ExecutionContext, _type: string, placements: Map<string, Placement>) {
      const out = new Map<string, Reach>();
      for (const [id, placement] of placements) {
        if (placement.owner === context.actor.id) {
          out.set(id, { role: "manager", owner: true, capabilities: capabilitiesFor("manager") });
          continue;
        }
        const role = grants.get(id)?.get(context.actor.id);
        if (role) out.set(id, { role, owner: false, capabilities: capabilitiesFor(role) });
      }
      return out;
    },
    async protectedAmong(_workspace: string, _type: string, placements: Map<string, Placement>) {
      const out = new Set<string>();
      for (const [id, placement] of placements) {
        if (protectedSet.has(id) || placement.parents.some((parent: string) => protectedSet.has(parent))) {
          out.add(id);
        }
      }
      return out;
    },
    async forget() {},
  } as unknown as Authorization;
}

const fakeMemberships: Memberships = {
  async of() { return []; },
  async admit() {},
  async invitations() { return []; },
  async answer() { return undefined; },
  async local() { return { id: "org-1", name: "Org 1", role: "owner" }; },
  async groupsOf() { return []; },
  async people(_workspace, ids) {
    const directory: Record<string, { id: string; name: string; picture?: string }> = {
      ada: { id: "ada", name: "Ada Lovelace", picture: "https://cdn.example.test/ada.png" },
      bob: { id: "bob", name: "Bob Builder" },
    };
    return ids.map((id) => directory[id]).filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  },
};

test("Drive resource links parse all file and folder patterns and resolve per-reader cards with cover, activity, protection, labels, and restricted isolation (CHAT-129, CHAT-135)", async (t) => {
  const repository = memoryFiles();
  const grants = new Map<string, Map<string, Role>>([
    ["doc-1", new Map([["bob", "editor"], ["carol", "viewer"]])],
    ["slide-1", new Map([["bob", "viewer"]])],
    ["pdf-1", new Map([["bob", "viewer"]])],
    ["fld-1", new Map([["bob", "viewer"]])],
    ["protected-1", new Map([["bob", "viewer"]])],
    ["labelled-1", new Map([["bob", "viewer"]])],
    ["trashed-1", new Map([["bob", "viewer"]])],
  ]);
  const protectedIds = new Set(["protected-1"]);
  const authz = fakeAuthorization(grants, protectedIds);
  const access = filesAccess(repository, authz, fakeMemberships);

  let modelConfigured = true;
  const models = {
    configured: async () => modelConfigured,
  } as unknown as ModelService;

  const links = createResourceLinks(ORIGIN);
  links.register(driveResourceLinkResolver({
    repository,
    access,
    memberships: fakeMemberships,
    models,
    allowAccessRequests: true,
  }));

  await repository.put("org-1", "ada", { id: "doc-1", name: "Q1 Budget", kind: "doc", parentId: null, createdAt: 1000, modifiedAt: 2000, savedAt: 2500 });
  await repository.put("org-1", "ada", { id: "slide-1", name: "Roadmap Deck", kind: "slide", parentId: null, createdAt: 1000, modifiedAt: 2100, savedAt: 2600 });
  await repository.put("org-1", "ada", { id: "pdf-1", name: "Contract.pdf", kind: "pdf", parentId: null, createdAt: 1000, modifiedAt: 2200, savedAt: 2700 });
  await repository.put("org-1", "ada", { id: "fld-1", name: "Finance", kind: "folder", parentId: null, createdAt: 1000, modifiedAt: 2300 });
  await repository.put("org-1", "ada", { id: "protected-1", name: "Board Secrets", kind: "doc", parentId: null, createdAt: 1000, modifiedAt: 2400, savedAt: 2800 });
  await repository.put("org-1", "ada", { id: "labelled-1", name: "Restricted Sheet", kind: "sheet", parentId: null, createdAt: 1000, modifiedAt: 2450, savedAt: 2900 });
  await repository.put("org-1", "ada", { id: "trashed-1", name: "Old Draft", kind: "doc", parentId: null, createdAt: 1000, modifiedAt: 2500, trashedAt: 3000 });
  await repository.put("org-1", "ada", { id: "private-1", name: "Secret Salary Plan", kind: "sheet", parentId: null, createdAt: 1000, modifiedAt: 2500, savedAt: 3100 });

  await repository.putMark("org-1", "bob", "doc-1", { openedAt: 4000 });
  await repository.putFileVersion("org-1", {
    id: "ver-1",
    fileId: "doc-1",
    versionNumber: 1,
    contentRevision: 2500,
    createdBy: "bob",
    createdAt: 2500,
  });

  await repository.createLabelDefinition("org-1", {
    id: "lbl-nodl",
    name: "Strictly Confidential",
    description: "No downloads or previews",
    fields: [],
    rules: { noDownload: true },
    state: "active",
    version: 1,
    createdAt: 1000,
    createdBy: "ada",
    updatedAt: 1000,
    updatedBy: "ada",
  });
  await repository.putFileLabel("org-1", {
    fileId: "labelled-1",
    labelId: "lbl-nodl",
    values: {},
    updatedAt: 1500,
    updatedBy: "ada",
  });

  // Parse all 5 Drive URL patterns.
  assert.deepEqual(links.parse(`${ORIGIN}/d/doc-1`, "org-1")?.ref, { workspace: "org-1", type: "drive.file", id: "doc-1" });
  assert.deepEqual(links.parse(`${ORIGIN}/#/file/doc-1`, "org-1")?.ref, { workspace: "org-1", type: "drive.file", id: "doc-1" });
  assert.deepEqual(links.parse(`${ORIGIN}/#/open/doc-1`, "org-1")?.ref, { workspace: "org-1", type: "drive.file", id: "doc-1" });
  assert.deepEqual(links.parse(`${ORIGIN}/#/drive/folder/fld-1`, "org-1")?.ref, { workspace: "org-1", type: "drive.folder", id: "fld-1" });
  assert.deepEqual(links.parse(`${ORIGIN}/#/folder/fld-1`, "org-1")?.ref, { workspace: "org-1", type: "drive.folder", id: "fld-1" });

  // Resolve batch for Bob (editor on doc-1, viewer on slide-1/pdf-1/fld-1/protected-1/labelled-1/trashed-1, unauthorized on private-1).
  const marks = t.mock.method(repository, "marks");
  const editors = t.mock.method(repository, "latestFileEditors");
  const versions = t.mock.method(repository, "latestFileVersion");
  const rules = t.mock.method(repository, "fileLabelRules");
  const allLabels = t.mock.method(repository, "allFileLabels");
  const bobCards = await links.resolve(ctx("bob", "Bob Builder"), [
    { workspace: "org-1", type: "drive.file", id: "doc-1" },
    { workspace: "org-1", type: "drive.file", id: "slide-1" },
    { workspace: "org-1", type: "drive.file", id: "pdf-1" },
    { workspace: "org-1", type: "drive.folder", id: "fld-1" },
    { workspace: "org-1", type: "drive.file", id: "protected-1" },
    { workspace: "org-1", type: "drive.file", id: "labelled-1" },
    { workspace: "org-1", type: "drive.file", id: "trashed-1" },
    { workspace: "org-1", type: "drive.file", id: "private-1" },
    { workspace: "org-1", type: "drive.file", id: "does-not-exist" },
    { workspace: "org-2", type: "drive.file", id: "doc-1" },
  ]);

  const visible = ["doc-1", "slide-1", "pdf-1", "fld-1", "protected-1", "labelled-1"];
  assert.deepEqual(marks.mock.calls.map((call) => call.arguments), [["org-1", "bob", visible]]);
  assert.deepEqual(editors.mock.calls.map((call) => call.arguments), [["org-1", visible]]);
  assert.equal(versions.mock.callCount(), 0);
  assert.equal(allLabels.mock.callCount(), 0);
  assert.equal(rules.mock.callCount(), 2);
  assert.deepEqual(rules.mock.calls[1]?.arguments, ["org-1", visible]);

  assert.deepEqual(bobCards[0], {
    ref: { workspace: "org-1", type: "drive.file", id: "doc-1" },
    state: "ok",
    kind: "doc",
    name: "Q1 Budget",
    cover: { unit: "doc", savedAt: 2500 },
    owner: { id: "ada", name: "Ada Lovelace", avatar: "https://cdn.example.test/ada.png", isCaller: false },
    activity: { savedAt: 2500, lastEditorName: "Bob Builder", openedAt: 4000 },
    reader: { role: "editor", canShare: true, canManage: false },
    summarize: true,
  });

  // Slide has whole: true cover.
  assert.equal(bobCards[1]?.state, "ok");
  if (bobCards[1]?.state === "ok") {
    assert.deepEqual(bobCards[1].cover, { unit: "slide", savedAt: 2600, whole: true });
    assert.deepEqual(bobCards[1].reader, { role: "viewer", canShare: false, canManage: false });
    assert.equal(bobCards[1].summarize, true);
  }

  // PDF now renders page 1 as a document cover and can still be summarized when model is configured.
  assert.equal(bobCards[2]?.state, "ok");
  if (bobCards[2]?.state === "ok") {
    assert.equal(bobCards[2].kind, "pdf");
    assert.ok(bobCards[2].cover && "unit" in bobCards[2].cover && bobCards[2].cover.unit === "doc");
    assert.equal(bobCards[2].summarize, true);
  }

  // Folder has kind "folder", no cover, and summarize: false.
  assert.equal(bobCards[3]?.state, "ok");
  if (bobCards[3]?.state === "ok") {
    assert.equal(bobCards[3].kind, "folder");
    assert.equal(bobCards[3].cover, undefined);
    assert.equal(bobCards[3].summarize, false);
  }

  // Protected file omits cover and sets summarize: false.
  assert.equal(bobCards[4]?.state, "ok");
  if (bobCards[4]?.state === "ok") {
    assert.equal(bobCards[4].name, "Board Secrets");
    assert.equal(bobCards[4].cover, undefined);
    assert.equal(bobCards[4].summarize, false);
  }

  // File with noDownload sensitivity label omits cover.
  assert.equal(bobCards[5]?.state, "ok");
  if (bobCards[5]?.state === "ok") {
    assert.equal(bobCards[5].name, "Restricted Sheet");
    assert.equal(bobCards[5].cover, undefined);
  }

  // Trashed file returns state "trashed" with name for authorized reader.
  assert.deepEqual(bobCards[6], {
    ref: { workspace: "org-1", type: "drive.file", id: "trashed-1" },
    state: "trashed",
    name: "Old Draft",
  });

  // Unauthorized reader receives strictly state: "restricted" with zero private fields leaked,
  // indistinguishable from a nonexistent id (CHAT-129).
  assert.deepEqual(bobCards[7], {
    ref: { workspace: "org-1", type: "drive.file", id: "private-1" },
    state: "restricted",
    canRequestAccess: true,
  });
  assert.equal(JSON.stringify(bobCards[7]).includes("Secret Salary Plan"), false);
  assert.deepEqual(bobCards[8], {
    ref: { workspace: "org-1", type: "drive.file", id: "does-not-exist" },
    state: "restricted",
    canRequestAccess: true,
  });

  // Cross-organization link is strictly restricted without canRequestAccess.
  assert.deepEqual(bobCards[9], {
    ref: { workspace: "org-2", type: "drive.file", id: "doc-1" },
    state: "restricted",
  });

  // Unauthorized reader on trashed file also gets restricted without learning name or trashed state.
  const [strangerTrashed] = await links.resolve(ctx("dave", "Dave"), [
    { workspace: "org-1", type: "drive.file", id: "trashed-1" },
  ]);
  assert.deepEqual(strangerTrashed, {
    ref: { workspace: "org-1", type: "drive.file", id: "trashed-1" },
    state: "restricted",
    canRequestAccess: true,
  });
  assert.equal(JSON.stringify(strangerTrashed).includes("Old Draft"), false);

  // When no model is configured, summarize is false.
  modelConfigured = false;
  const [ownerDoc] = await links.resolve(ctx("ada", "Ada Lovelace"), [
    { workspace: "org-1", type: "drive.file", id: "doc-1" },
  ]);
  assert.equal(ownerDoc?.state, "ok");
  if (ownerDoc?.state === "ok") {
    assert.equal(ownerDoc.owner.isCaller, true);
    assert.deepEqual(ownerDoc.reader, { role: "manager", canShare: true, canManage: true });
    assert.equal(ownerDoc.summarize, false);
  }

  grants.get("doc-1")?.delete("bob");
  const [revoked] = await links.resolve(ctx("bob"), [{ workspace: "org-1", type: "drive.file", id: "doc-1" }]);
  assert.equal(revoked?.state, "restricted");
  assert.equal(editors.mock.callCount(), 2);
});

test("Drive cards keep partial activity on read errors but fail closed on preview policy errors", async (t) => {
  const repository = memoryFiles();
  const access = filesAccess(repository, undefined);
  const links = createResourceLinks(ORIGIN);
  links.register(driveResourceLinkResolver({ repository, access, memberships: fakeMemberships }));
  const refs = ["first", "second"].map((id) => ({ workspace: "org-1", type: "drive.file", id }));
  for (const { id } of refs) {
    await repository.put("org-1", "ada", { id, name: id, kind: "doc", parentId: null, createdAt: 1, modifiedAt: 2 });
    await repository.putFileVersion("org-1", { id, fileId: id, versionNumber: 1, contentRevision: 2, createdBy: "bob", createdAt: 2 });
  }
  const fail = async () => { throw new Error("read failed"); };
  t.mock.method(repository, "marks", fail);
  t.mock.method(repository, "latestFileEditors", fail);
  t.mock.method(repository, "latestFileVersion").mock.mockImplementationOnce(fail);
  const cards = await links.resolve(ctx("ada"), refs);
  assert.deepEqual(cards.map((card) => card.state === "ok" && card.activity), [
    { savedAt: 2 }, { savedAt: 2, lastEditorName: "Bob Builder" },
  ]);
  // Access succeeds. The independent preview policy lookup fails.
  t.mock.method(repository, "fileLabelRules").mock.mockImplementationOnce(fail, 1);
  assert.deepEqual(await links.resolve(ctx("ada"), refs), refs.map((ref) => ({ ref, state: "restricted" })));
});

test("image cards share one current OCR policy and archive cards honor the import limit", async () => {
  const repository = memoryFiles();
  const links = createResourceLinks(ORIGIN);
  let enabled = false, checks = 0;
  links.register(driveResourceLinkResolver({
    repository,
    access: filesAccess(repository, undefined),
    models: { configured: async () => true } as unknown as ModelService,
    uploadReader: {
      version: async () => "version",
      async ocrPolicy() {
        checks++;
        return (type, size) => enabled && type === "image/png" && size < 1024;
      },
      async read() { assert.fail("resolving cards must not perform recognition"); },
    },
  }));
  const files = [
    { id: "small", mediaType: "image/png", size: 100 },
    { id: "large", mediaType: "image/png", size: 2048 },
    { id: "bundle", mediaType: "application/zip", size: 2048 },
    { id: "oversize", mediaType: "application/zip", size: 33 * 1024 * 1024 },
  ];
  for (const file of files) await repository.put("org-1", "ada", {
    ...file, name: file.id, kind: "upload", parentId: null, createdAt: 1000, modifiedAt: 2000,
  });
  const resolve = async () => (await links.resolve(ctx("ada"), files.map(({ id }) => ({
    workspace: "org-1", type: "drive.file", id,
  })))).map(card => card.state === "ok" && card.summarize);
  assert.deepEqual(await resolve(), [false, false, true, false]);
  enabled = true;
  assert.deepEqual(await resolve(), [true, false, true, false]);
  assert.equal(checks, 2);
});
