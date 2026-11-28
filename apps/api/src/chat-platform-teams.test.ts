import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { teamsConnector } from "@open-workspace/connector-teams";
import { appId, appSecret, bearer, botFrameworkMetadata, botUserId, keysUrl, mention, otherKey, published, signed, speaker, tenantId } from "@open-workspace/connector-teams/testing";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type { PlatformDelivery } from "@open-workspace/core/chat-platform";
import { chatPlatformCapabilities as ops, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { queuePlatformRequest } from "@open-workspace/identity-server";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { createLogger } from "./logs.ts";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

const page = "https://workspace.example.test";
const service = "https://smba.trafficmanager.net/amer/";
const engines = ["sqlite", "postgres"] as const;
/** People of the tenant: who is a member of the conversations, and who has the app installed for themselves. */
const colleague = "00000000-0000-4000-8000-0000000000c4";
const stranger = "00000000-0000-4000-8000-0000000000c5";
const withoutApp = "00000000-0000-4000-8000-0000000000c6";
const members = [speaker, colleague, withoutApp];
/** An activity is taken once by its conversation and its id. */
const key = (id: string, conversation = mention.conversation.id) => conversation + "\n" + id;

/** What must stay inside the installation: the client secret and the bearer the tenant issues for it. */
function noCredentials(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.ok([appSecret, bearer].every(secret => !text.includes(secret)), "a credential left the installation");
}

interface Sent { method: string; url: string; body: Record<string, any> }
const cardText = (body: Record<string, any>) => body.attachments[0].content.body[0].inlines[0].text as string;

/**
 * Stand-ins for Microsoft: the Bot Framework's OpenID metadata and keys around a key made for the test, the app's
 * tenant issuing a bearer for its id and secret, and the Bot Connector service taking that bearer for everything else.
 */
async function fixture(t: TestContext, engine: typeof engines[number]) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  const lines: string[] = [];
  const requests: Sent[] = [];
  const reads = { metadata: 0, keys: 0 };
  const lookups: string[] = [];
  // How many token requests the tenant answers with a 503 before it answers again.
  const outage = { left: 0 };
  let exchanges = 0;
  let tasks!: Tasks;
  const observer: ServerModule = {
    manifest: { id: "teamsfixture", version: "0.1.0", platform: PLATFORM_API, requires: [TASKS] },
    start(_context, services) { tasks = services.get(TASKS); return {}; },
  };
  const [metadataAnswer, keysAnswer] = published();
  const outsideTransport: GuardedOutsideTransport = async request => {
    if (request.url === botFrameworkMetadata) { reads.metadata++; assert.equal(request.method, "GET"); return metadataAnswer; }
    if (request.url === keysUrl) { reads.keys++; assert.equal(request.method, "GET"); return keysAnswer; }
    if (request.url === `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`) {
      exchanges++;
      assert.equal(request.method, "POST");
      if (outage.left > 0) { outage.left--; return { status: 503, body: JSON.stringify({ error: "temporarily_unavailable" }) }; }
      assert.equal(request.headers.authorization, undefined);
      const form = new URLSearchParams(request.body);
      assert.equal(form.get("scope"), "https://api.botframework.com/.default");
      if (form.get("client_id") !== appId || form.get("client_secret") !== appSecret) {
        return { status: 401, body: JSON.stringify({ error: "invalid_client", error_codes: [7000215] }) };
      }
      return { status: 200, body: JSON.stringify({ token_type: "Bearer", expires_in: 3599, ext_expires_in: 3599, access_token: bearer }) };
    }
    assert.ok(request.url.startsWith(service + "v3/conversations"), "the Teams platform talks to the activity's own service address");
    assert.ok(request.headers.authorization === `Bearer ${bearer}`, "every request to the Bot Connector presents the issued bearer and never the secret");
    const member = request.url.match(/\/members\/([^/]+)$/)?.[1];
    if (member !== undefined) {
      // Get Single Member, which Teams answers 404 for someone who is not in the conversation.
      assert.equal(request.method, "GET");
      lookups.push(decodeURIComponent(member));
      return members.includes(decodeURIComponent(member)) ? { status: 200, body: JSON.stringify({ id: "29:x", aadObjectId: decodeURIComponent(member) }) }
        : { status: 404, body: JSON.stringify({ error: { code: "MemberNotFoundInConversation", message: "Not found." } }) };
    }
    const body = JSON.parse(request.body);
    requests.push({ method: request.method, url: request.url, body });
    if (request.url === service + "v3/conversations") {
      // A personal chat is made only for someone who has the app installed.
      if (body.members[0].id === withoutApp) return { status: 403, body: JSON.stringify({ error: { code: "ForbiddenOperationException", message: "The app is not installed." } }) };
      assert.equal(body.activity, undefined, "the message is the second step");
      return { status: 201, body: JSON.stringify({ id: "a:personal-chat" }) };
    }
    if (request.method === "PUT") return { status: 200, body: JSON.stringify({ id: decodeURIComponent(request.url.split("/").at(-1)!) }) };
    return { status: 201, body: JSON.stringify({ id: "reply-1" }) };
  };
  try {
    const server = await accountsServer(t, { WORKSPACE_URL: page, ...(postgres ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await postgres.database() } : {}) },
      [...installed, observer], { log: createLogger({ level: "debug", format: "json", write: line => { lines.push(line); } }), outsideTransport });
    return { ...server, lines, requests, reads, lookups, outage, exchanges: () => exchanges, tasks: () => tasks };
  } finally {
    if (postgres) t.after(() => postgres.stop());
  }
}

