import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { discordConnector } from "@open-workspace/connector-discord";
import { applicationId, botToken, botUserId, channelId, dmChannelId, gatewayStandIn, guildId, otherGuildId, speakerId } from "@open-workspace/connector-discord/testing";
import { chatTargetCapabilities } from "@open-workspace/core/chat-platform-targets";
import { webhookAddresses } from "@open-workspace/connector-chat-webhooks/testing";
import { SECRETS, type SecretStore } from "@open-workspace/server-core/config/secrets";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import { chatPlatformCapabilities as ops, chatPlatformEvents, ownMentionCapabilities, ownMentionReceived } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { queuePlatformRequest } from "@open-workspace/identity-server";
import { KEPT_CONNECTIONS, type KeptConnections } from "@open-workspace/server-core/kept-connections";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * AGP-AT-09 and BAT-09 for Discord, and BAT-11: Discord delivers only over its Gateway, which the workers keep open
 * (BRG-061). The Gateway is a stand-in that speaks its frames (connectors/discord/fixtures.ts), Discord's REST API a
 * stand-in transport. The workspace's own address is not public: nothing reaches it from Discord.
 */

const page = "http://workspace.internal.test";
const api = "https://discord.com/api/v10";
const engines = ["sqlite", "postgres"] as const;

function noCredentials(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.ok(!text.includes(botToken), "the bot token left the installation");
}

async function until<T>(check: () => Promise<T | undefined | false> | T | undefined | false, what: string, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) assert.fail("Timed out waiting: " + what);
    await wait(25);
  }
}

interface Sent { method: string; path: string; body: Record<string, unknown> }

/** Discord's REST API for one bot: who it is, where the Gateway is, a conversation with a person, and messages. */
function restStandIn() {
  const sent: Sent[] = [];
  let message = 0, canRead = true;
  let limited = 0;
  let duringRead: (() => Promise<void>) | undefined;
  const flowPosts: string[] = [];
  const transport: GuardedOutsideTransport = async request => {
    if (request.url === webhookAddresses.teams) {
      assert.equal(request.headers.authorization, undefined);
      flowPosts.push(request.body);
      return { status: 202, body: "" };
    }
    assert.ok(request.url.startsWith(api + "/"), "Discord's connector talks to discord.com's API");
    const path = request.url.slice(api.length);
    if (request.headers.authorization !== `Bot ${botToken}`) return { status: 401, body: JSON.stringify({ message: "401: Unauthorized", code: 0 }) };
    if (path === "/channels/" + channelId) return { status: 200, body: JSON.stringify({ id: channelId, guild_id: guildId, type: 0, name: "sales" }) };
    if (path === `/channels/${channelId}/permissions/member/${speakerId}`) {
      if (limited > 0) { limited--; return { status: 429, retryAfterMs: 30, body: "{}" }; }
      if (duringRead) { const work = duringRead; duringRead = undefined; await work(); }
      return { status: 200, body: JSON.stringify({ permissions: canRead ? "1024" : "0" }) };
    }
    if (path === "/users/@me") return { status: 200, body: JSON.stringify({ id: botUserId, username: "workspace", bot: true }) };
    if (path === "/applications/@me") return { status: 200, body: JSON.stringify({ id: applicationId, bot_public: true }) };
    // The speaker is a member of the company's server; nobody else is.
    const member = /^\/guilds\/(\d+)\/members\/(\d+)$/.exec(path);
    if (member) return member[1] === guildId && member[2] === speakerId ? { status: 200, body: JSON.stringify({ user: { id: speakerId } }) }
      : { status: 404, body: JSON.stringify({ code: 10007, message: "Unknown Member" }) };
    if (path === "/gateway/bot") return { status: 200, body: JSON.stringify({ url: "wss://gateway.discord.gg", shards: 1,
      session_start_limit: { total: 1000, remaining: 999, reset_after: 0, max_concurrency: 1 } }) };
    const body = request.body ? JSON.parse(request.body) as Record<string, unknown> : {};
    sent.push({ method: request.method, path, body });
    if (path === "/users/@me/channels") return { status: 200, body: JSON.stringify({ id: dmChannelId, type: 1, recipients: [{ id: body.recipient_id }] }) };
    const edited = /\/messages\/(\d+)$/.exec(path)?.[1];
    return { status: 200, body: JSON.stringify({ id: edited ?? String(1500000000000000000n + BigInt(++message)), channel_id: channelId }) };
  };
  return { transport, sent, flowPosts, rateLimitNext: () => { limited++; }, view: (value: boolean) => { canRead = value; },
    whileCheckingMember: (work: () => Promise<void>) => { duringRead = work; } };
}

