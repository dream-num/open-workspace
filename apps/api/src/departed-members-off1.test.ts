import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { peopleCapabilities, type DirectoryCard, type PeopleSearchResult } from "@open-workspace/core/people";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Departed member archive (OFF1; OFF-001 to OFF-005), over HTTP and MCP, on SQLite and PostgreSQL:
 * - `organization.member.offboard` captures snapshot (name, email, picture, title, departmentPath), frees seat,
 *   excludes departed member from `people.search` & `member.list`, revokes sessions, emits `organization.member.departed`
 * - `organization.people.get` resolves departed/erased cards for active org members (and guests only for shared places)
 * - `organization.departed.showAvatar` hides departed profile photos in `people.get`, `former.list`, and `memberDisplay`
 * - `organization.member.rehire` enforces hard-mode seat limits, restores `active`, emits `organization.member.rehired`
 * - `organization.member.erase` is blocked by active BP21 legal holds, succeeds once released, anonymizes snapshot,
 *   excludes erased members from search queries, refuses subsequent rehire, and emits `organization.member.erased`
 */

const engines = ["sqlite", "postgres"] as const;

interface FormerMemberView {
  userId: string;
  name: string;
  email?: string;
  picture?: string;
  role: string;
  state: string;
  title?: string;
  departmentPath?: string;
  departedAt?: number;
  departedBy?: string;
  erased: boolean;
  erasedAt?: number;
}

interface FormerMembersList {
  members: FormerMemberView[];
  total: number;
  showAvatar: boolean;
}

