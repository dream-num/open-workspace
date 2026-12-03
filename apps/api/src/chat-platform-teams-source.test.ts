import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { chatPlatformCapabilities as installs, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { chatTargetCapabilities as targets } from "@open-workspace/core/chat-platform-targets";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { homeserver, MATRIX_KEY } from "./chat-matrix.testing.ts";
import { installed } from "./modules.ts";
import { accountsServer } from "./testing.ts";
import { graphMessage, rsc, rscLink, teamsGraphFixture } from "./testing-teams-channel.ts";

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": a Teams RSC source receives only its paired private channel and never sends to Graph", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const matrix = await homeserver(t);
  let clock = Date.now(), tasks!: Tasks, events!: Events;
  t.mock.method(Date, "now", () => clock);
  const fixture = teamsGraphFixture();
  const observer: ServerModule = { manifest: { id: "teampoller", version: "1.0.0", platform: PLATFORM_API, requires: [TASKS, EVENTS] },
    start(_context, services) { tasks = services.get(TASKS); events = services.get(EVENTS); return {}; } };
  const server = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,admin,files,drive,automation,chat,teams,teampoller",
    WORKSPACE_URL: "https://workspace.example.test", WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
    WORKSPACE_WORKER: "off", ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }, [...installed, observer],
    { outsideTransport: async req => { const value = fixture.transport(req); assert.ok(value, "only the named test tenant and Graph API may be reached"); return value; } });
  const owner = await server.person("graph-admin", "owner", "default", 3_600_000);
  const reader = await server.person("graph-reader", "member", "default", 3_600_000);
  const elsewhere = await server.person("graph-elsewhere", "member", "default", 3_600_000);
  const ok = async (id: string, input: object, who = owner) => {
    const result = await server.capability(id, input, who);
    assert.equal(result.status, 200, id + " " + JSON.stringify(result.body));
    return result.body;
  };
  async function flush() { for (let i = 0; i < 8; i++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); } }
  const { installation } = await ok(installs.create.id, { platform: "teams", appName: "Board reader" });
  const config = await ok(installs.update.id, { id: installation.id, credentials: { appId: rsc.app, appSecret: rsc.secret, tenantId: rsc.tenant } });
  const create = { platform: "teams", connection: "app", installation: installation.id, link: rscLink };
  assert.equal(config.manifest.teamsApp["manifest.json"].authorization, undefined);
  assert.equal((await server.capability(targets.create.id, create, owner)).status, 412);
  const opted = await ok(installs.update.id, { id: installation.id, privateChannelMessages: true });
  assert.deepEqual(opted.manifest.teamsApp["manifest.json"].authorization.permissions.resourceSpecific.map((p: { name: string }) => p.name),
    ["ChannelSettings.Read.Group", "ChannelMember.Read.Group", "ChannelMessage.Read.Group"]);
  assert.equal((await server.capability(targets.create.id, { ...create, link: rscLink.replace(rsc.tenant, rsc.team) }, owner)).status, 400);
  for (const visibility of ["standard", "shared"]) {
    fixture.state.channel = visibility;
    assert.equal((await server.capability(targets.create.id, create, owner)).status, 400);
  }
  fixture.state.channel = "private";
  const target = await ok(targets.create.id, create);
  assert.equal(target.privatePairing, true); assert.equal(target.can.post, false);
  assert.deepEqual(await ok(targets.sourceCheck.id, { id: target.id }), { ready: true });
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 });
  const checked = await server.mcp("tools/call", { name: toolName(targets.sourceCheck.id), arguments: { id: target.id } }, owner);
  assert.deepEqual(JSON.parse(checked.body.result.content[0].text), { ready: true });
  fixture.state.guest = true;
  assert.equal((await ok(targets.sourceCheck.id, { id: target.id })).ready, false, "the guest is on the second page after the named speaker");
  fixture.state.guest = false; fixture.state.listAccess = false;
  assert.equal((await ok(targets.sourceCheck.id, { id: target.id })).ready, false);
  fixture.state.listAccess = true;
  const room = await ok("chat.conversation.create", { kind: "space", name: "Board decisions", people: ["graph-reader"] });
  const pair = { conversation: room.id, recipient: { kind: "target", id: target.id }, operation: "read-rsc" };
  assert.equal((await server.capability("chat.forwardrule.create", pair, owner)).status, 400);
  assert.equal((await server.capability("chat.forwardrule.create", { ...pair, receivePrivateText: true }, reader)).status, 403);
  const { rule } = await ok("chat.forwardrule.create", { ...pair, receivePrivateText: true });
  assert.equal(rule.direction, "incoming");
  const personal = await ok("chat.conversation.self", {}, reader);
  const flow = await ok("automation.flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", name: "rsc", version: "1.0.0", metadata: { chatMessage: { contains: "Review budget" } } },
    schedule: { on: { one: { with: { type: "chat.message.created", data: { conversation: room.id, sender: "rule:" + rule.id } } } } },
    do: [{ notify: { call: "chat.message.send:2@default", with: { conversation: personal.id, text: "Private channel review" } } }],
  } }, reader);
  await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, reader);
  const list = async (thread?: string) => (await ok("chat.message.list", { conversation: room.id, ...(thread && { thread }) }, reader)).messages as
    { id: string; text: string; removed?: boolean; sender: { name?: string } }[];
  clock += 1000;
  const root = graphMessage("1200000000001", clock, "<p>Review budget &amp; staffing</p>");
  const reply = graphMessage("1200000000002", clock, '<p>Reply in thread <at id="0">Old alias</at> <at id="1">Private name</at></p>', root.id);
  reply.mentions = [{ id: 0, mentioned: { user: { id: rsc.speaker } } }, { id: 1, mentioned: { user: { id: rsc.team } } }];
  fixture.messages.set(root.id, root); fixture.messages.set(reply.id, reply);
  fixture.messages.set("1200000000000", graphMessage("1200000000000", clock - 86_400_000, "Before pairing"));
  fixture.state.throttleNext = true;
  clock += 1000;
  await flush();
  assert.equal(fixture.state.throttleNext, false);
  assert.ok(!(await list()).some(entry => entry.text.includes("Review budget")));
  clock += 61_000;
  await flush();
  const original = (await list()).find(entry => entry.text === "Review budget & staffing");
  assert.ok(original); assert.match(original.sender.name!, /Morgan Chen/);
  const handoffs = await server.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.privateMessage.type, limit: 10 });
  assert.ok(handoffs.length >= 2);
  for (const event of handoffs) {
    const data = event.data as { installation: string; delivery: string };
    const row = await server.database.chatPlatforms.delivery(data.installation, data.delivery);
    assert.equal(row?.privateMessage?.message.text, "", "the job retains identifiers and reads the current authorized text when it projects");
  }
  assert.deepEqual((await list(original.id)).map(entry => entry.text), ["Reply in thread @Morgan Chen @…"]);
  assert.ok(!(await list()).some(entry => entry.text === "Before pairing"));
  assert.equal((await server.capability("chat.message.get", { conversation: room.id, message: original.id }, elsewhere)).status, 404);
  await ok("chat.message.send", { conversation: room.id, text: "OWS only" }, reader);
  clock += 61_000; await flush();
  assert.equal((await list()).filter(entry => entry.id === original.id).length, 1);
  assert.equal((await ok("chat.message.list", { conversation: personal.id }, reader)).messages.filter((msg: { text: string }) => msg.text === "Private channel review").length, 1);
  const editedAt = new Date(clock).toISOString();
  reply.body.content = "Revised reply"; reply.lastModifiedDateTime = reply.lastEditedDateTime = editedAt;
  clock += 61_000; await flush();
  assert.deepEqual((await list(original.id)).map(entry => entry.text), ["Revised reply"]);
  fixture.state.guest = true;
  const reads = fixture.state.messageLists;
  clock += 61_000; await flush();
  assert.equal(fixture.state.messageLists, reads, "an outside guest in a later roster page stops content reads");
  fixture.state.guest = false;
  reply.lastModifiedDateTime = reply.deletedDateTime = new Date(clock).toISOString();
  clock += 300_001; await flush();
  assert.ok((await list(original.id)).every(entry => !entry.text || entry.removed));
  fixture.state.lastMember = false;
  const former = graphMessage("1200000000003", clock, "No longer a channel member");
  fixture.messages.set(former.id, former);
  clock += 61_000; await flush();
  assert.ok(!(await list()).some(entry => entry.text === former.body.content));
  fixture.state.lastMember = true;
  clock += 61_000; await flush();
  assert.ok(!(await list()).some(entry => entry.text === former.body.content), "restoring membership cannot replay an unaccepted old post");
  const active = (await ok("chat.forwardrule.list", { conversation: room.id })).rules[0];
  assert.equal(active.rule.state, "active");
  await ok("chat.forwardrule.pause", { rule: rule.id, expectedVersion: active.version });
  const paused = fixture.state.messageLists;
  clock += 61_000; await flush();
  assert.equal(fixture.state.messageLists, paused);
  const off = await ok(installs.update.id, { id: installation.id, privateChannelMessages: false });
  assert.equal(off.manifest.teamsApp["manifest.json"].authorization, undefined);
  assert.equal((await ok(targets.sourceCheck.id, { id: target.id })).ready, false);
  assert.equal(fixture.state.writes, 0);
});
