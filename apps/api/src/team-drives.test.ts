import assert from "node:assert/strict";
import { test } from "node:test";
import { UnitAction } from "@univerjs/protocol";
import { routes } from "@open-workspace/core/api";
import type { FileView } from "@open-workspace/core/files";
import { teamDriveEvents, teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { accountsServer } from "./testing.ts";

test("a team's members can only move, change, and take files according to their roles and settings (W15)", async (context) => {
  const { call, capability, database, person } = await accountsServer(context, { WORKSPACE_TESTING: "1" });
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
  assert.equal(nestedDrive.body.message, "A project stays at the top level.");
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
