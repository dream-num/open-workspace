import assert from "node:assert/strict";
import { test } from "node:test";
import { departmentCapabilities, type Department } from "@open-workspace/core/departments";
import { CHAT_REPOSITORY, type ChatRepository } from "@open-workspace/chat-server/repository";
import { toolName } from "@open-workspace/core/capability";
import type { GroupSpaceOption, GroupSpacePlan, GroupSpacePreview } from "@open-workspace/core/groups";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { homeserver, MATRIX_KEY } from "./chat-space-agent.testing.ts";
import { compose, installed } from "./server.ts";
import { accountsServer } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: GRP-001, CHAT-003/004: linked Chat spaces retain independent sources and reconcile nested membership`, async t => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    let events!: Events;
    let tasks!: Tasks;
    let chat!: ChatRepository;
    const fixture: ServerModule = {
      manifest: { id: "groupspacefixture", testing: true, version: "1.0.0", platform: PLATFORM_API, requires: [EVENTS, TASKS, CHAT_REPOSITORY] },
      start(_context, services) {
        events = services.get(EVENTS);
        tasks = services.get(TASKS);
        chat = services.get(CHAT_REPOSITORY);
        return {};
      },
    };
    const ws = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,groupspacefixture", WORKSPACE_TESTING: "1",
      WORKSPACE_CHAT_MATRIX_URL: await homeserver(t), WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      WORKSPACE_DATABASE: engine, ...(pg && { WORKSPACE_DATABASE_URL: await pg.database() }),
    }, [...installed, fixture]);
    const owner = await ws.person("owner", "owner");
    const lead = await ws.person("lead", "member");
    const reader = await ws.person("reader", "member");
    await ws.person("other", "member");
    const extra = await ws.person("extra", "member");
    await ws.person("guest", "guest");
    async function call<T>(id: string, data: object, who = owner) {
      const answer = await ws.capability(id, data, who);
      assert.equal(answer.status, 200, id + " " + JSON.stringify(answer.body));
      return answer.body as T;
    }
    const dispatch = async (bus = events, queue = tasks) => { for (let pass = 0; pass < 5; pass++) { await bus.dispatch(); await queue.tick(); await queue.idle(); } };
    const create = (name: string) => call<{ id: string }>("organization.group.create", { name });
    const { id: groupId } = await create("Design");
    const { id: child } = await create("Research");
    const { id: other } = await create("Launch");
    const change = (id: string, member: string, add: boolean, kind = "user") =>
      call("organization.group.member." + (add ? "add" : "remove"), { id, kind, member });
    await change(groupId, "lead", true);
    await change(groupId, child, true, "group");
    await change(child, "reader", true);
    await change(other, "reader", true);
    const { id: conversation } = await call<{ id: string }>("chat.conversation.create", { kind: "space", name: "Studio", people: ["lead", "extra"] });
    const roster = () => call<{ id: string; sources?: { groups: string[]; manual: boolean } }[]>("chat.member.list", { conversation });
    const ids = async () => (await roster()).map(m => m.id).sort();
    const plan: GroupSpacePlan = { groupId, conversation, mode: "incremental", add: true, remove: true };
    const preview = (request: GroupSpacePlan) => call<GroupSpacePreview>("chat.spacegroup.preview", request);
    const apply = async (request: GroupSpacePlan, confirmRemoval = false) => call<{ conversation: string }>("chat.spacegroup.apply",
      { ...request, token: (await preview(request)).token, confirmRemoval });
    assert.equal((await ws.capability("chat.spacegroup.preview", plan, lead)).status, 403);
    const initial = await preview(plan);
    assert.deepEqual([initial.existing, initial.adding, initial.keeping, initial.removing.length], [2, 1, 1, 0]);
    assert.deepEqual(await ids(), ["extra", "lead", "owner"]);
    await change(child, "other", true);
    assert.equal((await ws.capability("chat.spacegroup.apply", { ...plan, token: initial.token }, owner)).status, 409);
    await apply(plan);
    const sources = (await roster()).find(member => member.id === "lead")?.sources;
    assert.deepEqual(sources, { groups: ["Design"], manual: true, hidden: false });
    await call("organization.group.settings.update", { id: groupId, settings: { discoverable: false } });
    const hidden = await call<Awaited<ReturnType<typeof roster>>>("chat.member.list", { conversation }, extra);
    assert.deepEqual(hidden.find(member => member.id === "reader")?.sources, { groups: [], manual: false, hidden: true });
    await apply({ ...plan, groupId: other });
    const choices = await call<GroupSpaceOption[]>("chat.spacegroup.list", { groupId });
    assert.equal(choices.find(choice => choice.id === conversation)?.exclusive, false);
    assert.equal((await ws.capability("chat.spacegroup.preview", { ...plan, mode: "strict" }, owner)).status, 403);
    await change(child, "reader", false);
    await change(child, "other", false);
    await change(groupId, "lead", false);
    await dispatch();
    assert.deepEqual(await ids(), ["extra", "lead", "owner", "reader"]);
    assert.deepEqual((await roster()).find(member => member.id === "reader")?.sources?.groups, ["Launch"]);
    await change(other, "reader", false);
    await dispatch();
    assert.deepEqual(await ids(), ["extra", "lead", "owner"]);
    assert.notEqual((await ws.capability("chat.member.list", { conversation }, reader)).status, 200);
    await change(child, "other", true);
    await dispatch();
    assert.ok((await ids()).includes("other"));
    await apply({ ...plan, groupId: other, mode: "unlink" });
    const strict: GroupSpacePlan = { ...plan, mode: "strict" };
    const impact = await preview(strict);
    assert.deepEqual(impact.removing.map(m => m.id), ["extra", "lead"]);
    assert.equal((await ws.capability("chat.spacegroup.apply", { ...strict, token: impact.token }, owner)).status, 409);
    await apply(strict, true);
    assert.deepEqual(await ids(), ["other", "owner"]);
    assert.equal((await ws.capability("chat.member.add", { conversation, people: ["extra"] }, owner)).status, 403);
    const detach = { ...plan, mode: "unlink" as const };
    assert.equal((await preview(detach)).removing.length, 0);
    await apply(detach);
    assert.deepEqual(await ids(), ["other", "owner"]);
    const department = await call<Department>(departmentCapabilities.create.id, { name: "Engineering", code: "ENG", headIds: ["owner"] });
    await call(departmentCapabilities.setMemberDepartments.id, { userId: "owner", primaryDepartmentId: department.id });
    const reserved = await call<Department>(departmentCapabilities.setChatSpace.id, { id: department.id, enabled: true, ownerId: "owner" });
    assert.ok(reserved.chatSpaceId);
    assert.equal((await ws.capability("chat.spacegroup.list", { groupId: department.groupId }, owner)).status, 403);
    assert.equal((await ws.capability("chat.spacegroup.preview", { ...plan, conversation: reserved.chatSpaceId }, owner)).status, 403);
    assert.ok(!(await call<GroupSpaceOption[]>("chat.spacegroup.list", { groupId })).some(space => space.id === reserved.chatSpaceId));
    const policy = await call<{ id: string }>("organization.group.save", { name: "Policy", policyOnly: true });
    assert.equal((await ws.capability("chat.spacegroup.list", { groupId: policy.id }, owner)).status, 403);
    const viaTool = async (id: string, args: object) => {
      const result = (await ws.mcp("tools/call", { name: toolName(id), arguments: args }, owner)).body.result;
      assert.ok(!result.isError, JSON.stringify(result.content));
      return result.structuredContent ?? JSON.parse(result.content[0].text);
    };
    const fresh = { groupId, name: "Design Chat", mode: "incremental", add: true, remove: true };
    await viaTool("chat.spacegroup.list", { groupId });
    const result = await viaTool("chat.spacegroup.preview", fresh);
    const created = await viaTool("chat.spacegroup.apply", { ...fresh, token: result.token });
    assert.ok(created.conversation);

    // A direct invitation and a group invitation each survive or disappear with their own source.
    await call("chat.policy.update", { autoAcceptInvitations: false });
    const invited = await call<{ id: string }>("chat.conversation.create", { kind: "space", name: "Planning", people: ["extra"] });
    const invites = (who: typeof owner) => call<{ id: string; conversation: string }[]>("chat.invitation.list", {}, who)
      .then(items => items.find(item => item.conversation === invited.id));
    await change(other, "extra", true);
    await change(other, "reader", true);
    const invitePlan = { ...plan, groupId: other, conversation: invited.id };
    assert.equal((await preview(invitePlan)).invite, true);
    await apply(invitePlan);
    const pending = await invites(reader);
    assert.ok(pending);
    const direct = await invites(extra);
    assert.ok(direct);
    await change(other, "extra", false);
    await change(other, "reader", false);
    await dispatch();
    assert.equal(await invites(reader), undefined);
    assert.equal((await invites(extra))?.id, direct.id);
    assert.equal((await ws.capability("chat.invitation.respond", { invitation: pending.id, accept: true }, reader)).status, 409);
    await call("chat.invitation.respond", { invitation: direct.id, accept: true }, extra);

    await call("chat.policy.update", { autoAcceptInvitations: true });
    await change(other, "lead", true);
    await dispatch();
    await apply({ ...invitePlan, add: false, remove: false });
    await change(other, "lead", false);
    await change(other, "reader", true);
    await dispatch();
    const retained = await call<Awaited<ReturnType<typeof roster>>>("chat.member.list", { conversation: invited.id }, extra);
    assert.equal(retained.find(user => user.id === "lead")?.sources?.manual, true);
    assert.ok(!retained.some(user => user.id === "reader"));
    const paused = { ...invitePlan, add: false, remove: true };
    assert.equal((await preview(paused)).adding, 0);
    await apply(paused);
    assert.equal((await ws.capability("chat.member.list", { conversation: invited.id }, reader)).status, 404);
    await apply(invitePlan);
    await call("chat.member.add", { conversation: invited.id, people: ["reader"] });
    await change(other, "reader", false);
    await dispatch();
    assert.equal((await call<Awaited<ReturnType<typeof roster>>>("chat.member.list", { conversation: invited.id }, reader))
      .find(user => user.id === "reader")?.sources?.manual, true);

    // Fail the first admission commit after provider delivery. The durable link event must recover
    // the initial import even though subsequent additions are disabled.
    const importing = await create("Initial import");
    await change(importing.id, "reader", true);
    const pendingRoom = await call<{ id: string }>("chat.conversation.create", { kind: "space", name: "Kickoff", people: [] });
    await dispatch();
    const once = { ...plan, conversation: pendingRoom.id, groupId: importing.id, add: false };
    const atomically = chat.atomically.bind(chat);
    let interrupted = false;
    const transaction = t.mock.method(chat, "atomically", async <T>(workspace: string | readonly string[], change: (store: typeof chat) => Promise<T>) =>
      atomically(workspace, async store => {
        const result = await change(store);
        if (!interrupted && (await store.member("default", pendingRoom.id, "reader"))?.state === "active") {
          interrupted = true;
          throw Error("Interrupted membership commit");
        }
        return result;
      }));
    try {
      const result = await ws.capability("chat.spacegroup.apply", { ...once, token: (await preview(once)).token }, owner);
      assert.ok(interrupted, JSON.stringify({ calls: transaction.mock.callCount(), status: result.status, body: result.body }));
      assert.notEqual(result.status, 200);
    } finally { transaction.mock.restore(); }
    assert.equal((await ws.capability("chat.member.list", { conversation: pendingRoom.id }, reader)).status, 404);
    await dispatch();
    assert.equal((await ws.capability("chat.member.list", { conversation: pendingRoom.id }, reader)).status, 200);
    await change(importing.id, "extra", true);
    await dispatch();
    assert.equal((await ws.capability("chat.member.list", { conversation: pendingRoom.id }, extra)).status, 404);

    // Let a second server deliver the durable link event after the API has planned each
    // change, but before it can commit. Both services must retain the first delivery.
    let peerEvents!: Events;
    let peerTasks!: Tasks;
    const peer = await compose(ws.config, [...installed, {
      manifest: fixture.manifest,
      start(_context, services) {
        peerEvents = services.get(EVENTS);
        peerTasks = services.get(TASKS);
        return {};
      },
    }]);
    try {
      const shared = await create("Announcements");
      await change(shared.id, "reader", true);
      async function race(room: string, mode: GroupSpacePlan["mode"], type: string) {
        await dispatch();
        const deliveries = async () => (await events.list({ workspace: "default", type, limit: 20 })).filter(entry => {
          const data = entry.data as { conversation: string; user: string };
          return data.conversation === room && data.user === "reader";
        });
        const state = async () => ({
          member: await ws.database.chat.member("default", room, "reader"),
          invitations: await ws.database.chat.invitationsForConversation("default", room, "pending"),
        });
        let delivered: Awaited<ReturnType<typeof state>> | undefined;
        const interleaved = t.mock.method(chat, "atomically", async <T>(workspace: string | readonly string[], commit: (store: typeof chat) => Promise<T>) => {
          const [link] = await ws.database.chat.spaceGroups("default", room);
          if (!delivered && link && (mode !== "unlink" || link.removing.length)) {
            await dispatch(peerEvents, peerTasks);
            delivered = await state();
            assert.equal((await deliveries()).length, 1);
          }
          return atomically(workspace, commit);
        });
        try {
          await apply({ ...plan, conversation: room, groupId: shared.id, mode }, mode === "unlink");
        } finally { interleaved.mock.restore(); }
        assert.ok(delivered);
        assert.deepEqual(await state(), delivered);
        assert.equal((await deliveries()).length, 1);
      }
      for (const autoAcceptInvitations of [false, true]) {
        await call("chat.policy.update", { autoAcceptInvitations });
        const room = await call<{ id: string }>("chat.conversation.create", { kind: "space", name: "News", people: [] });
        await race(room.id, "incremental", autoAcceptInvitations ? "chat.member.added" : "chat.invitation.created");
        if (autoAcceptInvitations) await race(room.id, "unlink", "chat.member.removed");
      }
    } finally { await peer.close(); }

    const rotation = await create("Rotation");
    const exclusive = await apply({ ...strict, groupId: rotation.id, name: "On call", conversation: undefined });
    await call("organization.group.member.add", { id: rotation.id, member: "lead", kind: "user", role: "owner" });
    assert.equal((await ws.capability("chat.spacegroup.preview", { ...plan, groupId: rotation.id }, lead)).status, 403);
    await change(rotation.id, "owner", false);
    await dispatch();
    const shifted = await call<{ id: string; role: string }[]>("chat.member.list", exclusive, lead);
    assert.deepEqual(shifted.map(m => [m.id, m.role]), [["lead", "manager"]]);
    assert.equal((await ws.capability("chat.member.list", exclusive, owner)).status, 404);

    // Formal departure hands off ownership. Rehiring never restores the former owner's memberships.
    const departing = await ws.person("leaving", "member");
    const handovers = [];
    for (const kind of ["group", "space"] as const) {
      const room = await call<{ id: string }>("chat.conversation.create", {
        kind, ...(kind === "space" && { name: "Handover" }), people: ["lead", "reader"],
      }, departing);
      await call("chat.member.update", { conversation: room.id, user: "reader", role: "manager" }, departing);
      handovers.push(room.id);
    }
    await call("organization.member.offboard", { userId: "leaving" });
    await dispatch();
    for (const id of handovers) {
      const members = await call<{ id: string; isOwner?: boolean }[]>("chat.member.list", { conversation: id }, reader);
      assert.deepEqual(members.filter(member => member.isOwner).map(member => member.id), ["reader"]);
      assert.equal(members.some(member => member.id === "leaving"), false);
    }
    await call("organization.member.rehire", { userId: "leaving", role: "member" });
    await dispatch();
    const rehired = await ws.person("leaving", "member");
    for (const id of handovers) {
      assert.equal((await ws.capability("chat.conversation.get", { conversation: id }, rehired)).status, 404);
    }

    await call("chat.policy.update", { externalSpaces: "anyone" });
    const external = await call<{ id: string }>("chat.conversation.create", { kind: "space", name: "Partners", allowsGuests: true, people: [] });
    const guests = await create("Partners");
    const guestPlan = { ...plan, conversation: external.id, groupId: guests.id };
    await apply(guestPlan);
    await call("admin.setting.change", { key: "chat.guests.whoMayAdd", value: "none", expectedVersion: 0 });
    await call("organization.group.add", { id: guests.id, kind: "user", member: "guest" });
    await call("organization.group.add", { id: guests.id, kind: "user", member: "reader" });
    await dispatch();
    const admitted = await call<{ id: string }[]>("chat.member.list", { conversation: external.id });
    assert.deepEqual(admitted.map(m => m.id).sort(), ["owner", "reader"]);
    assert.equal((await ws.capability("chat.spacegroup.preview", guestPlan, owner)).status, 403);
  });
}
