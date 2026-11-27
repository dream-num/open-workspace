import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { createTimeService, fixedClock } from "@open-workspace/automation-server/flows";
import { botUserId, mention, signed, testSecret } from "@open-workspace/connector-slack/testing";
import { routes } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type { PlatformLink } from "@open-workspace/core/chat-platform";
import { chatPlatformCapabilities as installs, chatPlatformEvents, platformLinkCapabilities as ops, platformLinkEvents } from "@open-workspace/core/chat-platform-installations";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CHAT_PLATFORMS, type ChatPlatform } from "@open-workspace/server-core/chat-platforms";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { TIME } from "@open-workspace/server-core/time";
import { createLogger } from "./logs.ts";
import { installed } from "./modules.ts";
import { accountsServer, almostNothing, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: AGP-060 links a speaker once and AGP-AT-03 resolves each participant in one conversation`, async t => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const page = "https://workspace.example.test";
    const clock = fixedClock("2026-11-01T00:00:00Z");
    const now = () => Date.parse(clock.now());
    const botToken = "test-only-link-bot";
    const addresses: string[] = [];
    const captured: Buffer[] = [];
    const writers = [process.stdout, process.stderr].map(stream => t.mock.method(stream, "write", (chunk: string | Uint8Array) => {
      captured.push(Buffer.from(chunk)); return true;
    }));
    t.after(() => {
      for (const writer of writers) writer.mock.restore();
      const output = Buffer.concat(captured).toString();
      assert.ok([testSecret, botToken, ...addresses].every(secret => !output.includes(secret)), "a credential appeared in process output");
    });
    const privateReplies: { authenticated: boolean; method: string; channel: string; user: string; text: string; thread_ts: string }[] = [];
    let slackPlatform!: () => ChatPlatform;
    let response: "sent" | "error" | "revoked" = "sent";
    let outsideCalls = 0;
    let firstReceiptCommitted = false;
    let events!: Events;
    const fixture: ServerModule = {
      manifest: { id: "linkfixture", version: "0.1.0", platform: PLATFORM_API, requires: [EVENTS, CHAT_PLATFORMS], provides: [TIME] },
      start(_context, services) {
        events = services.get(EVENTS);
        const registry = services.get(CHAT_PLATFORMS);
        slackPlatform = () => registry.get("slack")!;
        services.provide(TIME, createTimeService({ clock }));
        return {};
      },
    };
    const logLines: string[] = [];
    const log = createLogger({ level: "debug", format: "json", write: line => logLines.push(line) });
    const outsideTransport: GuardedOutsideTransport = async request => {
      outsideCalls++;
      if (request.url === "https://slack.com/api/auth.test") return { status: 200, body: JSON.stringify({ ok: true, bot_id: "test-bot", user_id: botUserId }) };
      if (!privateReplies.length) firstReceiptCommitted = (await ws.database.chatPlatforms.delivery(id, "first"))?.state === "ignored";
      privateReplies.push({ ...JSON.parse(request.body), method: request.url, authenticated: request.headers.authorization === `Bearer ${botToken}` });
      if (response === "error") throw new Error(request.body + request.headers.authorization);
      if (response === "revoked") return { status: 200, body: '{"ok":false,"error":"token_revoked"}' };
      return { status: 200, body: '{"ok":true,"message_ts":"123.45"}' };
    };
    const ws = await accountsServer(t, { WORKSPACE_URL: page, ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) },
      [...installed, fixture], { log, outsideTransport });
    if (pg) t.after(() => pg.stop());
    const ada = await ws.person("test-ada", "owner");
    const grace = await ws.person("test-grace", "member");
    await ws.organization("second", "Second");
    const other = await ws.person("other-owner", "owner", "second");
    const store = ws.database.chatPlatforms;
    const speaker = { platform: "slack", workspace: mention.team_id, user: mention.event.user };
    const made = await ws.capability(installs.create.id, { platform: "slack", installation: mention.team_id }, ada);
    assert.equal(made.status, 200);
    const id = made.body.installation.id;
    assert.equal((await ws.capability(installs.update.id, { id, credentials: { signingSecret: testSecret, botToken } }, ada)).status, 200);
    const deliver = async (eventId: string, user = speaker.user) => {
      const raw = JSON.stringify({ ...mention, event_id: eventId, event: { ...mention.event, user } });
      const signature = signed(raw, String(Math.floor(now() / 1000)));
      const response = await ws.call("POST", new URL(made.body.requestUrl).pathname, raw,
        { ...signature.headers as Headers, "content-type": "application/json" });
      assert.equal(response.status, 200);
      return response;
    };
    const emitted = (type: string) => ws.database.work.outbox.list({ workspace: "default", type, limit: 100 });
    const preview = (token: string, who: Headers) => ws.call("POST", routes.platformLinkRequest, { token }, who);
    const confirm = (token: string, tag: string, who: Headers) => ws.call("POST", routes.platformLinkConfirm, { token, selected: [{ index: 0, duration: "P30D" }] }, { ...who, "if-match": tag });
    function address(user: string) {
      const last = privateReplies.at(-1)!;
      assert.equal(last.method, "https://slack.com/api/chat.postEphemeral");
      assert.ok(last.authenticated, "the sender uses the installation bearer token");
      assert.equal(last.channel, mention.event.channel);
      assert.equal(last.thread_ts, mention.event.ts);
      assert.equal(last.user, user);
      const token = last.text.match(/#\/platform-link\/([\w-]{43})$/)?.[1];
      assert.ok(token && last.text.endsWith(page + "/" + routes.platformLinkPage(token)), "the private message has a workspace link");
      addresses.push(token);
      return token;
    }

    const setupCalls = outsideCalls;
    await Promise.all([deliver("first"), deliver("first")]);
    assert.equal(outsideCalls - setupCalls, 1);
    assert.ok(firstReceiptCommitted);
    assert.equal(privateReplies.length, 1);
    const first = address(speaker.user);
    assert.equal((await store.delivery(id, "first"))?.outcome, "not_linked");
    assert.equal((await store.delivery(id, "first"))?.state, "ignored");
    assert.equal((await store.delivery(id, "first"))?.mention, undefined);
    assert.deepEqual(await emitted(chatPlatformEvents.mention.type), []);
    assert.equal((await preview(first, {})).status, 401);
    assert.equal((await preview(first, other)).status, 410);
    const shown = await preview(first, ada);
    assert.equal(shown.status, 200);
    assert.deepEqual(shown.body.speaker, speaker);
    assert.equal(shown.body.account.id, "test-ada");
    assert.equal(shown.body.organization.id, "default");
    const tag = String(shown.headers.etag);
    assert.equal((await confirm(first, tag, grace)).status, 412);
    assert.equal((await confirm(first, tag, { ...ada, origin: "https://elsewhere.example.test" })).status, 401);
    const program = await ws.app("Link fixture", ada, { scope: "read write administer", ...almostNothing });
    assert.equal((await confirm(first, tag, { ...program.headers, origin: page })).status, 403);
    const hash = createHash("sha256").update(first).digest("hex");
    assert.equal((await store.linkAddress("default", hash, now()))?.expiresAt, now() + 600_000);
    assert.equal(await store.takeLinkAddress("default", { ...speaker, user: "another-user" }, hash, now()), false);

    const failed = t.mock.method(events, "publish", async () => { throw new Error("test-only outbox failure"); });
    try { assert.equal((await confirm(first, tag, ada)).status, 500); }
    finally { failed.mock.restore(); }
    assert.deepEqual(await store.links("default"), []);
    assert.equal(await ws.database.apps.grantOf("default", "test-ada", id), undefined);
    const attempts = await Promise.all([confirm(first, tag, ada), confirm(first, tag, ada)]);
    assert.deepEqual(attempts.map(answer => answer.status).sort(), [204, 410]);
    assert.equal((await preview(first, ada)).status, 410);

    assert.equal((await ws.capability("admin.setting.change", { key: "localization.uiLocale", value: "zh-CN", expectedVersion: 0 }, ada)).status, 200);
    const secondUser = "second-test-speaker";
    await deliver("expired", secondUser);
    const expired = address(secondUser);
    assert.ok(privateReplies.at(-1)!.text.includes("聊天账号"));
    clock.advance(599_999);
    const lastMoment = await preview(expired, grace);
    assert.equal(lastMoment.status, 200);
    clock.advance(1);
    assert.equal((await preview(expired, grace)).status, 410);
    assert.equal((await confirm(expired, String(lastMoment.headers.etag), grace)).status, 410);
    await deliver("fresh", secondUser);
    const fresh = address(secondUser);
    const gracePreview = await preview(fresh, grace);
    assert.equal((await confirm(fresh, String(gracePreview.headers.etag), grace)).status, 204);
    await deliver("ada-mention");
    await deliver("grace-mention", secondUser);
    const handed = await emitted(chatPlatformEvents.mention.type);
    assert.deepEqual(handed.map(entry => {
      const { deliveryId, account, conversation } = entry.data as Record<string, string>;
      return [deliveryId, account, conversation];
    }).sort(),
      [["ada-mention", "test-ada", mention.event.channel], ["grace-mention", "test-grace", mention.event.channel]]);
    clock.advance(1000);
    await deliver("ada-mention");
    assert.equal((await store.links("default", "test-ada"))[0].lastUsedAt, now() - 1000);

    const http = (id: string, who: Headers, input = {}) => ws.capability(id, input, who);
    const mcp = async (id: string, input = {}) => {
      const answer = await ws.mcp("tools/call", { name: toolName(id), arguments: input }, ada);
      assert.equal(answer.status, 200);
      assert.ok(answer.body.result && !answer.body.result.isError);
      return JSON.parse(answer.body.result.content[0].text);
    };
    assert.equal((await http(ops.adminList.id, grace)).status, 403);
    assert.deepEqual((await http(ops.adminList.id, other)).body, []);
    assert.deepEqual((await http(ops.list.id, other)).body, []);
    assert.deepEqual((await http(ops.remove.id, grace, { speaker })).body, { removed: false });
    assert.deepEqual((await http(ops.list.id, grace)).body.map((link: PlatformLink) => link.account), ["test-grace"]);
    const ungranted = await ws.mcp("tools/call", { name: toolName(ops.list.id), arguments: {} }, program.headers);
    assert.deepEqual(ungranted.body.result.structuredContent.detail, { resolution: "approve_yourself", act: "read" });
    assert.deepEqual(await mcp(ops.list.id), (await http(ops.list.id, ada)).body);
    assert.equal((await http("admin.setting.change", ada, { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 })).status, 200);
    const all = await mcp(ops.adminList.id);
    assert.equal(all.length, 2);
    assert.deepEqual(all, (await http(ops.adminList.id, ada)).body);
    const refused = await ws.mcp("tools/call", { name: toolName(ops.remove.id), arguments: { speaker } }, program.headers);
    assert.equal(refused.body.result.structuredContent.detail.resolution, "approve_yourself");
    assert.deepEqual((await http(ops.remove.id, ada, { speaker })).body, { removed: true });
    assert.deepEqual((await http(ops.remove.id, ada, { speaker })).body, { removed: false });
    assert.deepEqual((await http(ops.remove.id, grace, { speaker: gracePreview.body.speaker })).body, { removed: true });
    await deliver("after-revocation");
    address(speaker.user);
    assert.equal((await store.delivery(id, "after-revocation"))?.outcome, "not_linked");
    assert.equal((await emitted(chatPlatformEvents.mention.type)).length, 2);
    for (const type of [platformLinkEvents.created.type, platformLinkEvents.removed.type]) {
      assert.deepEqual((await emitted(type)).map(event => (event.data as { account: string }).account).sort(), ["test-ada", "test-grace"]);
    }
    assert.equal((await http("admin.setting.change", ada, { key: "identity.platform.linkLifetimeMinutes", value: 3, expectedVersion: 0 })).status, 200);
    const slack = slackPlatform();
    const connect = slack.connect;
    const unsupported = t.mock.method(slack, "connect", (bot?: string) => ({ ...connect(bot),
      private: () => ({ kind: "unsupported", feature: "privateReplies" }) }));
    try {
      const before = privateReplies.length;
      await deliver("unsupported");
      assert.equal(privateReplies.length, before);
      assert.equal((await store.delivery(id, "unsupported"))?.outcome, "not_linked");
    } finally { unsupported.mock.restore(); }
    response = "error";
    const failedSend = await deliver("sender-failure", secondUser);
    const unsent = address(secondUser);
    const unsentHash = createHash("sha256").update(unsent).digest("hex");
    assert.equal((await store.linkAddress("default", unsentHash, now()))?.expiresAt, now() + 180_000);
    assert.equal((await store.delivery(id, "sender-failure"))?.outcome, "not_linked");
    const count = privateReplies.length;
    await deliver("sender-failure", secondUser);
    assert.equal(privateReplies.length, count);
    response = "revoked";
    await deliver("another-mention", secondUser);
    assert.equal(privateReplies.length, count + 1);
    assert.ok(address(secondUser) !== unsent, "a fresh mention gets a new address");
    assert.equal((await store.installation("default", id))?.state, "off");
    const tasks = await ws.database.work.tasks.list({ limit: 100 });
    assert.ok(!tasks.some(task => task.kind === "identity.platform.send"), "a private link never enters the send queue");
    const visible = JSON.stringify([attempts, failedSend, all, logLines, tasks, await ws.database.work.audit.list({ workspace: "default", limit: 100 }),
      await ws.database.work.outbox.list({ workspace: "default", limit: 100 })]);
    assert.ok([testSecret, botToken, mention.event.text, ...addresses].every(secret => !visible.includes(secret)), "private data stayed out of outputs");
  });
}
