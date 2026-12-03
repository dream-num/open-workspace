import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { toolName } from "@open-workspace/core/capability";
import { chatTargetCapabilities as ops, chatTargetEvents, type AdministeredTarget, type TargetSent } from "@open-workspace/core/chat-platform-targets";
import { mention, signed, testSecret } from "@open-workspace/connector-slack/testing";
import * as lark from "@open-workspace/connector-feishu/testing";
import { authorizationDetailType, type AuthorizationDetail } from "@open-workspace/core/grant";
import { routes } from "@open-workspace/core/api";
import { chatPlatformCapabilities as installations, chatPlatformEvents, ownMentionCapabilities, ownMentionReceived } from "@open-workspace/core/chat-platform-installations";
import { webhookAbilities, type Recipient } from "@open-workspace/core/recipient";
import { webhookAddresses } from "@open-workspace/connector-chat-webhooks/testing";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CHAT_PLATFORMS, type ChatPlatform } from "@open-workspace/server-core/chat-platforms";
import { CHAT_TARGETS, ruleActor, type ChatTargets } from "@open-workspace/server-core/chat-targets";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SECRETS, type SecretStore } from "@open-workspace/server-core/config/secrets";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { installed } from "./modules.ts";
import { createLogger } from "./logs.ts";
import { accountsServer, type Headers } from "./testing.ts";

interface RuleReceipt { rule: { id: string; paused?: { by: string }; stopped?: { why: string } } }
interface ForwardPreview { preview: string; destinations: { refusal?: string; text: string; files: { id: string; name: string; url?: string; mode: string; allCanOpen: boolean }[] }[] }
interface ForwardReceipt { deliveries: { state: string; task?: string; message?: string }[] }

/*
 * BAT-04 and BRG-001 to BRG-006 through HTTP and MCP on both databases, with a stand-in for each platform's webhook
 * and for Slack's Web API: webhooks of the five platforms added with their addresses checked, which then offer only
 * sending; "Send test message" says in words that a webhook was removed, that the app is not in the channel and that
 * the rate was limited; an app's channel added from a pasted link and found by name; who may send to each, and a
 * guest to none; a queued send checked again when it runs; a rule's sends as the rule, checked against its creator;
 * and nobody, the administrator included, ever reading an address or a secret again, in any answer, event, audit
 * record or log line. What a person sees is in tests/chat-targets.spec.ts.
 */

const MATRIX_KEY = "chat-targets-test-key";
const SIGNING = "test-only-feishu-signing";
const BOT_TOKEN = "test-only-slack-bot-token";
const support = (file: string) => fileURLToPath(new URL(`../../../tests/support/${file}`, import.meta.url));
/** What must never leave: the secret part of each webhook's address, and the secrets kept beside them. */
const secretParts = ["testwebhooktoken0001", "test-signature", "token=test-token", "test-webhook-token", "00000000-0000-4000-8000-000000000001", SIGNING, BOT_TOKEN];

