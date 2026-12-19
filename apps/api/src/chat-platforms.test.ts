import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import { chatPlatformCapabilities as ops, chatPlatformEvents } from "@open-workspace/core/chat-platform-installations";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { botUserId, mention, signed, testSecret } from "@open-workspace/connector-slack/testing";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, almostNothing, type Headers } from "./testing.ts";
import { createLogger } from "./logs.ts";
import { compose } from "./server.ts";
import { setTimeout as delay } from "node:timers/promises";

const publicOrigin = "https://workspace.example.test";
const fakeToken = "test-only-bot-credential";
const rotated = "test-only-replacement";
const engines = ["sqlite", "postgres"] as const;
const isSet = (row: { credentials: { id: string; set: boolean }[] }, id: string) => row.credentials.find(field => field.id === id)?.set;

async function fixture(t: TestContext, engine: typeof engines[number]) {
  const postgres = engine === "postgres" ? await startTestPostgres() : undefined;
  const lines: string[] = [];
  const log = createLogger({ level: "debug", format: "json", write: line => { lines.push(line); } });
  let events!: Events;
  const observer: ServerModule = {
    manifest: { id: "chatplatformfixture", version: "0.1.0", platform: PLATFORM_API, requires: [EVENTS] },
    start(_context, services) { events = services.get(EVENTS); return {}; },
  };
  try {
    const server = await accountsServer(t, { WORKSPACE_URL: publicOrigin, ...(postgres ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await postgres.database() } : {}) }, [...installed, observer], {
      log, outsideTransport: async request => {
        assert.equal(request.url, "https://slack.com/api/auth.test");
        assert.ok(request.headers.authorization === `Bearer ${fakeToken}`);
        return { status: 200, body: JSON.stringify({ ok: true, user_id: botUserId, bot_id: "test-bot" }) };
      },
    });
    return { ...server, lines, events };
  } finally {
    if (postgres) t.after(() => postgres.stop());
  }
}

function noCredentials(value: unknown) {
  const text = JSON.stringify(value);
  assert.ok([testSecret, fakeToken, rotated].every(secret => !text.includes(secret)), "a credential left the installation");
}

function checkOutput(t: TestContext) {
  const capture = (stream: typeof process.stdout | typeof process.stderr) => {
    const chunks: Buffer[] = [];
    const writer = t.mock.method(stream, "write", (chunk: string | Uint8Array, encoding?: BufferEncoding) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, encoding) : Buffer.from(chunk));
      return true;
    });
    return { chunks, writer };
  };
  const streams = [capture(process.stdout), capture(process.stderr)];
  t.after(() => {
    for (const { writer } of streams) writer.mock.restore();
    for (const { chunks } of streams) noCredentials(Buffer.concat(chunks).toString());
  });
}