for (const engine of engines) test(`${engine}: OFF1 departed member archive, privacy policy, legal hold guard, rehire and erase over HTTP & MCP`, { timeout: 120_000 }, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());

  const server = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,authorization,localization,directoryfixture",
    WORKSPACE_DATABASE: engine,
    WORKSPACE_TESTING: "1",
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  const { capability, mcp, person, app, database } = server;

  const ok = async <T>(id: string, input: object, who: Headers) => {
    const answer = await capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const mcpTool = async <T>(who: Headers, id: string, args: object) => {
    const answer = (await mcp("tools/call", { name: toolName(id), arguments: args }, who)).body.result as { isError?: boolean; content: { text: string }[] };
    assert.equal(answer.isError ?? false, false, `${id} over MCP: ${answer.content?.[0]?.text}`);
    return JSON.parse(answer.content[0].text) as T;
  };

  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const bob = await person("bob", "member");
  const vera = await person("vera", "guest");

  // Give Grace a profile picture, title, and department path before offboarding.
  await database.accounts.putUser({ id: "grace", name: "Grace Hopper", email: "grace@example.com", picture: "https://cdn.example/grace.png" }, Date.now(), true);
  await database.accounts.putUser({ id: "bob", name: "Bob Grant", email: "bob@example.com", picture: "https://cdn.example/bob.png" }, Date.now(), true);
  const eng = await ok<{ id: string }>("organization.department.create", { name: "Engineering" }, ada);
  const platform = await ok<{ id: string }>("organization.department.create", { name: "Platform", parentId: eng.id }, ada);
  await ok("organization.member.departments.set", { userId: "grace", primaryDepartmentId: platform.id }, ada);
  await ok("organization.member.profile.update", { userId: "grace", title: "Principal Engineer" }, ada);

  // Seats before offboarding: Ada, Grace, Bob = 3 active non-guest seats (Vera is guest).
  const seatsBefore = await ok<{ activeSeats: number }>("organization.seats.get", {}, ada);
  assert.equal(seatsBefore.activeSeats, 3);

  // Non-admin cannot offboard; sole owner cannot be offboarded.
  assert.equal((await capability("organization.member.offboard", { userId: "grace" }, bob)).status, 403);
  assert.equal((await capability("organization.member.offboard", { userId: "ada" }, ada)).status, 409);

  // Offboard Grace with a reason.
  const offboarded = await ok<FormerMemberView>("organization.member.offboard", { userId: "grace", reason: "Moved on" }, ada);
  assert.equal(offboarded.userId, "grace");
  assert.equal(offboarded.state, "departed");
  assert.equal(offboarded.name, "Grace Hopper");
  assert.equal(offboarded.email, "grace@example.com");
  assert.equal(offboarded.picture, "https://cdn.example/grace.png");
  assert.equal(offboarded.title, "Principal Engineer");
  assert.equal(offboarded.departmentPath, "/Engineering/Platform");
  assert.equal(offboarded.departedBy, "ada");
  assert.equal(typeof offboarded.departedAt, "number");
  assert.equal(offboarded.erased, false);

  // Already-departed cannot be offboarded twice or updated via member.update.
  assert.equal((await capability("organization.member.offboard", { userId: "grace" }, ada)).status, 409);
  assert.equal((await capability("organization.member.update", { userId: "grace", state: "active" }, ada)).status, 409);

  // Seat freed immediately; Grace's session was revoked; departed event emitted.
  const seatsAfter = await ok<{ activeSeats: number }>("organization.seats.get", {}, ada);
  assert.equal(seatsAfter.activeSeats, 2);
  const graceAfterOffboard = await capability(peopleCapabilities.search.id, { query: "ada" }, grace);
  assert.ok(graceAfterOffboard.status === 401 || graceAfterOffboard.status === 403, `expected revoked session, got ${graceAfterOffboard.status}`);
  const departedEvents = await database.work.outbox.list({ workspace: "default", type: "organization.member.departed", limit: 5 });
  assert.equal(departedEvents.length, 1);
  assert.equal((departedEvents[0].data as { userId?: string }).userId, "grace");

  // Active member list & people.search exclude Grace; even if global users row changes, snapshot stays frozen.
  await database.accounts.putUser({ id: "grace", name: "Grace Renamed", email: "grace-new@example.com", picture: "https://cdn.example/grace-new.png" }, Date.now(), true);
  const memberList = await ok<{ userId: string }[]>("organization.member.list", {}, bob);
  assert.ok(!memberList.some((m) => m.userId === "grace"));
  const searchRes = await ok<PeopleSearchResult>(peopleCapabilities.search.id, { query: "grace" }, bob);
  assert.deepEqual(searchRes.results, []);

  // Active org member resolves Grace via people.get with frozen snapshot & picture (showAvatar default true).
  const bobGet = await ok<{ people: DirectoryCard[] }>(peopleCapabilities.get.id, { ids: ["grace", "bob"] }, bob);
  const graceCard = bobGet.people.find((p) => p.id === "grace");
  assert.ok(graceCard, "active member resolves departed member in people.get");
  assert.equal(graceCard.name, "Grace Hopper");
  assert.equal(graceCard.email, "grace@example.com");
  assert.equal(graceCard.picture, "https://cdn.example/grace.png");
  assert.equal(graceCard.memberState, "departed");
  assert.equal(graceCard.departedAt, offboarded.departedAt);
  assert.equal(graceCard.title, "Principal Engineer");
  assert.equal(graceCard.departmentPath, "/Engineering/Platform");

  // Guest Vera cannot resolve Grace until they share a place.
  const veraBeforeShare = await ok<{ people: DirectoryCard[] }>(peopleCapabilities.get.id, { ids: ["grace"] }, vera);
  assert.deepEqual(veraBeforeShare.people, []);
  await ok("directoryfixture.place.share", { people: ["vera", "grace"] }, ada);
  const veraAfterShare = await ok<{ people: DirectoryCard[] }>(peopleCapabilities.get.id, { ids: ["grace"] }, vera);
  assert.equal(veraAfterShare.people.length, 1);
  assert.equal(veraAfterShare.people[0].memberState, "departed");

  // Toggle organization.departed.showAvatar = false -> picture omitted in people.get & former.list!
  await ok("admin.setting.change", { key: "organization.departed.showAvatar", value: false, expectedVersion: 0 }, ada);
  const hiddenPhotoCard = (await ok<{ people: DirectoryCard[] }>(peopleCapabilities.get.id, { ids: ["grace"] }, bob)).people[0];
  assert.equal(hiddenPhotoCard.picture, undefined);
  assert.equal(hiddenPhotoCard.name, "Grace Hopper");
  assert.equal(hiddenPhotoCard.memberState, "departed");

  const formerHidden = await ok<FormerMembersList>("organization.member.former.list", {}, ada);
  assert.equal(formerHidden.showAvatar, false);
  assert.equal(formerHidden.total, 1);
  assert.equal(formerHidden.members[0].userId, "grace");
  assert.equal(formerHidden.members[0].picture, undefined);

  // Enable MCP administration and verify organization.member.former.list over MCP!
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);
  const adminApp = await app("Ada Admin Assistant", ada, "read write administer");
  const mcpFormer = await mcpTool<FormerMembersList>(adminApp.headers, "organization.member.former.list", { query: "platform" });
  assert.equal(mcpFormer.total, 1);
  assert.equal(mcpFormer.members[0].userId, "grace");
  assert.equal(mcpFormer.members[0].departmentPath, "/Engineering/Platform");

  // Hard-mode seat enforcement blocks rehire when at capacity (2 active seats, limit 2).
  await ok("organization.seats.update", { limit: 2, enforcement: "hard" }, ada);
  assert.equal((await capability("organization.member.rehire", { userId: "grace" }, ada)).status, 409);

  // Raise seat limit -> rehire succeeds over MCP and restores active membership & seat!
  await ok("organization.seats.update", { limit: 10, enforcement: "hard" }, ada);
  const rehired = await mcpTool<FormerMemberView>(adminApp.headers, "organization.member.rehire", { userId: "grace", role: "member" });
  assert.equal(rehired.state, "active");
  assert.equal(rehired.userId, "grace");
  assert.equal((await ok<{ activeSeats: number }>("organization.seats.get", {}, ada)).activeSeats, 3);
  const rehiredEvents = await database.work.outbox.list({ workspace: "default", type: "organization.member.rehired", limit: 5 });
  assert.equal(rehiredEvents.length, 1);

  // Active member cannot be erased.
  assert.equal((await capability("organization.member.erase", { userId: "grace", confirm: true }, ada)).status, 409);

  // Offboard Grace again, then test legal hold guard on erase!
  const offboardedAgain = await ok<FormerMemberView>("organization.member.offboard", { userId: "grace" }, ada);
  const hold = await ok<{ id: string }>("admin.retention.hold.create", {
    name: "HR Litigation Hold",
    app: "all",
    targetUsers: ["grace"],
    reason: "Pending investigation",
  }, ada);

  const blockedErase = await capability("organization.member.erase", { userId: "grace", confirm: true }, ada);
  assert.equal(blockedErase.status, 409, JSON.stringify(blockedErase.body));
  assert.match(String((blockedErase.body as { message?: string }).message ?? ""), /legal hold/i);

  // Release hold -> MCP destructive gate asks for approval on erase, and HTTP admin erase succeeds!
  await ok("admin.retention.hold.release", { id: hold.id, reason: "Investigation closed" }, ada);
  const mcpEraseGate = (await mcp("tools/call", { name: toolName("organization.member.erase"), arguments: { userId: "grace", confirm: true } }, adminApp.headers)).body.result as { isError?: boolean; content: { text: string }[] };
  assert.equal(mcpEraseGate.isError, true, "destructive erase over MCP requires approval");
  assert.match(mcpEraseGate.content[0].text, /cannot be undone|decision/i);
  const erased = await ok<{ userId: string; erased: boolean; erasedAt: number }>("organization.member.erase", { userId: "grace", confirm: true }, ada);
  assert.equal(erased.userId, "grace");
  assert.equal(erased.erased, true);
  assert.equal(typeof erased.erasedAt, "number");

  // After erasure: people.get over MCP shows "Former user" with memberState "erased", no email/picture/title/departmentPath.
  const erasedCard = (await mcpTool<{ people: DirectoryCard[] }>(adminApp.headers, peopleCapabilities.get.id, { ids: ["grace"] })).people[0];
  assert.equal(erasedCard.id, "grace");
  assert.equal(erasedCard.name, "Former user");
  assert.equal(erasedCard.memberState, "erased");
  assert.equal(erasedCard.departedAt, offboardedAgain.departedAt);
  assert.equal(erasedCard.email, undefined);
  assert.equal(erasedCard.picture, undefined);
  assert.equal(erasedCard.title, undefined);
  assert.equal(erasedCard.departmentPath, undefined);

  // Former list shows erased entry with empty name and searching old name does NOT match it.
  const formerAll = await ok<FormerMembersList>("organization.member.former.list", {}, ada);
  assert.equal(formerAll.total, 1);
  assert.equal(formerAll.members[0].erased, true);
  assert.equal(formerAll.members[0].name, "");
  assert.equal(formerAll.members[0].email, undefined);
  const formerSearchOldName = await ok<FormerMembersList>("organization.member.former.list", { query: "Grace" }, ada);
  assert.equal(formerSearchOldName.total, 0);

  // Rehire is refused permanently after erasure, and erased event was published.
  assert.equal((await capability("organization.member.rehire", { userId: "grace" }, ada)).status, 409);
  const erasedEvents = await database.work.outbox.list({ workspace: "default", type: "organization.member.erased", limit: 5 });
  assert.equal(erasedEvents.length, 1);
});
