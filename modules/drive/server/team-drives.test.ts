import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { teamDriveEvents, teamDriveOperations, type TeamDrive } from "@open-workspace/core/team-drives";
import { contextFor, createRegistry } from "@open-workspace/server-core/capabilities";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { memoryFiles } from "./memory.ts";
import { fileWriter } from "./projects.ts";
import { teamDriveCapabilities } from "./team-drives.ts";

const workspace = { id: "design", name: "Design" };
const people: Record<string, WorkspaceRole> = { ada: "member", gus: "guest", mel: "admin", sol: "member" };
/** Service accounts: one of this organization, one disabled, one of another organization. */
const accounts: Record<string, { workspace: string; name: string; active: boolean }> = {
  "sa-invoices": { workspace: "design", name: "Invoices import", active: true },
  "sa-off": { workspace: "design", name: "Old import", active: true },
  "sa-elsewhere": { workspace: "other", name: "Their import", active: true },
};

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
  const serviceAccounts: ServiceAccounts = {
    async of(id) { return accounts[id] && { id, ...accounts[id] }; },
    async people(of, ids) { return ids.filter((id) => accounts[id]?.workspace === of).map((id) => ({ id, name: accounts[id].name })); },
    async active(of) {
      return Object.entries(accounts)
        .filter(([, entry]) => entry.workspace === of && entry.active)
        .map(([id, entry]) => ({ id, name: entry.name }));
    },
  };
  const events: { type: string; data: Record<string, unknown> }[] = [];
  const registry = createRegistry({ checkOutputs: true });
  const putNewFile = fileWriter(async () => true);
  registry.register(teamDriveCapabilities({
    repository, memberships: directory, serviceAccounts,
    async create(caller, name) {
      const entry = { id: "team", kind: "project", name, parentId: null, createdAt: 1, modifiedAt: 1 };
      await repository.atomically((store) => putNewFile(store, caller, entry));
      return entry;
    },
    async announce(_caller, type, data) { events.push({ type, data }); },
  }));
  function as(user: string, channel: "http" | "mcp" = "http") {
    // A service account's token stands as a guest in its organization (decision 0056).
    if (accounts[user]) return contextFor({ user: { id: user, name: accounts[user].name }, kind: "service", scopes: ["read", "write"], workspace: { ...workspace, role: "guest" } }, channel);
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

test("a shared drive takes a service account of its organization as an internal member with a role, even where it keeps guests out (K6, AGT-25)", async () => {
  const { execute, as, events } = setup();
  const made = await execute(operations.create.id, { name: "Accounting" }, as("ada")) as TeamDrive;
  const id = made.id;
  // The drive keeps guests out: an organization guest is refused, the organization's own service account is not.
  assert.equal(made.settings.allowGuests, false);
  await assert.rejects(execute(operations.addMember.id, { id, userId: "gus", role: "viewer" }, as("ada")), isError("forbidden"));
  // One of another organization is no one here, whatever the drive lets in; neither is an id nobody has.
  for (const userId of ["sa-elsewhere", "nobody"]) {
    await assert.rejects(execute(operations.addMember.id, { id, userId, role: "viewer" }, as("ada", "mcp")), isError("invalid_input"));
  }
  // Only a manager adds it, over HTTP and MCP alike.
  await assert.rejects(execute(operations.addMember.id, { id, userId: "sa-invoices", role: "viewer" }, as("sol")), isError("not_found"));
  const added = await execute(operations.addMember.id, { id, userId: "sa-invoices", role: "viewer" }, as("ada", "mcp")) as TeamDrive;
  assert.deepEqual(added.members?.find((member) => member.userId === "sa-invoices"), { userId: "sa-invoices", role: "viewer", name: "Invoices import", kind: "service" });
  assert.deepEqual(events.at(-1), { type: teamDriveEvents.memberAdded.type, data: { id, userId: "sa-invoices", role: "viewer", kind: "service" } });

  // Its access follows that role: it sees the drive as a viewer, and does not manage it.
  const seen = await execute(operations.list.id, {}, as("sa-invoices", "mcp")) as TeamDrive[];
  assert.deepEqual(seen.map((drive) => [drive.id, drive.role]), [[id, "viewer"]]);
  await assert.rejects(execute(operations.update.id, { id, name: "Mine now" }, as("sa-invoices")), isError("forbidden"));
  const changed = await execute(operations.updateMember.id, { id, userId: "sa-invoices", role: "contentManager" }, as("ada")) as TeamDrive;
  assert.equal(changed.members?.find((member) => member.userId === "sa-invoices")?.role, "contentManager");
  assert.equal((await execute(operations.get.id, { id }, as("sa-invoices")) as TeamDrive).role, "contentManager");

  // Letting guests in and turning them off again leaves it in the drive's reach and its list, active in Admin.
  for (const allowGuests of [true, false]) {
    const { settingsVersion } = await execute(operations.get.id, { id }, as("ada")) as TeamDrive;
    await execute(operations.update.id, { id, settings: { allowGuests }, expectedVersion: settingsVersion }, as("ada"));
  }
  assert.deepEqual((await execute(operations.list.id, {}, as("sa-invoices")) as TeamDrive[]).map((drive) => [drive.id, drive.role]), [[id, "contentManager"]]);
  assert.equal((await execute(operations.get.id, { id }, as("ada")) as TeamDrive).members?.some((member) => member.userId === "sa-invoices"), true);
  const administered = await execute("drive.admin.drive.get", { id }, as("mel")) as Omit<TeamDrive, "members"> & { members: { userId: string; inactive?: true; kind?: string }[] };
  assert.deepEqual(administered.members.find((member) => member.userId === "sa-invoices"), { userId: "sa-invoices", role: "contentManager", name: "Invoices import", kind: "service" });
  // Admin removes it; the files stay with the drive.
  await execute("drive.admin.drive.member.remove", { id, userId: "sa-invoices" }, as("mel"));
  assert.deepEqual(events.at(-1), { type: teamDriveEvents.memberRemoved.type, data: { id, userId: "sa-invoices" } });
});

test("a disabled service account keeps its place in a shared drive and reaches nothing through it", async () => {
  const { execute, as } = setup();
  const { id } = await execute(operations.create.id, { name: "Imports" }, as("ada")) as TeamDrive;
  await execute(operations.addMember.id, { id, userId: "sa-off", role: "contributor" }, as("ada"));
  accounts["sa-off"].active = false;
  try {
    assert.equal((await execute(operations.get.id, { id }, as("ada")) as TeamDrive).members?.some((member) => member.userId === "sa-off"), false);
    const administered = await execute("drive.admin.drive.get", { id }, as("mel")) as Omit<TeamDrive, "members"> & { members: { userId: string; inactive?: true }[] };
    assert.equal(administered.members.find((member) => member.userId === "sa-off")?.inactive, true);
    await assert.rejects(execute(operations.addMember.id, { id, userId: "sa-off", role: "viewer" }, as("ada")), isError("invalid_input"));
  } finally {
    accounts["sa-off"].active = true;
  }
});

test("only a person who manages a shared drive lists active service accounts of its organization to pick from (K6)", async () => {
  const { execute, as } = setup();
  const { id } = await execute(operations.create.id, { name: "Accounting" }, as("ada")) as TeamDrive;
  accounts["sa-off"].active = false;
  try {
    // A manager (not an administrator) gets active service accounts of this organization only, over HTTP and MCP.
    for (const channel of ["http", "mcp"] as const) {
      const listed = await execute(operations.serviceAccounts.id, { id }, as("ada", channel)) as { accounts: { id: string; name: string }[] };
      assert.deepEqual(listed, { accounts: [{ id: "sa-invoices", name: "Invoices import" }] });
    }
    // Someone outside the drive gets not_found; a non-manager member gets forbidden.
    await assert.rejects(execute(operations.serviceAccounts.id, { id }, as("sol")), isError("not_found"));
    await execute(operations.addMember.id, { id, userId: "sol", role: "contributor" }, as("ada"));
    await assert.rejects(execute(operations.serviceAccounts.id, { id }, as("sol")), isError("forbidden"));
    await assert.rejects(execute(operations.serviceAccounts.id, { id }, as("sol", "mcp")), isError("forbidden"));
    // Even if a service account or an organization guest is made a manager of the drive, neither can enumerate the organization's service accounts.
    await execute(operations.addMember.id, { id, userId: "sa-invoices", role: "manager" }, as("ada"));
    await assert.rejects(execute(operations.serviceAccounts.id, { id }, as("sa-invoices")), isError("forbidden"));
    await assert.rejects(execute(operations.serviceAccounts.id, { id }, as("sa-invoices", "mcp")), isError("forbidden"));
    await execute(operations.update.id, { id, settings: { allowGuests: true }, expectedVersion: 0 }, as("ada"));
    await execute(operations.addMember.id, { id, userId: "gus", role: "manager" }, as("ada"));
    await assert.rejects(execute(operations.serviceAccounts.id, { id }, as("gus")), isError("forbidden"));
    await assert.rejects(execute(operations.serviceAccounts.id, { id }, as("gus", "mcp")), isError("forbidden"));
  } finally {
    accounts["sa-off"].active = true;
  }
});
