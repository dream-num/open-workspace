import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { feishuConnector } from "@open-workspace/connector-feishu";
import { appId, appSecret, botUserId, challenge, encrypted, encryptKey, mention, signature, signed, tenant, tenantToken, verificationToken } from "@open-workspace/connector-feishu/testing";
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
const api = "https://open.feishu.cn/open-apis";
const otherKey = "test other key";
const engines = ["sqlite", "postgres"] as const;

/** Everything that must stay inside the installation: the four values Feishu issues and the bearer it gives for two of them. */
function noCredentials(value: unknown) {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  assert.ok([verificationToken, encryptKey, appSecret, tenantToken].every(secret => !text.includes(secret)), "a credential left the installation");
}

interface Sent { method: string; path: string; body: Record<string, unknown> }
const cardText = (sent: Sent) => JSON.parse(String(sent.body.content)).elements[0].text.content as string;

/** A stand-in for Feishu's API: it issues a tenant access token for the app's id and secret and takes it as the bearer of everything else. */
async function fixture(t: TestContext, engine: typeof engines[number]) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  const lines: string[] = [];
  const requests: Sent[] = [];
  let exchanges = 0;
  let tasks!: Tasks;
  const observer: ServerModule = {
    manifest: { id: "feishufixture", version: "0.1.0", platform: PLATFORM_API, requires: [TASKS] },
    start(_context, services) { tasks = services.get(TASKS); return {}; },
  };
  const outsideTransport: GuardedOutsideTransport = async request => {
    assert.ok(request.url.startsWith(api + "/"), "the feishu platform talks to open.feishu.cn");
    const url = new URL(request.url), path = url.pathname.slice("/open-apis".length) + url.search;
    if (path === "/auth/v3/tenant_access_token/internal") {
      exchanges++;
      assert.equal(request.method, "POST");
      assert.equal(request.headers.authorization, undefined);
      const { app_id, app_secret } = JSON.parse(request.body);
      if (app_id !== appId || app_secret !== appSecret) return { status: 200, body: '{"code":10015,"msg":"app secret invalid"}' };
      return { status: 200, body: JSON.stringify({ code: 0, msg: "ok", tenant_access_token: tenantToken, expire: 7200 }) };
    }
    assert.ok(request.headers.authorization === `Bearer ${tenantToken}`, "every other request presents the issued bearer and never the app secret");
    if (path === "/bot/v3/info") {
      assert.equal(request.method, "GET");
      return { status: 200, body: JSON.stringify({ code: 0, msg: "ok", bot: { activate_status: 2, app_name: "Workspace", open_id: botUserId } }) };
    }
    requests.push({ method: request.method, path, body: JSON.parse(request.body) });
    if (request.method === "PATCH") return { status: 200, body: '{"code":0,"data":{},"msg":"ok"}' };
    return { status: 200, body: JSON.stringify({ code: 0, msg: "success", data: { message_id: path.endsWith("/reply") ? "om_test_reply" : "om_test_private" } }) };
  };
  try {
    const server = await accountsServer(t, { WORKSPACE_URL: page, ...(postgres ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await postgres.database() } : {}) },
      [...installed, observer], { log: createLogger({ level: "debug", format: "json", write: line => { lines.push(line); } }), outsideTransport });
    return { ...server, lines, requests, exchanges: () => exchanges, tasks: () => tasks };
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
  test(`${engine}: AGP-AT-09 for Feishu: an installation by its declared credentials, a signed and encrypted mention taken once and handed over, and a reply`, async t => {
    const ws = await fixture(t, engine);
    checkOutput(t);
    const admin = await ws.person("feishu-admin", "owner");
    const call = async (id: string, input: object, who: Headers = admin) => {
      const result = await ws.capability(id, input, who);
      noCredentials(result);
      return result;
    };

    // The workspace writes what the administrator gives to Feishu, for either service (AGP-091).
    const platforms = (await call(ops.platforms.id, {})).body as { platform: string; supports: object; credentials: object[]; installationFrom?: string }[];
    const declared = [{ id: "appId", secret: false }, { id: "appSecret", secret: true }, { id: "verificationToken", secret: true }, { id: "encryptKey", secret: true }];
    for (const platform of ["feishu", "lark"]) {
      const entry = platforms.find(listed => listed.platform === platform);
      assert.deepEqual(entry?.supports, { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true });
      assert.deepEqual(entry.credentials, declared);
      assert.equal(entry.installationFrom, "appId");
    }
    const lark = await call(ops.create.id, { platform: "lark", appName: "Workspace" });
    assert.equal(lark.body.manifest.console, "https://open.larksuite.com/app");
    assert.equal((await call(ops.remove.id, { id: lark.body.installation.id })).status, 200);
    // The installation is the app, by the App ID the developer console shows, and that is entered once: as a credential.
    assert.equal((await call(ops.create.id, { platform: "feishu", installation: appId, appName: "Workspace bot" })).status, 400);
    assert.equal((await call(ops.create.id, { platform: "slack", appName: "Workspace bot" })).status, 400);
    const created = await call(ops.create.id, { platform: "feishu", appName: "Workspace bot" });
    assert.equal(created.status, 200);
    const { installation, manifest } = created.body;
    const id = installation.id as string;
    // Until the App ID is entered there is no address to copy, and the configuration is written without it.
    assert.equal(created.body.requestUrl, undefined);
    assert.equal(installation.installation, undefined);
    assert.equal(installation.requestUrl, undefined);
    assert.equal(manifest.events.request_url, undefined);
    assert.deepEqual(manifest.events.subscribe, [{ event: "im.message.receive_v1", as: "tenant" }]);
    assert.ok(manifest.scopes.tenant.length > 0);
    assert.deepEqual(installation.credentials, declared.map(field => ({ ...field, set: false })));
    assert.equal(installation.state, "pending");
    // The placeholder the server keeps it under is no address.
    const placeholder = await ws.call("POST", `/workspace-api/chat-platforms/feishu/${encodeURIComponent("pending:" + id)}/events`,
      challenge("test-challenge").rawBody, { "content-type": "application/json" });
    assert.equal(placeholder.status, 404);
    assert.equal((await call(ops.update.id, { id, credentials: { appId: ".." } })).status, 400);
    const named = await call(ops.update.id, { id, credentials: { appId } });
    assert.equal(named.body.installation, appId);
    assert.equal(named.body.state, "pending");
    const requestUrl = named.body.requestUrl as string, path = new URL(requestUrl).pathname;
    assert.equal(requestUrl, `${page}/workspace-api/chat-platforms/feishu/${appId}/events`);
    assert.equal(named.body.manifest.events.request_url, requestUrl);
    assert.deepEqual(named.body.manifest, feishuConnector().manifest({ appName: "Workspace bot", requestUrl }));
    // A value another installation already has is refused, in this organization and in another.
    const twin = await call(ops.create.id, { platform: "feishu", appName: "Second bot" });
    assert.equal((await call(ops.update.id, { id: twin.body.installation.id, credentials: { appId } })).status, 409);
    assert.equal((await call(ops.list.id, {})).body.find((row: { id: string }) => row.id === twin.body.installation.id).installation, undefined);
    assert.equal((await call(ops.remove.id, { id: twin.body.installation.id })).status, 200);
    await ws.organization("second", "Second");
    const stranger = await ws.person("feishu-other-admin", "owner", "second");
    const elsewhere = await call(ops.create.id, { platform: "feishu", appName: "Elsewhere" }, stranger);
    assert.equal((await call(ops.update.id, { id: elsewhere.body.installation.id, credentials: { appId } }, stranger)).status, 409);

    const post = async (delivery: PlatformDelivery) => {
      const response = await ws.call("POST", path, delivery.rawBody, { "content-type": "application/json", ...delivery.headers as Headers });
      noCredentials(response);
      return response;
    };
    const at = () => String(Math.floor(Date.now() / 1000));
    const event = (message: object = {}, header: object = {}) => JSON.stringify({ ...mention, header: { ...mention.header, ...header },
      event: { ...mention.event, message: { ...mention.event.message, ...message } } });
    const listed = async () => (await call(ops.list.id, {})).body.find((row: { id: string }) => row.id === id);
    const saved = (delivery: string) => ws.database.chatPlatforms.delivery(id, delivery);
    const handovers = () => ws.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.mention.type, limit: 100 });

    // Feishu checks the address when it is saved, before the app's secret is entered. Only the right key and token answer it.
    assert.equal((await post(challenge("test-challenge"))).status, 401);
    assert.equal((await call(ops.update.id, { id, credentials: { signingSecret: encryptKey } })).status, 400);
    assert.equal((await call(ops.update.id, { id, credentials: { encryptKey } })).body.state, "pending");
    assert.equal((await post(challenge("test-challenge"))).status, 401);
    assert.equal((await call(ops.update.id, { id, credentials: { verificationToken } })).body.state, "pending");
    assert.equal((await post(challenge("test-challenge", otherKey))).status, 401);
    assert.equal((await post(challenge("test-challenge", encryptKey, "another-token"))).status, 401);
    assert.equal((await post({ headers: {}, rawBody: JSON.stringify({ challenge: "test-challenge", token: verificationToken, type: "url_verification" }) })).status, 401);
    assert.equal((await listed()).verifiedAt, undefined);
    const answered = await post(challenge("test-challenge"));
    assert.equal(answered.status, 200);
    assert.deepEqual(answered.body, { challenge: "test-challenge" });
    assert.equal(typeof (await listed()).verifiedAt, "number");

    // The app's id and secret are exchanged for a bearer once both are there, and the bearer tells the workspace which bot it is.
    const half = await listed();
    assert.equal(half.state, "pending");
    assert.equal(half.botUserId, undefined);
    assert.equal(ws.exchanges(), 0);
    // A view names what is set, and shows only the value that is no secret.
    assert.deepEqual(half.credentials, [{ id: "appId", secret: false, set: true, value: appId }, { id: "appSecret", secret: true, set: false },
      { id: "verificationToken", secret: true, set: true }, { id: "encryptKey", secret: true, set: true }]);
    const active = await call(ops.update.id, { id, credentials: { appSecret } });
    assert.equal(active.status, 200);
    assert.equal(active.body.botUserId, botUserId);
    assert.equal(active.body.state, "active");
    assert.equal(ws.exchanges(), 1);
    // Replacing a key that deliveries are checked with asks nobody who the bot is.
    assert.equal((await call(ops.update.id, { id, credentials: { verificationToken } })).body.state, "active");
    assert.equal(ws.exchanges(), 1);

    // A delivery that is not signed, is signed with another key, was changed or is older than the window makes nothing.
    const body = event();
    const unsigned = { headers: {}, rawBody: encrypted(body) };
    const replayed = signed(body, String(Math.floor(Date.now() / 1000) - 301));
    const good = signed(body, at());
    const altered = { ...good, rawBody: encrypted(body) };
    const renonced = { ...good, headers: { ...good.headers, "X-Lark-Request-Nonce": "another-nonce" } };
    for (const refused of [unsigned, replayed, altered, renonced, signed(body, at(), otherKey)]) assert.equal((await post(refused)).status, 401);
    assert.equal(await saved(mention.event.message.message_id), undefined);
    assert.deepEqual(await ws.database.chatPlatforms.workspacesWithDeliveries(), []);
    // Signed with this key, but for another app than this address was made for.
    assert.equal((await post(signed(event({}, { app_id: "cli_another_app" }), at()))).status, 404);
    // A speaker of another tenant than the one the app runs in is kept as ignored, and nobody is written to.
    const outside = JSON.stringify({ ...mention, event: { ...mention.event, sender: { ...mention.event.sender, tenant_key: "another-tenant" },
      message: { ...mention.event.message, message_id: "om_outside_message" } } });
    assert.equal((await post(signed(outside, at()))).status, 200);
    assert.equal((await saved("om_outside_message"))?.outcome, "outside_installation");
    assert.equal(ws.requests.length, 0);

    // A speaker who has not linked their account is told alone how to, and nothing is handed over (AGP-060).
    assert.equal((await post(good)).status, 200);
    assert.equal((await saved(mention.event.message.message_id))?.outcome, "not_linked");
    assert.deepEqual(await handovers(), []);
    assert.equal(ws.requests.length, 1);
    const invitation = ws.requests[0];
    assert.equal(invitation.path, "/im/v1/messages?receive_id_type=open_id");
    assert.equal(invitation.body.receive_id, mention.event.sender.sender_id.open_id);
    const address = cardText(invitation).match(/#\/platform-link\/([\w-]{43})$/)?.[1];
    assert.ok(address, "the private message carries the workspace's link address");
    const preview = await ws.call("POST", routes.platformLinkRequest, { token: address }, admin);
    assert.equal(preview.status, 200);
    assert.deepEqual(preview.body.speaker, { platform: "feishu", workspace: tenant, user: mention.event.sender.sender_id.open_id });
    const confirmed = await ws.call("POST", routes.platformLinkConfirm, { token: address, selected: [{ index: 0, duration: "P1D" }] },
      { ...admin, "if-match": String(preview.headers.etag) });
    assert.equal(confirmed.status, 204);

    // The linked speaker's next message arrives twice at once, again as Feishu's retry and once under another event: one mention.
    const second = "om_second_message";
    const next = event({ message_id: second, content: JSON.stringify({ text: "@_user_1 summarize the plan" }) });
    const results = await Promise.all([post(signed(next, at())), post(signed(next, at()))]);
    assert.deepEqual(results.map(result => result.status), [200, 200]);
    assert.equal((await post(signed(next, at()))).status, 200);
    const renumbered = event({ message_id: second, content: JSON.stringify({ text: "@_user_1 summarize the plan" }) }, { event_id: "another-event" });
    assert.equal((await post(signed(renumbered, at()))).status, 200);
    const kept = await saved(second);
    assert.equal(kept?.state, "handed");
    assert.deepEqual(kept.mention, { installation: appId, speaker: preview.body.speaker, text: "@Workspace summarize the plan",
      conversation: mention.event.message.chat_id, thread: second, deliveryId: second, sentAt: Number(mention.event.message.create_time) });
    const events = await handovers();
    assert.equal(events.length, 1);
    const handed = events[0].data as { account: string; deliveryId: string; speaker: object; installation: string };
    assert.deepEqual([handed.account, handed.deliveryId, handed.installation], ["feishu-admin", second, appId]);
    assert.deepEqual(handed.speaker, preview.body.speaker);
    assert.ok(!JSON.stringify(events).includes("summarize the plan"));
    assert.equal(ws.requests.length, 1);
    // An event that is no mention is taken once too, with its reason.
    const other = signed(JSON.stringify({ ...mention, header: { ...mention.header, event_id: "read-event", event_type: "im.message.message_read_v1" }, event: {} }), at());
    assert.equal((await post(other)).status, 200);
    assert.equal((await saved("read-event"))?.outcome, "not_a_mention");

    // A first state and the answer are replies to that message, and the next state updates the first card in place.
    const connector = feishuConnector(botUserId);
    const target = { conversation: kept.mention.conversation, thread: kept.mention.thread };
    const as: ExecutionContext = { workspace: "default", actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: "feishu-fixture" };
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
    assert.deepEqual(await send(connector.state(target, { state: "queued", text: "Your Workspace Agent is queued." })), { message: "om_test_reply" });
    assert.deepEqual(await send(connector.state(target, { state: "running", text: "Your Workspace Agent is working." }, "om_test_reply")), { message: "om_test_reply" });
    assert.deepEqual(await send(connector.answer({ ...target, text: "The plan has three steps.", links: [{ text: "Plan", url: page + "/d/plan" }] })), { message: "om_test_reply" });
    const [, first, update, answer] = ws.requests;
    assert.deepEqual([first.method, first.path, first.body.msg_type], ["POST", `/im/v1/messages/${second}/reply`, "interactive"]);
    assert.equal(cardText(first), "Your Workspace Agent is queued.");
    assert.deepEqual([update.method, update.path], ["PATCH", "/im/v1/messages/om_test_reply"]);
    assert.equal(cardText(update), "Your Workspace Agent is working.");
    assert.equal(answer.path, `/im/v1/messages/${second}/reply`);
    assert.equal(cardText(answer), "The plan has three steps.");
    assert.deepEqual(JSON.parse(String(answer.body.content)).elements[1].href, { urlVal: { url: page + "/d/plan" } });
    // One bearer served the identification, the private message and the three sends.
    assert.equal(ws.exchanges(), 1);

    // Over MCP an administrator's app sees the same installation and none of its secrets.
    assert.equal((await call("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 })).status, 200);
    const tool = await ws.mcp("tools/call", { name: toolName(ops.list.id), arguments: {} }, admin);
    noCredentials(tool);
    const [overMcp] = JSON.parse(tool.body.result.content[0].text);
    assert.deepEqual([overMcp.id, overMcp.platform, overMcp.state, overMcp.botUserId], [id, "feishu", "active", botUserId]);
    assert.deepEqual(overMcp.manifest, named.body.manifest);
    assert.equal(overMcp.requestUrl, requestUrl);

    // A replaced app secret that Feishu refuses turns the installation off, and the address then answers as an unknown one.
    // The refused secret is forgotten. What is no secret and what deliveries are checked with stay.
    const refused = await call(ops.update.id, { id, credentials: { appSecret: "test-wrong-value" } });
    assert.equal(refused.body.state, "off");
    assert.equal(refused.body.reason, "revoked");
    assert.deepEqual(refused.body.credentials.map((field: { id: string; set: boolean }) => [field.id, field.set]),
      [["appId", true], ["appSecret", false], ["verificationToken", true], ["encryptKey", true]]);
    assert.equal((await call(ops.update.id, { id, state: "on" })).status, 400);
    assert.equal((await post(signed(event({ message_id: "om_third_message" }), at()))).status, 404);

    for (const record of [await ws.database.work.outbox.list({ workspace: "default", limit: 100 }), await ws.database.work.audit.list({ workspace: "default", limit: 100 }), ws.lines]) {
      noCredentials(record);
    }
    assert.ok(ws.lines.length > 0);
    // The signature the stand-in computed is the documented one: SHA-256 over timestamp, nonce, Encrypt Key and body.
    assert.equal(good.headers["X-Lark-Signature"], signature(good.rawBody, String(good.headers["X-Lark-Request-Timestamp"]), String(good.headers["X-Lark-Request-Nonce"])));
  });
}