for (const engine of engines) {
  test(`${engine}: administrators manage chat installations over HTTP and MCP without disclosing credentials`, async t => {
    const ws = await fixture(t, engine);
    checkOutput(t);
    const admin = await ws.person("admin-test", "owner");
    const member = await ws.person("member-test", "member");
    await ws.organization("second", "Second");
    const second = await ws.person("other-admin", "owner", "second");
    const call = async (id: string, input: object, who: Headers = admin) => {
      const result = await ws.capability(id, input, who);
      noCredentials(result);
      return result;
    };
    assert.equal((await call(ops.platforms.id, {}, member)).status, 403);
    const lifetime = "identity.platform.linkLifetimeMinutes";
    const minutes = async (who: Headers) => (await call("admin.setting.list", { scope: "organization" }, who)).body
      .find((entry: { key: string }) => entry.key === lifetime).effective.value;
    assert.equal(await minutes(admin), 10);
    assert.equal((await call("admin.setting.change", { key: lifetime, value: 5, expectedVersion: 0 }, second)).status, 200);
    assert.equal(await minutes(second), 5);
    assert.equal(await minutes(admin), 10);
    const platforms = await call(ops.platforms.id, {});
    assert.equal(platforms.status, 200);
    assert.deepEqual(platforms.body.find((p: { platform: string }) => p.platform === "slack").supports,
      { identify: true, privateReplies: true, threads: true, editAnswer: true, states: true, directMessages: true, files: false, links: true });
    assert.deepEqual(platforms.body.find((p: { platform: string }) => p.platform === "slack").credentials,
      [{ id: "signingSecret", secret: true }, { id: "botToken", secret: true }]);
    const input = { platform: "slack", installation: "test-team", appName: "Named app" };
    for (const installation of [".", "..", "\u0000", "\ud800"]) {
      assert.equal((await call(ops.create.id, { ...input, installation })).status, 400);
    }
    const created = await call(ops.create.id, input);
    assert.equal(created.status, 200);
    const { installation, manifest, requestUrl } = created.body;
    assert.equal(installation.state, "pending");
    assert.equal("botUserId" in installation, false);
    assert.deepEqual(installation.credentials, [{ id: "signingSecret", secret: true, set: false }, { id: "botToken", secret: true, set: false }]);
    assert.equal(manifest.settings.event_subscriptions.request_url, requestUrl);
    assert.equal(requestUrl, publicOrigin + "/workspace-api/chat-platforms/slack/test-team/events");
    const [listed] = (await call(ops.list.id, {})).body;
    assert.deepEqual(listed.manifest, manifest);
    assert.equal(listed.manifest.display_information.name, input.appName);
    assert.equal(listed.requestUrl, requestUrl);
    const id = installation.id;
    assert.equal((await call(ops.create.id, input, second)).status, 409);
    assert.deepEqual((await call(ops.list.id, {}, second)).body, []);
    assert.equal((await call(ops.update.id, { id, state: "off" }, second)).status, 404);
    assert.equal((await call(ops.remove.id, { id }, second)).status, 404);
    for (const state of ["pending", "active"]) assert.equal((await call(ops.update.id, { id, state })).status, 400);
    assert.equal(isSet((await call(ops.list.id, {})).body[0], "signingSecret"), false);
    // Only what the platform's connector declares can be entered.
    assert.equal((await call(ops.update.id, { id, credentials: { appSecret: "test-only-undeclared" } })).status, 400);
    assert.equal((await call(ops.update.id, { id, credentials: {} })).status, 400);
    assert.equal((await call(ops.update.id, { id, signingSecret: testSecret })).status, 400);
    assert.equal((await call(ops.update.id, { id, botUserId })).status, 400);
    assert.equal(installation.privateChannelMessages, undefined);
    const enabled = await call(ops.update.id, { id, privateChannelMessages: true });
    assert.equal(enabled.status, 200);
    assert.deepEqual(enabled.body.manifest.settings.event_subscriptions.bot_events, ["app_mention", "reaction_added", "message.im", "message.groups"]);
    assert.equal((await call(ops.update.id, { id, privateChannelMessages: false })).body.privateChannelMessages, undefined);
    const configured = await call(ops.update.id, { id, credentials: { botToken: fakeToken } });
    assert.equal(configured.body.botUserId, botUserId);
    assert.equal(configured.body.state, "pending");
    const active = await call(ops.update.id, { id, credentials: { signingSecret: testSecret } });
    assert.equal(active.body.state, "active");
    assert.deepEqual(active.body.credentials, [{ id: "signingSecret", secret: true, set: true }, { id: "botToken", secret: true, set: true }]);
    assert.equal((await call(ops.update.id, { id, state: "off" })).body.state, "off");
    assert.equal((await call(ops.update.id, { id, state: "on" })).body.state, "active");
    assert.equal((await call(ops.remove.id, { id })).status, 200);

    const agent = await ws.app("Platform administration", admin, { scope: "read write administer", ...almostNothing });
    const mcp = async (id: string, input: object = {}) => {
      const result = await ws.mcp("tools/call", { name: toolName(id), arguments: input }, admin);
      noCredentials(result);
      assert.equal(result.status, 200);
      assert.ok(result.body.result && !result.body.result.isError);
      return JSON.parse(result.body.result.content[0].text);
    };
    assert.equal((await call("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 })).status, 200);
    const ungranted = await ws.mcp("tools/call", { name: toolName(ops.platforms.id), arguments: {} }, agent.headers);
    assert.deepEqual(ungranted.body.result.structuredContent.detail, { resolution: "approve_yourself", act: "read" });
    assert.ok((await mcp(ops.platforms.id)).some((p: { platform: string }) => p.platform === "slack"));
    const made = await mcp(ops.create.id, input);
    const key = made.installation.id;
    assert.equal((await mcp(ops.update.id, { id: key, privateChannelMessages: true })).privateChannelMessages, true);
    assert.equal((await mcp(ops.update.id, { id: key, credentials: { signingSecret: rotated, botToken: fakeToken } })).state, "active");
    assert.equal((await mcp(ops.list.id))[0].id, key);
    const refused = await ws.mcp("tools/call", { name: toolName(ops.remove.id), arguments: { id: key } }, agent.headers);
    assert.equal(refused.body.result.structuredContent.detail.resolution, "approve_yourself");
    assert.equal((await call(ops.remove.id, { id: key })).body.removed, true);
    const events = await ws.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.changed.type, limit: 100 });
    assert.equal(events.length, 12);
    const audit = await ws.database.work.audit.list({ workspace: "default", limit: 100 });
    assert.ok(audit.some(entry => entry.capability === ops.update.id && entry.outcome === "done"));
    assert.ok(ws.lines.length > 0);
    noCredentials([events, audit, ws.lines]);
  });

  test(`${engine}: AGP-AT-09 authenticates challenges and commits concurrent Slack retries and their hand-over once`, async t => {
    const ws = await fixture(t, engine);
    checkOutput(t);
    const admin = await ws.person("first-admin", "owner");
    await ws.organization("second", "Second");
    const other = await ws.person("second-admin", "owner", "second");
    async function install(installation: string, who: Headers) {
      const made = await ws.capability(ops.create.id, { platform: "slack", installation }, who);
      noCredentials(made);
      assert.equal(made.status, 200);
      return { id: made.body.installation.id as string, path: new URL(made.body.requestUrl).pathname };
    }
    const first = await install(mention.team_id, admin);
    const second = await install("second-test-team", other);
    const change = async (id: string, updates: object, who: Headers) => {
      const response = await ws.capability(ops.update.id, { id, ...updates }, who);
      noCredentials(response);
      assert.equal(response.status, 200);
    };
    await change(first.id, { credentials: { signingSecret: testSecret } }, admin);
    await change(second.id, { credentials: { signingSecret: testSecret, botToken: fakeToken } }, other);
    const send = async (path: string, payload: object | string, secret = testSecret, retry = false) => {
      const raw = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
      const signature = signed(raw, String(Math.floor(Date.now() / 1000)), secret);
      const response = await ws.call("POST", path, raw, { "content-type": "application/json",
        ...signature.headers as Headers, ...(retry ? { "x-slack-retry-num": "1" } : {}) });
      noCredentials(response);
      return response;
    };
    const handovers = (workspace: string) => ws.database.work.outbox.list({ workspace, type: chatPlatformEvents.mention.type, limit: 100 });
    const saved = (id: string, delivery = mention.event_id) => ws.database.chatPlatforms.delivery(id, delivery);
    const challenge = { type: "url_verification", challenge: "test-challenge" };
    const listed = async (who: Headers) => (await ws.capability(ops.list.id, {}, who)).body[0];
    assert.equal((await send(first.path, challenge, rotated)).status, 401);
    assert.equal((await send(first.path, { ...mention, team_id: "another-team" })).status, 200);
    assert.equal((await listed(admin)).verifiedAt, undefined);
    assert.equal((await send(first.path, challenge)).status, 200);
    const previous = await listed(admin);
    noCredentials(previous);
    assert.equal(isSet(previous, "signingSecret"), true);
    assert.equal(isSet(previous, "botToken"), false);
    assert.equal(typeof previous.verifiedAt, "number");

    // Publication fails after the installation and its credentials have been changed inside the transaction.
    const publish = t.mock.method(ws.events, "publish", async () => { throw new Error("fixture outbox failure"); });
    try {
      for (const [operation, input] of [
        [ops.create.id, { platform: "slack", installation: "uncommitted" }],
        [ops.update.id, { id: first.id, credentials: { signingSecret: rotated, botToken: fakeToken } }],
        [ops.remove.id, { id: first.id }],
      ] as const) {
        const failed = await ws.capability(operation, input, admin);
        noCredentials(failed);
        assert.equal(failed.status, 500);
        const listed = await ws.capability(ops.list.id, {}, admin);
        noCredentials(listed);
        assert.deepEqual(listed.body, [previous]);
        assert.equal((await send(first.path, challenge)).status, 200);
        assert.equal((await send(first.path, challenge, rotated)).status, 401);
      }
    } finally {
      publish.mock.restore();
    }
    assert.equal((await ws.call("POST", first.path, challenge)).status, 401);
    assert.equal((await send(first.path, challenge, "incorrect-test-key")).status, 401);
    const malformed = await ws.server.app.inject({ method: "POST", url: first.path, payload: Buffer.from([0xff]),
      headers: { "content-type": "application/json" } });
    assert.equal(malformed.statusCode, 401);
    assert.deepEqual((await send(first.path, challenge)).body, { challenge: challenge.challenge });
    assert.deepEqual(await ws.database.chatPlatforms.workspacesWithDeliveries(), []);
    assert.equal((await send(first.path, mention)).status, 200);
    assert.equal(await saved(first.id), undefined);
    assert.deepEqual(await handovers("default"), []);
    await change(first.id, { credentials: { botToken: fakeToken } }, admin);
    assert.equal((await send(first.path, mention, "incorrect-test-key")).status, 401);
    assert.equal((await send(first.path, " ".repeat(1024 * 1024 + 1))).status, 413);
    assert.equal((await send(second.path, { type: "event_callback" })).status, 400);
    assert.equal((await send(second.path, mention)).status, 404);
    assert.equal((await send(second.path, { ...mention, event: { type: "reaction_added" } })).status, 404);
    const unknown = await send(first.path.replace("/slack/", "/unknown/"), mention);
    assert.equal(unknown.status, 404);
    assert.deepEqual(unknown.body, (await send(first.path.replace(mention.team_id, "unknown"), mention)).body);
    assert.equal(await saved(first.id), undefined);
    assert.equal((await listed(other)).verifiedAt, undefined);
    const ownDelivery = { ...mention, team_id: "second-test-team", event: { type: "reaction_added" } };
    assert.equal((await send(second.path, ownDelivery)).status, 200);
    assert.equal(typeof (await listed(other)).verifiedAt, "number");
    assert.equal((await listed(admin)).verifiedAt, previous.verifiedAt);
    assert.deepEqual(await handovers("default"), []);
    assert.deepEqual(await handovers("second"), []);

    const address = randomBytes(32).toString("base64url"), hash = createHash("sha256").update(address).digest("hex");
    assert.ok(await ws.database.chatPlatforms.issueLinkAddress(hash, { organization: "default",
      speaker: { platform: "slack", workspace: mention.team_id, user: mention.event.user }, expiresAt: Date.now() + 600_000 }));
    await ws.database.platformGrants.bindAddress(hash, first.id);
    const preview = await ws.call("POST", routes.platformLinkRequest, { token: address }, admin);
    assert.equal(preview.status, 200);
    const granted = await ws.call("POST", routes.platformLinkConfirm, { token: address, selected: [{ index: 0, duration: "P1D" }] },
      { ...admin, "if-match": String(preview.headers.etag) });
    assert.equal(granted.status, 204);
    const grant = await ws.database.apps.grantOf("default", "first-admin", first.id);
    assert.ok(grant);
    const results = await Promise.all([send(first.path, mention), send(first.path, mention, testSecret, true)]);
    assert.deepEqual(results.map(result => result.status), [200, 200]);
    assert.equal((await send(first.path, mention, testSecret, true)).status, 200);
    const kept = await saved(first.id);
    assert.equal(kept?.state, "handed");
    assert.equal(kept.mention?.text, mention.event.text);
    const events = await handovers("default");
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].data, { installation: mention.team_id, speaker: kept.mention.speaker, conversation: mention.event.channel, deliveryId: mention.event_id, account: "first-admin",
      delegation: { client: first.id, grant: grant.id, name: preview.body.app.name } });
    assert.ok(!JSON.stringify(events).includes(mention.event.text));

    await change(first.id, { credentials: { signingSecret: rotated } }, admin);
    const ignored = { ...mention, event_id: "ignored-delivery", event: { type: "reaction_added" } };
    assert.equal((await send(first.path, ignored)).status, 401);
    assert.equal((await send(first.path, ignored, rotated)).status, 200);
    assert.equal((await saved(first.id, ignored.event_id))?.state, "ignored");
    assert.equal((await saved(first.id, ignored.event_id))?.outcome, "not_a_mention");
    assert.equal((await handovers("default")).length, 1);
    await change(first.id, { state: "off" }, admin);
    assert.equal((await send(first.path, challenge, rotated)).status, 404);
    const off = await send(first.path, mention, rotated);
    assert.equal(off.status, unknown.status);
    assert.deepEqual(off.body, unknown.body);
    for (const workspace of ["default", "second"]) {
      noCredentials(await ws.database.work.outbox.list({ workspace, limit: 100 }));
      noCredentials(await ws.database.work.audit.list({ workspace, limit: 100 }));
    }
    noCredentials(ws.lines);
  });

  test(`${engine}: the worker expires chat deliveries after each organization's retention period`, async t => {
    const ws = await fixture(t, engine);
    await ws.organization("second", "Second");
    const now = Date.now(), day = 86_400_000;
    const store = ws.database.chatPlatforms;
    for (const org of ["default", "second"]) {
      await store.create({ appName: "Test", id: org, workspace: org, platform: "slack", installation: org, botUserId, state: "pending",
        credentials: {}, createdAt: now, updatedAt: now, createdBy: "test-admin" });
      for (const age of [0, 2, 8]) await store.claim({ installationId: org, deliveryId: String(age), receivedAt: now - age * day, outcome: "from_a_bot", state: "ignored" });
    }
    const owner = await ws.person("other-admin", "owner", "second");
    const change = await ws.capability("admin.setting.change", { key: "identity.platform.deliveryRetentionDays", value: 1, expectedVersion: 0 }, owner);
    assert.equal(change.status, 200);
    const worker = await compose({ ...ws.config, worker: "only", workerInterval: 20 });
    try {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && (await store.delivery("default", "8") || await store.delivery("second", "8"))) await delay(25);
      assert.equal(await store.delivery("default", "8"), undefined);
      assert.ok(await store.delivery("default", "2"));
      assert.equal(await store.delivery("second", "2"), undefined);
      assert.ok(await store.delivery("second", "0"));
    } finally {
      await worker.close();
    }
  });
}