function checkOutput(t: TestContext) {
  const chunks: Buffer[] = [];
  const writers = [process.stdout, process.stderr].map(stream => t.mock.method(stream, "write", (chunk: string | Uint8Array) => {
    chunks.push(Buffer.from(chunk)); return true;
  }));
  t.after(() => {
    for (const writer of writers) writer.mock.restore();
    noCredentials(Buffer.concat(chunks).toString());
  });
}

for (const engine of engines) {
  test(`${engine}: AGP-AT-09 for Microsoft Teams: an installation by its declared credentials, activities checked by the Bot Framework's token, two linked speakers and a reply`, async t => {
    const ws = await fixture(t, engine);
    checkOutput(t);
    const admin = await ws.person("teams-admin", "owner");
    const call = async (id: string, input: object, who: Headers = admin) => {
      const result = await ws.capability(id, input, who);
      noCredentials(result);
      return result;
    };

    // What the administrator chooses from, and what the workspace writes for Azure and Teams (AGP-091).
    const platforms = (await call(ops.platforms.id, {})).body as { platform: string; supports: object; credentials: object[]; installationFrom?: string }[];
    const declared = [{ id: "appId", secret: false }, { id: "appSecret", secret: true }, { id: "tenantId", secret: false }];
    const entry = platforms.find(listed => listed.platform === "teams");
    assert.deepEqual(entry?.supports, { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true });
    assert.deepEqual(entry.credentials, declared);
    assert.equal(entry.installationFrom, "appId");
    // The bot's id follows from the App ID, so none is entered by hand.
    assert.equal((await call(ops.create.id, { platform: "teams", appName: "Workspace", botUserId })).status, 400);
    assert.equal((await call(ops.create.id, { platform: "teams", installation: appId, appName: "Workspace" })).status, 400);
    const created = await call(ops.create.id, { platform: "teams", appName: "Workspace bot" });
    assert.equal(created.status, 200);
    const id = created.body.installation.id as string;
    assert.equal(created.body.requestUrl, undefined);
    assert.equal(created.body.manifest.azureBot.appType, "SingleTenant");
    assert.equal(created.body.manifest.azureBot.messagingEndpoint, undefined);
    assert.equal(created.body.manifest.teamsApp, undefined);
    const named = await call(ops.update.id, { id, credentials: { appId } });
    assert.equal(named.body.installation, appId);
    const requestUrl = named.body.requestUrl as string, path = new URL(requestUrl).pathname;
    assert.equal(requestUrl, `${page}/workspace-api/chat-platforms/teams/${appId}/events`);
    assert.equal(named.body.manifest.azureBot.messagingEndpoint, requestUrl);
    assert.equal(named.body.manifest.teamsApp["manifest.json"].bots[0].botId, appId);
    assert.deepEqual(named.body.manifest, teamsConnector().manifest({ appName: "Workspace bot", installation: appId, revision: named.body.updatedAt, requestUrl }));

    const post = async (delivery: PlatformDelivery) => {
      const response = await ws.call("POST", path, delivery.rawBody, { "content-type": "application/json", ...delivery.headers as Headers });
      noCredentials(response);
      return response;
    };
    // Each activity is sent now: the activity's own time must lie within its token's life.
    const activity = (change: object = {}) => ({ ...mention, timestamp: new Date().toISOString(), ...change });
    const listed = async () => (await call(ops.list.id, {})).body.find((row: { id: string }) => row.id === id);
    const saved = (delivery: string) => ws.database.chatPlatforms.delivery(id, delivery);
    const handovers = () => ws.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.mention.type, limit: 100 });

    // Without the tenant nothing verifies, whatever the token.
    assert.equal((await post(signed(activity(), Date.now()))).status, 401);
    assert.equal((await call(ops.update.id, { id, credentials: { tenantId } })).body.state, "pending");
    assert.equal(ws.exchanges(), 0);
    // The tenant cannot answer for a moment: the secret is kept, and identification is queued to be tried again.
    ws.outage.left = 1;
    const waiting = await call(ops.update.id, { id, credentials: { appSecret } });
    assert.equal(waiting.status, 200);
    assert.deepEqual([waiting.body.state, waiting.body.botUserId], ["pending", undefined]);
    assert.ok((await ws.database.work.tasks.list({ workspace: "default", limit: 100 })).some(task => task.kind === "identity.platform.identify" && task.state === "queued"));
    // The App ID, the client secret and the tenant are exchanged for a bearer once all are there, and the bot is named from the App ID.
    const active = await call(ops.update.id, { id, credentials: { appSecret } });
    assert.equal(active.status, 200);
    assert.equal(active.body.botUserId, botUserId);
    assert.equal(active.body.state, "active");
    assert.equal(ws.exchanges(), 2);
    assert.deepEqual(active.body.credentials, [{ id: "appId", secret: false, set: true, value: appId }, { id: "appSecret", secret: true, set: true },
      { id: "tenantId", secret: false, set: true, value: tenantId }]);

    // A delivery without the Bot Framework's valid token, or for another app, address or tenant, makes nothing.
    const at = () => Date.now();
    const unsigned = { headers: {}, rawBody: JSON.stringify(activity()) };
    const expired = signed(activity(), at() - 2 * 3600_000);
    const otherSigner = signed(activity(), at(), {}, otherKey.privateKey);
    const otherApp = signed(activity(), at(), { aud: "00000000-0000-4000-8000-0000000000ff" });
    const otherService = { ...signed(activity(), at()), rawBody: JSON.stringify(activity({ serviceUrl: "https://smba.trafficmanager.net/emea/" })) };
    const outsideTenant = signed(activity({ channelData: { ...mention.channelData, tenant: { id: "00000000-0000-4000-8000-0000000000ee" } } }), at());
    const elsewhere = signed(activity({ serviceUrl: "https://attacker.example.test/" }), at(), { serviceUrl: "https://attacker.example.test/" });
    for (const refused of [unsigned, expired, otherSigner, otherApp, otherService, outsideTenant, elsewhere]) assert.equal((await post(refused)).status, 401);
    assert.equal(await saved(key(mention.id)), undefined);
    assert.deepEqual(await ws.database.chatPlatforms.workspacesWithDeliveries(), []);
    assert.equal((await listed()).verifiedAt, undefined);
    // The keys were read once, and a refused delivery read them again only because what was kept is not older than five minutes.
    assert.deepEqual(ws.reads, { metadata: 1, keys: 1 });
    assert.equal(ws.requests.length, 0);

    // Someone the platform says is not in the conversation makes nothing, and is told nothing.
    const notMember = activity({ id: "1800000000400", from: { id: "29:stranger", aadObjectId: stranger } });
    assert.equal((await post(signed(notMember, at()))).status, 200);
    assert.equal((await saved(key("1800000000400")))?.outcome, "not_a_member");
    assert.deepEqual(ws.lookups, [stranger]);
    assert.equal(ws.requests.length, 0);

    // A speaker who has not linked their account is told alone how to, in their personal chat with the bot, and nothing is handed over (AGP-060).
    assert.equal((await post(signed(activity(), at()))).status, 200);
    assert.equal(typeof (await listed()).verifiedAt, "number");
    assert.equal((await saved(key(mention.id)))?.outcome, "not_linked");
    assert.deepEqual(await handovers(), []);
    // Microsoft's two steps: Create Conversation with the speaker alone, then the message to the chat it made.
    assert.equal(ws.requests.length, 2);
    const [opened, invitation] = ws.requests;
    assert.deepEqual([opened.method, opened.url], ["POST", service + "v3/conversations"]);
    assert.deepEqual(opened.body.members, [{ id: speaker }]);
    assert.deepEqual(opened.body.channelData, { tenant: { id: tenantId } });
    assert.deepEqual([invitation.method, invitation.url], ["POST", service + "v3/conversations/a%3Apersonal-chat/activities"]);
    const link = async (body: Record<string, any>, who: Headers) => {
      const address = cardText(body).match(/#\/platform-link\/([\w-]{43})$/)?.[1];
      assert.ok(address, "the private message carries the workspace's link address");
      const preview = await ws.call("POST", routes.platformLinkRequest, { token: address }, who);
      assert.equal(preview.status, 200);
      const confirmed = await ws.call("POST", routes.platformLinkConfirm, { token: address, selected: [{ index: 0, duration: "P1D" }] },
        { ...who, "if-match": String(preview.headers.etag) });
      assert.equal(confirmed.status, 204);
      return preview.body.speaker;
    };
    const first = await link(invitation.body, admin);
    assert.deepEqual(first, { platform: "teams", workspace: tenantId, user: speaker });

    // The linked speaker's next message arrives twice at once and again as a resend: one mention, handed to their own account.
    const second = "1800000000456";
    const next = activity({ id: second, text: "<at>Workspace</at> summarize the plan" });
    const results = await Promise.all([post(signed(next, at())), post(signed(next, at()))]);
    assert.deepEqual(results.map(result => result.status), [200, 200]);
    assert.equal((await post(signed(next, at()))).status, 200);
    const kept = await saved(key(second));
    assert.equal(kept?.state, "handed");
    const conversation = service + "v3/conversations/" + encodeURIComponent(mention.conversation.id);
    assert.deepEqual({ ...kept.mention, sentAt: undefined }, { installation: appId, speaker: first, text: "@Workspace summarize the plan",
      conversation, thread: second, deliveryId: key(second), sentAt: undefined });

    // A second person links their own Teams account; each one's mention is handed to them alone (AGP-AT-03).
    const member = await ws.person("teams-member", "member");
    const theirs = (change: object) => activity({ from: { id: "29:test-colleague", name: "Colleague", aadObjectId: colleague }, ...change });
    assert.equal((await post(signed(theirs({ id: "1800000000500" }), at()))).status, 200);
    assert.equal((await saved(key("1800000000500")))?.outcome, "not_linked");
    assert.deepEqual((await link(ws.requests.at(-1)!.body, member)), { platform: "teams", workspace: tenantId, user: colleague });
    // In their personal chat with the bot no mention is needed.
    const personal = theirs({ id: "1800000000501", text: "what changed this week", entities: [],
      conversation: { conversationType: "personal", tenantId, id: "a:personal-chat" } });
    assert.equal((await post(signed(personal, at()))).status, 200);
    assert.equal((await saved(key("1800000000501", "a:personal-chat")))?.state, "handed");
    const events = await handovers();
    assert.deepEqual(events.map(event => [(event.data as { account: string }).account, (event.data as { deliveryId: string }).deliveryId]).sort(),
      [["teams-admin", key(second)], ["teams-member", key("1800000000501", "a:personal-chat")]]);
    assert.ok(!JSON.stringify(events).includes("summarize the plan"));
    // Something that is no message for the bot is taken once too, with its reason.
    assert.equal((await post(signed(activity({ id: "1800000000600", type: "conversationUpdate" }), at()))).status, 200);
    assert.equal((await saved(key("1800000000600")))?.outcome, "not_a_mention");

    // Someone without the app installed for themselves cannot be written to alone: the thread gets a neutral notice, without the link.
    const uninstalled = activity({ id: "1800000000650", from: { id: "29:without-app", aadObjectId: withoutApp } });
    const beforeNotice = ws.requests.length;
    assert.equal((await post(signed(uninstalled, at()))).status, 200);
    assert.equal((await saved(key("1800000000650")))?.outcome, "not_linked");
    const [refusedChat, notice] = ws.requests.slice(beforeNotice);
    assert.deepEqual(refusedChat.body.members, [{ id: withoutApp }]);
    assert.deepEqual([notice.method, notice.url, notice.body.replyToId], ["POST", `${service}v3/conversations/${encodeURIComponent(mention.conversation.id)}/activities/1800000000650`, "1800000000650"]);
    assert.equal(cardText(notice.body), "The bot could not write to you privately to link your account. Let the bot send you private messages (on Teams, add its app for yourself), then mention it again.");
    assert.ok(!JSON.stringify(notice.body).includes("platform-link"));
    const invitations = ws.requests.length;

    // A first state and the answer reply to the message that asked, and the next state updates the first in place.
    const connector = teamsConnector(botUserId);
    const target = { conversation: kept.mention!.conversation, thread: kept.mention!.thread };
    const as: ExecutionContext = { workspace: "default", actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: "teams-fixture" };
    const send = async (request: ReturnType<typeof connector.answer>) => {
      const queued = await queuePlatformRequest(ws.tasks(), as, id, request);
      assert.ok("id" in queued);
      await ws.tasks().tick();
      await ws.tasks().idle();
      const done = await ws.tasks().get(queued.id);
      assert.equal(done?.state, "done");
      noCredentials(await ws.database.work.tasks.get(queued.id));
      return done.output;
    };
    assert.deepEqual(await send(connector.state(target, { state: "queued", text: "Your Workspace Agent is queued." })), { message: "reply-1" });
    assert.deepEqual(await send(connector.state(target, { state: "running", text: "Your Workspace Agent is working." }, "reply-1")), { message: "reply-1" });
    assert.deepEqual(await send(connector.answer({ ...target, text: "The plan has three steps.", links: [{ text: "Plan", url: page + "/d/plan" }] })), { message: "reply-1" });
    const [queued, update, answer] = ws.requests.slice(invitations);
    const activities = conversation + "/activities";
    assert.deepEqual([queued.method, queued.url, queued.body.replyToId], ["POST", `${activities}/${second}`, second]);
    assert.equal(cardText(queued.body), "Your Workspace Agent is queued.");
    assert.deepEqual([update.method, update.url], ["PUT", `${activities}/reply-1`]);
    assert.equal(cardText(update.body), "Your Workspace Agent is working.");
    assert.equal(answer.url, `${activities}/${second}`);
    assert.equal(cardText(answer.body), "The plan has three steps.");
    assert.deepEqual(answer.body.attachments[0].content.body[1].inlines[0].selectAction, { type: "Action.OpenUrl", url: page + "/d/plan" });
    // One bearer served the identification, the private messages and the three sends.
    assert.equal(ws.exchanges(), 2);

    // Over MCP an administrator's app sees the same installation and none of its secrets.
    assert.equal((await call("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 })).status, 200);
    const tool = await ws.mcp("tools/call", { name: toolName(ops.list.id), arguments: {} }, admin);
    noCredentials(tool);
    const [overMcp] = JSON.parse(tool.body.result.content[0].text);
    assert.deepEqual([overMcp.id, overMcp.platform, overMcp.state, overMcp.botUserId], [id, "teams", "active", botUserId]);
    assert.deepEqual(overMcp.manifest, (await listed()).manifest);
    assert.equal(overMcp.requestUrl, requestUrl);

    // A replaced client secret that the tenant refuses turns the installation off; the address then answers as an unknown one.
    const refused = await call(ops.update.id, { id, credentials: { appSecret: "test-wrong-value" } });
    assert.equal(refused.body.state, "off");
    assert.equal(refused.body.reason, "revoked");
    assert.deepEqual(refused.body.credentials.map((field: { id: string; set: boolean }) => [field.id, field.set]), [["appId", true], ["appSecret", false], ["tenantId", true]]);
    assert.equal((await call(ops.update.id, { id, state: "on" })).status, 400);
    assert.equal((await post(signed(activity({ id: "1800000000700" }), at()))).status, 404);

    for (const record of [await ws.database.work.outbox.list({ workspace: "default", limit: 100 }), await ws.database.work.audit.list({ workspace: "default", limit: 100 }), ws.lines]) {
      noCredentials(record);
    }
    assert.deepEqual(ws.reads, { metadata: 1, keys: 1 });
  });
}
