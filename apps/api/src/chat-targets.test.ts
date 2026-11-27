import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { toolName } from "@open-workspace/core/capability";
import { chatTargetCapabilities as ops, chatTargetEvents, type AdministeredTarget, type TargetSent } from "@open-workspace/core/chat-platform-targets";
import { chatPlatformCapabilities as installations } from "@open-workspace/core/chat-platform-installations";
import { webhookAbilities, type Recipient } from "@open-workspace/core/recipient";
import { webhookAddresses } from "@open-workspace/connector-chat-webhooks/testing";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { CHAT_TARGETS, type ChatTargets } from "@open-workspace/server-core/chat-targets";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { installed } from "./modules.ts";
import { createLogger } from "./logs.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BAT-04 and BRG-001 to BRG-006 through HTTP and MCP on both databases, with a stand-in for each platform's webhook
 * and for Slack's Web API: webhooks of the five platforms added with their addresses checked, which then offer only
 * sending; "Send test message" says in words that a webhook was removed, that the app is not in the channel and that
 * the rate was limited; an app's channel added from a pasted link and found by name; who may send to each, and a
 * guest to none; and nobody, the administrator included, ever reading an address or a secret again, in any answer,
 * event, audit record or log line. What a person sees is in tests/chat-targets.spec.ts.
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
  let inChannel = true;
  const channels = [{ id: "C0SALES01", name: "sales" }, { id: "C0SUPPORT", name: "support" }, { id: "G0BOARD01", name: "sales-board" }];
  const answer = (status: number, body: unknown = "") => Promise.resolve({ status, body: typeof body === "string" ? body : JSON.stringify(body) });
  const transport: GuardedOutsideTransport = async ({ url, body, headers }) => {
    const address = new URL(url);
    if (address.hostname === "slack.com") {
      assert.equal(headers.authorization, `Bearer ${BOT_TOKEN}`);
      const method = address.pathname.slice("/api/".length);
      if (method === "auth.test") return answer(200, { ok: true, user_id: "U0BOT", bot_id: "B0BOT" });
      if (method === "conversations.info") {
        const channel = channels.find(item => item.id === address.searchParams.get("channel"));
        return answer(200, channel ? { ok: true, channel } : { ok: false, error: "channel_not_found" });
      }
      if (method === "conversations.list") return answer(200, { ok: true, channels });
      if (method === "chat.postMessage") return answer(200, inChannel ? { ok: true, ts: "1800000000.000100" } : { ok: false, error: "not_in_channel" });
      return answer(404);
    }
    posts.push({ url, body: JSON.parse(body) });
    const platform = Object.entries(webhookAddresses).find(([, known]) => url.startsWith(known))?.[0];
    if (!platform) return answer(404);
    if (removed.has(platform)) return platform === "feishu" ? answer(200, { code: 19001, msg: "param invalid: incoming webhook access token invalid" }) : answer(404, "no_service");
    if (platform === "slack") return answer(200, "ok");
    if (platform === "teams") return answer(202);
    if (platform === "google-chat") return answer(200, { name: "spaces/AAAATESTSPACE/messages/one" });
    if (platform === "discord") return answer(200, { id: "1" });
    if (platform === "feishu") {
      const sent = JSON.parse(body) as { timestamp?: string; sign?: string };
      const expected = createHmac("sha256", `${sent.timestamp}\n${SIGNING}`).digest("base64");
      return answer(200, sent.sign === expected ? { code: 0, msg: "success", data: {} } : { code: 19021, msg: "sign match fail" });
    }
    return answer(200, { code: 0 });
  };
  return { transport, removed, posts, notInChannel: () => { inChannel = false; } };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BAT-04 webhook targets only send, report a removed webhook in words and never show their address; app targets from a link or by name, over HTTP and MCP`,
    { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
      const pg = engine === "postgres" ? await startTestPostgres() : undefined;
      const matrix = await homeserver(t);
      const stand = platforms();
      const lines: string[] = [];
      const log = createLogger({ level: "debug", format: "json", write: line => { lines.push(line); } });
      // Forward's check at sending (BR3) asks the port itself.
      let port: () => ChatTargets | undefined = () => undefined;
      const asker: ServerModule = {
        manifest: { id: "targetsfixture", version: "0.1.0", platform: PLATFORM_API, testing: true, optional: [CHAT_TARGETS] },
        start(_context, services) { port = () => services.find(CHAT_TARGETS); return {}; },
      };
      const ws = await accountsServer(t, {
        WORKSPACE_URL: "https://workspace.example.test",
        WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,slack,feishu,chatwebhooks,targetsfixture", WORKSPACE_TESTING: "1",
        WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
        ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
      }, [...installed, asker], { log, outsideTransport: stand.transport }).finally(() => { if (pg) t.after(() => pg.stop()); });
      const { capability, mcp, person, database } = ws;
      const ada = await person("ada", "owner"), grace = await person("grace", "member"), bob = await person("bob", "member"), hedy = await person("hedy", "guest");
      await database.organization.putGroup({ workspace: "default", id: "sales", name: "Sales", createdAt: 1 });
      await database.organization.addGroupMember("default", "sales", "user", "grace");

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
      assert.deepEqual(webhooks.map(entry => entry.platform), ["slack", "teams", "google-chat", "discord", "feishu", "lark"]);
      assert.ok(webhooks.every(entry => JSON.stringify(entry.can) === JSON.stringify(webhookAbilities)));

      // An address is taken only on its platform's own HTTPS host (BRG-001).
      for (const [platform, address] of [["slack", webhookAddresses.feishu], ["feishu", "http://open.feishu.cn/open-apis/bot/v2/hook/x"],
        ["discord", "https://discord.com.attacker.example/api/webhooks/123456789012345678/x"], ["google-chat", "https://127.0.0.1/v1/spaces/A/messages?key=k&token=t"]] as const) {
        const refused = await call(ops.create.id, { platform, connection: "webhook", address, conversation: "Sales" });
        assert.equal(refused.status, 400, `${platform} took ${address}`);
      }
      assert.equal((await call(ops.create.id, { platform: "slack", connection: "webhook", address: webhookAddresses.slack, conversation: "Sales", secrets: { signingSecret: "x" } })).status, 400);
      assert.equal((await call(ops.create.id, { platform: "slack", connection: "webhook", address: webhookAddresses.slack })).status, 400);

      // A webhook of each of the five platforms, named as people will see it.
      const made: Record<string, AdministeredTarget> = {};
      for (const [platform, name] of [["slack", "Sales"], ["teams", "Sales"], ["google-chat", "Sales"], ["discord", "Sales"]] as const) {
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
      // Two targets shown alike are refused; a name that tells them apart is taken.
      assert.equal((await call(ops.create.id, { platform: "feishu", connection: "webhook", address: webhookAddresses.feishu, conversation: "sales" })).status, 409);
      const rules = await ok<AdministeredTarget>(ops.create.id, { platform: "lark", connection: "webhook", address: webhookAddresses.lark, conversation: "Board", audience: { who: "rules" } });

      // Send test message: sent, as each platform takes it, within the platform's rate: Slack takes one a second from a webhook.
      assert.deepEqual(await ok<TargetSent>(ops.test.id, { id: made.slack.id }), { sent: true });
      const again = await ok<TargetSent>(ops.test.id, { id: made.slack.id });
      assert.equal(again.sent === false && again.why, "rate_limited");
      for (const target of Object.values(made).filter(item => item.platform !== "slack")) {
        assert.deepEqual(await ok<TargetSent>(ops.test.id, { id: target.id }), { sent: true }, target.platform);
      }
      const feishuPost = stand.posts.find(post => post.url === webhookAddresses.feishu)!.body;
      assert.deepEqual(feishuPost.content, { text: "This is a test message from Open Workspace. Messages sent from the workspace to Feishu · Sales arrive here." });
      assert.ok(stand.posts.some(post => post.url === webhookAddresses.discord + "?wait=true"));

      // BAT-04: a removed webhook is said in words, and kept as the target's last test.
      stand.removed.add("discord");
      const removed = await ok<TargetSent>(ops.test.id, { id: made.discord.id });
      assert.deepEqual(removed, { sent: false, why: "removed", reason: "The webhook or the conversation was removed on the platform." });
      const listed = await ok<AdministeredTarget[]>(ops.list.id, {});
      assert.equal(listed.find(entry => entry.id === made.discord.id)?.tested?.why, "removed");
      stand.removed.add("feishu");
      assert.equal((await ok<TargetSent & { why?: string }>(ops.test.id, { id: made.feishu.id })).why, "removed");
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
      const forRule = (await ok<{ results: Recipient[] }>("chat.recipient.search", { kinds: ["target"], purpose: "rule", limit: 50 }, bob)).results;
      assert.ok(names(forRule).includes("Lark · Board"), "a target kept for rules is offered for a rule");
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
      // An installation turned off takes its targets out of the picker.
      await ok(installations.update.id, { id: installation, state: "off" });
      assert.ok(!names(await outside(bob)).includes("Univer Slack · #sales"));
      assert.equal((await ok<TargetSent & { why?: string }>(ops.test.id, { id: channel.id })).why, "connection_off");

      // Over MCP, where the organization opened administration to apps.
      assert.equal((await call("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 })).status, 200);
      const tool = async <T>(id: string, input: object) => {
        const result = await mcp("tools/call", { name: toolName(id), arguments: input }, ada);
        answers.push(result.body);
        assert.equal(result.status, 200);
        assert.ok(result.body.result && !result.body.result.isError, JSON.stringify(result.body));
        return JSON.parse(result.body.result.content[0].text) as T;
      };
      const overMcp = await tool<AdministeredTarget>(ops.create.id, { platform: "google-chat", connection: "webhook", address: webhookAddresses["google-chat"], conversation: "Support" });
      assert.deepEqual(overMcp.can, webhookAbilities);
      stand.removed.add("google-chat");
      assert.deepEqual(await tool<TargetSent>(ops.test.id, { id: overMcp.id }), { sent: false, why: "removed", reason: "The webhook or the conversation was removed on the platform." });
      assert.ok((await tool<AdministeredTarget[]>(ops.list.id, {})).some(entry => entry.id === overMcp.id));
      assert.equal((await tool<AdministeredTarget>(ops.get.id, { id: overMcp.id })).display.conversation, "Support");
      assert.deepEqual(await tool(ops.remove.id, { id: overMcp.id }), { removed: true });
      assert.deepEqual(await ok(ops.remove.id, { id: rules.id }), { removed: true });
      assert.equal((await call(ops.get.id, { id: rules.id })).status, 404);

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
