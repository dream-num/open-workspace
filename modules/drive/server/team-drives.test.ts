import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { teamDriveEvents, teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { contextFor, createRegistry } from "@open-workspace/server-core/capabilities";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { memoryFiles } from "./memory.ts";
import { putNewFile } from "./projects.ts";
import { teamDriveCapabilities } from "./team-drives.ts";

const workspace = { id: "design", name: "Design" };
const people: Record<string, WorkspaceRole> = { ada: "member", gus: "guest", mel: "admin", sol: "member" };

function setup() {
  const repository = memoryFiles();
  const directory: Memberships = {
    async of(userId) { return people[userId] ? [{ ...workspace, role: people[userId] }] : []; },
    async roles(_workspace, userIds) {
      return new Map(userIds.filter((id) => people[id]).map((id) => [id, people[id]]));
    },
    async admit() {},
    async invitations() { return []; },
    async answer() { return undefined; },
    async local() { return { ...workspace, role: "owner" }; },
    async groupsOf() { return []; },
    async people() { return []; },
  };
  const events: { type: string; data: Record<string, unknown> }[] = [];
  const registry = createRegistry({ checkOutputs: true });
  registry.register(teamDriveCapabilities({
    repository, memberships: directory,
    async create(caller, name) {
      const entry = { id: "team", kind: "project", name, parentId: null, createdAt: 1, modifiedAt: 1 };
      await repository.atomically((store) => putNewFile(store, caller, entry));
      return entry;
    },
    async announce(_caller, type, data) { events.push({ type, data }); },
  }));
  function as(user: string, channel: "http" | "mcp" = "http") {
    return contextFor({ user: { id: user, name: user }, kind: "person", scopes: ["read", "write"], workspace: { ...workspace, role: people[user] } }, channel);
  }
  return { execute: registry.execute, as, repository, events };
}

const isError = (code: WorkspaceError["code"]) => (error: unknown) => error instanceof WorkspaceError && error.code === code;
const operations = teamDriveOperations;

test("a team Drive update requires a name or versioned settings over HTTP and MCP", async () => {
  const { execute, as } = setup();
  await execute(operations.create.id, { name: "Plans" }, as("ada"));
  const id = "team";
  const settings = { allowGuests: true };
  for (const channel of ["http", "mcp"] as const) {
    const caller = as("ada", channel);
    await assert.rejects(execute(operations.update.id, { id }, caller), isError("invalid_input"));
    await assert.rejects(execute(operations.update.id, { id, expectedVersion: 0 }, caller), isError("invalid_input"));
    await assert.rejects(execute(operations.update.id, { id, settings }, caller), isError("invalid_input"));
    await assert.rejects(execute(operations.update.id, { id, name: "Unversioned", settings }, caller), isError("invalid_input"));
  }
  const renamed = await execute(operations.update.id, { id, name: "Research" }, as("ada")) as TeamDrive;
  assert.equal(renamed.name, "Research");
  assert.equal(renamed.settingsVersion, 0);
  const changed = await execute(operations.update.id, { id, settings, expectedVersion: 0 }, as("ada", "mcp")) as TeamDrive;
  assert.equal(changed.name, "Research");
  assert.equal(changed.settings.allowGuests, true);
  assert.equal(changed.settingsVersion, 1);
});

test("team Drive settings use a version and a locked setting cannot be changed with a rename", async () => {
  const { execute, as } = setup();
  await execute(operations.create.id, { name: "Plans" }, as("ada"));
  const locked = await execute("drive.admin.drive.setting.change",
    { id: "team", key: "allowViewerCopies", value: false, expectedVersion: 0, lock: "Internal plans" }, as("mel")) as TeamDrive;
  assert.equal(locked.settingsVersion, 1);
  assert.equal(locked.locks.allowViewerCopies?.reason, "Internal plans");
  await assert.rejects(execute(operations.update.id, {
    id: "team", name: "A stale rename", settings: { allowGuests: true }, expectedVersion: 0,
  }, as("ada")), isError("conflict"));
  await assert.rejects(execute(operations.update.id, {
    id: "team", name: "An unauthorized rename", settings: { allowViewerCopies: true }, expectedVersion: 1,
  }, as("ada")), isError("forbidden"));
  assert.deepEqual(await execute(operations.get.id, { id: "team" }, as("ada")), { ...locked, role: "manager" });
});

test("an admin recovers a team Drive after its last manager leaves without joining it", async () => {
  const { execute, as, events } = setup();
  await execute(operations.create.id, { name: "Plans" }, as("ada"));
  await execute(operations.removeMember.id, { id: "team", userId: "ada" }, as("ada"));
  assert.deepEqual(await execute(operations.list.id, {}, as("ada")), []);
  const managerless = await execute("drive.admin.drive.list", {}, as("mel")) as TeamDrive[];
  assert.deepEqual(managerless.map((drive) => [drive.id, drive.members]), [["team", []]]);
  await assert.rejects(execute("drive.admin.drive.member.add", { id: "team", userId: "mel", role: "manager" }, as("mel")), isError("forbidden"));
  await execute("drive.admin.drive.member.add", { id: "team", userId: "sol", role: "manager" }, as("mel"));
  assert.deepEqual(await execute(operations.list.id, {}, as("mel")), []);
  assert.equal((await execute(operations.get.id, { id: "team" }, as("sol", "mcp")) as TeamDrive).role, "manager");
  assert.deepEqual(events, [
    { type: teamDriveEvents.memberRemoved.type, data: { id: "team", userId: "ada" } },
    { type: teamDriveEvents.memberAdded.type, data: { id: "team", userId: "sol", role: "manager" } },
  ]);
});

test("an administrator can remove a guest from a team Drive that no longer allows guests", async () => {
  const { execute, as, repository } = setup();
  await execute(operations.create.id, { name: "Plans" }, as("ada"));
  const invite = { id: "team", userId: "gus", role: "viewer" };
  await assert.rejects(execute(operations.addMember.id, invite, as("ada")), isError("forbidden"));
  await assert.rejects(execute(operations.addMember.id, { ...invite, userId: "outsider" }, as("ada")), isError("invalid_input"));
  await execute(operations.update.id, { id: "team", settings: { allowGuests: true }, expectedVersion: 0 }, as("ada"));
  await execute(operations.addMember.id, invite, as("ada"));
  assert.equal((await execute(operations.get.id, { id: "team" }, as("gus")) as TeamDrive).role, "viewer");
  await execute(operations.update.id, { id: "team", settings: { allowGuests: false }, expectedVersion: 1 }, as("ada"));
  assert.deepEqual(await execute(operations.list.id, {}, as("gus")), []);
  assert.deepEqual((await execute(operations.get.id, { id: "team" }, as("ada")) as TeamDrive).members, [
    { userId: "ada", role: "manager" },
  ]);
  const detail = await execute("drive.admin.drive.get", { id: "team" }, as("mel"));
  const list = await execute("drive.admin.drive.list", {}, as("mel"));
  const expected = [
    { userId: "ada", role: "manager" },
    { userId: "gus", role: "viewer", inactive: true },
  ];
  assert.deepEqual((detail as TeamDrive).members, expected);
  assert.deepEqual((list as TeamDrive[])[0].members, expected);
  await assert.rejects(execute("drive.admin.drive.member.update", { ...invite, role: "contributor" }, as("mel")), isError("forbidden"));
  await execute("drive.admin.drive.member.remove", { id: "team", userId: "gus" }, as("mel"));
  await execute(operations.update.id, { id: "team", settings: { allowGuests: true }, expectedVersion: 2 }, as("ada"));
  assert.deepEqual(await execute(operations.list.id, {}, as("gus")), []);
  assert.equal((await repository.teamDriveMembers(workspace.id, "team")).length, 1);
});

test("Admin can recover an archived team Drive without returning it to the active list", async () => {
  const { execute, as } = setup();
  await execute(operations.create.id, { name: "Archived plans" }, as("ada"));
  await execute(operations.delete.id, { id: "team" }, as("ada"));
  await execute("drive.admin.drive.member.remove", { id: "team", userId: "ada" }, as("mel"));
  const recovered = await execute("drive.admin.drive.member.add", { id: "team", userId: "sol", role: "manager" }, as("mel")) as TeamDrive & { trashedAt?: number };
  assert.equal(typeof recovered.trashedAt, "number");
  assert.deepEqual(recovered.members, [{ userId: "sol", role: "manager" }]);
  assert.deepEqual(await execute(operations.list.id, {}, as("sol")), []);
});
