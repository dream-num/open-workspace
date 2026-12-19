import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { toolName } from "@open-workspace/core/capability";
import {
  TARGET_AUDIENCE_SUBJECT,
  type ExpandedGroupMember, type GroupDetail, type GroupJoinRequest, type GroupPost, type GroupTopic, type TargetAudience,
} from "@open-workspace/core/groups";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

const MAIL_SECRET = "bp25-groups-mail-secret";
const MAIL_STAND_IN = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));

async function launchMail(context: TestContext) {
  const child = spawn(process.execPath, [MAIL_STAND_IN], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: MAIL_SECRET },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

/*
 * BP25 Groups for Business — dual-database (SQLite + PostgreSQL) acceptance suite over HTTP and MCP.
 * Covers all 10 D4 parity rows (GRP-001 to GRP-012):
 *  1. Group discussion service & archive visibility
 *  2. Admin-owned email distribution lists
 *  3. Member-owned email distribution lists & creation policy (`organization.groups.memberCreation`)
 *  4. Mail distribution groups & transitive recipient expansion
 *  5. Invite groups to Calendar events & share Drive files with groups
 *  6. Team collaborative inboxes with moderation queue, assignment, status & resolution notes
 *  7. Business roles (owner/manager/member) separate from IT policy roles
 *  8. Configuration-group IT policies & transitive IT-locked membership enforcement
 *  9. Nested groups with cycle rejection & transitive expansion
 * 10. Preset target audiences backed by groups/departments/org enforced in Drive & Calendar authorization
 * Plus strict cross-organization isolation and guest restrictions.
 */

const engines = ["sqlite", "postgres"] as const;

for (const engine of engines) {
  test(`${engine}: BP25 Groups for Business end-to-end across HTTP and MCP (GRP-AT-01 to GRP-AT-10)`, { timeout: 180_000 }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,authorization,localization,files,calendar",
      WORKSPACE_DATABASE: engine,
      ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
    const { capability, mcp, person, app, database } = server;

    const ok = async <T>(id: string, input: object, who: Headers) => {
      const answer = await capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const failStatus = async (id: string, input: object, who: Headers, expectedStatus: number, note?: string) => {
      const answer = await capability(id, input, who);
      assert.equal(answer.status, expectedStatus, `${note ?? id}: expected ${expectedStatus}, got ${answer.status} (${JSON.stringify(answer.body)})`);
      return answer.body as { code?: string; message?: string };
    };
    const tool = async <T>(who: Headers, id: string, args: object) => {
      const res = (await mcp("tools/call", { name: toolName(id), arguments: args }, who)).body.result as { isError?: boolean; content: { text: string }[] };
      assert.equal(res.isError ?? false, false, `${id} over MCP: ${res.content?.[0]?.text}`);
      return JSON.parse(res.content[0].text) as T;
    };
    const toolError = async (who: Headers, id: string, args: object) => {
      const res = (await mcp("tools/call", { name: toolName(id), arguments: args }, who)).body.result as { isError?: boolean; content: { text: string }[] };
      assert.equal(res.isError, true, `${id} over MCP should fail`);
      return res.content?.[0]?.text ?? "";
    };

    const ada = await person("ada", "owner");
    const grace = await person("grace", "member");
    const bob = await person("bob", "member");
    const carol = await person("carol", "member");
    const guest = await person("guest", "guest");
    await server.organization("other-org", "Other Org");
    const outsider = await person("outsider", "owner", "other-org");
    for (const [id, name] of [
      ["ada", "Ada Lovelace"], ["grace", "Grace Hopper"], ["bob", "Bob Grant"],
      ["carol", "Carol Danvers"], ["guest", "External Guest"], ["outsider", "Other Admin"],
    ]) {
      await database.accounts.putUser({ id, name, email: `${id}@acme.example` }, Date.now(), true);
    }

    // Add and verify a company domain so slug-based group emails resolve cleanly.
    await ok("organization.domain.add", { domain: "acme.example" }, ada);
    // Verify via deployment admin scope (ada is owner; set verifiedAt in repo for deterministic test).
    const dom = await database.organization.domain("acme.example");
    await database.organization.putDomain({ ...dom!, verifiedAt: Date.now() });

    const graceApp = await app("Grace MCP", grace, "read write");
    const bobApp = await app("Bob MCP", bob, "read write");

    // === 1. Member-owned distribution list & creation policy ===
    // Default policy is "members": Grace creates a member-owned group via MCP and becomes its owner!
    assert.deepEqual(await tool(graceApp.headers, "organization.group.creation", {}), { allowed: true });
    // A solid 96 × 96 grayscale PNG, independent of the browser's canvas codec.
    const avatarPng = "iVBORw0KGgoAAAANSUhEUgAAAGAAAABgCAAAAADH8yjkAAAAIElEQVR4nO3BgQAAAADDoPlTX+AIVQEAAAAAAAAAAHwDJGAAAVWkzOIAAAAASUVORK5CYII=";
    const product = await tool<GroupDetail>(graceApp.headers, "organization.group.create", {
      avatarPng,
      name: "Product Forum",
      slug: "product-forum",
      description: "Product discussions and releases",
      settings: { joinPolicy: "ask", postPolicy: "members", archiveVisibility: "members", collaborativeInbox: true, moderationPolicy: "all_messages" },
    });
    assert.equal(product.email, "product-forum@acme.example");
    assert.equal(product.myRole, "owner", "creator automatically becomes business owner");
    assert.equal(product.settings.collaborativeInbox, true);
    assert.equal(product.settings.moderationPolicy, "all_messages");
    assert.equal(product.picture, "data:image/png;base64," + avatarPng);
    const list = await ok<GroupDetail[]>("organization.group.browse", { filter: "my_groups" }, grace);
    assert.equal(list.find(group => group.id === product.id)?.picture, undefined);
    await ok("organization.directory.settings.update", { sharing: "disabled" }, ada);
    assert.equal((await ok<GroupDetail>("organization.group.get", { id: product.id }, grace)).picture, product.picture);
    await toolError(bobApp.headers, "organization.group.settings.update", { id: product.id, avatarPng: null });
    const cleared = await tool<GroupDetail>(graceApp.headers, "organization.group.settings.update", { id: product.id, avatarPng: null });
    assert.equal(cleared.picture, undefined);
    await ok("organization.directory.settings.update", { sharing: "enabled" }, ada);

    // Business role (group owner) NEVER grants IT policy authority (decision 0074).
    await failStatus("admin.setting.change", { groupId: product.id, key: "copilot.agentExternalActions", value: "forbidden", expectedVersion: 0 }, grace, 403, "group owner cannot set IT policy");

    // Org admin restricts group creation to admins_only -> member creation refused, org admin still allowed.
    await ok("admin.setting.change", { key: "organization.groups.memberCreation", value: "admins_only", expectedVersion: 0 }, ada);
    assert.deepEqual(await tool(bobApp.headers, "organization.group.creation", {}), { allowed: false });
    assert.deepEqual(await ok("organization.group.creation", {}, ada), { allowed: true });
    await failStatus("organization.group.create", { name: "Blocked Member Group" }, bob, 403, "member creation blocked by policy");
    await toolError(bobApp.headers, "organization.group.create", { name: "Blocked MCP Group" });

    // Admin-owned distribution list succeeds even when memberCreation is admins_only.
    const engAll = await ok<GroupDetail>("organization.group.create", {
      name: "All Engineering", email: "eng-all@acme.example", description: "Engineering distribution list",
      settings: { joinPolicy: "open", postPolicy: "organization", archiveVisibility: "organization" },
    }, ada);
    const engCore = await ok<GroupDetail>("organization.group.create", {
      name: "Core Systems", email: "core@acme.example",
      settings: { joinPolicy: "invited_only", postPolicy: "members", archiveVisibility: "members" },
    }, ada);

    // Re-open member creation for later assertions.
    await ok("admin.setting.change", { key: "organization.groups.memberCreation", value: "members", expectedVersion: 1 }, ada);

    // === 2. Nested groups, cycle rejection & transitive expansion ===
    await ok("organization.group.member.add", { id: engCore.id, kind: "user", member: "carol", role: "member" }, ada);
    await ok("organization.group.member.add", { id: engAll.id, kind: "user", member: "bob", role: "manager" }, ada);
    await ok("organization.group.member.add", { id: engAll.id, kind: "group", member: engCore.id }, ada);
    // Strict cycle rejection: core cannot hold engAll (already held by engAll).
    await failStatus("organization.group.member.add", { id: engCore.id, kind: "group", member: engAll.id }, ada, 409, "nested group cycle rejected");
    await failStatus("organization.group.member.add", { id: engCore.id, kind: "group", member: engCore.id }, ada, 409, "self-nesting rejected");

    // Transitive membership expansion over HTTP and MCP!
    const expanded = await tool<{ groupId: string; directCount: number; effectiveCount: number; members: ExpandedGroupMember[] }>(
      bobApp.headers, "organization.group.members.expanded", { id: engAll.id },
    );
    assert.equal(expanded.groupId, engAll.id);
    assert.ok(expanded.members.some((m) => m.userId === "bob" && m.direct));
    const carolExpanded = expanded.members.find((m) => m.userId === "carol");
    assert.ok(carolExpanded, "Carol reached transitively via Core Systems");
    assert.equal(carolExpanded.direct, false);
    assert.deepEqual(carolExpanded.viaGroups, [{ id: engCore.id, name: "Core Systems" }]);

    // Mail distribution list recipient expansion includes Ada, Bob, and nested Carol!
    const recipients = await ok<{ groupId: string; email?: string; distributionEnabled: boolean; recipients: { userId: string; email: string }[] }>(
      "organization.group.recipients", { email: "eng-all@acme.example" }, bob,
    );
    assert.deepEqual(recipients.recipients.map((r) => r.email).sort(), ["ada@acme.example", "bob@acme.example", "carol@acme.example"]);

    // Personal delivery preferences affect mail only. Direct and nested memberships are unchanged.
    await ok("organization.group.preference.update", { id: engAll.id, subscription: "none", favorite: true }, bob);
    const muted = await ok<{ recipients: { userId: string }[] }>("organization.group.recipients", { id: engAll.id }, bob);
    assert.equal(muted.recipients.some(member => member.userId === "bob"), false);
    const detail = await ok<GroupDetail>("organization.group.get", { id: engAll.id }, bob);
    assert.equal(detail.preference?.favorite, true);
    assert.equal(detail.isMember, true);
    await tool(bobApp.headers, "organization.group.preference.update", { id: engAll.id, subscription: "each" });
    const restored = await ok<GroupDetail>("organization.group.get", { id: engAll.id }, bob);
    assert.equal(restored.preference?.subscription, "each");
    assert.equal(restored.preference?.favorite, true);

    // === 3. Self-service joining (open, ask, invited_only) & business role hierarchy ===
    // Bob requests to join Grace's `product` group (joinPolicy: "ask").
    const joinReq = await tool<{ joined: boolean; status: string; request?: GroupJoinRequest }>(bobApp.headers, "organization.group.join", { id: product.id, message: "I lead product analytics" });
    assert.equal(joinReq.joined, false);
    assert.equal(joinReq.status, "pending");
    assert.ok(joinReq.request?.id);

    // Carol cannot join invited_only Core Systems directly.
    await failStatus("organization.group.join", { id: engCore.id }, bob, 403, "invited_only rejects self-join");

    // Grace (group owner) lists and approves Bob's join request, then promotes Bob to manager.
    const pendingReqs = await ok<GroupJoinRequest[]>("organization.group.joinrequest.list", { id: product.id, state: "pending" }, grace);
    assert.equal(pendingReqs.length, 1);
    const decidedReq = await ok<GroupJoinRequest>("organization.group.joinrequest.decide", { groupId: product.id, requestId: pendingReqs[0].id, decision: "approve" }, grace);
    assert.equal(decidedReq.state, "approved");

    // Ordinary member (Carol) cannot add/remove or change roles on Product Forum.
    await failStatus("organization.group.member.add", { id: product.id, kind: "user", member: "carol" }, carol, 403);
    // Grace adds Carol as member, promotes Bob to manager.
    await ok("organization.group.member.add", { id: product.id, kind: "user", member: "carol", role: "member" }, grace);
    await ok("organization.group.member.role.set", { id: product.id, userId: "bob", role: "manager" }, grace);
    const preview = await ok<{ responsibilities: { groups: { id: string; lastOwner: boolean }[] } }[]>("organization.member.list", { responsibilitiesFor: "grace" }, ada);
    assert.equal(preview.length, 1);
    assert.ok(preview[0].responsibilities.groups.some(group => group.id === product.id && group.lastOwner));
    await failStatus("organization.member.list", { responsibilitiesFor: "grace" }, bob, 403, "managers cannot inspect private handover information");
    await failStatus("organization.member.offboard", { userId: "grace" }, ada, 409, "transfer the last group ownership before offboarding");
    await failStatus("organization.member.remove", { userId: "grace" }, ada, 409, "direct removal also checks handover");
    // Manager (Bob) cannot remove owner (Grace) or promote someone to owner!
    await failStatus("organization.group.member.remove", { id: product.id, kind: "user", member: "grace" }, bob, 403, "manager cannot remove owner");
    await failStatus("organization.group.member.add", { id: product.id, kind: "user", member: "ada", role: "manager" }, bob, 403, "manager cannot appoint another manager");
    await failStatus("organization.group.member.role.set", { id: product.id, userId: "grace", role: "member" }, ada, 409, "administrator must preserve a live owner");
    await failStatus("organization.group.member.role.set", { id: product.id, userId: "carol", role: "owner" }, bob, 403, "manager cannot change roles");

    // === 4. Discussions, moderation queue & collaborative inbox ===
    // Carol (member, not manager) posts to Product Forum (moderationPolicy: "all_messages") -> held in pending moderation!
    const pendingPost = await ok<{ topic: GroupTopic; post: GroupPost; deliveredTo: string[] }>("organization.group.topic.create", {
      groupId: product.id, subject: "Customer escalations Q4", body: "Tracking three enterprise requests.",
    }, carol);
    assert.equal(pendingPost.topic.moderationState, "pending");
    assert.deepEqual(pendingPost.deliveredTo, [], "unapproved message is not distributed yet");

    // A manager cannot act on a private archive. Keep the pending count with the authorized readers.
    await ok("organization.group.settings.update", { id: product.id, settings: { archiveVisibility: "owners_only" } }, grace);
    assert.equal((await ok<GroupDetail>("organization.group.get", { id: product.id }, bob)).pendingModerationCount, undefined);
    assert.equal((await ok<GroupDetail>("organization.group.get", { id: product.id }, grace)).pendingModerationCount, 1);
    await ok("organization.group.settings.update", { id: product.id, settings: { archiveVisibility: "members" } }, grace);
    assert.equal((await ok<GroupDetail>("organization.group.get", { id: product.id }, bob)).pendingModerationCount, 1);

    // Ordinary member (Carol) cannot moderate her own post.
    await failStatus("organization.group.moderation.decide", { groupId: product.id, targetKind: "topic", targetId: pendingPost.topic.id, decision: "approve" }, carol, 403);

    // Manager (Bob) approves the pending topic over MCP -> distributes to all group members!
    const approved = await tool<{ moderationState: string; deliveredTo: string[] }>(bobApp.headers, "organization.group.moderation.decide", {
      groupId: product.id, targetKind: "topic", targetId: pendingPost.topic.id, decision: "approve",
    });
    assert.equal(approved.moderationState, "approved");
    assert.deepEqual(approved.deliveredTo.sort(), ["bob@acme.example", "carol@acme.example", "grace@acme.example"]);

    // Collaborative inbox: assign to Carol, mark in_progress, then resolved with resolution note!
    await failStatus("organization.group.topic.manage", { groupId: product.id, topicId: pendingPost.topic.id, assigneeId: "ada" }, bob, 400, "non-member assignee rejected");
    const assigned = await tool<GroupTopic>(bobApp.headers, "organization.group.topic.manage", {
      groupId: product.id, topicId: pendingPost.topic.id, status: "in_progress", assigneeId: "carol", resolutionNote: "Investigating with support",
    });
    assert.equal(assigned.status, "in_progress");
    assert.equal(assigned.assigneeId, "carol");
    assert.equal(assigned.resolutionNote, "Investigating with support");

    const resolved = await ok<GroupTopic>("organization.group.topic.manage", {
      groupId: product.id, topicId: pendingPost.topic.id, status: "resolved", resolutionNote: "All three requests closed",
    }, carol);
    assert.equal(resolved.status, "resolved");
    assert.equal(resolved.resolutionNote, "All three requests closed");

    // Reply to approved topic
    const reply = await ok<{ post: GroupPost; deliveredTo: string[] }>("organization.group.post.create", {
      groupId: product.id, topicId: pendingPost.topic.id, body: "Confirmed fixed in production.",
    }, grace);
    assert.equal(reply.post.moderationState, "approved");
    const thread = await ok<{ topic: GroupTopic; posts: GroupPost[] }>("organization.group.topic.get", { groupId: product.id, topicId: pendingPost.topic.id }, carol);
    assert.equal(thread.posts.length, 2);

    // Collaborative inbox fails precondition on a group where it is disabled.
    const engTopic = await ok<{ topic: GroupTopic }>("organization.group.topic.create", {
      groupId: engAll.id, subject: "Weekly deploy", body: "Deploying at 14:00 UTC.",
    }, bob);
    await failStatus("organization.group.topic.manage", { groupId: engAll.id, topicId: engTopic.topic.id, status: "resolved" }, bob, 412, "collaborativeInbox disabled");

    // === 5. Configuration-group IT policy & transitive IT-lock enforcement ===
    // Attach an IT policy exception to `engAll` -> locks BOTH `engAll` AND nested child `engCore`!
    await ok("admin.setting.change", { groupId: engAll.id, key: "copilot.agentDailyBudget", value: 25, expectedVersion: 0 }, ada);
    // Give Grace owner role on `engCore` via IT admin so we can test that even a group OWNER cannot bypass transitive IT-lock!
    await ok("organization.group.member.add", { id: engCore.id, kind: "user", member: "grace", role: "owner" }, ada);
    const coreDetail = await ok<GroupDetail>("organization.group.get", { id: engCore.id }, grace);
    assert.equal(coreDetail.membershipLocked, true, "nested child inherits parent IT lock");
    assert.equal(coreDetail.membershipLockSettings, undefined, "Hide policy names from collaboration managers");
    const adminDetail = await ok<GroupDetail>("organization.group.get", { id: engCore.id }, ada);
    assert.deepEqual(adminDetail.membershipLockSettings, ["copilot.agentDailyBudget"]);

    // Non-IT owner (Grace) CANNOT add/remove members or open self-joining on IT-locked `engCore`!
    const lockErr = await failStatus("organization.group.member.add", { id: engCore.id, kind: "user", member: "bob" }, grace, 403, "owner blocked on IT-locked group");
    assert.doesNotMatch(String(lockErr.message), /copilot\.agentDailyBudget/);
    await failStatus("organization.group.member.remove", { id: engCore.id, kind: "user", member: "carol" }, grace, 403, "owner remove blocked on IT-locked group");
    await failStatus("organization.group.settings.update", { id: engCore.id, settings: { joinPolicy: "open" } }, grace, 403, "owner cannot open self-join on IT-locked group");
    await failStatus("organization.group.join", { id: engAll.id }, grace, 403, "self-join blocked on IT-locked group");
    // Non-IT owner STILL keeps non-membership settings (description, posting) on IT-locked group (BP51 7.8a)!
    const updatedDesc = await ok<GroupDetail>("organization.group.settings.update", { id: engCore.id, description: "Updated while IT-locked" }, grace);
    assert.equal(updatedDesc.description, "Updated while IT-locked");

    // === 6. Drive file sharing & Calendar event invitations with groups (including nested!) ===
    const folder = await ok<{ id: string }>("drive.folder.create", { name: "Engineering Specs" }, ada);
    await ok("drive.access.grant", { id: folder.id, subject: { kind: "group", id: engAll.id }, role: "viewer" }, ada);
    // Nested member Carol reads the folder granted to parent group `engAll`!
    const carolRead = await ok<string>("drive.file.read", { id: folder.id }, carol);
    assert.ok(String(carolRead).includes("Engineering Specs"), `expected folder name in read output: ${carolRead}`);

    // Invite group `engAll` to a Calendar event -> expands to active transitive members (including Carol)!
    const event = await ok<{ id: string; attendees: { id: string; name?: string }[] }>("calendar.event.create", {
      title: "Engineering All-Hands",
      time: { kind: "zoned", start: "2026-12-10T10:00", end: "2026-12-10T11:00", timeZone: "UTC" },
      attendees: [engAll.id],
    }, ada);
    const attendeeIds = event.attendees.map((a) => a.id);
    assert.ok(attendeeIds.includes("bob"), "direct group member invited");
    assert.ok(attendeeIds.includes("carol"), "nested group member invited");

    // === 7. Preset Target Audiences backed by groups & departments, enforced in Drive & Calendar ===
    const dept = await ok<{ id: string }>("organization.department.create", { name: "R&D" }, ada);
    await ok("organization.member.departments.set", { userId: "grace", primaryDepartmentId: dept.id, secondaryDepartmentIds: [] }, ada);

    const audience = await ok<TargetAudience>("organization.audience.create", {
      name: "Engineering & R&D",
      description: "Preset sharing audience for product & engineering",
      groupIds: [engAll.id],
      departmentTargets: [{ departmentId: dept.id, includeDescendants: true }],
      isDefault: true,
    }, ada);
    const listedAudiences = await tool<TargetAudience[]>(graceApp.headers, "organization.audience.list", {});
    assert.ok(listedAudiences.some((a) => a.id === audience.id && a.name === "Engineering & R&D"));

    // Share a Drive folder with the preset target audience!
    const roadmapFolder = await ok<{ id: string }>("drive.folder.create", { name: "2027 Roadmap" }, ada);
    await ok("drive.access.grant", { id: roadmapFolder.id, subject: { kind: TARGET_AUDIENCE_SUBJECT, id: audience.id }, role: "viewer" }, ada);
    // Carol (via nested group engCore -> engAll) and Grace (via R&D department) BOTH have access!
    assert.ok(String(await ok<string>("drive.file.read", { id: roadmapFolder.id }, carol)).includes("2027 Roadmap"));
    assert.ok(String(await ok<string>("drive.file.read", { id: roadmapFolder.id }, grace)).includes("2027 Roadmap"));
    // Guest NEVER receives access through a preset target audience!
    await failStatus("drive.file.read", { id: roadmapFolder.id }, guest, 404, "guest denied target audience access");

    // Share a Calendar with the preset target audience!
    const teamCal = await ok<{ id: string }>("calendar.calendar.create", { name: "Release Calendar" }, ada);
    const sharedCal = await ok<{ entries: { subject: { kind: string; id: string }; name?: string; level: string }[] }>("calendar.access.share", {
      calendar: teamCal.id, subject: { kind: TARGET_AUDIENCE_SUBJECT, id: audience.id }, level: "read",
    }, ada);
    assert.ok(sharedCal.entries.some((e) => e.subject.kind === TARGET_AUDIENCE_SUBJECT && e.subject.id === audience.id && e.name === "Engineering & R&D"));

    // === 8. Strict cross-org isolation & guest restrictions ===
    // Outsider in another workspace cannot browse, read, post, join or see target audiences of `default`.
    const outsiderGroups = await ok<GroupDetail[]>("organization.group.browse", {}, outsider);
    assert.equal(outsiderGroups.some((g) => g.id === product.id || g.id === engAll.id), false);
    await failStatus("organization.group.get", { id: product.id }, outsider, 404);
    await failStatus("organization.group.topic.list", { groupId: product.id }, outsider, 404);
    await failStatus("organization.group.member.add", { id: product.id, kind: "user", member: "outsider" }, outsider, 404);
    const outsiderAudiences = await ok<TargetAudience[]>("organization.audience.list", {}, outsider);
    assert.equal(outsiderAudiences.some((a) => a.id === audience.id), false);

    // Guest is refused across every BP25 capability without disclosing group names or IT lock settings!
    for (const [capId, input] of [
      ["organization.group.browse", {}],
      ["organization.group.get", { id: engCore.id }],
      ["organization.group.create", { name: "Guest Group" }],
      ["organization.group.join", { id: engAll.id }],
      ["organization.group.topic.list", { groupId: engAll.id }],
      ["organization.group.topic.create", { groupId: engAll.id, subject: "Hi", body: "Guest post" }],
      ["organization.audience.list", {}],
    ] as const) {
      const err = await failStatus(capId, input, guest, 403, `guest refused on ${capId}`);
      assert.equal(String(err.message ?? "").includes("copilot.agentDailyBudget"), false, `guest error must not leak IT lock keys on ${capId}`);
    }

    // === 9. Security & ACL regression tests (Findings 1–5 & polish) ===
    // (1) Manager cannot demote an owner via member.add (403 on role change; idempotent no-op when role omitted).
    await failStatus("organization.group.member.add", { id: product.id, kind: "user", member: "grace", role: "member" }, bob, 403, "manager cannot demote owner via member.add");
    const afterNoopAdd = await ok<{ kind: string; id: string; role?: string }[]>("organization.group.member.add", { id: product.id, kind: "user", member: "grace" }, bob);
    assert.equal(afterNoopAdd.find((m) => m.id === "grace")?.role, "owner", "omitting role on existing owner preserves owner role");

    // Stale joinrequest.decide approve must NEVER demote an existing owner/manager!
    const askGroup = await ok<GroupDetail>("organization.group.create", {
      name: "Stale Join Guard", email: "stale-join@acme.example",
      settings: { joinPolicy: "ask", postPolicy: "members", archiveVisibility: "members" },
    }, grace);
    const staleReqRes = await ok<{ request?: GroupJoinRequest }>("organization.group.join", { id: askGroup.id, message: "Please add me" }, bob);
    assert.ok(staleReqRes.request?.id);
    // Owner directly adds Bob as co-owner BEFORE deciding the pending join request.
    await ok("organization.group.member.add", { id: askGroup.id, kind: "user", member: "bob", role: "owner" }, grace);
    await ok("organization.group.joinrequest.decide", { groupId: askGroup.id, requestId: staleReqRes.request.id, decision: "approve" }, grace);
    const staleMembers = await ok<{ kind: string; id: string; role?: string }[]>("organization.group.members", { id: askGroup.id }, grace);
    assert.equal(staleMembers.find((m) => m.id === "bob")?.role, "owner", "approving stale join request preserves existing owner role");

    // (2) Last non-admin owner cannot be removed via member.remove OR leave via group.leave (409).
    await failStatus("organization.group.member.remove", { id: product.id, kind: "user", member: "grace" }, grace, 409, "sole owner cannot remove self");
    await failStatus("organization.group.leave", { id: product.id }, grace, 409, "sole owner cannot leave group");
    // Once a second owner exists (askGroup has grace + bob as owners), grace CAN leave cleanly.
    const leftAsk = await ok<{ left: boolean }>("organization.group.leave", { id: askGroup.id }, grace);
    assert.equal(leftAsk.left, true);

    // (3) Non-admin owner cannot nest a private/unmanaged group to exfiltrate membership (403).
    const execGroup = await ok<GroupDetail>("organization.group.create", {
      name: "Executive Confidential", email: "exec@acme.example",
      settings: { joinPolicy: "invited_only", postPolicy: "owners", archiveVisibility: "owners_only" },
    }, ada);
    await failStatus("organization.group.member.add", { id: product.id, kind: "group", member: execGroup.id }, grace, 403, "non-admin cannot nest unmanaged child group");

    // (5) organization.group.topic.manage enforces manager/assignee ACL, archiveVisibility & moderationState.
    const unassignedTopic = await ok<{ topic: GroupTopic }>("organization.group.topic.create", {
      groupId: product.id, subject: "Unassigned triage", body: "Needs manager triage.",
    }, bob);
    assert.equal(unassignedTopic.topic.moderationState, "approved");
    // Regular member Carol cannot assign an approved topic or mutate an unassigned topic.
    await failStatus("organization.group.topic.manage", { groupId: product.id, topicId: unassignedTopic.topic.id, assigneeId: "carol" }, carol, 403, "member cannot assign topic");
    await failStatus("organization.group.topic.manage", { groupId: product.id, topicId: unassignedTopic.topic.id, status: "resolved" }, carol, 403, "member cannot mutate unassigned topic");
    // Regular member Carol cannot read/mutate a pending (unapproved) topic via topic.manage (404).
    const stillPending = await ok<{ topic: GroupTopic }>("organization.group.topic.create", {
      groupId: product.id, subject: "Pending review item", body: "Awaiting moderator.",
    }, carol);
    assert.equal(stillPending.topic.moderationState, "pending");
    await failStatus("organization.group.topic.manage", { groupId: product.id, topicId: stillPending.topic.id, status: "resolved" }, carol, 404, "pending topic hidden on topic.manage");
    // When archiveVisibility restricts regular members ("managers"), Carol gets 403 on topic.manage even if assigned!
    await ok("organization.group.topic.manage", { groupId: product.id, topicId: unassignedTopic.topic.id, assigneeId: "carol" }, bob);
    await ok("organization.group.settings.update", { id: product.id, settings: { archiveVisibility: "managers" } }, grace);
    await failStatus("organization.group.topic.manage", { groupId: product.id, topicId: unassignedTopic.topic.id, status: "resolved" }, carol, 403, "restricted archiveVisibility blocks topic.manage");
    await ok("organization.group.settings.update", { id: product.id, settings: { archiveVisibility: "members" } }, grace);

    // Polish: duplicate group email rejected (409) in admin organization.group.save.
    await failStatus("organization.group.save", { name: "Duplicate Email Group", email: "eng-all@acme.example" }, ada, 409, "admin group.save rejects duplicate email");

    // Polish: Calendar checkedAttendees honors organization.groupMembers ("members") & refuses guest expansion.
    await ok("organization.organization.update", { groupMembers: "members" }, ada);
    await failStatus("calendar.event.create", {
      title: "Unauthorized Group Invite",
      time: { kind: "zoned", start: "2026-12-11T10:00", end: "2026-12-11T11:00", timeZone: "UTC" },
      attendees: [execGroup.id],
    }, carol, 403, "calendar invite refuses expanding group whose members caller cannot see");
    await failStatus("calendar.event.create", {
      title: "Guest Group Invite",
      time: { kind: "zoned", start: "2026-12-11T11:00", end: "2026-12-11T12:00", timeZone: "UTC" },
      attendees: [engAll.id],
    }, guest, 400, "calendar invite never expands group for guest");
  });

  test(`${engine}: BP25 mail distribution expansion enforces guest refusal, postPolicy, moderation, idempotency & org rules`, { timeout: 180_000 }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const mailUrl = await launchMail(t);

    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,mail",
      WORKSPACE_DATABASE: engine,
      ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });
    const { capability, person, database } = server;
    const ok = async <T>(id: string, input: object, who: Headers) => {
      const answer = await capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const failStatus = async (id: string, input: object, who: Headers, expectedStatus: number, note?: string) => {
      const answer = await capability(id, input, who);
      assert.equal(answer.status, expectedStatus, `${note ?? id}: expected ${expectedStatus}, got ${answer.status} (${JSON.stringify(answer.body)})`);
      return answer.body as { code?: string; message?: string };
    };

    const ada = await person("ada", "owner");
    const bob = await person("bob", "member");
    const carol = await person("carol", "member");
    const guest = await person("guest", "guest");
    for (const [id, name, email] of [
      ["ada", "Ada Lovelace", "ada@openworkspace.test"],
      ["bob", "Bob Grant", "bob@openworkspace.test"],
      ["carol", "Carol Danvers", "carol@openworkspace.test"],
      ["guest", "External Guest", "guest@openworkspace.test"],
    ]) {
      await database.accounts.putUser({ id, name, email }, Date.now(), true);
    }

    // Configure native mail stand-in & provision mailboxes.
    await ok("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: 0 }, ada);
    await ok("admin.setting.change", { key: "mail.native.url", value: mailUrl, expectedVersion: 0 }, ada);
    await ok("admin.setting.change", { key: "mail.native.secret", value: MAIL_SECRET, expectedVersion: 0 }, ada);
    for (const [user, address, name] of [
      ["ada", "ada@openworkspace.test", "Ada Lovelace"],
      ["bob", "bob@openworkspace.test", "Bob Grant"],
      ["carol", "carol@openworkspace.test", "Carol Danvers"],
      ["guest", "guest@openworkspace.test", "External Guest"],
    ]) {
      await ok("mail.admin.mailbox.create", { user, address, name }, ada);
    }

    // Create 3 test groups:
    // 1) members-only moderated group (`mod-team@openworkspace.test`) with ada (owner) + bob (member)
    const modTeam = await ok<GroupDetail>("organization.group.create", {
      name: "Moderated Team", email: "mod-team@openworkspace.test",
      settings: { postPolicy: "members", moderationPolicy: "all_messages", distributionEnabled: true, archiveVisibility: "members" },
    }, ada);
    await ok("organization.group.member.add", { id: modTeam.id, kind: "user", member: "bob", role: "member" }, ada);

    // 2) archive-only (distributionEnabled: false) group (`archive-only@openworkspace.test`)
    const archiveOnly = await ok<GroupDetail>("organization.group.create", {
      name: "Archive Only", email: "archive-only@openworkspace.test",
      settings: { postPolicy: "organization", distributionEnabled: false, archiveVisibility: "organization" },
    }, ada);

    // 3) open distribution group (`dist-all@openworkspace.test`) with bob + carol
    const distAll = await ok<GroupDetail>("organization.group.create", {
      name: "Dist All", email: "dist-all@openworkspace.test",
      settings: { postPolicy: "organization", moderationPolicy: "none", distributionEnabled: true, archiveVisibility: "organization" },
    }, ada);
    await ok("organization.group.member.add", { id: distAll.id, kind: "user", member: "bob", role: "member" }, ada);
    await ok("organization.group.member.add", { id: distAll.id, kind: "user", member: "carol", role: "member" }, ada);

    // (a) Guest refused when sending to workspace group (postPolicy: "organization", not "anyone")!
    await failStatus("mail.message.send", {
      mailbox: "guest@openworkspace.test", send: "guest-blocked-1", to: ["dist-all@openworkspace.test"], subject: "Guest attempt", text: "Should fail",
    }, guest, 403, "guest refused sending to organization group");
    assert.equal((await ok<GroupTopic[]>("organization.group.topic.list", { groupId: distAll.id }, ada)).length, 0);

    // (b) Non-member Carol refused by postPolicy ("members") on mod-team -> 403, zero topics archived!
    await failStatus("mail.message.send", {
      mailbox: "carol@openworkspace.test", send: "carol-blocked-1", to: ["mod-team@openworkspace.test"], subject: "Outsider mail", text: "Should fail",
    }, carol, 403, "postPolicy enforced on mail.message.send");
    assert.equal((await ok<GroupTopic[]>("organization.group.topic.list", { groupId: modTeam.id }, ada)).length, 0);

    // (c) Member Bob sends to moderated group -> archived as `pending`, EXCLUDED from SMTP expansion (ada receives 0 emails)!
    const modSend = await ok<{ state: string; recipients: unknown[] }>("mail.message.send", {
      mailbox: "bob@openworkspace.test", send: "bob-mod-1", to: ["mod-team@openworkspace.test"], subject: "Moderated Pitch", text: "Hold for moderator.",
    }, bob);
    assert.equal(modSend.state, "submitted");
    assert.deepEqual(modSend.recipients, [], "pending moderated group is excluded from immediate SMTP delivery");
    const modTopics = await ok<GroupTopic[]>("organization.group.topic.list", { groupId: modTeam.id }, ada);
    assert.equal(modTopics.length, 1);
    assert.equal(modTopics[0].moderationState, "pending");
    const adaInboxAfterMod = await ok<{ messages: { subject: string }[] }>("mail.message.search", { mailbox: "ada@openworkspace.test" }, ada);
    assert.equal(adaInboxAfterMod.messages.some((m) => m.subject === "Moderated Pitch"), false, "moderated message must not hit member inbox before approval");

    // (d) Archive-only group (distributionEnabled: false) replaces matched group address with [] (never falls back to raw group email)!
    const archSend = await ok<{ state: string; recipients: unknown[] }>("mail.message.send", {
      mailbox: "bob@openworkspace.test", send: "bob-arch-1", to: ["archive-only@openworkspace.test"], subject: "Archive Note", text: "Store only.",
    }, bob);
    assert.equal(archSend.state, "submitted");
    assert.deepEqual(archSend.recipients, []);
    assert.equal((await ok<GroupTopic[]>("organization.group.topic.list", { groupId: archiveOnly.id }, ada)).length, 1);

    // (e) Idempotency: retrying the same `send` id MUST NOT duplicate the archived group topic!
    const archRetry = await ok<{ state: string; recipients: unknown[] }>("mail.message.send", {
      mailbox: "bob@openworkspace.test", send: "bob-arch-1", to: ["archive-only@openworkspace.test"], subject: "Archive Note", text: "Store only.",
    }, bob);
    assert.equal(archRetry.state, "submitted");
    assert.equal((await ok<GroupTopic[]>("organization.group.topic.list", { groupId: archiveOnly.id }, ada)).length, 1, "idempotent retry must not duplicate group topic");

    // (f) Approved distribution expands to Bob & Carol's inboxes, archives once, and re-checks org outbound rules on expanded recipients!
    const distSend = await ok<{ state: string; recipients: { address: string; state: string }[] }>("mail.message.send", {
      mailbox: "ada@openworkspace.test", send: "ada-dist-1", to: ["dist-all@openworkspace.test"], subject: "Release Notes", text: "Live now!",
    }, ada);
    assert.equal(distSend.state, "submitted");
    const deliveredAddrs = distSend.recipients.map((r) => r.address).sort();
    assert.ok(deliveredAddrs.includes("bob@openworkspace.test") && deliveredAddrs.includes("carol@openworkspace.test"));
    assert.equal(deliveredAddrs.includes("dist-all@openworkspace.test"), false, "group address itself never stays in expanded recipients");
    const carolInbox = await ok<{ messages: { subject: string }[] }>("mail.message.search", { mailbox: "carol@openworkspace.test" }, carol);
    assert.ok(carolInbox.messages.some((m) => m.subject === "Release Notes"), "expanded group member receives email");
    assert.equal((await ok<GroupTopic[]>("organization.group.topic.list", { groupId: distAll.id }, ada)).length, 1);

    // Org outbound rule blocking Carol also blocks sending to dist-all@openworkspace.test AFTER expansion (zero new topics archived)!
    await ok("mail.org.rule.create", {
      name: "Block Carol Outbound", direction: "outbound", priority: 10, enabled: true,
      conditions: { recipient: "carol@openworkspace.test" },
      action: { type: "reject", reason: "Recipient restricted by outbound rule" },
    }, ada);
    await failStatus("mail.message.send", {
      mailbox: "ada@openworkspace.test", send: "ada-dist-blocked-rule", to: ["dist-all@openworkspace.test"], subject: "Blocked After Expansion", text: "Should be blocked",
    }, ada, 403, "org outbound rule re-checked on expanded group recipients");
    assert.equal((await ok<GroupTopic[]>("organization.group.topic.list", { groupId: distAll.id }, ada)).length, 1, "blocked expanded send must not archive topic");
  });
}