/** The workspace's server, with the stand-ins, and the services the test drives. */
async function workspace(t: TestContext, variables: Record<string, string>, gateway: Awaited<ReturnType<typeof gatewayStandIn>>, transport: GuardedOutsideTransport,
  kept: { leaseMs: number; intervalMs: number } = { leaseMs: 30_000, intervalMs: 60_000 }) {
  let tasks!: Tasks;
  let keeper!: KeptConnections;
  let events!: Events;
  let secrets!: SecretStore;
  const observer: ServerModule = {
    manifest: { id: "discordfixture", version: "0.1.0", platform: PLATFORM_API, requires: [TASKS, KEPT_CONNECTIONS, EVENTS, SECRETS] },
    start(_context, services) { tasks = services.get(TASKS); keeper = services.get(KEPT_CONNECTIONS); events = services.get(EVENTS); secrets = services.get(SECRETS); return {}; },
  };
  const server = await accountsServer(t, { WORKSPACE_URL: page, ...variables }, [...installed, observer],
    { outsideTransport: transport, outsideSocket: gateway.socket, keptConnections: kept });
  return { ...server, tasks: () => tasks, keeper: () => keeper, events: () => events, secrets: () => secrets };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;

/** An administrator sets Discord up: an installation by its Application ID, the bot token entered once, the bot identified. */
async function setUp(ws: Workspace, admin: Headers) {
  const call = async (id: string, input: object) => {
    const result = await ws.capability(id, input, admin);
    noCredentials(result);
    return result;
  };
  const platforms = (await call(ops.platforms.id, {})).body as { platform: string; supports: object; credentials: object[]; installationFrom?: string; keptConnection?: boolean }[];
  const entry = platforms.find(listed => listed.platform === "discord");
  assert.deepEqual(entry, { platform: "discord", supports: discordConnector().supports, credentials: [{ id: "applicationId", secret: false }, { id: "botToken", secret: true }, { id: "guildIds", secret: false }],
    installationFrom: "applicationId", keptConnection: true });
  // Slack needs a public HTTPS address to deliver to; Discord needs none.
  assert.equal((await call(ops.create.id, { platform: "slack", installation: "T1", appName: "Workspace" })).status, 503);
  const created = await call(ops.create.id, { platform: "discord", appName: "Workspace" });
  assert.equal(created.status, 200);
  const id = created.body.installation.id as string;
  assert.equal(created.body.requestUrl, undefined);
  assert.equal(created.body.manifest.portal, "https://discord.com/developers/applications");
  assert.deepEqual(created.body.installation.connection, { state: "off" });
  // The Application ID, and the company's server: the only one the installation answers in.
  assert.equal((await call(ops.update.id, { id, credentials: { applicationId, guildIds: guildId } })).body.state, "pending");
  const active = await call(ops.update.id, { id, credentials: { botToken } });
  assert.equal(active.status, 200);
  assert.deepEqual([active.body.state, active.body.botUserId, active.body.installation, active.body.requestUrl], ["active", botUserId, applicationId, undefined]);
  return { id, call };
}

async function listed(ws: Workspace, admin: Headers, id: string) {
  const rows = (await ws.capability(ops.list.id, {}, admin)).body as { id: string; connection?: { state: string; reason?: string; since?: number }; verifiedAt?: number; state: string }[];
  return rows.find(row => row.id === id)!;
}

/** The first mention of an unlinked speaker: the bot writes to them alone, in two steps, and they confirm the link. */
async function link(ws: Workspace, admin: Headers, gateway: Awaited<ReturnType<typeof gatewayStandIn>>, sent: Sent[]) {
  const before = sent.length;
  gateway.message({ id: "1600000000000000001" });
  await until(() => sent.length >= before + 2, "the private message");
  const [opening, message] = sent.slice(before);
  assert.deepEqual([opening.method, opening.path, opening.body], ["POST", "/users/@me/channels", { recipient_id: speakerId }]);
  assert.equal(message.path, `/channels/${dmChannelId}/messages`);
  const address = String(message.body.content).match(/#\/platform-link\/([\w-]{43})/)?.[1];
  assert.ok(address, "the private message carries the workspace's link address");
  const preview = await ws.call("POST", routes.platformLinkRequest, { token: address }, admin);
  assert.equal(preview.status, 200);
  assert.deepEqual(preview.body.speaker, { platform: "discord", workspace: "discord", user: speakerId });
  const confirmed = await ws.call("POST", routes.platformLinkConfirm, { token: address, selected: [{ index: 0, duration: "P1D" }] },
    { ...admin, "if-match": String(preview.headers.etag) });
  assert.equal(confirmed.status, 204);
  return preview.body.speaker;
}

for (const engine of engines) {
  test(`${engine}: a named Discord source starts a personal Flow only for a visible company channel and the linked person's own mention`, async t => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const gateway = await gatewayStandIn({ heartbeatMs: 500 });
    t.after(() => gateway.close());
    const rest = restStandIn();
    const ws = await workspace(t, { WORKSPACE_MODULES: "organization,authorization,admin,files,drive,automation,chat,slack,discord,chatwebhooks,discordfixture", WORKSPACE_WORKER: "off",
      ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }, gateway, rest.transport);
    const owner = await ws.person("discord-admin", "owner"), visitor = await ws.person("reader", "member");
    const verify = async (id: string, input: object) => {
      const result = await ws.capability(id, input, owner);
      assert.equal(result.status, 200, id + " " + JSON.stringify(result.body)); return result.body;
    };
    const { id } = await setUp(ws, owner);
    const create = { platform: "discord", connection: "app", installation: id };
    const foreign = await ws.capability(chatTargetCapabilities.create.id, { ...create, link: `https://discord.com/channels/${otherGuildId}/${channelId}` }, owner);
    assert.equal(foreign.status, 400);
    const source = await verify(chatTargetCapabilities.create.id, { ...create, link: `https://discord.com/channels/${guildId}/${channelId}` });
    assert.equal(source.display.conversation, "#sales"); assert.equal(source.can.post, false);
    assert.deepEqual(await verify(ownMentionCapabilities.list.id, {}), []);
    assert.equal((await verify(chatTargetCapabilities.test.id, { id: source.id })).sent, false);
    const destination = await verify(chatTargetCapabilities.create.id, { platform: "teams", connection: "webhook", conversation: "Dispatch", address: webhookAddresses.teams });
    await ws.keeper().round();
    await until(async () => (await listed(ws, owner, id)).connection?.state === "connected", "Gateway connected");
    const speaker = await link(ws, owner, gateway, rest.sent);
    const read = async () => {
      const result = await ws.mcp("tools/call", { name: toolName(ownMentionCapabilities.list.id), arguments: {} }, owner);
      assert.ok(!result.body.result.isError); return JSON.parse(result.body.result.content[0].text);
    };
    assert.deepEqual((await read()).map((row: { id: string }) => row.id), [source.id]);
    assert.deepEqual((await ws.capability(ownMentionCapabilities.list.id, {}, visitor)).body, []);
    rest.view(false);
    assert.deepEqual(await read(), [], "an organization's Discord account link does not open a hidden guild channel");
    rest.view(true);
    const definition = { document: { dsl: "1.0.0", namespace: "default", name: "discord-source", version: "1.0.0", metadata: { ownMention: { target: source.id, contains: "quote" } } },
      schedule: { on: { one: { with: { type: ownMentionReceived } } } },
      do: [{ send: { call: "chat.flowmessage.send:1@default", with: { text: "Approved quote", recipients: [{ kind: "target", id: destination.id }] } } }] };
    const flow = await verify("automation.flow.create", { definition });
    await verify("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
    async function drain() {
      await ws.events().dispatch(); await ws.tasks().tick();
    }
    gateway.message({ id: "1600000000000000021", content: "quote", mentions: [] });
    rest.rateLimitNext();
    const asked = "1600000000000000022";
    gateway.message({ id: asked, content: "<@" + botUserId + "> quote" });
    gateway.message({ id: asked, content: "<@" + botUserId + "> quote" });
    await until(async () => { await drain(); return rest.flowPosts.length === 1; }, "one real queued message from the personal Discord mention");
    assert.match(rest.flowPosts[0], /Approved quote/);
    const [entry] = await ws.database.work.outbox.list({ workspace: "default", type: ownMentionReceived, limit: 10 });
    assert.deepEqual(await verify(ownMentionCapabilities.match.id, { target: source.id, event: entry.id }), { matched: true });
    const outcomes = async () => (await ws.tasks().list({ workspace: "default", limit: 200 })).filter(task => task.kind === "identity.platform.target.send");
    async function changeBeforePost(message: string, change: () => void) {
      let waiting = false, release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const store = ws.secrets(), read = store.read.bind(store);
      const held = t.mock.method(store, "read", async (key: string) => {
        const value = await read(key);
        if (value === webhookAddresses.teams) { waiting = true; await gate; }
        return value;
      });
      try {
        gateway.message({ id: message, content: "<@" + botUserId + "> quote" });
        await until(async () => { await drain(); return waiting; }, "the queued destination's credential");
        change();
      } finally { release(); held.mock.restore(); }
    }
    await changeBeforePost("1600000000000000023", rest.rateLimitNext);
    await until(async () => { await drain(); return rest.flowPosts.length === 2; }, "the deferred permission check and one delivery");
    assert.ok((await outcomes()).some(task => task.attempts === 2), "the native permission rate limit retried the same queued post");
    await changeBeforePost("1600000000000000024", () => rest.view(false));
    await until(async () => { await drain(); return (await outcomes()).some(task => (task.output as { why?: string })?.why === "not_allowed"); },
      "confirmed loss of native channel access stops the queued delivery");
    rest.view(true);
    rest.whileCheckingMember(async () => { await verify(ops.update.id, { id, credentials: { guildIds: otherGuildId } }); });
    assert.deepEqual(await verify(ownMentionCapabilities.match.id, { target: source.id, event: entry.id }), { matched: false });
    assert.deepEqual(await read(), [], "a formerly permitted server has no named source");
    await verify(ops.update.id, { id, credentials: { guildIds: guildId } });
    rest.whileCheckingMember(async () => { await verify("identity.platform.link.remove", { speaker }); });
    assert.deepEqual(await read(), [], "an unlink during Discord permission lookup suppresses the name");
    await drain();
    assert.equal(rest.flowPosts.length, 2);
    await ws.keeper().stop();
  });

  test(`${engine}: AGP-AT-09 and BAT-09 for Discord: a mention over the kept Gateway taken once and handed over as the linked speaker, a direct message, and a reply`, async t => {
    const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
    if (postgres) t.after(() => postgres.stop());
    const gateway = await gatewayStandIn({ heartbeatMs: 500 });
    t.after(() => gateway.close());
    const rest = restStandIn();
    const ws = await workspace(t, postgres ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await postgres.database() } : {}, gateway, rest.transport);
    const admin = await ws.person("discord-admin", "owner");
    const { id, call } = await setUp(ws, admin);
    const saved = (delivery: string) => ws.database.chatPlatforms.delivery(id, delivery);
    const handovers = () => ws.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.mention.type, limit: 100 });

    // No worker holds the connection until one runs a round: Admin says so.
    assert.deepEqual((await listed(ws, admin, id)).connection, { state: "reconnecting", reason: "unheld" });
    await ws.keeper().round();
    await until(async () => (await listed(ws, admin, id)).connection?.state === "connected", "connected");
    const row = await listed(ws, admin, id);
    assert.equal(typeof row.connection?.since, "number");
    // Discord says anyone may add this bot: Admin tells the administrator.
    assert.deepEqual((row.connection as { notes?: string[] }).notes, ["public_bot"]);
    assert.equal(typeof row.verifiedAt, "number", "the first connection is the first verified contact");
    assert.equal(gateway.counts.identified, 1);
    const changes = await ws.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.connection.type, limit: 100 });
    assert.deepEqual(changes.map(change => (change.data as { state: string }).state), ["connected"]);
    // Discord has no address of the workspace's to deliver to.
    assert.equal((await ws.call("POST", `/workspace-api/chat-platforms/discord/${applicationId}/events`, "{}", { "content-type": "application/json" })).status, 404);

    // A speaker who has not linked their account is written to alone, and nothing is handed over (AGP-060).
    const speaker = await link(ws, admin, gateway, rest.sent);
    assert.equal((await saved("1600000000000000001"))?.outcome, "not_linked");
    assert.deepEqual(await handovers(), []);

    // The linked speaker's mention, dispatched twice as a replay would: one mention, handed over once.
    const asked = "1600000000000000002";
    gateway.message({ id: asked });
    gateway.message({ id: asked });
    await until(async () => (await saved(asked))?.state === "handed", "the mention handed over");
    await wait(200);
    const kept = await saved(asked);
    assert.deepEqual(kept?.mention, { installation: applicationId, speaker, text: "@workspace summarize the plan", conversation: channelId,
      thread: asked, deliveryId: asked, sentAt: kept!.mention!.sentAt });
    const events = await handovers();
    assert.equal(events.length, 1);
    const handed = events[0].data as { account: string; deliveryId: string; installation: string };
    assert.deepEqual([handed.account, handed.deliveryId, handed.installation], ["discord-admin", asked, applicationId]);
    assert.ok(!JSON.stringify(events).includes("summarize the plan"));
    // A direct message needs no mention.
    gateway.message({ id: "1600000000000000003", guild: null, channel: dmChannelId, content: "what changed today?" });
    await until(async () => (await saved("1600000000000000003"))?.state === "handed", "the direct message handed over");
    assert.equal((await saved("1600000000000000003"))?.mention?.directMessage, true);
    // A message in a server that does not mention the bot never reaches the receiver.
    gateway.message({ id: "1600000000000000004", content: "hello all", mentions: [] });
    // A mention in a server that is not the company's is outside the installation, and so is a direct message from
    // someone of none of its servers who has not linked an account: kept as such, and nobody is invited.
    const invitations = rest.sent.length;
    gateway.message({ id: "1600000000000000005", guild: otherGuildId });
    gateway.message({ id: "1600000000000000006", guild: null, channel: dmChannelId, author: { id: "1600000000000000099", username: "stranger" }, content: "hi" });
    await until(async () => (await saved("1600000000000000006"))?.outcome === "outside_installation", "a stranger's direct message kept as outside");
    assert.equal((await saved("1600000000000000005"))?.outcome, "outside_installation");
    assert.equal(await saved("1600000000000000004"), undefined);
    assert.equal(rest.sent.length, invitations, "nobody outside is written to");

    // A state, its edit and the answer are replies to the message that asked, sent with the bot token as Bot.
    const connector = discordConnector(botUserId);
    const target = { conversation: channelId, thread: asked };
    const as: ExecutionContext = { workspace: "default", actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: "discord-fixture" };
    const send = async (request: ReturnType<typeof connector.answer>) => {
      const queued = await queuePlatformRequest(ws.tasks(), as, id, request);
      assert.ok("id" in queued);
      await ws.tasks().tick();
      await ws.tasks().idle();
      const done = await ws.tasks().get(queued.id);
      assert.equal(done?.state, "done");
      noCredentials(await ws.database.work.tasks.get(queued.id));
      return done.output as { message: string };
    };
    const before = rest.sent.length;
    const first = await send(connector.state(target, { state: "queued", text: "Your Workspace Agent is queued." }));
    assert.deepEqual(await send(connector.state(target, { state: "running", text: "Your Workspace Agent is working." }, first.message)), first);
    await send(connector.answer({ ...target, text: "The plan has three steps.", links: [{ text: "Plan", url: "https://workspace.example.test/d/plan" }] }));
    const [state, update, answer] = rest.sent.slice(before);
    assert.deepEqual([state.method, state.path, state.body.message_reference], ["POST", `/channels/${channelId}/messages`, { message_id: asked, fail_if_not_exists: false }]);
    assert.deepEqual([update.method, update.path, update.body.content], ["PATCH", `/channels/${channelId}/messages/${first.message}`, "Your Workspace Agent is working."]);
    assert.equal(answer.body.content, "The plan has three steps.\nPlan: <https://workspace.example.test/d/plan>");

    // Over MCP an administrator's app reads the same connection, and no credential.
    assert.equal((await call("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 })).status, 200);
    const tool = await ws.mcp("tools/call", { name: toolName(ops.list.id), arguments: {} }, admin);
    noCredentials(tool);
    const [overMcp] = JSON.parse(tool.body.result.content[0].text);
    assert.deepEqual([overMcp.id, overMcp.platform, overMcp.connection.state], [id, "discord", "connected"]);

    // Turned off, the installation is no longer wanted: the next round closes its connection and ends its session.
    assert.equal((await call(ops.update.id, { id, state: "off" })).body.state, "off");
    await ws.keeper().round();
    await until(() => gateway.connected() === 0, "the connection closed");
    await until(() => gateway.closes.includes(1000), "closed with 1000");
    const off = await listed(ws, admin, id);
    assert.equal(off.connection?.state, "off");
    assert.equal(JSON.parse((await ws.database.chatPlatforms.connection(id))?.resume ?? "null"), null, "nothing left to resume");
    // On again, it starts a new session.
    assert.equal((await call(ops.update.id, { id, state: "on" })).body.state, "active");
    await ws.keeper().round();
    await until(async () => (await listed(ws, admin, id)).connection?.state === "connected", "connected again");
    assert.equal(gateway.counts.resumed, 0);
    assert.equal(gateway.counts.identified, 2);

    // A token Discord refuses turns the installation off as revoked, and its connection with it.
    const refused = await call(ops.update.id, { id, credentials: { botToken: "test-wrong-value" } });
    assert.deepEqual([refused.body.state, refused.body.reason], ["off", "revoked"]);
    await ws.keeper().round();
    await until(() => gateway.connected() === 0, "the connection closed");
    for (const record of [await ws.database.work.outbox.list({ workspace: "default", limit: 200 }), await ws.database.work.audit.list({ workspace: "default", limit: 200 })]) noCredentials(record);
  });
}

