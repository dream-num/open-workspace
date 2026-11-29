import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { UnitAction } from "@univerjs/protocol";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import { teamDriveEvents, teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { FILES_REPOSITORY, type FilesRepository } from "@open-workspace/drive-server/repository";
import { ORGANIZATION_REPOSITORY } from "@open-workspace/organization-server/repository";
import { Bindings } from "@open-workspace/server-core/host";
import type { ServerModule, Token } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { accountsServer } from "./testing.ts";

test("a team's members can only move, change, and take files according to their roles and settings (W15)", async (context) => {
  const { call, capability, database, person } = await accountsServer(context, { WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded" });
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const alan = await person("alan", "member");
  const eve = await person("eve", "member");
  const hedy = await person("hedy", "admin");
  const made = await capability(teamDriveOperations.create.id, { name: "Research" }, ada);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const drive = made.body as TeamDrive;
  const id = drive.id;

  for (const [userId, role] of [["grace", "contributor"], ["alan", "commenter"], ["eve", "viewer"]] as const) {
    assert.equal((await capability(teamDriveOperations.addMember.id, { id, userId, role }, ada)).status, 200);
  }
  const folder = (await call("POST", routes.files, { kind: "folder", name: "Working files", parentId: null }, ada)).body as FileView;
  const nestedDrive = await call("PATCH", routes.file(id), { parentId: folder.id }, ada);
  assert.equal(nestedDrive.status, 409);
  assert.equal(nestedDrive.body.message, "A shared drive stays at the top level.");
  assert.equal((await call("PATCH", routes.file(id), { parentId: folder.id }, eve)).status, 403);
  assert.equal((await call("PATCH", routes.file(id), { parentId: folder.id }, hedy)).status, 404);
  const renamedDrive = await call("PATCH", routes.file(id), { parentId: null, name: "New research" }, ada);
  assert.equal(renamedDrive.status, 200);
  assert.deepEqual([renamedDrive.body.parentId, renamedDrive.body.name], [null, "New research"]);

  const sheet = (await call("POST", routes.files, { kind: "sheet", name: "Measurements", parentId: folder.id }, ada)).body as FileView;
  const moved = await call("PATCH", routes.file(folder.id), { parentId: id }, ada);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual([moved.body.id, moved.body.driveId, moved.body.owner.id], [folder.id, id, id]);
  const listed = await capability("drive.file.list", {}, alan);
  assert.deepEqual(listed.body.find((entry: FileView) => entry.id === sheet.id)?.driveId, id);
  const commentOnly = (await call("GET", routes.file(sheet.id), undefined, alan)).body as FileView;
  assert.equal(commentOnly.capabilities.canComment, true);
  assert.equal(commentOnly.capabilities.canEdit, false);
  assert.equal((await call("PATCH", routes.file(sheet.id), { name: "Forbidden" }, alan)).status, 403);

  const contributed = await call("POST", routes.files, { kind: "folder", name: "Drafts", parentId: id }, grace);
  assert.equal(contributed.status, 201, JSON.stringify(contributed.body));
  assert.equal((await call("PATCH", routes.file(sheet.id), { name: "Edited" }, grace)).status, 200);
  assert.equal((await capability("drive.file.trash", { id: sheet.id }, grace)).status, 403);
  assert.equal((await call("PATCH", routes.file(folder.id), { parentId: null }, grace)).status, 403);
  assert.equal((await capability("drive.admin.file.transfer", { id: sheet.id, to: "grace" }, hedy)).status, 403);
  assert.equal((await call("POST", routes.catalogImport, { files: [{ id: "outside-import", kind: "folder", name: "Forged parent", parentId: id, createdAt: 1, modifiedAt: 1 }] }, eve)).status, 400);

  const localEntry = { id: "unique-id", kind: "project", name: "Directory", parentId: null, createdAt: 1, modifiedAt: 1 };
  assert.equal((await call("POST", routes.catalogImport, { files: [localEntry, { ...localEntry, kind: "folder" }] }, eve)).status, 400);

  const policy = await capability(teamDriveOperations.update.id, { id, settings: { allowViewerCopies: false }, expectedVersion: 0 }, ada);
  assert.equal(policy.status, 200, JSON.stringify(policy.body));
  assert.equal((await capability("office.sheet.write", { id: sheet.id, rows: [["Recorded"]] }, ada)).status, 200);
  const atViewer = await call("GET", routes.file(sheet.id), undefined, eve);
  assert.equal(atViewer.status, 200);
  const { canRead, canCopy, canDuplicate, canPrint, canDownload, canExport } = atViewer.body.capabilities;
  assert.deepEqual({ canRead, canCopy, canDuplicate, canPrint, canDownload, canExport },
    { canRead: true, canCopy: false, canDuplicate: false, canPrint: false, canDownload: false, canExport: false });
  assert.equal((await capability("office.sheet.read", { id: sheet.id, range: "A1:A1" }, eve)).status, 200);
  assert.equal((await capability("drive.file.copy", { id: sheet.id }, eve)).status, 403);
  const uploaded = (await call("POST", routes.files, { kind: "upload", name: "Notes.txt", mediaType: "text/plain", parentId: id }, ada)).body as FileView;
  const bytes = await call("PUT", routes.fileBytes(uploaded.id), "Measurements", { ...ada, "content-type": "application/octet-stream" });
  assert.equal(bytes.status, 200, JSON.stringify(bytes.body));
  assert.equal((await call("GET", routes.fileContent(uploaded.id), undefined, eve)).status, 403);
  assert.equal((await capability("drive.file.read", { id: uploaded.id }, eve)).status, 403);
  const board = (await call("POST", routes.files, { kind: "board", name: "Research board", parentId: id }, ada)).body as FileView;
  const boardExport = await call("POST", routes.boardExport, { id: board.id }, eve);
  assert.equal(boardExport.status, 403, JSON.stringify(boardExport.body));

  const actions = [UnitAction.View, UnitAction.Copy, UnitAction.Print, UnitAction.Export];
  const editor = await call("POST", `/universer-api/authz/-/object/${sheet.id}/allowed`, { unitID: sheet.id, actions }, eve);
  assert.equal(editor.status, 200, JSON.stringify(editor.body));
  assert.deepEqual(editor.body.actions, actions.map((action, index) => ({ action, allowed: index === 0 })));

  assert.equal((await capability(teamDriveOperations.updateMember.id, { id, userId: "grace", role: "contentManager" }, ada)).status, 200);
  const subfolder = (await call("POST", routes.files, { kind: "folder", name: "Archive", parentId: id }, ada)).body as FileView;
  const nested = (await call("POST", routes.files, { kind: "folder", name: "Restore me", parentId: subfolder.id }, ada)).body as FileView;
  const nestedWithTarget = (await call("POST", routes.files, { kind: "folder", name: "Restore to a folder", parentId: subfolder.id }, ada)).body as FileView;
  assert.equal((await capability("drive.file.trash", { id: subfolder.id }, grace)).status, 200);
  const restored = await capability("drive.file.restore", { id: nested.id }, grace);
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual([restored.body.parentId, restored.body.driveId], [id, id]);
  const explicit = await call("PATCH", routes.file(nestedWithTarget.id), { trashedAt: null, parentId: contributed.body.id }, grace);
  assert.equal(explicit.status, 200, JSON.stringify(explicit.body));
  assert.deepEqual([explicit.body.parentId, explicit.body.driveId], [contributed.body.id, id]);

  const movedOut = await capability("drive.file.update", { id: folder.id, folder: null }, grace);
  assert.equal(movedOut.status, 200, JSON.stringify(movedOut.body));
  const personal = (await call("GET", routes.file(sheet.id), undefined, grace)).body as FileView;
  assert.equal(personal.id, sheet.id);
  assert.equal(personal.parentId, folder.id);
  assert.equal(personal.driveId, undefined);
  assert.deepEqual([personal.owner.id, personal.owner.me], ["grace", true]);
  assert.equal((await call("GET", routes.file(sheet.id), undefined, eve)).status, 404);

  const created = await database.work.outbox.list({ workspace: "default", type: teamDriveEvents.created.type, limit: 100 });
  assert.ok(created.some((event) => event.subject === id && event.actorid === "ada" && event.module === "drive"));
  const adjusted = await database.work.outbox.list({ workspace: "default", type: teamDriveEvents.changed.type, limit: 100 });
  assert.ok(adjusted.some((event) => event.subject === id && event.actorid === "ada"));
});

test("removal keeps team files in place and Admin can appoint a new manager without reading them (W15)", async (context) => {
  const { app, call, capability, database, mcp, person } = await accountsServer(context, {
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "files,drive,organization,authorization,admin",
  });
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const hedy = await person("hedy", "admin");
  const eve = await person("eve", "member");
  const drive = (await capability(teamDriveOperations.create.id, { name: "Reports" }, ada)).body as TeamDrive;
  const id = drive.id;
  const child = (await call("POST", routes.files, { kind: "folder", name: "2027", parentId: id }, ada)).body as FileView;
  assert.equal(child.driveId, id);

  const program = await app("Drive reports", ada, "read write");
  const rpc = await mcp("tools/call", { name: "drive_drive_get", arguments: { id } }, program.headers);
  assert.equal(rpc.status, 200, JSON.stringify(rpc.body));
  assert.equal(JSON.parse(rpc.body.result.content[0].text).id, id);
  const policy = await mcp("tools/call", {
    name: "drive_drive_update", arguments: { id, settings: { allowViewerCopies: false }, expectedVersion: 0 },
  }, program.headers);
  assert.equal(policy.status, 200, JSON.stringify(policy.body));
  assert.equal(JSON.parse(policy.body.result.content[0].text).settings.allowViewerCopies, false);

  const added = await mcp("tools/call", {
    name: "drive_drive_member_add", arguments: { id, userId: "eve", role: "viewer" },
  }, program.headers);
  assert.equal(added.status, 200, JSON.stringify(added.body));
  const withViewer = JSON.parse(added.body.result.content[0].text) as TeamDrive;
  assert.equal(withViewer.members?.find((member) => member.userId === "eve")?.role, "viewer");
  const viewer = { id: child.id, subject: { kind: "user", id: "eve" } };
  const editorGrant = await capability("drive.access.grant", { ...viewer, role: "editor" }, ada);
  assert.equal(editorGrant.status, 200, JSON.stringify(editorGrant.body));
  assert.equal((await call("GET", routes.file(child.id), undefined, eve)).body.role, "editor");
  assert.equal((await capability("drive.access.revoke", viewer, ada)).status, 200);
  assert.equal((await call("GET", routes.file(child.id), undefined, eve)).body.role, "viewer");
  const grant = await capability("drive.access.grant", { ...viewer, role: "viewer" }, ada);
  assert.equal(grant.status, 200, JSON.stringify(grant.body));
  assert.equal((await call("GET", routes.file(child.id), undefined, eve)).status, 200);

  const removed = await mcp("tools/call", {
    name: "drive_drive_member_remove", arguments: { id, userId: "eve" },
  }, program.headers);
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(JSON.parse(removed.body.result.content[0].text), { id });
  const grants = await database.access.grants("default", "drive.file", [child.id]);
  assert.ok(grants.some(({ subject, role }) => subject.kind === "user" && subject.id === "eve" && role === "viewer"));
  assert.equal((await call("GET", routes.file(child.id), undefined, eve)).status, 404);

  assert.equal((await capability(teamDriveOperations.removeMember.id, { id, userId: "ada" }, ada)).status, 200);
  assert.equal((await call("GET", routes.file(child.id), undefined, ada)).status, 404);
  const listed = await capability("drive.admin.drive.list", {}, hedy);
  assert.equal(listed.status, 200);
  assert.deepEqual((listed.body as TeamDrive[]).find((entry) => entry.id === id)?.members, []);
  assert.equal((await capability("drive.admin.drive.member.add", { id, userId: "grace", role: "manager" }, hedy)).status, 200);
  assert.equal((await call("GET", routes.fileContent(child.id), undefined, hedy)).status, 404);
  assert.equal((await call("GET", routes.file(child.id), undefined, ada)).status, 404);
  const retained = (await call("GET", routes.file(child.id), undefined, grace)).body as FileView;
  assert.deepEqual([retained.id, retained.driveId, retained.owner.id], [child.id, id, id]);

  for (const [type, actor] of [[teamDriveEvents.memberRemoved.type, "ada"], [teamDriveEvents.memberAdded.type, "hedy"]]) {
    const events = await database.work.outbox.list({ workspace: "default", type, limit: 100 });
    assert.ok(events.some((event) => event.subject === id && event.actorid === actor));
  }
});

function latch() {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { open, wait };
}

function withRepository<Store>(module: ServerModule, bound: Token<Store>, wrap: (repository: Store) => Store): ServerModule {
  return {
    ...module,
    start(server, services) {
      const repositories = new Bindings().bind(bound, wrap(services.get(bound)));
      return module.start(server, {
        ...services,
        get: (token) => repositories.get(token) ?? services.get(token),
      });
    },
  };
}

async function moveTransactionContract(context: TestContext, databaseUrl?: string) {
  let beforeFileTransaction: (() => Promise<void>) | undefined;
  let insideFileTransaction: (() => Promise<void>) | undefined;
  let nextOrganizationTransaction: {
    ready: ReturnType<typeof latch>;
    mayQueue: ReturnType<typeof latch>;
    queued: ReturnType<typeof latch>;
    started: boolean;
  } | undefined;
  const available = installed.map((module) => {
    if (module.manifest.id === "files") {
      return withRepository(module, FILES_REPOSITORY, (repository): FilesRepository => ({
        ...repository,
        async atomically(change) {
          // Arrange changes before the real transaction without changing the repository's locking.
          const before = beforeFileTransaction;
          const inside = insideFileTransaction;
          beforeFileTransaction = undefined;
          insideFileTransaction = undefined;
          await before?.();
          return repository.atomically(async (store) => {
            await inside?.();
            return change(store);
          });
        },
      }));
    }
    if (module.manifest.id === "organization") {
      return withRepository(module, ORGANIZATION_REPOSITORY, (repository) => ({
        ...repository,
        async atomically(change) {
          const next = nextOrganizationTransaction;
          nextOrganizationTransaction = undefined;
          if (!next) return repository.atomically(change);
          next.ready.open();
          await next.mayQueue.wait;
          const write = repository.atomically((store) => {
            next.started = true;
            return change(store);
          });
          next.queued.open();
          return write;
        },
      }));
    }
    return module;
  });
  const { call, capability, database, mcp, person, app } = await accountsServer(context, {
    WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "files,drive,organization,authorization,admin",
    ...(databaseUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: databaseUrl } : {}),
  }, available);
  const ada = await person("ada", "member");
  const grace = await person("grace", "member");
  const hedy = await person("hedy", "admin");
  const workspace = "default";
  const made = await capability(teamDriveOperations.create.id, { name: "Research" }, ada);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const { id: drive } = made.body as TeamDrive;
  async function create(kind: string, name: string, parentId: string | null, actor: typeof ada) {
    const result = await call("POST", routes.files, { kind, name, parentId }, actor);
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body as FileView;
  }
  const source = await create("folder", "Notes", drive, ada);
  const report = await create("sheet", "Budget", source.id, ada);
  const parent = await create("folder", "Projects", null, grace);
  const target = await create("folder", "Archive", parent.id, grace);
  const content = { kind: "snapshot", body: "{}" } as const;
  await database.files.putContent(workspace, report.id, content);

  const events = async () => (await database.work.outbox.list({ workspace, type: "files.file.changed", limit: 100 }))
    .filter(({ subject }) => subject === source.id);
  const state = async () => ({
    entries: (await database.files.catalog(workspace)).filter(({ id }) => id === source.id || id === report.id),
    content: await database.files.content(workspace, report.id),
    events: await events(),
  });
  const direct = { id: target.id, subject: { kind: "user", id: "ada" } };
  assert.equal((await capability("drive.access.grant", { ...direct, role: "editor" }, grace)).status, 200);
  assert.equal((await call("PATCH", routes.file(source.id), { trashedAt: Date.now() }, ada)).status, 200);
  const inTrash = await state();
  beforeFileTransaction = async () => {
    assert.equal((await capability("drive.access.revoke", direct, grace)).status, 200);
  };
  const restore = await call("PATCH", routes.file(source.id), { trashedAt: null, parentId: target.id, name: "Restored notes" }, ada);
  assert.equal(restore.status, 404, JSON.stringify(restore.body));
  assert.deepEqual(await state(), inTrash);
  assert.equal((await call("PATCH", routes.file(source.id), { trashedAt: null }, ada)).status, 200);

  const group = await capability("organization.group.save", { name: "Archives" }, hedy);
  assert.equal(group.status, 200, JSON.stringify(group.body));
  const nested = await capability("organization.group.save", { name: "Research" }, hedy);
  assert.equal(nested.status, 200, JSON.stringify(nested.body));
  const edge = { id: group.body.id, kind: "group", member: nested.body.id };
  assert.equal((await capability("organization.group.add", { id: nested.body.id, kind: "user", member: "ada" }, hedy)).status, 200);
  assert.equal((await capability("organization.group.add", edge, hedy)).status, 200);
  const inherited = { id: parent.id, subject: { kind: "group", id: group.body.id }, role: "editor" };
  assert.equal((await capability("drive.access.grant", inherited, grace)).status, 200);
  const program = await app("Move notes", ada);
  const move = { name: "drive_file_update", arguments: { id: source.id, folder: target.id } };
  const beforeMove = await state();
  beforeFileTransaction = async () => {
    assert.equal((await capability("organization.group.remove", edge, hedy)).status, 200);
  };
  const denied = await mcp("tools/call", move, program.headers);
  assert.equal(denied.status, 200, JSON.stringify(denied.body));
  assert.equal(denied.body.result.isError, true);
  assert.deepEqual(await state(), beforeMove);

  assert.equal((await capability("organization.group.add", edge, hedy)).status, 200);
  beforeFileTransaction = async () => {
    assert.equal((await capability("organization.member.update", { userId: "ada", state: "suspended" }, hedy)).status, 200);
  };
  const suspended = await call("PATCH", routes.file(source.id), { parentId: target.id }, ada);
  assert.equal(suspended.status, 404, JSON.stringify(suspended.body));
  assert.deepEqual(await state(), beforeMove);
  assert.equal((await capability("organization.member.update", { userId: "ada", state: "active" }, hedy)).status, 200);

  // Keeping a direct viewer lets Ada read the result even if the later group change has already finished.
  assert.equal((await capability("drive.access.grant", { ...direct, role: "viewer" }, grace)).status, 200);
  const revoke = { ready: latch(), mayQueue: latch(), queued: latch(), started: false };
  nextOrganizationTransaction = revoke;
  const removing = capability("organization.group.remove", edge, hedy);
  const locked = latch();
  const mayMove = latch();
  let accepted: Awaited<ReturnType<typeof mcp>>;
  try {
    await Promise.race([revoke.ready.wait, removing.then(() => assert.fail("The group command did not reach its transaction."))]);
    insideFileTransaction = async () => { locked.open(); await mayMove.wait; };
    const moving = mcp("tools/call", move, program.headers);
    await Promise.race([locked.wait, moving.then(() => assert.fail("The move did not take the transaction lock."))]);
    revoke.mayQueue.open();
    await revoke.queued.wait;
    assert.equal(revoke.started, false, "The group change waits until the move releases the transaction lock.");
    mayMove.open();
    accepted = await moving;
    assert.equal((await removing).status, 200);
  } finally {
    revoke.mayQueue.open();
    mayMove.open();
  }
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.ok(!accepted.body.result.isError, JSON.stringify(accepted.body));
  assert.equal(JSON.parse(accepted.body.result.content[0].text).parentId, target.id);
  assert.equal((await call("GET", routes.file(target.id), undefined, ada)).body.role, "viewer");
  const after = await state();
  assert.equal(after.entries.find(({ id }) => id === source.id)?.parentId, target.id);
  assert.deepEqual(after.entries.map(({ owner }) => owner), ["grace", "grace"]);
  assert.deepEqual(after.content, beforeMove.content);
  assert.equal(after.events.length, beforeMove.events.length + 1);
}

async function moveWithoutAuthorization(context: TestContext, databaseUrl?: string) {
  let beforeFileTransaction: (() => Promise<void>) | undefined;
  const available = installed.map((module) => module.manifest.id !== "files" ? module
    : withRepository(module, FILES_REPOSITORY, (repository): FilesRepository => ({
      ...repository,
      async atomically(change) {
        const before = beforeFileTransaction;
        beforeFileTransaction = undefined;
        await before?.();
        return repository.atomically(change);
      },
    })));
  const { call, capability, database, person } = await accountsServer(context, {
    WORKSPACE_MODULES: "files,organization",
    ...(databaseUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: databaseUrl } : {}),
  }, available);
  const ada = await person("ada", "member");
  const hedy = await person("hedy", "admin");
  const create = async (name: string) => {
    const answer = await call("POST", routes.files, { kind: "folder", name, parentId: null }, ada);
    assert.equal(answer.status, 201, JSON.stringify(answer.body));
    return answer.body as FileView;
  };
  const source = await create("Notes");
  const target = await create("Archive");

  const move = (parentId: string | null) => call("PATCH", routes.file(source.id), { parentId }, ada);
  const allowed = await move(target.id);
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  const catalog = await database.files.catalog("default");
  const events = await database.work.outbox.list({ workspace: "default", type: "files.file.changed", limit: 100 });
  beforeFileTransaction = async () => {
    const suspend = await capability("organization.member.update", { userId: "ada", state: "suspended" }, hedy);
    assert.equal(suspend.status, 200, JSON.stringify(suspend.body));
  };
  const denied = await move(null);
  assert.equal(denied.status, 404, JSON.stringify(denied.body));
  assert.deepEqual(await database.files.catalog("default"), catalog);
  assert.deepEqual(await database.work.outbox.list({ workspace: "default", type: "files.file.changed", limit: 100 }), events);
}

// Each starts a server and migrates a database: on a machine running many test files at once that alone can take most
// of 15 seconds, so the bound is a minute.
test("sqlite: a move uses the permissions held when its file transaction starts (W15)", { timeout: 60_000 }, (context) =>
  moveTransactionContract(context));

test("sqlite: files check current membership in a reduced module set (W15)", { timeout: 60_000 }, (context) =>
  moveWithoutAuthorization(context));

test("postgres: a move uses the permissions held when its file transaction starts (W15)", {
  timeout: 60_000, skip: process.env.WORKSPACE_TEST_DATABASE_URL ? false : "requires the PostgreSQL test service",
}, async (context) => {
  const postgres = await startTestPostgres();
  try {
    const url = await postgres.database();
    await context.test("move authorization and membership changes share a transaction lock", (checks) => moveTransactionContract(checks, url));
    await context.test("files check current membership in a reduced module set", async (checks) => moveWithoutAuthorization(checks, await postgres.database()));
  } finally {
    await postgres.stop();
  }
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": the shared-drive list counts only current members of drives visible to the caller", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const { capability, person } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,files,drive",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  });
  const manager = await person("manager", "owner"), guest = await person("visitor", "guest");
  const outsider = await person("outside", "member");
  const made = await capability(teamDriveOperations.create.id, { name: "Planning" }, manager);
  assert.equal(made.status, 200);
  const id = made.body.id as string;
  const counts = async (actor: typeof manager) => {
    const response = await capability(teamDriveOperations.list.id, { includeMemberCounts: true }, actor);
    assert.equal(response.status, 200);
    return response.body as TeamDrive[];
  };
  assert.equal((await counts(manager))[0].memberCount, 1);
  assert.deepEqual(await counts(outsider), []);
  assert.equal((await capability(teamDriveOperations.update.id, {
    id, settings: { allowGuests: true }, expectedVersion: made.body.settingsVersion,
  }, manager)).status, 200);
  const updated = await capability(teamDriveOperations.addMember.id, { id, userId: "visitor", role: "viewer" }, manager);
  assert.equal(updated.status, 200, JSON.stringify(updated.body));
  const [summary] = await counts(guest);
  assert.equal(summary.memberCount, 2);
  assert.equal(summary.members, undefined);
  assert.equal((await capability(teamDriveOperations.update.id, { id, settings: { allowGuests: false }, expectedVersion: updated.body.settingsVersion }, manager)).status, 200);
  assert.deepEqual(await counts(guest), []);
  assert.equal((await counts(manager))[0].memberCount, 1);
  const unchanged = await capability(teamDriveOperations.list.id, {}, manager);
  assert.equal(unchanged.body[0].memberCount, undefined);
});

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": administrators can disable and restore shared drive creation (W15)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const { capability, call, person, mcp, app } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,files,drive,admin",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  });
  const admin = await person("hedy", "admin");
  const member = await person("ada", "member");
  const guest = await person("eve", "guest");
  const importer = await person("grace", "member");
  const program = await app("Create shared drives", member);
  const create = (name: string) => capability(teamDriveOperations.create.id, { name }, member);
  const setting = { key: "files.allowSharedDriveCreation", value: false, expectedVersion: 0 };
  const existing = await create("Existing");
  assert.equal(existing.status, 200);
  assert.equal((await capability("admin.setting.change", setting, member)).status, 403);
  assert.equal((await capability("admin.setting.change", setting, admin)).status, 200);

  const project = { kind: "project", name: "New project", parentId: null };
  assert.equal((await create("Blocked")).status, 403);
  const tool = { name: "drive_drive_create", arguments: { name: "Program drive" } };
  const denied = await mcp("tools/call", tool, program.headers);
  assert.equal(denied.body.result.isError, true);
  assert.match(denied.body.result.content[0].text, /turned off shared drive creation/);
  assert.equal((await call("POST", routes.files, project, member)).status, 403);
  const entry = { ...project, createdAt: 1, modifiedAt: 1 };
  const imported = await call("POST", routes.catalogImport, { files: [
    { ...entry, id: "personal", kind: "folder" }, { ...entry, id: "blocked" },
  ] }, importer);
  assert.equal(imported.status, 403);
  assert.deepEqual((await call("GET", routes.files, undefined, importer)).body, []);
  assert.equal((await capability("drive.drive.get", { id: existing.body.id }, member)).status, 200);
  assert.equal((await call("POST", routes.files, { ...project, kind: "folder" }, member)).status, 201);
  assert.deepEqual((await capability("drive.drive.list", {}, member)).body.map((drive: TeamDrive) => drive.id), [existing.body.id]);

  assert.equal((await capability("admin.setting.change", { ...setting, value: true, expectedVersion: 1 }, admin)).status, 200);
  const allowed = await mcp("tools/call", tool, program.headers);
  assert.equal(JSON.parse(allowed.body.result.content[0].text).name, tool.arguments.name);
  assert.equal((await capability(teamDriveOperations.create.id, { name: "Guest drive" }, guest)).status, 403);
});