async function homeserver(context: TestContext) {
  const child = spawn(process.execPath, [support("matrix-homeserver.mjs")], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: MATRIX_KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", (code) => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
}

/** Each platform as the tests need it: webhooks that accept, or answer that they were removed; Slack's Web API. */
function platforms() {
  const removed = new Set<string>();
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  const slackTexts: string[] = [];
  const slackPosts: { channel: string; thread_ts?: string; text: string; ts: string; blocks: object[]; parse: string; link_names: boolean }[] = [];
  const revisions: { method: string; channel: string; ts: string; text?: string }[] = [];
  const deletedPosts = new Set<string>();
  let onRevision: (() => Promise<void>) | undefined;
  let loseRevisionAnswer = false;
  const uploads: Buffer[] = [];
  const sharedFiles: { files: { id: string; title: string }[]; initial_comment: string }[] = [];
  let slackLimit = false, losePostAnswer = false, delayReceipt = false;
  const receiptLookups: string[] = [];
  let onSlot: (() => Promise<void>) | undefined;
  let onUpload: (() => Promise<void>) | undefined;
  let inChannel = true, scoped = true;
  let onRoster: (() => Promise<void>) | undefined;
  let sharedRoster = false, boardAuthor = true;
  let onChannelInfo: (() => Promise<void>) | undefined;
  let onAuthor: (() => void) | undefined;
  let peerVisible = true, onPeer: (() => void) | undefined;
  const profileReads: string[] = [];
  let externalGroup: boolean | undefined = false;
  const rosterQueries: string[] = [];
  const channels = [{ id: "C0SALES01", name: "sales" }, { id: "C0SUPPORT", name: "support" }, { id: "G0BOARD01", name: "sales-board" },
    // A Slack Connect channel, and a channel of another team, which a link to this workspace's address name may still reach.
    { id: "C0PARTNER", name: "sales-partners", is_ext_shared: true }, { id: "C0ELSEWHR", name: "elsewhere", context_team_id: "T0OTHER" }]
    .map(channel => ({ context_team_id: "T0UNIVER", is_ext_shared: false, ...channel }));
  const answer = (status: number, body: unknown = "") => Promise.resolve({ status, body: typeof body === "string" ? body : JSON.stringify(body) });
  const transport: GuardedOutsideTransport = async ({ url, body, headers, upload }) => {
    const address = new URL(url);
    if (address.hostname === "files.slack.com") {
      assert.equal(headers.authorization, undefined);
      assert.ok(upload);
      const chunks: Uint8Array[] = [];
      for await (const bytes of upload.bytes) chunks.push(bytes);
      const copy = Buffer.concat(chunks);
      assert.equal(copy.length, upload.size);
      assert.equal(createHash("sha256").update(copy).digest("hex"), upload.sha256);
      await upload.authorize?.();
      uploads.push(copy);
      if (onUpload) { const run = onUpload; onUpload = undefined; await run(); }
      return answer(200, "OK");
    }
    if (["open.feishu.cn", "open.larksuite.com"].includes(address.hostname) && !address.pathname.includes("/bot/v2/hook/")) {
      if (address.pathname === "/open-apis/auth/v3/tenant_access_token/internal") {
        const credentials = JSON.parse(body);
        assert.equal(credentials.app_secret, "test-group-secret");
        return answer(200, { code: 0, tenant_access_token: "test-group-token", expire: 7200 });
      }
      assert.equal(headers.authorization, "Bearer test-group-token");
      if (address.pathname === "/open-apis/bot/v3/info") return answer(200, { code: 0, bot: { open_id: "ou_groupbot" } });
      if (address.pathname === "/open-apis/im/v1/chats/oc_sales") return answer(200, { code: 0, data: { name: "Group sales", external: externalGroup } });
      if (address.pathname === "/open-apis/im/v1/chats/oc_sales/members") {
        assert.equal(address.searchParams.get("member_id_type"), "open_id");
        if (onRoster) { const run = onRoster; onRoster = undefined; await run(); }
        return answer(200, { code: 0, data: { items: [{ member_id_type: "open_id", member_id: "ou_sales", name: "Sales colleague" }], has_more: false } });
      }
      return answer(404);
    }
    if (address.hostname === "slack.com") {
      assert.equal(headers.authorization, `Bearer ${BOT_TOKEN}`);
      const method = address.pathname.slice("/api/".length);
      if (method === "files.getUploadURLExternal") {
        const data = new URLSearchParams(body);
        assert.ok(["Figures.bin", "Orders.univer.json"].includes(data.get("filename") ?? ""));
        const id = `FTEST${uploads.length}`;
        if (onSlot) { const run = onSlot; onSlot = undefined; await run(); }
        return answer(200, { ok: true, file_id: id, upload_url: `https://files.slack.com/upload/v1/${id}` });
      }
      if (method === "files.completeUploadExternal") { sharedFiles.push(JSON.parse(body)); return answer(200, { ok: true }); }
      if (method === "users.info") {
        const user = address.searchParams.get("user");
        assert.ok(user);
        profileReads.push(user);
        if (user === "UOUTSIDE") onAuthor?.();
        if (user === "U0ADA") onPeer?.();
        return answer(200, { ok: true, user: { id: user, team_id: user === "UWRONGTEAM" ? "TOTHER" : "T0UNIVER", deleted: false, is_bot: false,
          profile: { display_name: user === "U0ADA" ? "Robin Lane" : "Ada Chen" } } });
      }
      if (method === "auth.test") return answer(200, { ok: true, user_id: "U0BOT", bot_id: "B0BOT" });
      if (!scoped && method.startsWith("conversations.")) return answer(200, { ok: false, error: "missing_scope", needed: "channels:read" });
      if (method === "conversations.info") {
        if (onChannelInfo && address.searchParams.get("channel") === "G0BOARD01") await onChannelInfo();
        const channel = channels.find(item => item.id === address.searchParams.get("channel"));
        return answer(200, channel ? { ok: true, channel: { ...channel, is_im: false, is_mpim: false, is_private: channel.id.startsWith("G"),
          is_archived: false, is_member: inChannel, is_shared: sharedRoster, is_ext_shared: channel.is_ext_shared || sharedRoster } } : { ok: false, error: "channel_not_found" });
      }
      if (method === "conversations.members") {
        if (address.searchParams.get("channel") === "G0BOARD01") {
          const next = address.searchParams.get("cursor") === "private-page-2";
          return answer(200, { ok: true, members: next ? (boardAuthor ? ["UOUTSIDE"] : []) : (peerVisible ? ["U0ADA", "UWRONGTEAM"] : ["UWRONGTEAM"]),
            response_metadata: { next_cursor: next ? "" : "private-page-2" } });
        }
        assert.equal(address.searchParams.get("channel"), "C0SALES01");
        const cursor = address.searchParams.get("cursor") ?? "";
        rosterQueries.push(cursor);
        if (onRoster) { const change = onRoster; onRoster = undefined; await change(); }
        return answer(200, { ok: true, members: cursor === "page2" ? ["W0GRACE"] : ["U0ADA"], response_metadata: { next_cursor: cursor ? "" : "page2" } });
      }
      if (method === "conversations.list") return answer(200, { ok: true, channels });
      if (method === "conversations.history" || method === "conversations.replies") {
        const channel = address.searchParams.get("channel"), thread = address.searchParams.get("ts");
        assert.equal(channel, "G0BOARD01");
        assert.equal(method, thread ? "conversations.replies" : "conversations.history");
        const messages = slackPosts.filter(post => post.channel === channel && (post.thread_ts ?? null) === thread)
          .map(post => ({ ...post, type: "message", user: "U0BOT" }));
        receiptLookups.push(method);
        if (delayReceipt) { delayReceipt = false; return answer(200, { ok: true, messages: [] }); }
        if (!address.searchParams.has("cursor")) return answer(200, { ok: true,
          messages: messages.map(post => ({ ...post, user: "UOTHER", ts: "1700000000.111111" })), response_metadata: { next_cursor: "second-page" } });
        assert.equal(address.searchParams.get("cursor"), "second-page");
        return answer(200, { ok: true, messages });
      }
      if (method === "chat.update" || method === "chat.delete") {
        const payload = JSON.parse(body);
        const posted = slackPosts.find(message => message.channel === payload.channel && message.ts === payload.ts);
        if (!posted || deletedPosts.has(payload.ts)) return answer(200, { ok: false, error: "message_not_found" });
        const changed = onRevision; onRevision = undefined;
        await changed?.();
        revisions.push({ method, channel: payload.channel, ts: payload.ts, ...(payload.text !== undefined && { text: payload.text }) });
        if (method === "chat.delete") deletedPosts.add(payload.ts);
        else { posted.text = payload.text; posted.blocks = payload.blocks; }
        if (loseRevisionAnswer) { loseRevisionAnswer = false; throw new Error("The accepted revision lost its response."); }
        return answer(200, { ok: true, channel: payload.channel, ts: payload.ts });
      }
      if (method === "chat.postMessage") {
        if (slackLimit) { slackLimit = false; return { status: 429, body: JSON.stringify({ ok: false, error: "ratelimited" }), retryAfterMs: 1000 }; }
        if (!inChannel) return answer(200, { ok: false, error: "not_in_channel" });
        const payload = JSON.parse(body);
        const ts = Math.floor(Date.now() / 1000) + "." + String((Date.now() % 1000) * 1000 + slackPosts.length % 1000).padStart(6, "0");
        slackTexts.push(payload.text);
        slackPosts.push({ ...payload, ts });
        if (losePostAnswer) { losePostAnswer = false; throw new Error("Response lost after commit"); }
        return answer(200, { ok: true, ts });
      }
      return answer(404);
    }
    posts.push({ url, body: JSON.parse(body) });
    const platform = Object.entries(webhookAddresses).find(([, known]) => url.startsWith(known))?.[0];
    if (!platform) return answer(404);
    if (removed.has(platform)) return platform === "feishu" ? answer(200, { code: 19001, msg: "param invalid: incoming webhook access token invalid" }) : answer(404, "no_service");
    if (platform === "slack") return answer(200, "ok");
    if (platform === "teams") return answer(202);
    if (platform === "googlechat") return answer(200, { name: "spaces/AAAATESTSPACE/messages/one" });
    if (platform === "discord") return answer(200, { id: "1" });
    if (platform === "feishu") {
      const sent = JSON.parse(body) as { timestamp?: string; sign?: string };
      const expected = createHmac("sha256", `${sent.timestamp}\n${SIGNING}`).digest("base64");
      return answer(200, sent.sign === expected ? { code: 0, msg: "success", data: {} } : { code: 19021, msg: "sign match fail" });
    }
    return answer(200, { code: 0 });
  };
  return { transport, removed, posts, slackTexts, slackPosts, revisions, uploads, sharedFiles, rosterQueries,
    addPrivateChannel(id: string, name: string) { channels.push({ id, name, context_team_id: "T0UNIVER", is_ext_shared: false }); },
    removeRemoteCopy(ts: string) { deletedPosts.add(ts); },
    duringRevision(change: () => Promise<void>) { onRevision = change; },
    loseNextRevisionAnswer() { loseRevisionAnswer = true; },
    duringSecondChannelRead(effect: () => Promise<void>) {
      let count = 0;
      onChannelInfo = async () => { if (++count === 2) { onChannelInfo = undefined; await effect(); } };
      return () => count;
    },
    profileReads,
    removePeerBeforeMatrixPost() {
      let reads = 0;
      onPeer = () => { if (++reads === 2) { peerVisible = false; onPeer = undefined; } };
      return () => reads;
    },
    limitNextPost() { slackLimit = true; },
    loseNextPostAnswer(delayed = false) { losePostAnswer = true; delayReceipt = delayed; }, receiptLookups,
    removeBoardAuthorBeforeMatrixPost() {
      let reads = 0;
      onAuthor = () => {
        if (++reads === 2) { boardAuthor = false; onAuthor = undefined; }
      };
      return () => reads;
    },
    setExternalGroup: (external: boolean | undefined) => { externalGroup = external; },
    whileReadingMembers: (work: () => Promise<void>) => { onRoster = work; }, setSharedRoster: (value: boolean) => { sharedRoster = value; }, afterSlot: (work: () => Promise<void>) => { onSlot = work; }, afterUpload: (work: () => Promise<void>) => { onUpload = work; }, joinChannel: () => { inChannel = true; }, notInChannel: () => { inChannel = false; }, scopes: (granted: boolean) => { scoped = granted; } };
}

for (const engine of ["sqlite", "postgres"] as const) {
  for (const platform of ["feishu", "lark"] as const) {
    test(`${engine}: ${platform} private group posts, replies, recalls and selected Flow cross the signed bridge once (BAT-10)`,
      { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async t => {
      const pg = engine === "postgres" ? await startTestPostgres() : undefined;
      const matrix = await homeserver(t);
      const group = "oc_abcdef", user = "ou_abcdef";
      const host = platform === "feishu" ? "open.feishu.cn" : "open.larksuite.com";
      let external = false, visible = true, loseAnswer = true;
      const writes: { path: string; method: string; body: { uuid?: string; reply_in_thread?: boolean; content: string } }[] = [];
      const receipts = new Map<string, string>();
      const reads: string[] = [];
      const answer = (body: object) => ({ status: 200, body: JSON.stringify({ code: 0, ...body }) });
      const transport: GuardedOutsideTransport = async req => {
        const url = new URL(req.url), path = url.pathname;
        assert.equal(url.hostname, host);
        if (path.endsWith("/tenant_access_token/internal")) return answer({ tenant_access_token: lark.tenantToken, expire: 7200 });
        assert.equal(req.headers.authorization, "Bearer " + lark.tenantToken);
        if (path.endsWith("/bot/v3/info")) return answer({ bot: { activate_status: 2, app_name: "Board", open_id: lark.botUserId } });
        if (path.endsWith("/chats/" + group)) return answer({ data: { name: "Interview board", external, chat_type: "private", chat_mode: "group", tenant_key: lark.tenant } });
        if (path.endsWith("/members")) return answer({ data: { has_more: false, items: visible ? [{ member_id_type: "open_id", member_id: user, name: "Lin" }] : [] } });
        if (req.method === "GET" && path.includes("/im/v1/messages/")) {
          const mid = path.split("/").at(-1)!;
          assert.ok(["om_original", "om_child"].includes(mid), "only accepted human messages may be read");
          reads.push(mid);
          assert.equal(url.searchParams.get("user_id_type"), "open_id");
          return answer({ data: { items: [{ message_id: mid, chat_id: group, msg_type: "text", updated: mid === "om_original", deleted: false,
            sender: { sender_type: "user", id_type: "open_id", id: user, tenant_key: lark.tenant }, update_time: String(Date.now()),
            body: { content: JSON.stringify({ text: "Review request, edited in the original group" }) } }] } });
        }
        const body = req.body ? JSON.parse(req.body) : {};
        writes.push({ path, method: req.method, body });
        if (req.method !== "POST") return answer({});
        assert.equal(body.msg_type, "post");
        assert.match(body.uuid, /^[0-9a-f-]{36}$/);
        let id = receipts.get(body.uuid);
        if (!id) { id = "om_copy" + (receipts.size + 1); receipts.set(body.uuid, id); }
        if (loseAnswer) { loseAnswer = false; throw new Error("The response was interrupted after acceptance."); }
        return answer({ data: { message_id: id } });
      };
      let events!: Events, tasks!: Tasks;
      const registry: ServerModule = { manifest: { id: "privategroupfixture", testing: true, version: "1.0.0", platform: PLATFORM_API, requires: [EVENTS, TASKS] },
        start(_, services) { events = services.get(EVENTS); tasks = services.get(TASKS); return {}; } };
      const ws = await accountsServer(t, { WORKSPACE_URL: "https://workspace.test", WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "off",
        WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,automation,feishu,privategroupfixture",
        WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
        ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
      }, [...installed, registry], { outsideTransport: transport }).finally(() => { if (pg) t.after(() => pg.stop()); });
      const manager = await ws.person("pair-manager", "owner"), reader = await ws.person("member-one", "member"), outsider = await ws.person("non-member", "member");
      const call = async (op: string, args: object, as = manager) => {
        const result = await ws.capability(op, args, as);
        assert.equal(result.status, 200, op + " " + JSON.stringify(result.body)); return result.body;
      };
      const flush = async () => { for (let pass = 0; pass < 4; pass++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); } };
      const installedApp = await call(installations.create.id, { platform, appName: "Board" }), id = installedApp.installation.id;
      const config = await call(installations.update.id, { id, credentials: { appId: lark.appId, appSecret: lark.appSecret, encryptKey: lark.encryptKey, verificationToken: lark.verificationToken } });
      const callback = new URL(config.requestUrl).pathname;
      const post = async (delivery: { rawBody: string; headers: unknown }) =>
        (await ws.call("POST", callback, delivery.rawBody, { "content-type": "application/json", ...delivery.headers as Headers })).status;
      assert.equal(await post(lark.challenge("ready")), 200);
      const notify = async (event: object, eventId: string, type = "im.message.receive_v1", tenant = lark.tenant) =>
        post(lark.signed(JSON.stringify({ schema: "2.0", header: { ...lark.mention.header, event_type: type, event_id: eventId, tenant_key: tenant }, event }), String(Math.floor(Date.now() / 1000))));
      assert.equal(await notify({}, "before", "application.bot.menu_v6"), 200);
      const target = await call(ops.create.id, { platform, connection: "app", installation: id, conversationId: group });
      assert.equal(target.privatePairing, true);
      const room = await call("chat.conversation.create", { kind: "space", name: "Board", people: ["member-one"] });
      const selection = { conversation: room.id, receivePrivateText: true, recipient: { kind: "target", id: target.id }, operation: "board-pair" };
      assert.equal((await ws.capability("chat.forwardrule.create", selection, manager)).status, 403);
      const opt = await call(installations.update.id, { id, privateChannelMessages: true });
      assert.ok(opt.manifest.scopes.tenant.includes("im:message.group_msg"));
      external = true;
      assert.equal((await ws.capability("chat.forwardrule.create", selection, manager)).status, 403);
      external = false;
      assert.equal((await ws.capability("chat.forwardrule.create", selection, reader)).status, 403);
      const rule = (await call("chat.forwardrule.create", selection)).rule;
      const inbox = (await call("chat.conversation.self", {}, reader)).id;
      const flow = await call("automation.flow.create", { definition: {
        document: { dsl: "1.0.0", namespace: "default", name: "private-board", version: "1.0.0", metadata: { chatMessage: { contains: "Review" } } },
        schedule: { on: { one: { with: { type: "chat.message.created", data: { conversation: room.id, sender: "rule:" + rule.id } } } } },
        do: [{ notice: { call: "chat.message.send:2@default", with: { conversation: inbox, text: "Review requested" } } }],
      } }, reader);
      await call("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, reader);
      const ordinary = (mid: string, text: string, thread?: string, extra: object = {}) => ({
        sender: { sender_id: { open_id: user }, sender_type: "user", tenant_key: lark.tenant },
        message: { chat_id: group, chat_type: "group", message_type: "text", message_id: mid, content: JSON.stringify({ text }), create_time: String(Date.now()), ...(thread && { root_id: thread }), ...extra },
      });
      const read = async (thread?: string) => (await call("chat.message.list", { conversation: room.id, ...(thread && { thread }) }, reader)).messages;
      const incoming = ordinary("om_original", "Review request");
      assert.equal(await notify(incoming, "wrong-tenant", undefined, "unrelated"), 403);
      assert.equal(await notify(ordinary("om_child", "Early reply", "om_original"), "child"), 200);
      assert.equal(await notify(incoming, "root"), 200);
      assert.equal(await notify(incoming, "redelivered-root"), 200);
      await flush();
      assert.ok(reads.includes("om_original"));
      const originals = (await read()).filter((m: { text: string }) => m.text === "Review request, edited in the original group");
      assert.equal(originals.length, 1);
      const original = originals[0];
      assert.deepEqual(original.sender, { id: "rule:" + rule.id, kind: "app", platform, name: "Lin (" + (platform === "feishu" ? "Feishu" : "Lark") + ")" });
      assert.deepEqual((await read(original.id)).map((m: { text: string }) => m.text), ["Early reply"]);
      assert.equal((await ws.capability("chat.message.get", { conversation: room.id, message: original.id }, outsider)).status, 404);
      assert.equal((await call("chat.message.list", { conversation: inbox }, reader)).messages.filter((m: { text: string }) => m.text === "Review requested").length, 1);
      assert.equal(writes.length, 0);
      const sent = await call("chat.message.send", { conversation: room.id, thread: original.id, text: '<at user_id="all"></at> Local reply' }, reader);
      const timeout = Date.now() + 12_000;
      do { await flush(); if (writes.length < 2) await new Promise(resolve => setTimeout(resolve, 100)); }
      while (writes.length < 2 && Date.now() < timeout);
      assert.equal(receipts.size, 1);
      assert.equal(writes.length, 2);
      assert.ok(writes.every(write => write.path.endsWith("/messages/om_original/reply") && write.body.reply_in_thread === true && JSON.parse(write.body.content).zh_cn.content[0].every((node: { tag: string; text: string }) => node.tag === "text" && node.text.includes('<at user_id="all"></at> Local reply'))));
      await call("chat.message.edit", { conversation: room.id, message: sent.id, text: "Edited here" }, reader);
      await flush();
      assert.equal(writes.at(-1)?.method, "PUT");
      assert.ok(writes.at(-1)?.path.endsWith("/messages/om_copy1"));
      await call("chat.message.remove", { conversation: room.id, message: sent.id }, reader);
      await flush();
      assert.equal(writes.at(-1)?.method, "DELETE");
      await notify({ message_id: "om_original", chat_id: group, recall_time: String(Date.now()) }, "recall", "im.message.recalled_v1");
      await flush();
      assert.ok(!(await read()).some((m: { text: string }) => m.text.startsWith("Review request")));
      visible = false;
      await notify(ordinary("om_revoked", "Hidden"), "revoked");
      await flush();
      assert.ok(!(await read()).some((m: { text: string }) => m.text === "Hidden"));
    });
  }
  test(`${engine}: a signed ordinary Slack post enters its opted-in private space once and retains its original platform on forward (BRG-014, BRG-052)`,
    { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async t => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t), stand = platforms();
    let events!: Events, tasks!: Tasks;
    const observer: ServerModule = {
      manifest: { id: "privatechannelfixture", testing: true, version: "1.0.0", platform: PLATFORM_API, requires: [EVENTS, TASKS] },
      start(_, services) { events = services.get(EVENTS); tasks = services.get(TASKS); return {}; },
    };
    const ws = await accountsServer(t, {
      WORKSPACE_URL: "https://workspace.test", WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "off",
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,automation,slack,chatwebhooks,privatechannelfixture",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
    }, [...installed, observer], { outsideTransport: stand.transport }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const owner = await ws.person("space-manager", "owner"), reader = await ws.person("native-reader", "member");
    const other = await ws.person("other-member", "member");
    const call = async (id: string, input: object, actor = owner) => {
      const answer = await ws.capability(id, input, actor);
      assert.equal(answer.status, 200, id + " " + JSON.stringify(answer.body));
      return answer.body;
    };
    const mcp = async (id: string, input: object, actor = reader) => {
      const result = (await ws.mcp("tools/call", { name: toolName(id), arguments: input }, actor)).body.result;
      assert.ok(!result.isError, JSON.stringify(result)); return JSON.parse(result.content[0].text);
    };
    const flush = async () => { for (let i = 0; i < 4; i++) { await events.dispatch(); await tasks.tick(); await tasks.idle(); } };
    const made = await call(installations.create.id, { platform: "slack", installation: "T0UNIVER" });
    const id = made.installation.id;
    await call(installations.update.id, { id, credentials: { botToken: BOT_TOKEN, signingSecret: testSecret } });
    const source = await call(ops.create.id, { platform: "slack", connection: "app", installation: id, conversationId: "G0BOARD01" });
    const same = await call(ops.create.id, { platform: "slack", connection: "app", installation: id, conversationId: "C0SUPPORT" });
    const different = await call(ops.create.id, { platform: "teams", connection: "webhook", address: webhookAddresses.teams, conversation: "Blank" });
    const room = await call("chat.conversation.create", { kind: "space", name: "Private board", people: ["native-reader"] });
    const earlierNative = await call("chat.message.send", { conversation: room.id, text: "Native topic predating the pairing" }, reader);
    const pair = { conversation: room.id, recipient: { kind: "target", id: source.id }, operation: "pair-the-board-channel", receivePrivateText: true };
    assert.equal((await ws.capability("chat.forwardrule.create", pair, owner)).status, 403);
    await call(installations.update.id, { id, privateChannelMessages: true });
    assert.equal((await ws.capability("chat.forwardrule.create", pair, reader)).status, 403);
    assert.equal((await ws.capability("chat.forwardrule.create", { ...pair, recipient: { kind: "target", id: same.id } }, owner)).status, 403);
    const rule = await call("chat.forwardrule.create", pair);
    assert.equal(rule.receivePrivateText, true);
    const selectedRule = { conversation: room.id, rule: rule.rule.id, incomingOnly: true };
    assert.deepEqual((await mcp("chat.forwardrule.list", selectedRule)).rules.map((item: RuleReceipt) => item.rule.id), [rule.rule.id]);
    assert.equal((await ws.capability("chat.forwardrule.list", selectedRule, other)).status, 404);
    const inbox = await call("chat.conversation.self", {}, reader);
    assert.deepEqual((await mcp("chat.forwardrule.list", { ...selectedRule, conversation: inbox.id })).rules, []);
    const flowDefinition = {
      document: { dsl: "1.0.0", namespace: "default", name: "paired-channel", version: "1.0.0", metadata: { chatMessage: { contains: "Ask" } } },
      schedule: { on: { one: { with: { type: "chat.message.created", data: { conversation: room.id, sender: "rule:" + rule.rule.id } } } } },
      do: [{ notify: { call: "chat.message.send:2@default", with: { conversation: inbox.id, text: "A board request arrived." } } }],
    };
    const invalid = await call("automation.flow.create", { definition: { ...flowDefinition, document: { ...flowDefinition.document,
      metadata: { chatMessage: { contains: "Ask", mention: "native-review-app" } } } } }, reader);
    const invalidRevision = { id: invalid.id, revision: invalid.draftRevision };
    const findings = (await mcp("automation.flow.verify", invalidRevision)).findings;
    assert.ok(findings.some((item: { severity: string; code: string; pointer: string }) => item.severity === "error" &&
      item.code === "chat_pair_mention" && item.pointer === "/document/metadata/chatMessage/mention"));
    assert.notEqual((await ws.capability("automation.flow.turnon", invalidRevision, reader)).status, 200);
    const flow = await call("automation.flow.update", { id: invalid.id, expectedRevision: invalid.draftRevision, definition: flowDefinition }, reader);
    const flowRevision = { id: flow.id, revision: flow.draftRevision };
    await call("automation.flow.turnon", flowRevision, reader);
    const notices = async () => (await mcp("chat.message.list", { conversation: inbox.id })).messages
      .filter((msg: { text: string }) => msg.text === "A board request arrived.");

    await call("chat.message.send", { conversation: room.id, thread: earlierNative.id, text: "Ask about an unrelated native thread" }, reader);
    await flush();
    assert.equal(stand.slackPosts.length, 0, "a reply to an unpaired historical root stays inside the workspace");
    const rawWords = "Ask <@U0ADA> and <@U0ADA|Spoofed>. Copy <@UNSEEN> and <@UWRONGTEAM>.";
    const words = "Ask @Robin Lane and @Robin Lane. Copy @\u2026 and @\u2026.";
    const webhook = async (delivery: string, event: object, secret = testSecret) => {
      const body = JSON.stringify({ type: "event_callback", event_id: delivery, team_id: "T0UNIVER", is_ext_shared_channel: false,
        event: { type: "message", channel_type: "group", channel: "G0BOARD01", ...event } });
      const sig = signed(body, String(Math.floor(Date.now() / 1000)), secret);
      return (await ws.call("POST", new URL(made.requestUrl).pathname, body, { "content-type": "application/json", ...sig.headers as Headers })).status;
    };
    const incoming = (delivery: string, ts: string, text = rawWords, secret = testSecret, thread?: string) =>
      webhook(delivery, { user: "UOUTSIDE", ts, text, ...(thread && { thread_ts: thread }) }, secret);
    const revise = (delivery: string, ts: string, at: string, text?: string) => webhook(delivery, text === undefined
      ? { subtype: "message_deleted", deleted_ts: ts, event_ts: at }
      : { subtype: "message_changed", message: { type: "message", ts, user: "UOUTSIDE", edited: { user: "UOUTSIDE", ts: at }, text } });
    const stamp = () => (Date.now() / 1000).toFixed(6);
    const ts = stamp();
    assert.equal(await incoming("rule-consent-boundary", (rule.rule.createdAt / 1000).toFixed(6), "Ambiguous rule consent"), 200);
    assert.equal(await incoming("unsigned", ts, words, "another-signing-secret"), 401);
    assert.equal(await incoming("ordinary-01", ts), 200);
    assert.equal(await incoming("ordinary-01", ts), 200);
    assert.equal(await incoming("same-message-another-delivery", ts), 200);
    await flush();
    const history = () => mcp("chat.message.list", { conversation: room.id });
    assert.ok(!(await history()).messages.some((item: { text: string }) => item.text === "Ambiguous rule consent"));
    const received = (await history()).messages.filter((item: { text: string }) => item.text === words);
    assert.equal(received.length, 1);
    const original = received[0];
    assert.deepEqual(original.mentions, []);
    assert.equal(original.everyone, false);
    assert.ok(!stand.profileReads.includes("UNSEEN"), "a nonmember is never looked up in the outside directory");
    assert.deepEqual(original.sender, { id: "rule:" + rule.rule.id, kind: "app", name: "Ada Chen (Slack)", platform: "slack" });
    assert.equal((await ws.capability("chat.message.get", { conversation: room.id, message: original.id }, other)).status, 404);
    assert.equal((await notices()).length, 1, "only one matching original message starts the selected channel flow");
    assert.equal((await mcp("automation.run.list", { format: "document", flow: flow.id })).length, 1);
    assert.equal(stand.slackTexts.length, 0, "the incoming message looped back to its source");
    const target = (kind: string, id: string) => ({ recipient: { kind, id } });
    const input = { conversation: room.id, message: original.id };
    const blocked = await mcp("chat.forward.preview", { ...input, recipients: [target("target", different.id)] });
    assert.equal(blocked.destinations[0].refusal, "platform");
    const sameInput = { ...input, recipients: [target("target", same.id)] };
    const preview = await mcp("chat.forward.preview", sameInput);
    assert.equal(preview.destinations[0].text, "Ada Chen (Slack)\n" + words);
    await call("chat.message.forward", { ...sameInput, preview: preview.preview, operation: "same-platform-forward" }, reader);
    await flush();
    assert.deepEqual(stand.slackTexts, ["Ada Chen (Slack)\n" + words]);
    assert.equal(stand.slackPosts[0].parse, "none");
    assert.equal(stand.slackPosts[0].link_names, false);
    assert.deepEqual(stand.slackPosts[0].blocks, [{ type: "rich_text", elements: [{ type: "rich_text_section",
      elements: [{ type: "text", text: "Ada Chen (Slack)\n" + words }] }] }]);
    const internal = await call("chat.conversation.create", { kind: "space", name: "Internal handover", people: ["native-reader", "other-member"] });
    const toNative = { ...input, recipients: [target("conversation", internal.id)] };
    const approved = await call("chat.forward.preview", toNative, reader);
    assert.equal(approved.destinations[0].originalAuthor, "Ada Chen (Slack)");
    const native = await mcp("chat.message.forward", { ...toNative, operation: "within-the-workspace", preview: approved.preview });
    const copied = await mcp("chat.message.get", { conversation: internal.id, message: native.deliveries[0].message });
    assert.equal(copied.forwarded.authorName, "Ada Chen (Slack)");
    assert.equal(copied.text, words);
    assert.deepEqual(copied.mentions, []);
    const bounced = await mcp("chat.forward.preview", { conversation: internal.id, message: copied.id, recipients: [target("target", different.id)] });
    assert.equal(bounced.destinations[0].refusal, "platform");
    const next = await call("chat.conversation.create", { kind: "space", name: "Second handover", people: ["other-member"] });
    const second = { conversation: internal.id, message: copied.id, recipients: [target("conversation", next.id)] };
    const again = await call("chat.forward.preview", second, other);
    const sent = await mcp("chat.message.forward", { ...second, preview: again.preview, operation: "second-native-forward" }, other);
    const address = { conversation: next.id, message: sent.deliveries[0].message };
    const asOwner = await call("chat.message.get", address);
    assert.deepEqual(asOwner.forwarded, copied.forwarded);
    assert.deepEqual(asOwner.forwarded.source, { conversation: room.id, message: original.id });
    const { source: _link, ...visible } = copied.forwarded;
    assert.deepEqual((await mcp("chat.message.get", address, other)).forwarded, visible);
    const audit = await ws.database.work.audit.list({ workspace: "default", capability: "chat.message.forward", limit: 20 });
    const recorded = audit.find(row => row.operationId === "second-native-forward" && row.operation?.ending === "sent");
    assert.equal(recorded?.operation?.parent?.id, internal.id);
    assert.equal(recorded?.operation?.resource?.id, copied.id);
    // Earlier sends recorded the selected copy as their origin. Exercise the stored shape through a real third send.
    const older = await call("chat.message.send", { conversation: internal.id, text: words }, other);
    await ws.database.chat.bindForward("default", "other-member", "older-copy", "previous-preview");
    await ws.database.chat.recordForward("default", "other-member", "older-copy", { address: "room:" + internal.id, message: older.id,
      origin: { platform: "slack", conversation: internal.id, message: copied.id, conversationName: internal.name,
        authorName: copied.forwarded.authorName, sentAt: copied.sentAt } });
    const olderAddress = { conversation: internal.id, message: older.id };
    assert.deepEqual((await call("chat.message.get", olderAddress)).forwarded, copied.forwarded);
    assert.deepEqual((await mcp("chat.message.get", olderAddress, other)).forwarded, visible);
    const olderTimeline = await mcp("chat.message.list", { conversation: internal.id }, other);
    assert.deepEqual(olderTimeline.messages.find((entry: { id: string }) => entry.id === older.id).forwarded, visible);
    const olderInput = { ...second, message: older.id };
    const olderPreview = await call("chat.forward.preview", olderInput, other);
    const resent = await mcp("chat.message.forward", { ...olderInput, preview: olderPreview.preview, operation: "forward-older-copy" }, other);
    const recovered = await call("chat.message.get", { conversation: next.id, message: resent.deliveries[0].message });
    assert.deepEqual(recovered.forwarded, copied.forwarded);
    // A signed reply may be delivered before its root. It never becomes a main-timeline post.
    const pastRoot = stamp();
    const childTs = Math.floor(Date.now() / 1000 + 1) + ".000010";
    const child = () => incoming("early-child", childTs, "Early private reply", testSecret, pastRoot);
    assert.equal(await child(), 200);
    await flush();
    assert.ok(!(await history()).messages.some((item: { text: string }) => item.text === "Early private reply"));
    await incoming("later-root", pastRoot, "Parent for the early reply");
    await flush();
    const root = (await history()).messages.find((item: { text: string }) => item.text === "Parent for the early reply");
    assert.ok(root);
    const replies = async (parent: string) => (await mcp("chat.message.list", { conversation: room.id, thread: parent })).messages as { text: string; id: string }[];
    assert.deepEqual((await replies(root.id)).map(item => item.text), ["Early private reply"]);
    await child();
    await incoming("early-redelivery", childTs, "Early private reply", testSecret, pastRoot);
    await flush();
    assert.equal((await replies(root.id)).length, 1);
    assert.equal(stand.slackPosts.length, 1, "neither incoming post echoed to Slack");
    const revisionTime = Math.floor(Date.now() / 1000) + 3;
    const firstEdit = revisionTime + ".000001", secondEdit = revisionTime + ".000002", removed = revisionTime + ".000003";
    const childId = (await replies(root.id))[0].id;
    const detail = (message: string) => mcp("chat.message.get", { conversation: room.id, message });
    await revise("edit-child", childTs, secondEdit, "Updated <@U0ADA>");
    await flush();
    assert.equal((await detail(childId)).text, "Updated @Robin Lane");
    await revise("earlier-edit-child", childTs, firstEdit, "Stale text");
    await revise("retry-edit-child", childTs, secondEdit, "Updated <@U0ADA>");
    await flush();
    assert.deepEqual((await replies(root.id)).map(item => item.text), ["Updated @Robin Lane"]);
    const lateOriginal = revisionTime + ".000000";
    await revise("early-edit", lateOriginal, firstEdit, "Edited before arrival");
    await flush();
    await incoming("late-original", lateOriginal, "Original before edit", testSecret, pastRoot);
    await flush();
    assert.ok((await replies(root.id)).some(item => item.text === "Edited before arrival"));
    await revise("remove-child", childTs, removed);
    await flush();
    await revise("edit-after-remove", childTs, revisionTime + ".000004", "Never restored");
    await flush();
    assert.equal((await detail(childId)).text, "");
    assert.ok((await detail(childId)).removed);
    assert.equal(stand.slackPosts.length, 1, "revisions never send the incoming text back");
    stand.loseNextPostAnswer();
    const nativeReply = await call("chat.message.send", { conversation: room.id, thread: root.id, text: "Native reply to Slack root" }, reader);
    await flush();
    assert.equal(stand.slackPosts.at(-1)?.channel, "G0BOARD01");
    assert.equal(stand.slackPosts.at(-1)?.thread_ts, pastRoot);
    assert.deepEqual(stand.receiptLookups, ["conversations.replies", "conversations.replies"]);
    stand.loseNextPostAnswer(true);
    const nativeRoot = await call("chat.message.send", { conversation: room.id, text: "Parent from native Chat" }, reader);
    await flush();
    const posted = stand.slackPosts.at(-1)!;
    assert.ok(posted.text.includes("Parent from native Chat"));
    assert.equal(posted.thread_ts, undefined);
    const recoveryDeadline = Date.now() + 10_000;
    while (stand.receiptLookups.length < 5 && Date.now() < recoveryDeadline) { await new Promise(resolve => setTimeout(resolve, 100)); await flush(); }
    assert.deepEqual(stand.receiptLookups.slice(2), ["conversations.history", "conversations.history", "conversations.history"]);
    assert.equal(stand.slackPosts.length, 3, "a retry reads back the posted root without posting a second time");
    await revise("delete-native-through-slack", posted.ts, revisionTime + ".000005");
    await flush();
    assert.equal((await detail(nativeRoot.id)).text, "Parent from native Chat");
    const replyTs = Math.floor(Date.now() / 1000 + 1) + ".000020";
    await incoming("reply-to-accepted-native-root", replyTs, "Slack reply to native root", testSecret, posted.ts);
    await flush();
    assert.deepEqual((await replies(nativeRoot.id)).map(item => item.text), ["Slack reply to native root"]);
    assert.equal(stand.slackPosts.length, 3);
    assert.ok(!(await history()).messages.some((item: { text: string }) => ["Early private reply", "Slack reply to native root"].includes(item.text)));
    const replyOutside = stand.slackPosts[1].ts;
    await call("chat.message.edit", { conversation: room.id, message: nativeReply.id, text: "Edited reply in native Chat" }, reader);
    await flush();
    assert.equal(stand.slackPosts[1].text.split("\n").at(-1), "Edited reply in native Chat");
    assert.equal(stand.slackPosts[1].thread_ts, pastRoot);
    await call("chat.message.edit", { conversation: room.id, message: nativeRoot.id, text: "First native edit" }, reader);
    stand.duringRevision(async () => { await call("chat.message.edit", { conversation: room.id, message: nativeRoot.id, text: "Final native wording" }, reader); });
    await flush();
    const settle = Date.now() + 12_000;
    while (!posted.text.endsWith("Final native wording") && Date.now() < settle) { await new Promise(resolve => setTimeout(resolve, 100)); await flush(); }
    assert.ok(posted.text.endsWith("Final native wording"));
    assert.ok(stand.revisions.some(entry => entry.ts === posted.ts && entry.text?.endsWith("First native edit")));
    assert.equal(stand.revisions[0].ts, replyOutside);
    assert.ok(stand.revisions.every(entry => entry.channel === "G0BOARD01" && entry.method === "chat.update"));
    stand.loseNextRevisionAnswer();
    await call("chat.message.remove", { conversation: room.id, message: nativeReply.id }, reader);
    await flush();
    assert.ok(stand.revisions.some(entry => entry.method === "chat.delete" && entry.ts === replyOutside));
    const removalReceipt = async () => (await ws.database.work.audit.list({ workspace: "default", capability: "chat.message.remove", resource: nativeReply.id, limit: 10 }))
      .filter(entry => entry.actor.kind === "system" && entry.operation?.ending === "sent");
    const removalDeadline = Date.now() + 12_000;
    while (!(await removalReceipt()).length && Date.now() < removalDeadline) { await new Promise(resolve => setTimeout(resolve, 100)); await flush(); }
    const auditEntry = (await removalReceipt())[0];
    assert.deepEqual(auditEntry?.operation?.recipients, ["outside:" + source.id]);
    assert.equal(auditEntry?.operation?.onBehalfOf, "space-manager");
    assert.equal(stand.revisions.filter(entry => entry.method === "chat.delete" && entry.ts === replyOutside).length, 1);
    assert.equal(stand.slackPosts.length, 3, "updates and removal always address an earlier post");
    const holding = await call("automation.flow.create", { definition: {
      document: { dsl: "1.0.0", namespace: "default", name: "held-board", version: "1.0.0", metadata: { chatMessage: { contains: "Pending approval" } } },
      schedule: { on: { one: { with: { type: "chat.message.created", data: { conversation: room.id, sender: "rule:" + rule.rule.id } } } } },
      do: [{ reply: { listen: { to: { one: { with: { type: "chat.message.created", data: { conversation: inbox.id } } } } } } },
        { notify: { call: "chat.message.send:2@default", with: { conversation: inbox.id, text: "Old pairing delivered" } } }],
    } }, reader);
    await call("automation.flow.turnon", { id: holding.id, revision: holding.draftRevision }, reader);
    await incoming("before-rule-reactivates", stamp(), "Pending approval");
    await flush();
    const heldRuns = () => mcp("automation.run.list", { format: "document", flow: holding.id });
    assert.deepEqual((await heldRuns()).map((run: { state: string }) => run.state), ["waiting"]);
    const pause = await call("chat.forwardrule.pause", { rule: rule.rule.id, expectedVersion: rule.version });
    assert.deepEqual((await mcp("chat.forwardrule.list", selectedRule)).rules, []);
    assert.ok((await mcp("automation.flow.verify", flowRevision)).findings.some((finding: { code: string }) => finding.code === "chat_pair"));
    await incoming("during-pause", stamp(), "Ask during pause", testSecret, pastRoot);
    await flush();
    const beforePause = stand.revisions.length;
    await call("chat.message.edit", { conversation: room.id, message: nativeRoot.id, text: "Do not release while paused" }, reader);
    await flush();
    assert.equal(stand.revisions.length, beforePause);
    const resumed = await call("chat.forwardrule.resume", { rule: rule.rule.id, expectedVersion: pause.version });
    assert.equal(resumed.rule.state, "active");
    await call("chat.message.send", { conversation: inbox.id, text: "Release waiting steps" }, reader);
    await flush();
    assert.deepEqual((await heldRuns()).map((run: { state: string }) => run.state), ["failed"]);
    assert.ok(!(await mcp("chat.message.list", { conversation: inbox.id })).messages.some((entry: { text: string }) => entry.text === "Old pairing delivered"));
    assert.equal((await notices()).length, 1);
    stand.limitNextPost();
    for (const word of ["First after resume", "Second after resume"])
      await call("chat.message.send", { conversation: room.id, thread: root.id, text: word }, reader);
    await flush();
    assert.equal(stand.slackPosts.length, 3, "the later reply cannot overtake the rate-limited one");
    const deadline = Date.now() + 10_000;
    while (stand.slackPosts.length < 5 && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 100)); await flush(); }
    assert.deepEqual(stand.slackPosts.slice(3).map(item => [item.thread_ts, item.text.split("\n").at(-1)]),
      [[pastRoot, "First after resume"], [pastRoot, "Second after resume"]]);
    assert.ok(!(await replies(root.id)).some(item => item.text === "Ask during pause"));
    assert.equal(await incoming("shared-before-release", stamp(), "Private after rescope"), 200);
    stand.setSharedRoster(true);
    await flush();
    assert.ok(!(await history()).messages.some((item: { text: string }) => item.text === "Private after rescope"));
    stand.setSharedRoster(false);
    await incoming("before-install-reactivates", stamp(), "Pending approval from the old installation consent");
    await flush();
    assert.deepEqual((await heldRuns()).map((run: { state: string }) => run.state).sort(), ["failed", "waiting"]);
    const earlier = stamp();
    assert.equal(await incoming("profile-withdrawn", earlier, "Withdrawn"), 200);
    await call(installations.update.id, { id, privateChannelMessages: false });
    assert.deepEqual((await mcp("chat.forwardrule.list", selectedRule)).rules, []);
    await call(installations.update.id, { id, privateChannelMessages: true });
    await call("chat.message.send", { conversation: inbox.id, text: "Release after installation reactivation" }, reader);
    await flush();
    assert.deepEqual((await heldRuns()).map((run: { state: string }) => run.state), ["failed", "failed"]);
    assert.ok(!(await mcp("chat.message.list", { conversation: inbox.id })).messages.some((entry: { text: string }) => entry.text === "Old pairing delivered"));
    const since = (await ws.database.chatPlatforms.installation("default", id))?.privateChannelSince;
    assert.ok(since, "the installation recorded the new consent time");
    assert.equal(await incoming("install-consent-boundary", (since / 1000).toFixed(6), "Ambiguous profile consent"), 200);
    assert.equal(await incoming("late-before-consent", earlier, "Authored under old consent"), 200);
    await flush();
    assert.ok(!(await history()).messages.some((item: { text: string }) => ["Withdrawn", "Authored under old consent", "Ambiguous profile consent"].includes(item.text)));
    const full = "x".repeat(4096 - "<@U0ADA>".length);
    assert.equal(await incoming("fits-before-name-expansion", stamp(), full + "<@U0ADA>", testSecret, pastRoot), 200);
    await flush();
    assert.ok((await replies(root.id)).some(item => item.text === full + "@\u2026"), "name expansion preserves all the original prose at the Chat size limit");
    assert.equal(await incoming("peer-removed", stamp(), "Before final delivery <@U0ADA>.", testSecret, pastRoot), 200);
    const peerReads = stand.removePeerBeforeMatrixPost();
    await flush();
    assert.equal(peerReads(), 2);
    assert.ok(!(await replies(root.id)).some(item => item.text.includes("Before final delivery")), "a withdrawn member's display name is never released");
    assert.equal(await incoming("member-removed", stamp(), "No longer in the private channel", testSecret, pastRoot), 200);
    const authorReads = stand.removeBoardAuthorBeforeMatrixPost();
    await flush();
    assert.equal(authorReads(), 2, "withdraw during the final Matrix-facing authorization");
    assert.ok(!(await replies(root.id)).some(item => item.text === "No longer in the private channel"));
    const beforeRemoval = stand.slackPosts.length;
    await call("chat.message.send", { conversation: room.id, thread: nativeRoot.id, text: "Blocked if the root disappears" }, reader);
    const reads = stand.duringSecondChannelRead(async () => { await call("chat.message.remove", { conversation: room.id, message: nativeRoot.id }, reader); });
    await flush();
    assert.equal(reads(), 2, "remove the native root during Slack authorization immediately before the post");
    assert.equal(stand.slackPosts.length, beforeRemoval, "no bytes leave for the removed native thread");
    const pairedRoom = await call("chat.conversation.create", { kind: "space", name: "Two private boards", people: ["native-reader"] });
    stand.addPrivateChannel("G0FIRST", "first-board");
    stand.addPrivateChannel("G0SECOND", "second-board");
    const firstBoard = await call(ops.create.id, { platform: "slack", connection: "app", installation: id, conversationId: "G0FIRST" });
    const another = await call(ops.create.id, { platform: "slack", connection: "app", installation: id, conversationId: "G0SECOND" });
    for (const board of [firstBoard, another])
      await call("chat.forwardrule.create", { ...pair, conversation: pairedRoom.id, operation: "pair-" + board.id, recipient: { kind: "target", id: board.id } });
    const shared = await call("chat.message.send", { conversation: pairedRoom.id, text: "A post for both private boards" }, reader);
    await flush();
    const rules = await ws.database.chat.forwardingRules("default", pairedRoom.id, "", 10);
    const copies = rules.map(row => stand.slackPosts.find(post => post.channel === row.incoming?.conversation && post.text.endsWith("A post for both private boards")));
    assert.equal(copies.length, 2);
    assert.ok(copies[0] && copies[1]);
    stand.removeRemoteCopy(copies[0].ts);
    await call("chat.message.edit", { conversation: pairedRoom.id, message: shared.id, text: "Still synchronized with the remaining board" }, reader);
    await flush();
    assert.ok(copies[1].text.endsWith("Still synchronized with the remaining board"));
    assert.ok(!stand.revisions.some(entry => entry.ts === copies[0]!.ts));
    const successful = (await ws.database.work.audit.list({ workspace: "default", capability: "chat.message.edit", resource: shared.id, limit: 10 }))
      .filter(entry => entry.actor.kind === "system" && entry.operation?.ending === "sent");
    assert.deepEqual(successful.map(entry => entry.operation?.recipients), [["outside:" + rules[1].rule.recipients[0].id]]);
    const logs = await ws.database.work.outbox.list({ workspace: "default", type: chatPlatformEvents.privateMessage.type, limit: 100 });
    assert.ok(logs.length >= 2);
    for (const logged of logs) assert.deepEqual(Object.keys(logged.data as object).sort(), ["delivery", "installation"]);
  });

  test(`${engine}: BRG-040 personal Slack mentions start the selected Flow once and lose authority on unlink`,
    { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async t => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const stand = platforms();
    let events!: Events, tasks!: Tasks, secrets!: SecretStore, platformRegistry!: { get(id: string): ChatPlatform | undefined };
    const observer: ServerModule = {
      manifest: { id: "mentionsourcefixture", platform: 1, version: "1.0.0", testing: true, requires: [EVENTS, TASKS, SECRETS, CHAT_PLATFORMS] },
      start(_, services) { events = services.get(EVENTS); tasks = services.get(TASKS); secrets = services.get(SECRETS); platformRegistry = services.get(CHAT_PLATFORMS); return {}; },
    };
    const ws = await accountsServer(t, {
      WORKSPACE_URL: "https://workspace.test", WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "off",
      WORKSPACE_MODULES: "organization,authorization,files,drive,automation,chat,slack,chatwebhooks,mentionsourcefixture",
      ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
    }, [...installed, observer], { outsideTransport: stand.transport }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const ada = await ws.person("ada", "owner"), bob = await ws.person("bob", "member");
    const call = async (id: string, input: object, who: Headers = ada) => {
      const result = await ws.capability(id, input, who);
      assert.equal(result.status, 200, id + " " + JSON.stringify(result.body));
      return result.body;
    };
    const mcp = async (id: string, input: object, who: Headers = ada) => {
      const result = await ws.mcp("tools/call", { name: toolName(id), arguments: input }, who);
      assert.ok(!result.body.result.isError, JSON.stringify(result.body));
      return JSON.parse(result.body.result.content[0].text);
    };
    const made = await call(installations.create.id, { platform: "slack", installation: "T0UNIVER" });
    const local = made.installation.id;
    await call(installations.update.id, { id: local, credentials: { botToken: BOT_TOKEN, signingSecret: testSecret } });
    const source = await call(ops.create.id, { platform: "slack", connection: "app", installation: local, conversationId: "C0SALES01" });
    const other = await call(ops.create.id, { platform: "slack", connection: "app", installation: local, conversationId: "C0SUPPORT" });
    const dest = await call(ops.create.id, { platform: "teams", connection: "webhook", address: webhookAddresses.teams, conversation: "Dispatch" });
    const list = ownMentionCapabilities.list.id, match = ownMentionCapabilities.match.id;
    assert.deepEqual(await call(list, {}), []);
    const speaker = { platform: "slack", workspace: "T0UNIVER", user: "U0ADA" };
    const token = randomBytes(32).toString("base64url"), hash = createHash("sha256").update(token).digest("hex");
    await ws.database.chatPlatforms.issueLinkAddress(hash, { organization: "default", speaker, expiresAt: Date.now() + 60_000 });
    await ws.database.platformGrants.bindAddress(hash, local);
    const offered = await ws.call("POST", routes.platformLinkRequest, { token }, ada);
    assert.equal(offered.status, 200);
    const grant = await ws.call("POST", routes.platformLinkConfirm, { token, selected: [{ index: 0, duration: "P1D" }] }, { ...ada, "if-match": String(offered.headers.etag) });
    assert.equal(grant.status, 204);
    assert.deepEqual((await mcp(list, {})).map((s: { id: string }) => s.id).sort(), [source.id, other.id].sort());
    assert.deepEqual(await call(list, {}, bob), []);
    const program = await ws.app("Read one linked conversation", ada, { scope: "read", items: [
      { type: authorizationDetailType, actions: ["read"], resource: { kind: "identity.account" } },
      { type: authorizationDetailType, actions: ["read"], resource: { kind: "chat.target", id: source.id } },
    ] });
    assert.deepEqual((await mcp(list, {}, program.headers)).map((entry: { id: string }) => entry.id), [source.id]);
    assert.equal((await call(ownMentionCapabilities.get.id, { target: source.id }, program.headers)).id, source.id);
    assert.notEqual((await ws.capability(ownMentionCapabilities.get.id, { target: other.id }, program.headers)).status, 200);
    const definition = { document: { dsl: "1.0.0", namespace: "default", name: "my-mentions", version: "1.0.0", metadata: { ownMention: { target: source.id, contains: "quote" } } },
      schedule: { on: { one: { with: { type: ownMentionReceived } } } },
      do: [{ notify: { call: "chat.flowmessage.send:1@default", with: { text: "Quote arrived", recipients: [{ kind: "target", id: dest.id }] } } }] };
    const flow = await call("automation.flow.create", { definition });
    const post = async (eventId: string, words: string, channel = "C0SALES01", type = "app_mention") => {
      const body = JSON.stringify({ ...mention, team_id: speaker.workspace, event_id: eventId,
        event: { ...mention.event, type, user_team: speaker.workspace, user: speaker.user, text: "<@U0BOT> " + words, channel } });
      const signedMessage = signed(body, String(Math.floor(Date.now() / 1000)));
      const answer = await ws.call("POST", new URL(made.requestUrl).pathname, body, { "content-type": "application/json", ...signedMessage.headers as Headers });
      assert.equal(answer.status, 200);
    };
    // The worker has not seen this committed occurrence when the person enables the Flow.
    await post("before-opt-in", "quote before activation");
    const [before] = await events.list({ workspace: "default", type: ownMentionReceived, limit: 1 });
    await call("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
    await post("outside-filter", "unrelated");
    await post("outside-room", "QUOTE hidden", "C0SUPPORT");
    await post("outside-ordinary", "QUOTE ordinary", "C0SALES01", "message");
    const privateAmount = "USD 4,830.27";
    await post("outside-match", "QUOTE private amount " + privateAmount);
    await post("outside-match", "QUOTE private amount " + privateAmount);
    const entries = await events.list({ workspace: "default", type: ownMentionReceived, limit: 10 });
    assert.equal(entries.length, 4);
    const hits = [];
    for (const event of entries) {
      assert.deepEqual(Object.keys(event.data as object), ["receipt"]);
      const input = { target: source.id, event: event.id, contains: "quote" };
      if (event.id !== before.id && (await mcp(match, input)).matched) hits.push(input);
      assert.deepEqual(await call(match, input, bob), { matched: false });
    }
    assert.equal(hits.length, 1);
    const posts = () => stand.posts.filter(post => JSON.stringify(post.body).includes("Quote arrived"));
    // The target webhook and the Flow record finish independently. Inspect the final public record and the delivered message.
    const run = await t.waitFor(async () => {
      await events.dispatch();
      await tasks.tick();
      assert.equal(posts().length, 1);
      const runs = await call("automation.run.list", { format: "document", flow: flow.id });
      assert.equal(runs.length, 1);
      const view = await call("automation.run.get", { id: runs[0].id });
      assert.equal(view.state, "done");
      return view;
    }, { interval: 15, timeout: 10_000 });
    assert.ok(!JSON.stringify(posts()).includes(privateAmount));
    const shown = JSON.stringify(run);
    assert.ok(!shown.includes(privateAmount));
    assert.doesNotMatch(shown, /U0ADA|delegation/);
    assert.equal(run.event, hits[0].event);
    const platform = platformRegistry.get("slack")!;
    const connect = platform.connect.bind(platform);
    const membershipOnly = t.mock.method(platform, "connect", (bot?: string) => {
      const connector = connect(bot);
      return { ...connector, speakerSigned: false, membership: () => connector.identify(), member: () => true };
    });
    try {
      // The membership check succeeds, but the connector does not vouch for who wrote this message.
      await post("membership-only", "quote outside the personal grant");
      const raw = await events.list({ workspace: "default", type: chatPlatformEvents.mention.type, limit: 20 });
      assert.ok(raw.some(entry => (entry.data as { deliveryId: string }).deliveryId === "membership-only"));
      assert.equal((await events.list({ workspace: "default", type: ownMentionReceived, limit: 10 })).length, entries.length);
      assert.deepEqual(await mcp(list, {}), []);
      assert.deepEqual(await mcp(match, hits[0]), { matched: false });
    } finally { membershipOnly.mock.restore(); }
    async function interceptDelivery(id: string, change: () => Promise<void>) {
      const denied = async () => (await tasks.list({ workspace: "default", limit: 200 }))
        .filter(task => task.kind === "identity.platform.target.send" && (task.output as { why?: string } | undefined)?.why === "not_allowed").length;
      const prior = await denied();
      let waiting = false, resume!: () => void;
      const gate = new Promise<void>(resolve => { resume = resolve; });
      const read = secrets.read.bind(secrets);
      const held = t.mock.method(secrets, "read", async (id: string) => {
        const value = await read(id);
        if (value === webhookAddresses.teams) { waiting = true; await gate; }
        return value;
      });
      try {
        await post(id, "quote withdrawn");
        await t.waitFor(async () => { await events.dispatch(); await tasks.tick(); assert.ok(waiting); }, { interval: 15, timeout: 10_000 });
        await change();
      } finally { resume(); held.mock.restore(); }
      await t.waitFor(async () => { await tasks.tick(); assert.equal(await denied(), prior + 1); }, { interval: 15, timeout: 10_000 });
      assert.equal(posts().length, 1);
    }
    await interceptDelivery("queued-before-reactivation", async () => {
      await call("automation.flow.turnoff", { id: flow.id });
      await call("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
    });
    await interceptDelivery("queued-before-unlink", async () => { await call("identity.platform.link.remove", { speaker }); });
    assert.deepEqual(await mcp(list, {}), []);
    assert.deepEqual(await mcp(match, hits[0]), { matched: false });
    assert.equal(posts().length, 1);
  });

  test(`${engine}: BAT-01, BAT-02 and BAT-04 to BAT-08: native forwarding, private flow fields, previews, outside delivery and target administration over HTTP and MCP`,
    { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
      const pg = engine === "postgres" ? await startTestPostgres() : undefined;
      const matrix = await homeserver(t);
      const stand = platforms();
      const lines: string[] = [];
      const log = createLogger({ level: "debug", format: "json", write: line => { lines.push(line); } });
      // Forward's check at sending (BR3) asks the port itself.
      let port: () => ChatTargets | undefined = () => undefined;
      let tasks!: Tasks;
      let bus!: Events;
      let secrets!: SecretStore;
      const asker: ServerModule = {
        manifest: { id: "targetsfixture", version: "0.1.0", platform: PLATFORM_API, testing: true, requires: [TASKS, EVENTS, SECRETS], optional: [CHAT_TARGETS] },
        start(_context, services) { port = () => services.find(CHAT_TARGETS); tasks = services.get(TASKS); bus = services.get(EVENTS); secrets = services.get(SECRETS); return {}; },
      };
      const ws = await accountsServer(t, {
        WORKSPACE_URL: "https://workspace.example.test",
        WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,exchange,automation,chat,notifications,slack,feishu,chatwebhooks,targetsfixture", WORKSPACE_TESTING: "1",
        // Queued sends run when the test says, so that what changes between queueing and running is seen.
        WORKSPACE_WORKER: "off", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
        WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
        ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
      }, [...installed, asker], { log, outsideTransport: stand.transport }).finally(() => { if (pg) t.after(() => pg.stop()); });
      const { capability, mcp, person, database } = ws;
      const ada = await person("ada", "owner"), grace = await person("grace", "member"), bob = await person("bob", "member"), hedy = await person("hedy", "guest");
      await database.organization.putGroup({ workspace: "default", id: "sales", name: "Sales", createdAt: 1 });
      await database.organization.addGroupMember("default", "sales", "user", "grace");
      await database.organization.putGroup({ workspace: "default", id: "board", name: "Board", createdAt: 1 });

      const answers: unknown[] = [];
      const call = async (id: string, input: object, who: Headers = ada) => {
        const result = await capability(id, input, who);
        answers.push(result.body);
        return result;
      };
      const ok = async <T>(id: string, input: object, who: Headers = ada) => {
        const result = await call(id, input, who);
        assert.equal(result.status, 200, `${id}: ${JSON.stringify(result.body)}`);
        return result.body as T;
      };

      // Only an administrator manages targets.
      assert.equal((await call(ops.list.id, {}, grace)).status, 403);
      assert.equal((await call(ops.webhooks.id, {}, hedy)).status, 403);
      const webhooks = await ok<{ platform: string; name: string; secrets: { id: string }[]; can: object }[]>(ops.webhooks.id, {});
      assert.deepEqual(webhooks.map(entry => entry.platform), ["slack", "teams", "googlechat", "discord", "feishu", "lark"]);
      assert.ok(webhooks.every(entry => JSON.stringify(entry.can) === JSON.stringify(webhookAbilities)));

      // An address is taken only on its platform's own HTTPS host (BRG-001).
      for (const [platform, address] of [["slack", webhookAddresses.feishu], ["feishu", "http://open.feishu.cn/open-apis/bot/v2/hook/x"],
        ["discord", "https://discord.com.attacker.example/api/webhooks/123456789012345678/x"], ["googlechat", "https://127.0.0.1/v1/spaces/A/messages?key=k&token=t"]] as const) {
        const refused = await call(ops.create.id, { platform, connection: "webhook", address, conversation: "Sales" });
        assert.equal(refused.status, 400, `${platform} took ${address}`);
      }
      assert.equal((await call(ops.create.id, { platform: "slack", connection: "webhook", address: webhookAddresses.slack, conversation: "Sales", secrets: { signingSecret: "x" } })).status, 400);
      assert.equal((await call(ops.create.id, { platform: "slack", connection: "webhook", address: webhookAddresses.slack })).status, 400);

      // A webhook of each of the five platforms, named as people will see it.
      const made: Record<string, AdministeredTarget> = {};
      for (const [platform, name] of [["slack", "Sales"], ["teams", "Sales"], ["googlechat", "Sales"], ["discord", "Sales"]] as const) {
        made[platform] = await ok<AdministeredTarget>(ops.create.id, { platform, connection: "webhook", address: webhookAddresses[platform], conversation: name });
      }
      made.feishu = await ok<AdministeredTarget>(ops.create.id, { platform: "feishu", connection: "webhook", address: webhookAddresses.feishu, secrets: { signingSecret: SIGNING },
        conversation: "Sales", audience: { who: "groups", groups: ["sales"] } });
      assert.equal(made.feishu.display.platform, "Feishu");
      assert.deepEqual(made.feishu.display, { platform: "Feishu", conversation: "Sales" });
      assert.deepEqual(made.feishu.secrets, [{ id: "address", set: true }, { id: "signingSecret", set: true }]);
      for (const target of Object.values(made)) {
        assert.deepEqual(target.can, webhookAbilities, "a webhook offers only sending");
        assert.equal(target.connection, "webhook");
      }
      // Two targets shown alike are refused; a name that tells them apart is taken. One address is one target, however written.
      assert.equal((await call(ops.create.id, { platform: "feishu", connection: "webhook", address: webhookAddresses.feishu, conversation: "sales" })).status, 409);
      const shouted = webhookAddresses.feishu.replace("open.feishu.cn", "OPEN.Feishu.CN");
      assert.equal((await call(ops.create.id, { platform: "feishu", connection: "webhook", address: ` ${shouted} `, conversation: "Sales again" })).status, 409);
      assert.equal((await call(ops.create.id, { platform: "feishu", connection: "webhook", address: webhookAddresses.feishu, conversation: "Board", audience: { who: "groups", groups: ["nobody"] } })).status, 400,
        "a group of the audience is one of the organization's");
      const rules = await ok<AdministeredTarget>(ops.create.id, { platform: "lark", connection: "webhook", address: webhookAddresses.lark, conversation: "Board", audience: { who: "rules" } });
      assert.equal((await call(ops.update.id, { id: rules.id, audience: { who: "everyone", groups: ["sales"] } })).status, 400);

      // Send test message: sent, as each platform takes it, within the platform's rate: Slack takes one a second from a webhook.
      assert.deepEqual(await ok<TargetSent>(ops.test.id, { id: made.slack.id }), { sent: true });
      const again = await ok<TargetSent>(ops.test.id, { id: made.slack.id });
      assert.equal(again.sent === false && again.why, "rate_limited");
      for (const target of Object.values(made).filter(item => item.platform !== "slack")) {
        assert.deepEqual(await ok<TargetSent>(ops.test.id, { id: target.id }), { sent: true }, target.platform);
      }
      // Another webhook of the same Google Chat space is another target, and shares the space's one message a second.
      const sameSpace = await ok<AdministeredTarget>(ops.create.id, { platform: "googlechat", connection: "webhook", address: webhookAddresses["googlechat"] + "-two", conversation: "Sales two" });
      await ok<TargetSent>(ops.test.id, { id: made["googlechat"].id });
      const shared = await ok<TargetSent>(ops.test.id, { id: sameSpace.id });
      assert.equal(shared.sent === false && shared.why, "rate_limited");
      assert.deepEqual(await ok(ops.remove.id, { id: sameSpace.id }), { removed: true });
      const feishuPost = stand.posts.find(post => post.url === webhookAddresses.feishu)!.body;
      assert.deepEqual(feishuPost.content, { post: { zh_cn: { title: "", content: [[{ tag: "text", text: "This is a test message from Open Workspace. Messages sent from the workspace to Feishu · Sales arrive here." }]] } } });
      assert.ok(stand.posts.some(post => post.url === webhookAddresses.discord + "?wait=true"));

      // BAT-04: a removed webhook is said in words, and kept as the target's last test.
      stand.removed.add("discord");
      const removed = await ok<TargetSent>(ops.test.id, { id: made.discord.id });
      assert.deepEqual(removed, { sent: false, why: "removed", reason: "The webhook or the conversation was removed on the platform." });
      const listed = await ok<AdministeredTarget[]>(ops.list.id, {});
      assert.equal(listed.find(entry => entry.id === made.discord.id)?.tested?.why, "removed");
      stand.removed.add("feishu");
      assert.equal((await ok<TargetSent & { why?: string }>(ops.test.id, { id: made.feishu.id })).why, "removed");
      // A webhook its last test found removed is offered to nobody, until a test finds it again.
      const offered = async (who: Headers) => (await ok<{ results: Recipient[] }>("chat.recipient.search", { kinds: ["target"], limit: 50 }, who)).results.map(entry => entry.name);
      assert.ok(!(await offered(grace)).includes("Feishu · Sales"));
      stand.removed.delete("feishu");
      assert.deepEqual(await ok<TargetSent>(ops.test.id, { id: made.feishu.id }), { sent: true });
      assert.ok((await offered(grace)).includes("Feishu · Sales"));
      // A replaced address forgets the last test.
      const replaced = await ok<AdministeredTarget>(ops.update.id, { id: made.discord.id, address: webhookAddresses.discord, conversation: "Sales floor" });
      assert.equal(replaced.tested, undefined);
      assert.equal(replaced.display.conversation, "Sales floor");
      assert.equal((await call(ops.update.id, { id: made.discord.id, address: webhookAddresses.teams })).status, 400);

      // An app's channel, from a pasted link and found by name (BRG-002), with what Slack's connector declares (BRG-003).
      const installation = (await ok<{ installation: { id: string } }>(installations.create.id, { platform: "slack", installation: "T0UNIVER", appName: "Open Workspace" })).installation.id;
      await ok(installations.update.id, { id: installation, credentials: { signingSecret: "test-only-signing", botToken: BOT_TOKEN } });
      assert.equal((await call(ops.create.id, { platform: "slack", connection: "app", installation, link: "https://app.slack.com/client/T0OTHER/C0SALES01" })).status, 400);
      assert.equal((await call(ops.create.id, { platform: "slack", connection: "app", installation, link: "https://example.com/archives/C0SALES01" })).status, 400);
      // Nothing a link says is believed: Slack's answer for the channel says its team, and whether it is Slack Connect.
      const refusedChannel = async (input: object) => (await call(ops.create.id, { platform: "slack", connection: "app", installation, ...input })).body as { code: string; message: string };
      assert.match((await refusedChannel({ link: "https://univer.slack.com/archives/C0ELSEWHR" })).message, /another Slack workspace/);
      assert.match((await refusedChannel({ link: "https://app.slack.com/client/E0GRID01/C0ELSEWHR" })).message, /another Slack workspace/);
      assert.match((await refusedChannel({ conversationId: "C0PARTNER" })).message, /Slack Connect/);
      for (const id of ["D0DIRECT01", "U0PERSON01"]) assert.equal((await refusedChannel({ conversationId: id, conversation: "Someone" })).code, "invalid_input", id);
      // An installation made before the manifest asked for channels:read is told what to do.
      stand.scopes(false);
      const unscoped = await call(ops.create.id, { platform: "slack", connection: "app", installation, conversationId: "C0SUPPORT" });
      assert.equal(unscoped.status, 412);
      assert.equal(unscoped.body.message, "The app lacks a permission. Update its scopes on the platform and reinstall it.");
      stand.scopes(true);
      const channel = await ok<AdministeredTarget>(ops.create.id, { platform: "slack", connection: "app", installation, link: "https://univer.slack.com/archives/C0SALES01", workspace: "Univer" });
      assert.deepEqual(channel.display, { platform: "Slack", workspace: "Univer", conversation: "#sales" });
      assert.equal(channel.can.post && channel.can.threadReply && !channel.can.directMessages, true);
      assert.equal((await call(ops.create.id, { platform: "slack", connection: "app", installation, conversationId: "C0SALES01", conversation: "Sales again" })).status, 409);
      const found = await ok<{ conversations: { id: string; name: string }[] }>(ops.conversations.id, { installation, query: "sales" });
      assert.deepEqual(found.conversations.map(item => item.name), ["#sales", "#sales-board"]);
      const board = await ok<AdministeredTarget>(ops.create.id, { platform: "slack", connection: "app", installation, conversationId: "G0BOARD01", workspace: "Univer" });
      assert.equal(board.display.conversation, "#sales-board");
      assert.deepEqual(await ok<TargetSent>(ops.test.id, { id: channel.id }), { sent: true });
      stand.notInChannel();
      assert.equal((await ok<TargetSent & { why?: string }>(ops.test.id, { id: channel.id })).why, "not_in_conversation");

      // Who may send to each (BRG-006), as Chat's recipient picker asks (CHAT_TARGETS); people see names alone (BRG-005).
      const outside = async (who: Headers) => (await ok<{ results: Recipient[] }>("chat.recipient.search", { kinds: ["target"], limit: 50 }, who)).results;
      const names = (results: Recipient[]) => results.map(entry => entry.name).sort();
      assert.deepEqual(names(await outside(bob)), ["Discord · Sales floor", "Google Chat · Sales", "Microsoft Teams · Sales", "Slack · Sales", "Univer Slack · #sales", "Univer Slack · #sales-board"]);
      assert.ok(names(await outside(grace)).includes("Feishu · Sales"));
      assert.ok(!names(await outside(grace)).includes("Lark · Board"), "nobody but rules");
      // A rule's recipients are found by a manager of the space it forwards, and only a rule is offered a rules-only target.
      const space = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Deals", people: ["grace"] }, bob);
      const forRule = (await ok<{ results: Recipient[] }>("chat.recipient.search", { kinds: ["target"], purpose: "rule", from: space.id, limit: 50 }, bob)).results;
      assert.ok(names(forRule).includes("Lark · Board"), "a target kept for rules is offered for a rule");
      assert.equal((await call("chat.recipient.search", { kinds: ["target"], purpose: "rule", from: space.id }, grace)).status, 403, "only its managers make its rules");
      assert.equal((await call("chat.recipient.search", { kinds: ["target"], purpose: "rule" }, bob)).status, 400);
      // BAT-05: the actual message projection wakes Chat, Identity dispatches in order through W14 and both sides recheck the standing authority.
      const ruleSource = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Recurring sales updates", people: ["grace"] }, bob);
      const postForRule = (text: string) => ok("chat.message.send", { conversation: ruleSource.id, text }, grace);
      await postForRule("BAT-05 old private message");
      // The active channel roster is requested explicitly; listing a room or supervising another person's rule only shows its saved destination.
      const rosterRoom = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Channel roster", people: ["grace"] }, bob);
      const rosterRule = await ok<RuleReceipt>("chat.forwardrule.create", { conversation: rosterRoom.id, recipient: { kind: "target", id: channel.id }, operation: "read-channel-people" }, bob);
      const rosterInput = { conversation: rosterRoom.id, rule: rosterRule.rule.id, target: channel.id };
      const rosterId = "chat.forwardrule.members";
      const queryRoster = (input: object, who: Headers = grace) => ok<{ members?: string[]; next?: string }>(rosterId, input, who);
      await ok("chat.forwardrule.list", { conversation: rosterRoom.id }, grace);
      assert.ok(!JSON.stringify(await ok("chat.forwardrule.supervise", {})).includes("U0ADA"));
      assert.equal(stand.rosterQueries.length, 0);
      assert.equal((await call(rosterId, rosterInput)).status, 404, "a nonmember administrator cannot inspect this private rule");
      assert.equal((await call(rosterId, { ...rosterInput, target: board.id }, grace)).status, 404, "knowing a second target does not make it part of the stored rule");
      const initial = await queryRoster(rosterInput);
      assert.deepEqual(initial.members, ["U0ADA"]);
      assert.ok(initial.next);
      const second = await mcp("tools/call", { name: "chat_forwardrule_members", arguments: { ...rosterInput, after: initial.next } }, grace);
      assert.deepEqual(JSON.parse(second.body.result.content[0].text), { members: ["W0GRACE"] });
      assert.equal((await call(rosterId, { ...rosterInput, after: initial.next }, bob)).status, 400, "another source member cannot reuse the native cursor");
      assert.equal((await call(rosterId, { ...rosterInput, after: "page2" }, grace)).status, 400);
      assert.deepEqual(stand.rosterQueries, ["", "page2"]);
      const grantItem = (kind: string, item: string): AuthorizationDetail => ({ type: authorizationDetailType, actions: ["read"], resource: { kind, id: item } });
      const onlyRoom = await ws.app("Read one source room", grace, { scope: "read", items: [grantItem("chat.conversation", rosterRoom.id)] });
      const oneRoute = await ws.app("Read the rule recipient", grace, { scope: "read", items: [grantItem("chat.conversation", rosterRoom.id), grantItem("chat.target", channel.id)] });
      assert.notEqual((await call(rosterId, rosterInput, onlyRoom.headers)).status, 200);
      assert.deepEqual((await queryRoster(rosterInput, oneRoute.headers)).members, ["U0ADA"]);
      stand.scopes(false);
      assert.deepEqual(await queryRoster(rosterInput), {}, "the provider can refuse an older bot's scope");
      stand.scopes(true);
      stand.whileReadingMembers(async () => { await ok(installations.update.id, { id: installation, state: "off" }); });
      assert.deepEqual(await queryRoster(rosterInput), {}, "disabling the installation while the provider reply is pending withholds its members");
      await ok(installations.update.id, { id: installation, state: "on" });
      stand.whileReadingMembers(async () => { stand.setSharedRoster(true); });
      assert.deepEqual(await queryRoster(rosterInput), {}, "a Slack Connect channel cannot release a roster read before the change");
      stand.setSharedRoster(false);
      stand.whileReadingMembers(async () => { await ok(ops.update.id, { id: channel.id, audience: { who: "groups", groups: ["board"] } }); });
      assert.deepEqual(await queryRoster(rosterInput), {}, "the final native reply cannot disclose members after the viewer loses the target");
      await ok(ops.update.id, { id: channel.id, audience: { who: "everyone" } });
      stand.whileReadingMembers(async () => { await ok("chat.member.remove", { conversation: rosterRoom.id, user: "grace" }, bob); });
      assert.deepEqual(await queryRoster(rosterInput), {}, "losing the source while the provider returns its roster suppresses the collected names");
      assert.equal((await call(rosterId, rosterInput, grace)).status, 404);
      await ok("chat.forwardrule.remove", { rule: rosterRule.rule.id, expectedVersion: 1 }, bob);
      for (const platform of ["feishu", "lark"]) {
        const app = (await ok<{ installation: { id: string } }>(installations.create.id, { platform, appName: "Group roster" })).installation.id;
        await ok(installations.update.id, { id: app, credentials: { appId: "cli_" + platform, appSecret: "test-group-secret", verificationToken: "test-verification", encryptKey: "test-encryption" } });
        const group = await ok<AdministeredTarget>(ops.create.id, { platform, connection: "app", installation: app, conversationId: "oc_sales" });
        const groupRule = await ok<RuleReceipt>("chat.forwardrule.create", { conversation: ruleSource.id, recipient: { kind: "target", id: group.id }, operation: "inspect-" + platform }, bob);
        const selection = { conversation: ruleSource.id, rule: groupRule.rule.id, target: group.id };
        assert.deepEqual((await queryRoster(selection)).members, ["Sales colleague (ou_sales)"]);
        stand.whileReadingMembers(async () => { stand.setExternalGroup(true); });
        assert.deepEqual(await queryRoster(selection), {}, "an internal group becoming external suppresses the held native roster");
        stand.setExternalGroup(undefined);
        assert.deepEqual(await queryRoster(selection), {}, "an unreported group visibility cannot qualify the roster");
        stand.setExternalGroup(false);
        await ok("chat.forwardrule.remove", { rule: groupRule.rule.id, expectedVersion: 1 }, bob);
        await ok(ops.remove.id, { id: group.id });
        await ok(installations.remove.id, { id: app });
      }
      const ruleAddress = webhookAddresses.teams + "-standing-rule";
      const ruleTarget = await ok<AdministeredTarget>(ops.create.id, { platform: "teams", connection: "webhook", address: ruleAddress, conversation: "Standing sales" });
      const operation = { conversation: ruleSource.id, recipient: { kind: "target", id: ruleTarget.id }, operation: "sales-standing-target" };
      const existingPosts = stand.posts.length;
      const realExample = (await ok<{ messages: { id: string; text: string }[] }>("chat.message.list", { conversation: ruleSource.id }, bob)).messages.find(entry => entry.text === "BAT-05 old private message")!;
      const proposed = { conversation: ruleSource.id, recipient: operation.recipient, example: "Placeholder text", message: realExample.id };
      const bind = (department: string | null, expectedDepartment: string | null, who = ada) =>
        call("chat.admin.department.set", { conversation: ruleSource.id, department, expectedDepartment }, who);
      const binding = async () => (await ok<{ id: string; department?: string }[]>("chat.admin.conversation.list", {}))
        .find(room => room.id === ruleSource.id)?.department;
      const sourcePreview = async () => (await ok<{ destinations: { refusal?: string }[] }>("chat.forward.preview", {
        conversation: ruleSource.id, message: realExample.id, recipients: [{ recipient: operation.recipient }],
      }, bob)).destinations[0].refusal;
      await ok("admin.setting.change", { key: "chat.forward.allowedDepartments", value: ["sales"], expectedVersion: 0 });
      await ok("admin.setting.change", { key: "chat.forward.outsideScope", value: "groups", expectedVersion: 0 });
      assert.equal(await sourcePreview(), "policy", "membership in Sales does not bind the source");
      assert.equal((await bind("sales", null, bob)).status, 403, "the room manager cannot set the organization's binding");
      assert.equal((await bind("missing-department", null)).status, 404);
      const ownNotes = await ok<{ id: string }>("chat.conversation.self", {});
      assert.equal((await call("chat.admin.department.set", { conversation: ownNotes.id, department: "sales", expectedDepartment: null })).status, 400);
      assert.equal((await bind("sales", null)).status, 200);
      assert.notEqual((await call("chat.message.list", { conversation: ruleSource.id })).status, 200, "binding gives a nonmember admin no message access");
      await person("rosa", "member");
      await ok("chat.member.add", { conversation: ruleSource.id, people: ["rosa"] }, bob);
      assert.equal(await binding(), "sales", "adding a colleague outside Sales preserves its department");
      const bindings = await database.work.audit.list({ workspace: "default", capability: "chat.admin.department.set", limit: 30 });
      assert.ok(bindings.some(row => row.actor.id === "ada" && row.outcome === "done"));
      assert.equal(await sourcePreview(), undefined);
      assert.equal((await bind("board", null)).status, 409, "a stale administrator cannot overwrite the department");
      assert.equal((await bind("board", "sales")).status, 200);
      assert.equal(await sourcePreview(), "policy");
      assert.equal((await bind("sales", "board")).status, 200);
      const rulePreview = await mcp("tools/call", { name: "chat_forwardrule_preview", arguments: proposed }, bob);
      assert.deepEqual(JSON.parse(rulePreview.body.result.content[0].text).destinations.map((dest: { text: string }) => dest.text), ["BAT-05 old private message"]);
      assert.equal((await call("chat.forwardrule.preview", proposed, grace)).status, 403);
      assert.equal(stand.posts.length, existingPosts, "a manager's example sends nothing");
      const createdRule = await ok<RuleReceipt>("chat.forwardrule.create", operation, bob);
      const beforeWebhook = stand.rosterQueries.length;
      assert.deepEqual(await queryRoster({ conversation: ruleSource.id, rule: createdRule.rule.id, target: ruleTarget.id }), {});
      assert.equal(stand.rosterQueries.length, beforeWebhook, "a webhook cannot identify its people");
      const readRules = await mcp("tools/call", { name: "chat_forwardrule_list", arguments: { conversation: ruleSource.id } }, grace);
      assert.equal(JSON.parse(readRules.body.result.content[0].text).rules[0].rule.id, createdRule.rule.id);
      await postForRule("BAT-05 first new message");
      await postForRule("BAT-05 second new message");
      const rulePosts = () => stand.posts.map(post => JSON.stringify(post.body)).filter(body => body.includes("BAT-05"));
      async function performRuleWork() {
        for (let pass = 0; pass < 12; pass++) { await bus.dispatch(); await tasks.tick(); await tasks.idle(); }
      }
      await performRuleWork();
      assert.equal(rulePosts().length, 2, "the two later messages are delivered exactly once");
      assert.match(rulePosts()[0], /first new message/);
      assert.match(rulePosts()[1], /second new message/);
      // Pause while the real worker holds the last credential read before its outside POST.
      await postForRule("BAT-05 held credential");
      let preparing!: () => void, release!: () => void;
      const entered = new Promise<void>(resolve => { preparing = resolve; });
      const released = new Promise<void>(resolve => { release = resolve; });
      const read = secrets.read.bind(secrets);
      const stalled = t.mock.method(secrets, "read", async (ref: string) => {
        const value = await read(ref);
        if (value === ruleAddress) { preparing(); await released; }
        return value;
      });
      const worker = performRuleWork();
      try {
        await entered;
        const stoppedRule = await ok<RuleReceipt>("chat.forwardrule.pause", { rule: createdRule.rule.id, expectedVersion: 1 });
        assert.equal(stoppedRule.rule.paused?.by, "ada");
      } finally {
        release();
        stalled.mock.restore();
        await worker;
      }
      assert.equal(rulePosts().length, 2, "a pause while credentials were prepared sends no outside bytes");
      await postForRule("BAT-05 while paused");
      await performRuleWork();
      assert.equal(rulePosts().length, 2);
      await ok("chat.forwardrule.resume", { rule: createdRule.rule.id, expectedVersion: 2 }, bob);
      await ok(ops.remove.id, { id: ruleTarget.id });
      await postForRule("BAT-05 after destination removal");
      await performRuleWork();
      const stopped = await ok<{ rules: RuleReceipt[] }>("chat.forwardrule.list", { conversation: ruleSource.id }, bob);
      assert.equal(stopped.rules[0].rule.stopped?.why, "targetRemoved");
      const notices = async (as: Headers) => (await ok<{ notifications: { category: string; title: string; body?: string; link?: string }[] }>(
        "notifications.notification.list", {}, as)).notifications.filter(notice => notice.category === "forwarding");
      const managerNotices = await notices(bob);
      assert.equal(managerNotices.length, 1);
      assert.equal(managerNotices[0].title, "Chat forwarding stopped");
      assert.equal(managerNotices[0].body, "The destination is no longer available.");
      assert.equal(managerNotices[0].link, `/#/chat/c/${ruleSource.id}`);
      assert.deepEqual(await notices(grace), []);
      assert.equal(rulePosts().length, 2);
      await ok("chat.forwardrule.remove", { rule: createdRule.rule.id, expectedVersion: 4 });
      const departmentAddress = webhookAddresses.teams + "-department";
      const departmentTarget = await ok<AdministeredTarget>(ops.create.id, { platform: "teams", connection: "webhook", address: departmentAddress, conversation: "Department receipts" });
      await ok("chat.forwardrule.create", { conversation: ruleSource.id, recipient: { kind: "target", id: departmentTarget.id }, operation: "department-only" }, bob);
      await postForRule("Private pending department message");
      const acceptedBefore = stand.posts.length;
      await whileReleasing(async () => { assert.equal((await bind(null, "sales")).status, 200); }, departmentAddress);
      assert.equal(stand.posts.length, acceptedBefore, "unbinding while the native credential is held sends no outside bytes");
      assert.equal(await binding(), undefined);
      assert.equal((await bind("sales", null)).status, 200);
      const manualInput = { conversation: ruleSource.id, message: realExample.id, recipients: [{ recipient: { kind: "target", id: departmentTarget.id } }] };
      const manual = await ok<ForwardPreview>("chat.forward.preview", manualInput, bob);
      const pendingManual = await ok<ForwardReceipt>("chat.message.forward", { ...manualInput, preview: manual.preview, operation: "department-manual" }, bob);
      await whileReleasing(async () => { assert.equal((await bind(null, "sales")).status, 200); }, departmentAddress);
      assert.equal(((await tasks.get(pendingManual.deliveries[0].task!))?.output as { why: string }).why, "not_allowed");
      assert.equal(stand.posts.length, acceptedBefore, "an already reviewed manual send observes the binding after credentials return");
      await ok("admin.setting.change", { key: "chat.forward.outsideScope", value: "all", expectedVersion: 1 });
      await ok(ops.remove.id, { id: departmentTarget.id });
      // A saved rule-only target stays rule-only when its source cursor hands over to an editable Flow.
      const convertedSource = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Quote approvals", people: ["grace"] }, bob);
      const convertedAddress = webhookAddresses.teams + "-bat-six";
      const convertedTarget = await ok<AdministeredTarget>(ops.create.id, { platform: "teams", connection: "webhook", address: convertedAddress,
        conversation: "Published quotes", audience: { who: "rules" } });
      const converted = await ok<RuleReceipt>("chat.forwardrule.create", { conversation: convertedSource.id, recipient: { kind: "target", id: convertedTarget.id }, operation: "original-quote-rule" }, bob);
      const convert = { rule: converted.rule.id, expectedVersion: 1 };
      const sendQuote = (text: string) => ok<{ id: string }>("chat.message.send", { conversation: convertedSource.id, text }, grace);
      const quotes = () => stand.posts.filter(post => JSON.stringify(post.body).includes("handover-quote")).map(post => JSON.stringify(post.body));
      async function whileReleasing(change: () => Promise<void>, address = convertedAddress) {
        let entered!: () => void, release!: () => void;
        const holding = new Promise<void>(resolve => { entered = resolve; });
        const released = new Promise<void>(resolve => { release = resolve; });
        const original = secrets.read.bind(secrets);
        const hold = t.mock.method(secrets, "read", async (ref: string) => {
          const value = await original(ref);
          if (value === address) { entered(); await released; }
          return value;
        });
        const work = performRuleWork();
        try {
          await Promise.race([holding, work.then(() => { throw new Error("The outgoing job did not reach its credential."); })]);
          await change();
        } finally { release(); hold.mock.restore(); await work; }
      }
      await sendQuote("handover-quote accepted before transfer");
      let flow = "";
      await whileReleasing(async () => {
        flow = (await ok<{ flow: string }>("chat.forwardrule.customize", convert, bob)).flow;
        await sendQuote("handover-quote waiting behind the native transport");
        assert.equal(quotes().length, 0);
      });
      await performRuleWork();
      assert.equal(quotes().length, 2);
      assert.match(quotes()[0], /accepted before transfer/);
      assert.match(quotes()[1], /waiting behind the native transport/);
      const draft = await ok<{ definition: { do: object[] }; draftRevision: number }>("automation.flow.get", { id: flow }, bob);
      const shaped = { ...draft.definition, do: [draft.definition.do[0], { send: { call: "chat.flowmessage.send:1@default", with: {
        recipients: [{ kind: "target", id: convertedTarget.id }], text: '${ $context.forward.destinations[0].text | split("|") | .[0] + " / " + .[1] }' } } }] };
      const saved = await ok<{ draftRevision: number }>("automation.flow.update", { id: flow, expectedRevision: draft.draftRevision, definition: shaped }, bob);
      await ok("automation.flow.turnon", { id: flow, revision: saved.draftRevision }, bob);
      await sendQuote("handover-quote Grace|Q-481|private 6800");
      await performRuleWork();
      assert.equal(quotes().length, 3);
      assert.match(quotes()[2], /Grace \/ Q-481/);
      assert.doesNotMatch(quotes()[2], /private|6800/);
      await sendQuote("handover-quote refused|Q-482|private 8600");
      await whileReleasing(async () => {
        await ok("chat.forwardrule.pause", { rule: converted.rule.id, expectedVersion: 2 });
        await sendQuote("handover-quote never released|Q-483|private 300");
      });
      await performRuleWork();
      assert.equal(quotes().length, 3, "no bytes leave after an administrator pauses the converted rule during the final credential read");
      await ok("chat.forwardrule.resume", { rule: converted.rule.id, expectedVersion: 3 }, bob);
      const withdrawn = await sendQuote("handover-quote withdrawn|Q-483|private 9200");
      await whileReleasing(async () => {
        await ok("chat.message.remove", { conversation: convertedSource.id, message: withdrawn.id }, grace);
      });
      await performRuleWork();
      const blocked = (await ok<{ rules: { version: number; rule: { state: string } }[] }>("chat.forwardrule.list", { conversation: convertedSource.id }, bob)).rules[0];
      assert.equal(blocked.rule.state, "stopped", "the independently failed transport receipt stops this rule");
      assert.equal(quotes().length, 3, "removing the source while an accepted Flow prepares its credential prevents disclosure");
      await ok("chat.forwardrule.resume", { rule: converted.rule.id, expectedVersion: blocked.version }, bob);
      await sendQuote("handover-quote renewed|Q-484|private 6800");
      await performRuleWork();
      assert.equal(quotes().length, 4);
      assert.match(quotes()[3], /renewed \/ Q-484/);
      assert.doesNotMatch(quotes()[3], /6800|private/);
      await ok("chat.forwardrule.remove", { rule: converted.rule.id, expectedVersion: blocked.version + 1 });
      await ok(ops.remove.id, { id: convertedTarget.id });
      // Sending checks the chosen targets again: those the caller may not use are left out.
      const context = (actor: string, role: "member" | "guest") => ({ workspace: "default", role, actor: { id: actor, name: actor, kind: "person" as const }, scopes: ["read" as const], channel: "http" as const, requestId: "check" });
      const checked = await port()!.get(context("bob", "member"), [made.slack.id, made.feishu.id, rules.id, "unknown"], { purpose: "forward" });
      assert.deepEqual(checked.map(entry => entry.id), [made.slack.id]);
      assert.deepEqual((await port()!.get(context("grace", "member"), [made.feishu.id, rules.id], { purpose: "rule" })).map(entry => entry.id), [made.feishu.id, rules.id]);
      assert.deepEqual(await port()!.get(context("hedy", "guest"), [made.slack.id], { purpose: "forward" }), []);
      assert.deepEqual(await outside(hedy), []);
      const searched = (await ok<{ results: Recipient[] }>("chat.recipient.search", { query: "univer", kinds: ["target"] }, bob)).results;
      assert.deepEqual(names(searched), ["Univer Slack · #sales", "Univer Slack · #sales-board"]);
      assert.ok(!JSON.stringify(searched).includes("C0SALES01"), "no platform id reaches people");
      assert.ok(searched.every(entry => entry.target?.can.post));
      const narrowed = await ok<AdministeredTarget>(ops.update.id, { id: board.id, audience: { who: "groups", groups: ["sales"] } });
      assert.deepEqual(narrowed.audience, { who: "groups", groups: ["sales"] });
      assert.ok(!names(await outside(bob)).includes("Univer Slack · #sales-board"));
      // BAT-01/08: choose a named Slack app and a signed Feishu webhook alongside native people. No model is installed.
      stand.joinChannel();
      const graceRoom = await ok<{ id: string }>("chat.conversation.self", {}, grace);
      const file = await ws.call("POST", "/workspace-api/files", { kind: "doc", name: "Quarterly figures", parentId: null }, grace);
      assert.equal(file.status, 201);
      const message = await ok<{ id: string }>("chat.message.send", { conversation: graceRoom.id, text: "A reviewed message", files: [file.body.id] }, grace);
      const destinations = (await ok<{ results: Recipient[] }>("chat.recipient.search", { query: "sales", kinds: ["target"] }, grace)).results;
      const outsideRef = (name: string) => ({ recipient: { kind: "target", id: destinations.find(item => item.name === name)!.id } });
      const input = { conversation: graceRoom.id, message: message.id, note: "For this quarter", recipients: [
        { recipient: { kind: "me" } }, { recipient: { kind: "member", id: "bob" } }, outsideRef("Univer Slack · #sales"), outsideRef("Feishu · Sales"),
      ] };
      const preview = await ok<ForwardPreview>("chat.forward.preview", input, grace);
      assert.deepEqual(preview.destinations.map(entry => entry.files[0].allCanOpen), [true, false, false, false]);
      assert.ok(preview.destinations.every(entry => !entry.refusal && entry.files[0].mode === "link" && entry.text.includes(entry.files[0].url!)));
      const long = await ok<ForwardPreview>("chat.forward.preview", { ...input, note: "q".repeat(4080) }, grace);
      assert.equal(long.destinations[0].refusal, "textLimit", "native Chat cannot silently drop the attached link to fit");
      const discord = await ok<AdministeredTarget>(ops.create.id, { platform: "discord", connection: "webhook",
        address: webhookAddresses.discord.replace(/.$/, last => last === "1" ? "2" : "1"), conversation: "Delivery limits" });
      const forDiscord = { ...input, note: "q".repeat(2100), recipients: [{ recipient: { kind: "target", id: discord.id } }] };
      const exceedsWebhook = await ok<ForwardPreview>("chat.forward.preview", forDiscord, grace);
      assert.equal(exceedsWebhook.destinations[0].refusal, "textLimit", "the reviewed link would be truncated by this target");
      const approved = { ...input, operation: "quarterly-forward", preview: preview.preview };
      const receipt = await ok<ForwardReceipt>("chat.message.forward", approved, grace);
      const repeated = await mcp("tools/call", { name: toolName("chat.message.forward"), arguments: approved }, grace);
      assert.equal(repeated.body.result.isError, undefined, JSON.stringify(repeated.body.result));
      assert.deepEqual(JSON.parse(repeated.body.result.content[0].text), receipt);
      assert.deepEqual(receipt.deliveries.map(entry => entry.state), ["sent", "sent", "queued", "queued"]);
      const flush = async () => { await tasks.tick(); await tasks.idle(); };
      await flush();
      for (const delivery of receipt.deliveries.slice(2)) assert.deepEqual((await tasks.get(delivery.task!))?.output, { sent: true });
      assert.equal(stand.slackTexts.filter(text => text.includes("For this quarter")).length, 1);
      assert.equal(stand.posts.filter(post => post.url === webhookAddresses.feishu && JSON.stringify(post.body).includes("For this quarter")).length, 1);
      const forwardAudit = await database.work.audit.list({ workspace: "default", limit: 300 });
      const final = forwardAudit.filter(row => row.operationId === approved.operation && row.operation?.ending === "sent");
      assert.equal(new Set(final.flatMap(row => row.operation?.recipients ?? [])).size, 4);
      assert.ok(final.every(row => row.operation!.forwardedFiles?.[0].mode === "link"));
      const webhookInput = { ...input, recipients: [outsideRef("Feishu · Sales")] };
      const previousTarget = await ok<ForwardPreview>("chat.forward.preview", webhookInput, grace);
      const rerouted = await ok<ForwardReceipt>("chat.message.forward", { ...webhookInput, preview: previousTarget.preview, operation: "replaced-target" }, grace);
      const originalAddress = webhookAddresses.feishu;
      await ok(ops.update.id, { id: made.feishu.id, address: originalAddress.replace(/.$/, last => last === "1" ? "2" : "1") });
      await flush();
      assert.equal(((await tasks.get(rerouted.deliveries[0].task!))?.output as { why: string }).why, "not_allowed",
        "replacing a webhook with the same displayed target cannot redirect an already approved send");
      await ok(ops.update.id, { id: made.feishu.id, address: originalAddress });
      // If the original is removed while delivery waits, the worker never sends its old text.
      const changed = { ...input, recipients: [outsideRef("Univer Slack · #sales")] };
      const held = await ok<ForwardPreview>("chat.forward.preview", changed, grace);
      const waiting = await ok<ForwardReceipt>("chat.message.forward", { ...changed, preview: held.preview, operation: "withdraw-forward" }, grace);
      await ok("chat.message.remove", { conversation: graceRoom.id, message: message.id }, grace);
      await flush();
      assert.equal(((await tasks.get(waiting.deliveries[0].task!))?.output as { why: string }).why, "not_allowed");
      assert.equal(stand.slackTexts.filter(text => text.includes("For this quarter")).length, 1);
      // BAT-02: only explicitly allowed byte copies leave. Every other selected recipient keeps a protected link.
      const bytes = Buffer.from([0, 255, 1, 254, 4, 0]);
      const started = await ws.call("POST", "/workspace-api/uploads", { name: "Figures.bin", mediaType: "application/octet-stream", size: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex") }, grace);
      assert.equal(started.status, 201, JSON.stringify(started.body));
      const uploaded = await ws.server.app.inject({ method: "PATCH", url: started.body.url, payload: bytes, headers: { ...grace,
        host: "workspace.example.test", "content-type": "application/offset+octet-stream", "upload-offset": "0" } });
      assert.equal(uploaded.statusCode, 200, uploaded.body);
      const attachment = started.body.fileId as string;
      const withFile = await ok<{ id: string }>("chat.message.send", { conversation: graceRoom.id, text: "Review this file", files: [attachment] }, grace);
      const selective = { conversation: graceRoom.id, message: withFile.id, recipients: [
        { recipient: { kind: "target", id: channel.id }, copies: [attachment] }, { recipient: { kind: "me" } },
      ] };
      const inspect = () => ok<ForwardPreview>("chat.forward.preview", selective, grace);
      assert.equal((await inspect()).destinations[0].refusal, "copyPolicy");
      await ok("admin.setting.change", { key: "chat.forward.copyTargets", value: [channel.id], expectedVersion: 0 });
      await ok("admin.setting.change", { key: "chat.forward.maxCopyBytes", value: bytes.length - 1, expectedVersion: 0 });
      assert.equal((await inspect()).destinations[0].refusal, "copyPolicy");
      await ok("admin.setting.change", { key: "chat.forward.maxCopyBytes", value: bytes.length, expectedVersion: 1 });
      const manyEntities = "&".repeat(4_096);
      const escaped = await ok<{ id: string }>("chat.message.send", { conversation: graceRoom.id, text: manyEntities, files: [attachment] }, grace);
      const tooLarge = { ...selective, note: manyEntities, message: escaped.id, recipients: [
        { recipient: { kind: "target", id: channel.id }, copies: [attachment] },
        { recipient: { kind: "target", id: made.slack.id } },
      ] };
      const overSlackLimit = await ok<ForwardPreview>("chat.forward.preview", tooLarge, grace);
      assert.deepEqual(overSlackLimit.destinations.map(place => place.refusal), ["textLimit", "textLimit"]);
      assert.ok((await ws.capability("chat.message.forward", { ...tooLarge, preview: overSlackLimit.preview, operation: "over-slack-limit" }, grace)).status >= 400);
      assert.equal(stand.uploads.length, 0, "no external bytes were staged for a comment that Slack would truncate");
      const deptFile = await ok<{ id: string }>("chat.message.send", { conversation: ruleSource.id, text: "Quarterly figures", files: [attachment] }, grace);
      const deptCopy = { conversation: ruleSource.id, message: deptFile.id, recipients: [{ recipient: { kind: "target", id: channel.id }, copies: [attachment] }] };
      assert.equal((await bind("sales", null)).status, 200);
      await ok("admin.setting.change", { key: "chat.forward.outsideScope", value: "groups", expectedVersion: 2 });
      const deptPreview = await ok<ForwardPreview>("chat.forward.preview", deptCopy, grace);
      const postFile = await ok<ForwardReceipt>("chat.message.forward", { ...deptCopy, preview: deptPreview.preview, operation: "withdraw-after-slot" }, grace);
      stand.afterSlot(async () => { assert.equal((await bind(null, "sales")).status, 200); });
      await flush();
      assert.equal(((await tasks.get(postFile.deliveries[0].task!))?.output as { why: string }).why, "not_allowed");
      assert.equal(stand.uploads.length, 0, "a slot returned after revocation receives no attachment bytes");
      assert.equal(stand.sharedFiles.length, 0);
      await ok("admin.setting.change", { key: "chat.forward.outsideScope", value: "all", expectedVersion: 3 });
      const ready = await inspect();
      assert.deepEqual(ready.destinations.map(view => view.files[0].mode), ["copy", "link"]);
      const sendCopy = (operation: string) => ok<ForwardReceipt>("chat.message.forward", { ...selective, preview: ready.preview, operation }, grace);
      const sentCopy = await sendCopy("actual-byte-copy");
      await flush();
      assert.deepEqual((await tasks.get(sentCopy.deliveries[0].task!))?.output, { sent: true });
      assert.deepEqual(stand.uploads, [bytes]);
      assert.equal(stand.sharedFiles.length, 1);
      assert.deepEqual(stand.sharedFiles[0].files, [{ id: "FTEST0", title: "Figures.bin" }]);
      assert.deepEqual(await sendCopy("actual-byte-copy"), sentCopy);
      const heldCopy = await sendCopy("withdraw-byte-copy");
      stand.afterUpload(async () => { await ok("admin.setting.change", { key: "chat.forward.copyTargets", value: [], expectedVersion: 1 }); });
      await flush();
      assert.equal(((await tasks.get(heldCopy.deliveries[0].task!))?.output as { why: string }).why, "not_allowed");
      assert.equal(stand.sharedFiles.length, 1, "revoking copy access during private upload prevents sharing it with the channel");
      // Native copies use the editor's real committed workbook, including changes not yet mirrored to Drive.
      await ok("admin.setting.change", { key: "chat.forward.copyTargets", value: [channel.id], expectedVersion: 2 });
      await ok("admin.setting.change", { key: "chat.forward.maxCopyBytes", value: 1_000_000, expectedVersion: 2 });
      async function office<T>(capability: string, input: object): Promise<T> {
        const job = await ok<{ id: string }>("office.tool.submit", { capability, input }, grace);
        await flush();
        return (await ok<{ value: T }>("office.tool.result", { id: job.id }, grace)).value;
      }
      const workbook = await office<{ id: string }>("office.document.create", { kind: "sheet", name: "Orders", rows: [["Old item"]] });
      const native = await ok<{ id: string }>("chat.message.send", { conversation: graceRoom.id, text: "Draft order", files: [workbook.id] }, grace);
      const nativeInput = { conversation: graceRoom.id, message: native.id, recipients: [{ recipient: { kind: "target", id: channel.id }, copies: [workbook.id] }] };
      const showNative = () => ok<ForwardPreview>("chat.forward.preview", nativeInput, grace);
      const old = await showNative();
      assert.deepEqual(old.destinations[0].files, [{ id: workbook.id, name: "Orders.univer.json", mode: "copy", allCanOpen: true }]);
      await office("office.sheet.write", { id: workbook.id, cell: "A1", rows: [["New item"]] });
      const current = await showNative();
      assert.notEqual(current.preview, old.preview);
      const uploadCount = stand.uploads.length;
      const obsolete = await ws.capability("chat.message.forward", { ...nativeInput, preview: old.preview, operation: "stale-office-copy" }, grace);
      assert.equal(obsolete.status, 409);
      await flush();
      assert.equal(stand.uploads.length, uploadCount, "a changed workbook sent no bytes for its old approval");
      const resent = await ok<ForwardReceipt>("chat.message.forward", { ...nativeInput, preview: current.preview, operation: "current-office-copy" }, grace);
      await flush();
      assert.deepEqual((await tasks.get(resent.deliveries[0].task!))?.output, { sent: true });
      const portable = JSON.parse(stand.uploads[uploadCount].toString("utf8"));
      assert.equal(portable.sdk, "1.6.0");
      assert.equal(portable.kind, "sheet");
      assert.equal(portable.name, "Orders");
      assert.equal(portable.data.sheets[portable.data.sheetOrder[0]].cellData[0][0].v, "New item");
      assert.equal(stand.sharedFiles.at(-1)?.files[0].title, "Orders.univer.json");
      await ok("drive.access.grant", { id: workbook.id, subject: { kind: "user", id: "bob" }, role: "viewer" }, grace);
      const bobRoom = await ok<{ id: string }>("chat.conversation.self", {}, bob);
      const fromBob = await ok<{ id: string }>("chat.message.send", { conversation: bobRoom.id, text: "Member copy", files: [workbook.id] }, bob);
      const viewerInput = { ...nativeInput, conversation: bobRoom.id, message: fromBob.id };
      const viewerPreview = await ok<ForwardPreview>("chat.forward.preview", viewerInput, bob);
      assert.equal(viewerPreview.destinations[0].files[0].name, "Orders.univer.json");
      const viewer = await ok<ForwardReceipt>("chat.message.forward", { ...viewerInput, preview: viewerPreview.preview, operation: "viewer-office-copy" }, bob);
      await ok("drive.access.settings.update", { id: workbook.id, key: "take_out", value: "editor", expectedVersion: 0 }, grace);
      const beforeWithdrawal = stand.uploads.length;
      await flush();
      assert.equal(((await tasks.get(viewer.deliveries[0].task!))?.output as { why: string }).why, "not_allowed");
      assert.equal(stand.uploads.length, beforeWithdrawal, "the queued viewer copy sends no bytes once export is restricted to editors");
      assert.equal((await ok<ForwardPreview>("chat.forward.preview", viewerInput, bob)).destinations[0].refusal, "copyUnavailable");
      // An installation turned off takes its targets out of the picker.
      await ok(installations.update.id, { id: installation, state: "off" });
      assert.ok(!names(await outside(bob)).includes("Univer Slack · #sales"));
      assert.equal((await ok<TargetSent & { why?: string }>(ops.test.id, { id: channel.id })).why, "connection_off");

      // A queued send (BR3) goes only to what the caller may use, and is checked again when it runs.
      const drive = async () => { await tasks.tick(); await tasks.idle(); };
      const outcome = async (task: string) => (await tasks.get(task))?.output as TargetSent | undefined;
      const queued = await port()!.send(context("bob", "member"), [made.teams.id, made.feishu.id, rules.id], "From the workspace", { purpose: "forward" });
      assert.deepEqual(queued.map(entry => entry.target), [made.teams.id], "Bob may send to none of the others");
      const forGrace = await port()!.send(context("grace", "member"), [made.feishu.id, made.teams.id], "From the workspace", { purpose: "forward" });
      assert.deepEqual(forGrace.map(entry => entry.target).sort(), [made.feishu.id, made.teams.id].sort());
      // Between queueing and running: the Feishu target is narrowed to a group Grace is not in, and Bob becomes a guest.
      await ok(ops.update.id, { id: made.feishu.id, audience: { who: "groups", groups: ["board"] } });
      await database.organization.putMember("default", "bob", "guest", "active", "test", Date.now());
      const postsBefore = stand.posts.length;
      await drive();
      const notAllowed = { sent: false, why: "not_allowed", reason: "Whoever sent it may no longer send to this target." };
      assert.deepEqual(await outcome(queued[0].task), notAllowed, "a member who became a guest sends nothing");
      assert.deepEqual(await outcome(forGrace.find(entry => entry.target === made.feishu.id)!.task), notAllowed, "a narrowed audience is read again");
      assert.deepEqual(await outcome(forGrace.find(entry => entry.target === made.teams.id)!.task), { sent: true });
      assert.deepEqual(stand.posts.slice(postsBefore).map(post => post.url), [webhookAddresses.teams], "Grace's one allowed send alone went out");
      await database.organization.putMember("default", "bob", "member", "active", "test", Date.now());
      // The kind alone never sends: a payload without what it is for is refused.
      const bare = await tasks.enqueue("identity.platform.target.send", { id: made.slack.id, text: "Bare" }, context("grace", "member"));
      await drive();
      assert.equal((await tasks.get(bare.id))?.state, "failed");

      // A rule sends as the rule, and is checked against its creator as they are now (BRG-006).
      const rule = { id: "rule-deals", creator: "grace" };
      const asRule = { workspace: "default", actor: ruleActor({ id: rule.id, name: "Forward Deals" }), scopes: ["write" as const], channel: "automation" as const, requestId: "rule" };
      await assert.rejects(port()!.send(context("grace", "member"), [rules.id], "Deal won", { purpose: "rule", from: space.id, rule }), /rule itself/, "a person never sends for a rule");
      await assert.rejects(port()!.send(asRule, [rules.id], "Deal won", { purpose: "forward" }), /Only a person/, "a rule's actor sends for a rule alone");
      await assert.rejects(port()!.send(context("hedy", "guest"), [made.teams.id], "Hi", { purpose: "forward" }), /Guests/);
      assert.deepEqual(await port()!.send(asRule, [rules.id], "Deal won", { purpose: "rule", from: space.id, rule: { ...rule, creator: "hedy" } }), [], "a guest's rule sends nothing");
      await assert.rejects(port()!.send(asRule, [rules.id], "Deal won", { purpose: "rule", from: space.id, rule: { id: "another", creator: "grace" } }), /rule itself/, "the actor names its own rule");
      const ruled = await port()!.send(asRule, [rules.id, made.teams.id], "Deal won", { purpose: "rule", from: space.id, rule });
      assert.deepEqual(ruled.map(entry => entry.target).sort(), [rules.id, made.teams.id].sort());
      await drive();
      assert.deepEqual(await outcome(ruled.find(entry => entry.target === rules.id)!.task), { sent: true });
      // The rules audience narrowed to the board, which its creator is not in: the rule's next send is refused.
      await ok(ops.update.id, { id: rules.id, audience: { who: "rules", groups: ["board"] } });
      const late = await port()!.send(asRule, [rules.id], "Deal lost", { purpose: "rule", from: space.id, rule });
      assert.deepEqual(late, []);
      await ok(ops.update.id, { id: rules.id, audience: { who: "rules" } });
      const pending = await port()!.send(asRule, [rules.id], "Deal lost", { purpose: "rule", from: space.id, rule });
      await ok(ops.update.id, { id: rules.id, audience: { who: "rules", groups: ["board"] } });
      await drive();
      assert.deepEqual(await outcome(pending[0].task), notAllowed, "the creator is checked again when the rule's send runs");

      // Over MCP, where the organization opened administration to apps.
      assert.equal((await call("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 })).status, 200);
      const tool = async <T>(id: string, input: object) => {
        const result = await mcp("tools/call", { name: toolName(id), arguments: input }, ada);
        answers.push(result.body);
        assert.equal(result.status, 200);
        assert.ok(result.body.result && !result.body.result.isError, JSON.stringify(result.body));
        return JSON.parse(result.body.result.content[0].text) as T;
      };
      const temporary = await ok<{ id: string }>("organization.group.save", { name: "Project office" });
      assert.deepEqual(await tool("chat.admin.department.set", { conversation: ruleSource.id, department: temporary.id, expectedDepartment: null }),
        { conversation: ruleSource.id, department: temporary.id });
      await ok("organization.group.delete", { id: temporary.id });
      assert.equal(await binding(), undefined, "deleting the department removes its association on both database adapters");
      const overMcp = await tool<AdministeredTarget>(ops.create.id, { platform: "googlechat", connection: "webhook", address: webhookAddresses["googlechat"].replace("AAAATESTSPACE", "AAAASUPPORT"), conversation: "Support" });
      assert.deepEqual(overMcp.can, webhookAbilities);
      stand.removed.add("googlechat");
      assert.deepEqual(await tool<TargetSent>(ops.test.id, { id: overMcp.id }), { sent: false, why: "removed", reason: "The webhook or the conversation was removed on the platform." });
      assert.ok((await tool<AdministeredTarget[]>(ops.list.id, {})).some(entry => entry.id === overMcp.id));
      assert.equal((await tool<AdministeredTarget>(ops.get.id, { id: overMcp.id })).display.conversation, "Support");
      assert.deepEqual(await tool(ops.remove.id, { id: overMcp.id }), { removed: true });
      assert.deepEqual(await ok(ops.remove.id, { id: rules.id }), { removed: true });
      assert.equal((await call(ops.get.id, { id: rules.id })).status, 404);

      // BAT-06 and BAT-07. The real flow expands only its selected fields. A preview, including a test run,
      // creates no message or outside task. Sharing the actual file invalidates its existing Me selection.
      async function checkFlowMessage() {
        const quote = { customer: "BR8 Example", number: "Q-43", amount: "secret-amount-320", owner: "bob" };
        const selected = '${ $workflow.input.customer + " " + $workflow.input.number }';
        const recipients = [{ kind: "target", id: made.teams.id }, { kind: "me" }, { kind: "member", id: "${ $workflow.input.owner }" }];
        const definition = {
          document: { dsl: "1.0.0", namespace: "default", name: "quote", version: "1.0.0" },
          input: { schema: { format: "json", document: { type: "object", properties: Object.fromEntries(Object.keys(quote).map(key => [key, { type: "string" }])) } } },
          do: [{ deliver: { call: "chat.flowmessage.send:1@default", with: { text: selected, recipients } } }],
        };
        const flow = await ok<{ id: string; draftRevision: number }>("automation.flow.create", { definition });
        const resolved = [recipients[0], recipients[1], { kind: "member", id: "bob" }];
        const example = { flow: flow.id, recipients: resolved, text: "BR8 Example Q-43" };
        type Shown = { personal: boolean; destinations: { state: string; reason?: string; text: string; task?: string; message?: string }[] };
        const before = () => stand.posts.filter(post => JSON.stringify(post.body).includes(quote.customer));
        const preview = await tool<Shown>("chat.flowmessage.preview", example);
        assert.equal(preview.personal, true);
        assert.deepEqual(preview.destinations.map(entry => entry.text), [example.text, example.text, example.text]);
        assert.equal((await call("chat.flowmessage.preview", example, bob)).status, 404);
        assert.equal(before().length, 0);
        await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
        async function runQuote(mode: "live" | "test") {
          const started = await ok<{ run: string }>("automation.flow.run", { id: flow.id, ...(mode === "test" && { revision: flow.draftRevision }), mode, input: quote });
          await drive();
          return ok<{ state: string; error?: object; steps: { outputValue: Shown }[] }>("automation.run.get", { id: started.run });
        }
        const simulated = await runQuote("test");
        assert.equal(simulated.state, "done", JSON.stringify(simulated));
        assert.deepEqual(simulated.steps[0].outputValue.destinations.map(entry => entry.state), ["preview", "preview", "preview"]);
        assert.equal(before().length, 0);
        const written = await runQuote("live");
        assert.equal(written.state, "done", JSON.stringify(written));
        assert.deepEqual(written.steps[0].outputValue.destinations.map(entry => entry.state), ["queued", "sent", "sent"]);
        await drive();
        assert.equal((await outcome(written.steps[0].outputValue.destinations[0].task!))?.sent, true);
        assert.equal(before().length, 1);
        assert.ok(!JSON.stringify(before()).includes(quote.amount));
        const selfRoom = await ok<{ id: string }>("chat.conversation.self", {});
        const selfMessage = await ok<{ text: string }>("chat.message.get", { conversation: selfRoom.id, message: written.steps[0].outputValue.destinations[1].message });
        assert.equal(selfMessage.text, example.text);
        // Change standing policy while the worker is obtaining its final destination credential.
        for (const change of ["destination", "chat", "automation"]) {
          const heldAddress = webhookAddresses.teams + "-held-flow-" + change;
          const heldTarget = await ok<AdministeredTarget>(ops.create.id, { platform: "teams", connection: "webhook", address: heldAddress, conversation: "Held flow " + change });
          const heldText = "A queued quote with a changed " + change;
          const onlyOutside = await ok<{ id: string; draftRevision: number }>("automation.flow.create", { definition: {
            ...definition, do: [{ deliver: { call: "chat.flowmessage.send:1@default", with: { text: heldText, recipients: [{ kind: "target", id: heldTarget.id }] } } }],
          } });
          await ok("automation.flow.turnon", { id: onlyOutside.id, revision: onlyOutside.draftRevision });
          const queued = await ok<{ run: string }>("automation.flow.run", { id: onlyOutside.id, mode: "live", input: quote });
          await drive();
          const receipt = await ok<{ steps: { outputValue: Shown }[] }>("automation.run.get", { id: queued.run });
          const task = receipt.steps[0].outputValue.destinations[0].task!;
          let preparing!: () => void, resume!: () => void;
          const entered = new Promise<void>(resolve => { preparing = resolve; });
          const released = new Promise<void>(resolve => { resume = resolve; });
          const reader = secrets.read.bind(secrets);
          const held = t.mock.method(secrets, "read", async (ref: string) => {
            const value = await reader(ref);
            if (value === heldAddress) { preparing(); await released; }
            return value;
          });
          const dispatch = drive();
          try {
            await entered;
            if (change === "destination") await ok(ops.update.id, { id: heldTarget.id, address: heldAddress + "-replaced" });
            else await ok("workspace.module.turn", { module: change, on: false });
          } finally {
            resume();
            held.mock.restore();
            await dispatch;
          }
          if (change !== "destination") await ok("workspace.module.turn", { module: change, on: true });
          assert.equal((await outcome(task))?.sent, false, change);
          assert.ok(!stand.posts.some(post => JSON.stringify(post.body).includes(heldText)), "the old and new receivers read zero bytes");
        }
        await ok("drive.access.grant", { id: flow.id, subject: { kind: "user", id: "bob" }, role: "viewer" });
        const shared = await tool<Shown>("chat.flowmessage.preview", example);
        assert.equal(shared.personal, false);
        assert.equal(shared.destinations[1].reason, "sharedFlow");
        const blocked = await runQuote("live");
        assert.equal(blocked.state, "failed", JSON.stringify(blocked));
        await drive();
        assert.equal(before().length, 1, "a shared Me anywhere in the selection refuses every recipient");
        const fixed = [recipients[0], recipients[2]];
        const revised = await ok<{ draftRevision: number }>("automation.flow.update", { id: flow.id, expectedRevision: flow.draftRevision,
          definition: { ...definition, do: [{ deliver: { call: "chat.flowmessage.send:1@default", with: { text: selected, recipients: fixed } } }] } });
        await ok("automation.flow.turnon", { id: flow.id, revision: revised.draftRevision });
        const sharedRun = await runQuote("live");
        assert.equal(sharedRun.state, "done", JSON.stringify(sharedRun));
        assert.equal(sharedRun.steps[0].outputValue.personal, false);
        assert.deepEqual(sharedRun.steps[0].outputValue.destinations.map(entry => entry.state), ["queued", "sent"]);
        await drive();
        assert.equal(before().length, 2, "the shared flow may still send to a fixed target and a member id from its data");
        assert.ok(!JSON.stringify(before()).includes(quote.amount));
      }
      await checkFlowMessage();

      // Every change is an event, and nothing anywhere holds an address or a secret (BAT-04).
      const events = await database.work.outbox.list({ workspace: "default", type: chatTargetEvents.changed.type, limit: 200 });
      assert.ok(events.some(event => (event.data as { change: string }).change === "tested"));
      assert.ok(events.some(event => (event.data as { change: string }).change === "removed"));
      const audit = await database.work.audit.list({ workspace: "default", limit: 500 });
      assert.ok(audit.some(entry => entry.capability === ops.create.id && entry.outcome === "done"));
      const everything = JSON.stringify([answers, events, audit, lines]);
      for (const part of secretParts) assert.ok(!everything.includes(part), `${part} left the secret store`);
    });
}