test("postgres: BAT-11: the machine holding Discord's connection stops, another takes it over and resumes, and nothing is lost or taken twice", async t => {
  const postgres = await startTestPostgres();
  t.after(() => postgres.stop());
  const database = await postgres.database();
  // Heartbeats every two seconds: two servers on one machine are slow enough to miss a shorter one's acknowledgement.
  const gateway = await gatewayStandIn({ heartbeatMs: 2_000 });
  t.after(() => gateway.close());
  const rest = restStandIn();
  // Two machines of one deployment: one database, one secret key, each its own worker keeping connections.
  const shared = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: database, WORKSPACE_SECRET_KEY: randomBytes(32).toString("base64"), WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50" };
  // The machine that stops gives its lease back, and the other takes it at its next round, so the lease's length does
  // not delay the takeover. It only has to outlast the longest stall of a loaded machine: two servers share this
  // process, and a holder that cannot renew in time closes its connection, rightly, and lets the other take it early.
  const kept = { leaseMs: 60_000, intervalMs: 100 };
  const first = await workspace(t, shared, gateway, rest.transport, kept);
  const admin = await first.person("discord-admin", "owner");
  const { id } = await setUp(first, admin);
  await until(async () => (await listed(first, admin, id)).connection?.state === "connected", "the first machine connected");
  await link(first, admin, gateway, rest.sent);
  const second = await workspace(t, shared, gateway, rest.transport, kept);
  const secondAdmin = await second.person("discord-admin", "owner");
  // Rounds of the second machine's, each one whole, rather than a time in which a loaded machine may run none.
  await second.keeper().round();
  await second.keeper().round();
  assert.deepEqual(first.keeper().held("identity.chat").length, 1);
  assert.deepEqual(second.keeper().held("identity.chat"), [], "one machine holds the connection");

  const saved = (delivery: string) => second.database.chatPlatforms.delivery(id, delivery);
  gateway.message({ id: "1600000000000000011" });
  await until(async () => (await saved("1600000000000000011"))?.state === "handed", "a mention handed over by the first machine");

  // The first machine stops. What is dispatched while nobody holds the session waits for it.
  await first.server.close();
  gateway.message({ id: "1600000000000000012" });
  gateway.message({ id: "1600000000000000013", guild: null, channel: dmChannelId, content: "and the budget?" });
  await until(() => second.keeper().held("identity.chat").length === 1, "the second machine took the connection over");
  await until(async () => (await listed(second, secondAdmin, id)).connection?.state === "connected", "the second machine connected");
  // It resumed the session the first left, from the last message taken: Discord replays what came after.
  await until(() => gateway.counts.resumed >= 1, "resumed, as many times as the connection dropped meanwhile");
  assert.equal(gateway.counts.identified, 1, "never a new session");
  await until(async () => (await saved("1600000000000000013"))?.state === "handed", "what came meanwhile handed over");
  assert.equal((await saved("1600000000000000012"))?.state, "handed");
  const handovers = await second.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.mention.type, limit: 100 });
  assert.deepEqual(handovers.map(event => (event.data as { deliveryId: string }).deliveryId).sort(),
    ["1600000000000000011", "1600000000000000012", "1600000000000000013"], "each mention handed over once");
  await second.server.close();
});
