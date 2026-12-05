import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import {
  TARGET_AUDIENCE_SUBJECT,
  type ExpandedGroupMember, type GroupDetail, type GroupJoinRequest, type GroupPost, type GroupTopic, type TargetAudience,
} from "@open-workspace/core/groups";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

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
    const product = await tool<GroupDetail>(graceApp.headers, "organization.group.create", {
      name: "Product Forum",
      slug: "product-forum",
      description: "Product discussions and releases",
      settings: { joinPolicy: "ask", postPolicy: "members", archiveVisibility: "members", collaborativeInbox: true, moderationPolicy: "all_messages" },
    });
    assert.equal(product.email, "product-forum@acme.example");
    assert.equal(product.myRole, "owner", "creator automatically becomes business owner");
    assert.equal(product.settings.collaborativeInbox, true);
    assert.equal(product.settings.moderationPolicy, "all_messages");

    // Business role (group owner) NEVER grants IT policy authority (decision 0074).
    await failStatus("admin.setting.change", { groupId: product.id, key: "copilot.agentExternalActions", value: "forbidden", expectedVersion: 0 }, grace, 403, "group owner cannot set IT policy");

    // Org admin restricts group creation to admins_only -> member creation refused, org admin still allowed.
    await ok("admin.setting.change", { key: "organization.groups.memberCreation", value: "admins_only", expectedVersion: 0 }, ada);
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
    // Manager (Bob) cannot remove owner (Grace) or promote someone to owner!
    await failStatus("organization.group.member.remove", { id: product.id, kind: "user", member: "grace" }, bob, 403, "manager cannot remove owner");
    await failStatus("organization.group.member.role.set", { id: product.id, userId: "carol", role: "owner" }, bob, 403, "manager cannot change roles");

    // === 4. Discussions, moderation queue & collaborative inbox ===
    // Carol (member, not manager) posts to Product Forum (moderationPolicy: "all_messages") -> held in pending moderation!
    const pendingPost = await ok<{ topic: GroupTopic; post: GroupPost; deliveredTo: string[] }>("organization.group.topic.create", {
      groupId: product.id, subject: "Customer escalations Q4", body: "Tracking three enterprise requests.",
    }, carol);
    assert.equal(pendingPost.topic.moderationState, "pending");
    assert.deepEqual(pendingPost.deliveredTo, [], "unapproved message is not distributed yet");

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
    assert.deepEqual(coreDetail.membershipLockSettings, ["copilot.agentDailyBudget"]);

    // Non-IT owner (Grace) CANNOT add/remove members or open self-joining on IT-locked `engCore`!
    const lockErr = await failStatus("organization.group.member.add", { id: engCore.id, kind: "user", member: "bob" }, grace, 403, "owner blocked on IT-locked group");
    assert.match(String(lockErr.message), /copilot\.agentDailyBudget/);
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
  });
}
