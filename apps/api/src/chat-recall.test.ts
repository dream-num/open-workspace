import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as lark from "@open-workspace/connector-feishu/testing";
import { toolName } from "@open-workspace/core/capability";
import { chatPlatformCapabilities as installations } from "@open-workspace/core/chat-platform-installations";
import { chatTargetCapabilities as targetOps } from "@open-workspace/core/chat-platform-targets";
import { retentionCapabilities } from "@open-workspace/core/retention";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import type { GuardedOutsideTransport } from "@open-workspace/server-core/outside-transport";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { homeserver, MATRIX_KEY } from "./chat-matrix.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Integration tests for Chat message recall (CHAT-112 to CHAT-117; Acceptance CHAT-AT-112 to CHAT-AT-117)
 * across HTTP, MCP, real CLI (`apps/cli/src/main.ts`), Feishu private-group bridge, Knowledge, Notifications,
 * legal hold & content-free audit, agent `identity.activity.undo`, and Flows (`modules/automation`),
 * on BOTH SQLite and PostgreSQL.
 */

const execFileAsync = promisify(execFile);
const CLI_ENTRY = fileURLToPath(new URL("../../cli/src/main.ts", import.meta.url));
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

interface ChatPolicyView {
  historyDefault: "on" | "off";
  historyDefaultLocked: boolean;
  messageExpiryDays: number;
  autoAcceptInvitations: boolean;
  externalMessaging: "off" | "trusted_domains" | "anyone";
  externalSpaces: "off" | "trusted_domains" | "anyone";
  fileSharing: "all" | "internal_only" | "off";
  externalFileSharing: boolean;
  thirdPartyApps: "allowed" | "trusted_only" | "off";
  thirdPartyAppsAllowlist: string[];
  trustedDomainsOnly: boolean;
  identityAppAccess: "any" | "trusted";
  messageTakeBack: "remove" | "recall";
  recallWindowMinutes: number;
  recallReedit: boolean;
  recallReeditMinutes: number;
}

interface ConversationView {
  id: string;
  name?: string;
  takeBack?: {
    mode: "remove" | "recall";
    windowMinutes: number;
    reedit: boolean;
    reeditMinutes: number;
  };
}

interface ChatMessageView {
  id: string;
  conversation: string;
  thread?: string;
  sender: { kind: string; id: string; name?: string; platform?: string };
  sentAt: number;
  text: string;
  mentions: { ref: { kind: string; id: string }; start: number; length: number }[];
  everyone: boolean;
  removed?: {
    at: number;
    by: "author" | "manager" | "administrator" | "retention";
    kind?: "remove" | "recall";
    mode?: "remove" | "recall";
  };
  recalledText?: unknown;
}

interface RemoveMessageResult {
  conversation: string;
  message: string;
  removed: boolean;
  mode: "remove" | "recall";
  recalledText?: {
    text: string;
    mentions: { ref: { kind: string; id: string }; start: number; length: number }[];
    everyone: boolean;
  };
  bridgeWarnings?: {
    platform: string;
    platformName: string;
    reason: string;
    message: string;
  }[];
}

interface LocateResult {
  conversation: string;
  message?: string;
  reason?: string;
}

interface RetentionSweepResult {
  dryRun: boolean;
  checked: number;
  removed: number;
  preservedByHold: number;
  preservedByRule: number;
  asOf: number;
}

interface AuditEntry {
  id: string;
  at: number;
  capability?: string;
  actor: { id: string; kind: string };
  outcome: string;
  operation?: {
    parent?: { type: string; id: string };
    resource?: { type: string; id: string };
  };
}

interface ActivityStep {
  operation: string;
  capability?: string;
  outcome: string;
  resource?: { type: string; id: string };
  undo: { available: boolean; capability?: string; undoneAt?: number };
}

interface ActivityTask {
  id: string;
  steps: ActivityStep[];
}

interface FlowStarter {
  type: string;
  module: string;
  data?: {
    properties?: Record<string, { type?: string; enum?: string[] }>;
  };
}

interface FlowFunction {
  id: string;
}

interface ErrorPayload {
  code?: string;
  message?: string;
  detail?: {
    reason?: string;
    windowMinutes?: number;
    resolution?: string;
    request?: { id: string };
  };
}

async function runCli(args: string[], env: Record<string, string>) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, ["--experimental-strip-types", CLI_ENTRY, ...args], {
      env: { ...process.env, ...env },
      timeout: 20_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof err.code === "number" ? err.code : 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

function makeCliConfig(
  t: TestContext,
  serverUrl: string,
  auth: { clientId: string; accessToken: string; refreshToken: string; scope: string },
  expiresAt: number,
) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-recall-cli-"));
  t.after(() => removeTestDirectory(dir));
  const owDir = join(dir, "open-workspace");
  mkdirSync(owDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(owDir, "cli.json"), JSON.stringify({
    server: serverUrl,
    clientId: auth.clientId,
    accessToken: auth.accessToken,
    refreshToken: auth.refreshToken,
    expiresAt,
    scope: auth.scope,
  }), { mode: 0o600 });
  return { XDG_CONFIG_HOME: dir, WORKSPACE_SERVER: serverUrl };
}

function createFeishuTransport(group: string, userId: string, speakerName: string) {
  let refuseDelete = false;
  let deleteRefusalCode = 230018;
  let deleteRefusalMsg = "Recall time limit exceeded";
  const inboundTexts = new Map<string, string>();
  const writes: { path: string; method: string; body: Record<string, unknown> }[] = [];
  const deletes: { path: string; messageId: string }[] = [];
  const receipts = new Map<string, string>();

  const json = (status: number, body: object) => ({ status, body: JSON.stringify(body) });
  const ok = (body: object) => json(200, { code: 0, ...body });

  const transport: GuardedOutsideTransport = async (req) => {
    const url = new URL(req.url);
    const path = url.pathname;
    assert.equal(url.hostname, "open.feishu.cn");
    if (path.endsWith("/tenant_access_token/internal")) {
      return ok({ tenant_access_token: lark.tenantToken, expire: 7200 });
    }
    assert.equal(req.headers.authorization, "Bearer " + lark.tenantToken);
    if (path.endsWith("/bot/v3/info")) {
      return ok({ bot: { activate_status: 2, app_name: "RecallBoard", open_id: lark.botUserId } });
    }
    if (path.endsWith("/chats/" + group)) {
      return ok({ data: { name: "Recall Group", external: false, chat_type: "private", chat_mode: "group", tenant_key: lark.tenant } });
    }
    if (path.endsWith("/members")) {
      return ok({ data: { has_more: false, items: [{ member_id_type: "open_id", member_id: userId, name: speakerName }] } });
    }
    if (req.method === "GET" && path.includes("/im/v1/messages/")) {
      const mid = path.split("/").at(-1)!;
      const text = inboundTexts.get(mid) ?? "Inbound Feishu message";
      return ok({
        data: {
          items: [{
            message_id: mid,
            chat_id: group,
            msg_type: "text",
            updated: false,
            deleted: false,
            sender: { sender_type: "user", id_type: "open_id", id: userId, tenant_key: lark.tenant },
            update_time: String(Date.now()),
            body: { content: JSON.stringify({ text }) },
          }],
        },
      });
    }
    const body = req.body ? JSON.parse(req.body) as Record<string, unknown> : {};
    writes.push({ path, method: req.method, body });
    if (req.method === "DELETE" && path.includes("/im/v1/messages/")) {
      const messageId = path.split("/").at(-1)!;
      deletes.push({ path, messageId });
      if (refuseDelete) {
        return json(400, { code: deleteRefusalCode, msg: deleteRefusalMsg });
      }
      return ok({});
    }
    if (req.method === "POST") {
      const uuid = String(body.uuid ?? `u-${receipts.size + 1}`);
      let id = receipts.get(uuid);
      if (!id) {
        id = `om_copy${receipts.size + 1}`;
        receipts.set(uuid, id);
      }
      return ok({ data: { message_id: id } });
    }
    return ok({});
  };

  return {
    transport,
    writes,
    deletes,
    inboundTexts,
    setRefuseDelete(refuse: boolean, code = 230018, msg = "Recall time limit exceeded") {
      refuseDelete = refuse;
      deleteRefusalCode = code;
      deleteRefusalMsg = msg;
    },
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: Chat message recall end-to-end (CHAT-112 to CHAT-117, CHAT-AT-112 to CHAT-AT-117)`, { timeout: 180_000 }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const matrix = await homeserver(t);

    let clockMs = Date.now();
    let events!: Events;
    let tasks!: Tasks;
    const published: { type: string; data: Record<string, unknown> }[] = [];

    const fixture: ServerModule = {
      manifest: {
        id: "recallfixture",
        version: "0.1.0",
        platform: PLATFORM_API,
        testing: true,
        provides: [TIME],
        requires: [EVENTS, TASKS],
      },
      async start(_host, services) {
        events = services.get(EVENTS);
        tasks = services.get(TASKS);
        services.provide(TIME, { now: () => new Date(clockMs).toISOString() } as never);
        events.subscribe({
          name: "recallfixture.capture",
          types: ["chat.policy.changed", "chat.message.removed"],
          async handle(event) {
            published.push({ type: event.type, data: event.data as Record<string, unknown> });
          },
        });
        return { status: () => ({ ready: true }) };
      },
    };

    const feishuGroup = "oc_abcdef01";
    const feishuUser = "ou_abcdef01";
    const feishu = createFeishuTransport(feishuGroup, feishuUser, "Li");

    const server = await accountsServer(t, {
      WORKSPACE_URL: "https://workspace.test",
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "off",
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,knowledge,automation,feishu,recallfixture",
      WORKSPACE_CHAT_MATRIX_URL: matrix,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture], { outsideTransport: feishu.transport });

    const listenUrl = await server.server.app.listen({ host: "127.0.0.1", port: 0 });
    const sessionMs = 30 * DAY_MS;

    // Users: Ada (owner/admin & space manager), Alice (member/author), Bob (member/recipient).
    const ada = await server.person("ada", "owner", "default", sessionMs);
    const alice = await server.person("alice", "member", "default", sessionMs);
    const bob = await server.person("bob", "member", "default", sessionMs);
    await server.database.accounts.putUser({ id: "ada", name: "Ada Lovelace", email: "ada@example.com" }, clockMs, true);
    await server.database.accounts.putUser({ id: "alice", name: "Alice Chen", email: "alice@example.com" }, clockMs, true);
    await server.database.accounts.putUser({ id: "bob", name: "Bob Smith", email: "bob@example.com" }, clockMs, true);

    async function callHttp(capability: string, input: object, who: Headers) {
      const res = await server.capability(capability, input, who);
      return { status: res.status, body: res.body as unknown, error: res.status >= 400 };
    }
    async function okHttp<T>(capability: string, input: object, who: Headers): Promise<T> {
      const res = await callHttp(capability, input, who);
      assert.equal(res.error, false, `HTTP ${capability} failed (${res.status}): ${JSON.stringify(res.body)}`);
      return res.body as T;
    }
    async function callMcp(capability: string, input: object, who: Headers) {
      const res = await server.mcp("tools/call", { name: toolName(capability), arguments: input }, who);
      const result = res.body?.result;
      if (!result) return { error: true, body: res.body as ErrorPayload };
      const text = (result.content as { text: string }[]).map((part) => part.text).join("");
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
      return { error: Boolean(result.isError), body: (result.structuredContent ?? parsed) as ErrorPayload };
    }

    const flush = async (passes = 4) => {
      for (let i = 0; i < passes; i++) {
        await events.dispatch();
        await tasks.tick();
        await tasks.idle();
      }
    };

    const untilFlush = async <T>(read: () => Promise<T | undefined | false>, what: string, timeoutMs = 15_000): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await flush(2);
        const value = await read();
        if (value) return value;
        await delay(30);
      }
      assert.fail(`Timed out waiting for ${what}`);
    };

    // Enable MCP administration so admin checks can be exercised over MCP too.
    const initialSettings = await okHttp<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, ada);
    const mcpAdminVer = initialSettings.find((entry) => entry.key === "workspace.mcpAdministration")?.own?.version ?? 0;
    await okHttp("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpAdminVer }, ada);
    // Recall is about what is taken back once told: the organization tells a mention at once here, since this test's
    // clock stands still and a held mention would never come due (the delay has its own tests, mention-delay.test.ts).
    await okHttp("admin.setting.change", { key: "notifications.mention.delaySeconds", value: 0, expectedVersion: 0 }, ada);

    const adminCliApp = await server.app("Recall Admin CLI", ada, "read write administer", "default", undefined, { trust: "PT8H" });
    const aliceMcpApp = await server.app("Alice MCP Client", alice, "read write", "default", undefined, { trust: "PT8H" });

    // Create main shared space managed by Ada, with Alice and Bob as members.
    const space = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "space",
      name: "Recall Integration Space",
      people: ["alice", "bob"],
    }, ada);

    let removedInRemoveModeId = "";
    let recalledInRecallModeId = "";

    // =========================================================================
    // 1. Default "remove" mode unchanged (Acceptance #1)
    // =========================================================================
    await t.test("1. Default remove mode unchanged (Acceptance #1)", async () => {
      const policy = await okHttp<ChatPolicyView>("chat.policy.get", {}, ada);
      assert.equal(policy.messageTakeBack, "remove");
      assert.equal(policy.recallWindowMinutes, 1440);
      assert.equal(policy.recallReedit, true);
      assert.equal(policy.recallReeditMinutes, 5);

      const sent = await okHttp<ChatMessageView>("chat.message.send", {
        conversation: space.id,
        text: "Message removed in default remove mode",
      }, alice);
      removedInRemoveModeId = sent.id;

      const beforeEvents = published.filter((e) => e.type === "chat.message.removed").length;
      clockMs = sent.sentAt + 3 * MINUTE_MS;
      const res = await okHttp<RemoveMessageResult>("chat.message.remove", {
        conversation: space.id,
        message: sent.id,
      }, alice);
      assert.equal(res.removed, true);
      assert.equal(res.mode, "remove");
      assert.equal(res.recalledText, undefined);

      await flush();
      const removedEvents = published.filter((e) => e.type === "chat.message.removed");
      assert.ok(removedEvents.length > beforeEvents, "chat.message.removed event emitted");
      const ev = removedEvents.find((e) => e.data.message === sent.id);
      assert.ok(ev, "event matches removed message");
      assert.equal(ev.data.by, "author");
      assert.equal(ev.data.kind, "remove");

      const view = await okHttp<ChatMessageView>("chat.message.get", { conversation: space.id, message: sent.id }, bob);
      assert.equal(view.removed?.by, "author");
      assert.equal(view.removed?.kind, "remove");
      assert.equal(view.removed?.mode, "remove");
    });

    // =========================================================================
    // 2. Admin policy update, validation, audit, CLI round-trip & non-retroactivity
    //    (CHAT-112, Acceptance #2, #8)
    // =========================================================================
    await t.test("2. Admin policy update, validation, audit, CLI round-trip & non-retroactivity (CHAT-112)", async () => {
      // Non-admin refused (403) on chat.policy.get and chat.policy.update.
      assert.equal((await callHttp("chat.policy.get", {}, alice)).status, 403);
      assert.equal((await callHttp("chat.policy.update", { messageTakeBack: "recall" }, alice)).status, 403);
      assert.equal((await callMcp("chat.policy.get", {}, aliceMcpApp.headers)).error, true);
      assert.equal((await callMcp("chat.policy.update", { messageTakeBack: "recall" }, aliceMcpApp.headers)).error, true);

      // Out-of-range values rejected.
      for (const bad of [
        { recallWindowMinutes: 1 },
        { recallWindowMinutes: 10081 },
        { recallReeditMinutes: 0 },
        { recallReeditMinutes: 61 },
      ]) {
        const res = await callHttp("chat.policy.update", bad, ada);
        assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}, got ${res.status}`);
        assert.equal((res.body as ErrorPayload).code, "invalid_input");
      }

      // Admin enables recall mode via HTTP and verifies event + audit.
      const beforePolicyEvents = published.filter((e) => e.type === "chat.policy.changed").length;
      const updated = await okHttp<ChatPolicyView>("chat.policy.update", {
        messageTakeBack: "recall",
        recallWindowMinutes: 1440,
        recallReedit: true,
        recallReeditMinutes: 5,
      }, ada);
      assert.equal(updated.messageTakeBack, "recall");
      assert.equal(updated.recallWindowMinutes, 1440);
      assert.equal(updated.recallReedit, true);
      assert.equal(updated.recallReeditMinutes, 5);

      await flush();
      const policyEvents = published.filter((e) => e.type === "chat.policy.changed");
      assert.ok(policyEvents.length > beforePolicyEvents, "chat.policy.changed event published");
      const lastPolicyEv = policyEvents.at(-1)!;
      assert.equal(lastPolicyEv.data.changedBy, "ada");
      assert.ok(Array.isArray(lastPolicyEv.data.keys) && (lastPolicyEv.data.keys as string[]).includes("chat.messageTakeBack"));

      const policyAudits = await okHttp<AuditEntry[]>("admin.audit.list", { capability: "chat.policy.update", limit: 10 }, ada);
      assert.ok(policyAudits.some((entry) => entry.actor.id === "ada" && entry.outcome === "done"), "audit entry recorded for chat.policy.update");

      // Real CLI round-trip against the live listening HTTP server.
      const cliEnv = makeCliConfig(
        t,
        listenUrl,
        {
          clientId: adminCliApp.client,
          accessToken: adminCliApp.tokens.access_token as string,
          refreshToken: adminCliApp.tokens.refresh_token as string,
          scope: "read write administer",
        },
        Date.now() + sessionMs,
      );

      const cliSet = await runCli([
        "chat", "policy", "update",
        "--message-take-back", "recall",
        "--recall-window-minutes", "360",
        "--recall-reedit", "false",
        "--recall-reedit-minutes", "15",
      ], cliEnv);
      assert.equal(cliSet.code, 0, `CLI chat policy update failed (${cliSet.code}): ${cliSet.stderr}`);
      const cliUpdated = JSON.parse(cliSet.stdout) as ChatPolicyView;
      assert.equal(cliUpdated.messageTakeBack, "recall");
      assert.equal(cliUpdated.recallWindowMinutes, 360);
      assert.equal(cliUpdated.recallReedit, false);
      assert.equal(cliUpdated.recallReeditMinutes, 15);

      const cliGet = await runCli(["chat", "policy", "get"], cliEnv);
      assert.equal(cliGet.code, 0, `CLI chat policy get failed (${cliGet.code}): ${cliGet.stderr}`);
      const cliFetched = JSON.parse(cliGet.stdout) as ChatPolicyView;
      assert.equal(cliFetched.messageTakeBack, "recall");
      assert.equal(cliFetched.recallWindowMinutes, 360);
      assert.equal(cliFetched.recallReedit, false);
      assert.equal(cliFetched.recallReeditMinutes, 15);

      // Restore standard recall policy (24h, reedit on, 5m) via CLI as well.
      const cliRestore = await runCli([
        "chat", "policy", "update",
        "--message-take-back", "recall",
        "--recall-window-minutes", "1440",
        "--recall-reedit", "true",
        "--recall-reedit-minutes", "5",
      ], cliEnv);
      assert.equal(cliRestore.code, 0, `CLI chat policy restore failed (${cliRestore.code}): ${cliRestore.stderr}`);
      const restored = JSON.parse(cliRestore.stdout) as ChatPolicyView;
      assert.equal(restored.messageTakeBack, "recall");
      assert.equal(restored.recallWindowMinutes, 1440);
      assert.equal(restored.recallReedit, true);
      assert.equal(restored.recallReeditMinutes, 5);

      // Mode non-retroactivity: earlier remove-mode message STILL has kind="remove", mode="remove" now that org is in recall mode.
      const earlierRemoved = await okHttp<ChatMessageView>("chat.message.get", {
        conversation: space.id,
        message: removedInRemoveModeId,
      }, bob);
      assert.equal(earlierRemoved.removed?.kind, "remove");
      assert.equal(earlierRemoved.removed?.mode, "remove");

      // Recall a message in recall mode, then switch back to remove mode and verify it stays kind="recall", mode="recall".
      const toRecall = await okHttp<ChatMessageView>("chat.message.send", {
        conversation: space.id,
        text: "Historical recall non-retroactivity check",
      }, alice);
      recalledInRecallModeId = toRecall.id;
      clockMs = toRecall.sentAt + 2 * MINUTE_MS;
      const recalledRes = await okHttp<RemoveMessageResult>("chat.message.remove", {
        conversation: space.id,
        message: toRecall.id,
      }, alice);
      assert.equal(recalledRes.mode, "recall");

      await okHttp<ChatPolicyView>("chat.policy.update", { messageTakeBack: "remove" }, ada);
      const afterSwitchBack = await okHttp<ChatMessageView>("chat.message.get", {
        conversation: space.id,
        message: recalledInRecallModeId,
      }, bob);
      assert.equal(afterSwitchBack.removed?.kind, "recall");
      assert.equal(afterSwitchBack.removed?.mode, "recall");

      // Switch back to recall mode for the remaining recall scenarios.
      await okHttp<ChatPolicyView>("chat.policy.update", {
        messageTakeBack: "recall",
        recallWindowMinutes: 1440,
        recallReedit: true,
        recallReeditMinutes: 5,
      }, ada);
    });

    // =========================================================================
    // 3. Author recall inside window, recalledText privacy, idempotency,
    //    Knowledge index, notifications & locate (CHAT-113, CHAT-114, CHAT-116)
    // =========================================================================
    await t.test("3. Author recall inside window, recalledText privacy, idempotency, Knowledge, notifications & locate", async () => {
      const uniqueToken = "ZirconiumRecallToken42";
      const mentionText = `Hey @Bob Smith check ${uniqueToken} before launch`;
      const mentionStart = mentionText.indexOf("@Bob Smith");
      const sent = await okHttp<ChatMessageView>("chat.message.send", {
        conversation: space.id,
        text: mentionText,
        mentions: [{
          ref: { kind: "person", id: "bob", resource: { workspace: "default", type: "chat.conversation", id: space.id } },
          start: mentionStart,
          length: "@Bob Smith".length,
        }],
        everyone: false,
      }, alice);

      // Wait until Knowledge indexes the message and notifications exist for Bob.
      await untilFlush(async () => {
        const res = await okHttp<{ passages: { resource: { id: string }; text: string }[] }>("knowledge.search", {
          query: uniqueToken,
          module: "chat",
          ranking: "keyword",
        }, bob);
        return res.passages.some((p) => p.resource.id === sent.id);
      }, "Knowledge indexes sent chat message");

      const chatNotifsBefore = await okHttp<{ id: string; message: string; reason: string }[]>("chat.notification.list", {}, bob);
      assert.ok(chatNotifsBefore.some((n) => n.message === sent.id), "Bob has a chat mention notification before recall");

      await untilFlush(async () => {
        const bell = await okHttp<{ notifications: { id: string; readAt?: number }[]; unread: number }>(
          "notifications.notification.list", { app: "chat" }, bob,
        );
        return bell.notifications.length > 0 && bell.unread > 0;
      }, "Bob receives bell notification for mention");

      // Advance injectable clock by 10 minutes (well inside 24h recall window).
      clockMs = sent.sentAt + 10 * MINUTE_MS;

      const recalled = await okHttp<RemoveMessageResult>("chat.message.remove", {
        conversation: space.id,
        message: sent.id,
      }, alice);
      assert.equal(recalled.removed, true);
      assert.equal(recalled.mode, "recall");
      assert.ok(recalled.recalledText, "recalledText returned on first author recall");
      assert.equal(recalled.recalledText.text, mentionText);
      assert.equal(recalled.recalledText.everyone, false);
      assert.equal(recalled.recalledText.mentions.length, 1);
      assert.equal(recalled.recalledText.mentions[0]!.ref.kind, "person");
      assert.equal(recalled.recalledText.mentions[0]!.ref.id, "bob");

      // Second call is idempotent and NEVER returns recalledText again.
      const second = await okHttp<RemoveMessageResult>("chat.message.remove", {
        conversation: space.id,
        message: sent.id,
      }, alice);
      assert.equal(second.removed, true);
      assert.equal(second.mode, "recall");
      assert.equal(second.recalledText, undefined, "idempotent second recall must NOT return recalledText");

      // Bob inspects via chat.message.get and chat.message.list -> placeholder only, no text, no mentions, no recalledText.
      const bobGet = await okHttp<ChatMessageView>("chat.message.get", { conversation: space.id, message: sent.id }, bob);
      assert.equal(bobGet.text, "");
      assert.deepEqual(bobGet.mentions, []);
      assert.equal(bobGet.recalledText, undefined);
      assert.equal(bobGet.removed?.by, "author");
      assert.equal(bobGet.removed?.kind, "recall");
      assert.equal(bobGet.removed?.mode, "recall");
      assert.equal(typeof bobGet.removed?.at, "number");
      assert.equal(JSON.stringify(bobGet).includes(uniqueToken), false, "recalled content must not appear in get");

      const bobList = await okHttp<{ messages: ChatMessageView[] }>("chat.message.list", { conversation: space.id }, bob);
      const listed = bobList.messages.find((m) => m.id === sent.id);
      assert.ok(listed, "recalled message placeholder stays in timeline");
      assert.equal(listed.text, "");
      assert.deepEqual(listed.mentions, []);
      assert.equal(listed.recalledText, undefined);
      assert.equal(listed.removed?.by, "author");
      assert.equal(listed.removed?.kind, "recall");
      assert.equal(listed.removed?.mode, "recall");
      assert.equal(JSON.stringify(listed).includes(uniqueToken), false, "recalled content must not appear in list");

      // Event chat.message.removed carries by: "author", kind: "recall".
      await flush();
      const ev = published.find((e) => e.type === "chat.message.removed" && e.data.message === sent.id);
      assert.ok(ev, "chat.message.removed event emitted for recalled message");
      assert.equal(ev.data.by, "author");
      assert.equal(ev.data.kind, "recall");

      // Knowledge search no longer finds the recalled text.
      await untilFlush(async () => {
        const res = await okHttp<{ passages: { resource: { id: string } }[] }>("knowledge.search", {
          query: uniqueToken,
          module: "chat",
          ranking: "keyword",
        }, bob);
        return !res.passages.some((p) => p.resource.id === sent.id);
      }, "Knowledge removes recalled chat message");

      // Unread notifications and bell notifications for Bob are withdrawn.
      const chatNotifsAfter = await okHttp<{ id: string; message: string }[]>("chat.notification.list", {}, bob);
      assert.equal(chatNotifsAfter.some((n) => n.message === sent.id), false, "chat mention notification withdrawn");

      await untilFlush(async () => {
        const bell = await okHttp<{ notifications: { id: string }[]; unread: number }>(
          "notifications.notification.list", { app: "chat" }, bob,
        );
        return bell.unread === 0 && bell.notifications.length === 0;
      }, "bell notifications withdrawn for Bob");

      // Decision evidence: chat.message.locate resolves to recalled reason.
      const located = await okHttp<LocateResult>("chat.message.locate", {
        conversation: space.id,
        message: sent.id,
      }, bob);
      assert.deepEqual(located, {
        conversation: "ok",
        thread: "none",
        message: "removed",
        reason: "the source location is unavailable: recalled by its author",
      });
    });

    // =========================================================================
    // 4. After the recall window & space manager moderation (CHAT-113, Acceptance #3)
    // =========================================================================
    await t.test("4. After recall window (HTTP & MCP refused) & space manager moderation succeeds (CHAT-113)", async () => {
      const sent = await okHttp<ChatMessageView>("chat.message.send", {
        conversation: space.id,
        text: "Too old to recall after 25 hours",
      }, alice);

      // Advance clock by 25 hours (past 24h window).
      clockMs = sent.sentAt + 25 * HOUR_MS;

      // Author refused over HTTP with 412 precondition_failed + recall_window_passed.
      const httpRefused = await callHttp("chat.message.remove", {
        conversation: space.id,
        message: sent.id,
      }, alice);
      assert.equal(httpRefused.status, 412);
      const httpErr = httpRefused.body as ErrorPayload;
      assert.equal(httpErr.code, "precondition_failed");
      assert.equal(httpErr.detail?.reason, "recall_window_passed");

      // Message stays intact.
      const intactAfterHttp = await okHttp<ChatMessageView>("chat.message.get", { conversation: space.id, message: sent.id }, bob);
      assert.equal(intactAfterHttp.text, "Too old to recall after 25 hours");
      assert.equal(intactAfterHttp.removed, undefined);

      // Author refused over MCP with precondition_failed + recall_window_passed.
      const mcpRefused = await callMcp("chat.message.remove", {
        conversation: space.id,
        message: sent.id,
      }, aliceMcpApp.headers);
      assert.equal(mcpRefused.error, true);
      assert.equal(mcpRefused.body.code, "precondition_failed");
      assert.equal(mcpRefused.body.detail?.reason, "recall_window_passed");

      // Message still stays intact.
      const intactAfterMcp = await okHttp<ChatMessageView>("chat.message.get", { conversation: space.id, message: sent.id }, bob);
      assert.equal(intactAfterMcp.text, "Too old to recall after 25 hours");
      assert.equal(intactAfterMcp.removed, undefined);

      // Space manager (Ada) moderates Alice's message -> succeeds with by: "manager", kind: "remove", mode: "recall".
      const modRes = await okHttp<RemoveMessageResult>("chat.message.remove", {
        conversation: space.id,
        message: sent.id,
      }, ada);
      assert.equal(modRes.removed, true);
      assert.equal(modRes.mode, "remove");
      assert.equal(modRes.recalledText, undefined);

      const moderated = await okHttp<ChatMessageView>("chat.message.get", { conversation: space.id, message: sent.id }, bob);
      assert.equal(moderated.removed?.by, "manager");
      assert.equal(moderated.removed?.kind, "remove");
      assert.equal(moderated.removed?.mode, "recall");
    });

    // =========================================================================
    // 5. Bridged Feishu room (CHAT-115, Acceptance #5)
    // =========================================================================
    await t.test("5. Bridged Feishu private group: outbound recall, non-fatal bridgeWarnings & inbound recall (CHAT-115)", async () => {
      clockMs = Date.now();
      // Configure Feishu app installation and paired private group (following chat-targets.test.ts).
      const createdInst = await okHttp<{ installation: { id: string } }>(installations.create.id, {
        platform: "feishu",
        appName: "RecallBoard",
      }, ada);
      const instId = createdInst.installation.id;
      const configured = await okHttp<{ requestUrl: string }>(installations.update.id, {
        id: instId,
        credentials: {
          appId: lark.appId,
          appSecret: lark.appSecret,
          encryptKey: lark.encryptKey,
          verificationToken: lark.verificationToken,
        },
      }, ada);
      const callback = new URL(configured.requestUrl).pathname;
      const postFeishu = async (delivery: { rawBody: string; headers: unknown }) =>
        (await server.call("POST", callback, delivery.rawBody, { "content-type": "application/json", ...delivery.headers as Headers })).status;
      assert.equal(await postFeishu(lark.challenge("ready")), 200);

      const notifyFeishu = async (event: object, eventId: string, type = "im.message.receive_v1") =>
        postFeishu(lark.signed(JSON.stringify({
          schema: "2.0",
          header: { ...lark.mention.header, event_type: type, event_id: eventId, tenant_key: lark.tenant },
          event,
        }), String(Math.floor(Date.now() / 1000))));

      assert.equal(await notifyFeishu({}, "ev-before", "application.bot.menu_v6"), 200);

      const target = await okHttp<{ id: string; privatePairing: boolean }>(targetOps.create.id, {
        platform: "feishu",
        connection: "app",
        installation: instId,
        conversationId: feishuGroup,
      }, ada);
      assert.equal(target.privatePairing, true);
      await okHttp(installations.update.id, { id: instId, privateChannelMessages: true }, ada);

      const bridgedRoom = await okHttp<ConversationView>("chat.conversation.create", {
        kind: "space",
        name: "Feishu Bridged Room",
        people: ["alice", "bob"],
      }, ada);

      await okHttp("chat.forwardrule.create", {
        conversation: bridgedRoom.id,
        receivePrivateText: true,
        recipient: { kind: "target", id: target.id },
        operation: "recall-feishu-pair",
      }, ada);

      const listBridged = async () =>
        (await okHttp<{ messages: ChatMessageView[] }>("chat.message.list", { conversation: bridgedRoom.id }, alice)).messages;

      // Seed an inbound Feishu root message so Alice's replies cross the two-way bridge.
      // Use a timestamp strictly after the forwarding rule's activeSince so the private-channel inbox accepts it.
      const feishuEventAt = Date.now() + 5_000;
      feishu.inboundTexts.set("om_root1", "Topic from Li in Feishu");
      assert.equal(await notifyFeishu({
        sender: { sender_id: { open_id: feishuUser }, sender_type: "user", tenant_key: lark.tenant },
        message: {
          chat_id: feishuGroup,
          chat_type: "group",
          message_type: "text",
          message_id: "om_root1",
          content: JSON.stringify({ text: "Topic from Li in Feishu" }),
          create_time: String(feishuEventAt),
        },
      }, "ev-root-1"), 200);

      const rootMsg = await untilFlush(async () => {
        const msgs = await listBridged();
        return msgs.find((m) => m.text === "Topic from Li in Feishu");
      }, "inbound Feishu root message projected");
      assert.equal(rootMsg.sender.name, "Li (Feishu)");

      // (a) Within 24h: Alice replies in thread -> bridged to Feishu -> recalls -> Feishu receives DELETE, no bridgeWarnings.
      const writesBefore = feishu.writes.length;
      const reply1 = await okHttp<ChatMessageView>("chat.message.send", {
        conversation: bridgedRoom.id,
        thread: rootMsg.id,
        text: "Alice bridged reply within 24h",
      }, alice);
      await untilFlush(async () => feishu.writes.length > writesBefore && feishu.writes.some((w) => w.method === "POST"), "outbound bridged POST to Feishu");

      feishu.setRefuseDelete(false);
      const deletesBefore1 = feishu.deletes.length;
      clockMs = reply1.sentAt + 5 * MINUTE_MS;
      const recallOk = await okHttp<RemoveMessageResult>("chat.message.remove", {
        conversation: bridgedRoom.id,
        message: reply1.id,
      }, alice);
      assert.equal(recallOk.removed, true);
      assert.equal(recallOk.mode, "recall");
      assert.equal(recallOk.bridgeWarnings, undefined, "clean Feishu recall must have no bridgeWarnings");
      assert.equal(feishu.deletes.length, deletesBefore1 + 1, "Feishu mock received DELETE /open-apis/im/v1/messages/...");
      assert.ok(feishu.deletes.at(-1)!.path.includes("/open-apis/im/v1/messages/"));

      // (b) Past Feishu's own 24h limit while still within 48h org window: local recall succeeds AND bridgeWarnings populated.
      await okHttp<ChatPolicyView>("chat.policy.update", {
        messageTakeBack: "recall",
        recallWindowMinutes: 2880,
      }, ada);

      const writesBefore2 = feishu.writes.length;
      const reply2 = await okHttp<ChatMessageView>("chat.message.send", {
        conversation: bridgedRoom.id,
        thread: rootMsg.id,
        text: "Alice bridged reply past Feishu limit",
      }, alice);
      await untilFlush(async () => feishu.writes.length > writesBefore2, "second outbound bridged POST to Feishu");

      feishu.setRefuseDelete(true, 230018, "Recall time limit exceeded");
      const deletesBefore2 = feishu.deletes.length;
      clockMs = reply2.sentAt + 30 * HOUR_MS; // 30h: within 48h org window, past Feishu 24h limit
      const recallWarn = await okHttp<RemoveMessageResult>("chat.message.remove", {
        conversation: bridgedRoom.id,
        message: reply2.id,
      }, alice);
      assert.equal(recallWarn.removed, true);
      assert.equal(recallWarn.mode, "recall");
      assert.equal(feishu.deletes.length, deletesBefore2 + 1);
      assert.ok(recallWarn.bridgeWarnings && recallWarn.bridgeWarnings.length >= 1, "bridgeWarnings returned when Feishu refuses recall");
      assert.ok(
        recallWarn.bridgeWarnings.some((w) => w.message === "Recalled here; Feishu did not accept the recall: Recall time limit exceeded"),
        `unexpected bridgeWarnings: ${JSON.stringify(recallWarn.bridgeWarnings)}`,
      );
      const localAfterWarn = await okHttp<ChatMessageView>("chat.message.get", { conversation: bridgedRoom.id, message: reply2.id }, bob);
      assert.equal(localAfterWarn.removed?.kind, "recall");

      // Restore 24h recall window, clock, and allow delete again.
      clockMs = Date.now();
      feishu.setRefuseDelete(false);
      await okHttp<ChatPolicyView>("chat.policy.update", {
        messageTakeBack: "recall",
        recallWindowMinutes: 1440,
      }, ada);

      // (c) Inbound Feishu im.message.recalled_v1 in "recall" mode -> sender.name === "Li (Feishu)", removed.kind === "recall".
      assert.equal(await notifyFeishu({
        message_id: "om_root1",
        chat_id: feishuGroup,
        recall_time: String(feishuEventAt + 1_000),
      }, "ev-recall-root-1", "im.message.recalled_v1"), 200);

      const recalledInbound = await untilFlush(async () => {
        const msg = await okHttp<ChatMessageView>("chat.message.get", { conversation: bridgedRoom.id, message: rootMsg.id }, alice);
        return msg.removed ? msg : undefined;
      }, "inbound Feishu recall projected in recall mode");
      assert.equal(recalledInbound.sender.name, "Li (Feishu)");
      assert.equal(recalledInbound.removed?.kind, "recall");
      assert.equal(recalledInbound.removed?.mode, "recall");

      // (d) Inbound Feishu im.message.recalled_v1 in "remove" mode -> removed.kind === "remove".
      await okHttp<ChatPolicyView>("chat.policy.update", { messageTakeBack: "remove" }, ada);
      feishu.inboundTexts.set("om_root2", "Second Feishu topic in remove mode");
      assert.equal(await notifyFeishu({
        sender: { sender_id: { open_id: feishuUser }, sender_type: "user", tenant_key: lark.tenant },
        message: {
          chat_id: feishuGroup,
          chat_type: "group",
          message_type: "text",
          message_id: "om_root2",
          content: JSON.stringify({ text: "Second Feishu topic in remove mode" }),
          create_time: String(feishuEventAt + 2_000),
        },
      }, "ev-root-2"), 200);

      const rootMsg2 = await untilFlush(async () => {
        const msgs = await listBridged();
        return msgs.find((m) => m.text === "Second Feishu topic in remove mode");
      }, "second inbound Feishu message projected");
      assert.equal(rootMsg2.sender.name, "Li (Feishu)");

      assert.equal(await notifyFeishu({
        message_id: "om_root2",
        chat_id: feishuGroup,
        recall_time: String(feishuEventAt + 3_000),
      }, "ev-recall-root-2", "im.message.recalled_v1"), 200);

      const removedInbound = await untilFlush(async () => {
        const msg = await okHttp<ChatMessageView>("chat.message.get", { conversation: bridgedRoom.id, message: rootMsg2.id }, alice);
        return msg.removed ? msg : undefined;
      }, "inbound Feishu recall projected in remove mode");
      assert.equal(removedInbound.sender.name, "Li (Feishu)");
      assert.equal(removedInbound.removed?.kind, "remove");
      assert.equal(removedInbound.removed?.mode, "remove");

      // Switch back to recall mode for subsequent scenarios.
      await okHttp<ChatPolicyView>("chat.policy.update", {
        messageTakeBack: "recall",
        recallWindowMinutes: 1440,
        recallReedit: true,
        recallReeditMinutes: 5,
      }, ada);
    });

    // =========================================================================
    // 6. Legal hold & content-free audit (CHAT-116, Acceptance #6)
    // =========================================================================
    await t.test("6. Legal hold preservation & content-free audit record (CHAT-116)", async () => {
      clockMs = Date.now();
      const heldSpace = await okHttp<ConversationView>("chat.conversation.create", {
        kind: "space",
        name: "Legal Hold Recall Space",
        people: ["alice", "bob"],
      }, ada);

      // Place an active legal hold covering heldSpace.
      const hold = await okHttp<{ id: string }>(retentionCapabilities.holdCreate.id, {
        name: "Recall Litigation Hold",
        app: "chat",
        targetResources: [heldSpace.id],
        reason: "Preserve recalled message metadata under legal hold",
      }, ada);

      const canary = "CANARY-RECALL-SECRET-9981";
      const sent = await okHttp<ChatMessageView>("chat.message.send", {
        conversation: heldSpace.id,
        text: `Confidential payload: ${canary}`,
      }, alice);

      clockMs = sent.sentAt + 3 * MINUTE_MS;
      const recalled = await okHttp<RemoveMessageResult>("chat.message.remove", {
        conversation: heldSpace.id,
        message: sent.id,
      }, alice);
      assert.equal(recalled.removed, true);
      assert.equal(recalled.mode, "recall");

      // Enable 7-day expiry, advance clock 10 days, run retention sweep -> held conversation preserved!
      await okHttp<ChatPolicyView>("chat.policy.update", { messageExpiryDays: 7 }, ada);
      clockMs = sent.sentAt + 10 * DAY_MS;
      const sweep = await okHttp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, ada);
      assert.ok(sweep.preservedByHold >= 1, `expected message under legal hold preserved: ${JSON.stringify(sweep)}`);

      const stillPresent = await okHttp<ChatMessageView>("chat.message.get", {
        conversation: heldSpace.id,
        message: sent.id,
      }, bob);
      assert.equal(stillPresent.id, sent.id);
      assert.equal(stillPresent.removed?.kind, "recall");

      // Inspect audit records (both via admin.audit.list and database.work.audit.list).
      const apiAudits = await okHttp<AuditEntry[]>("admin.audit.list", { capability: "chat.message.remove", limit: 50 }, ada);
      const record = apiAudits.find((entry) => entry.operation?.resource?.id === sent.id);
      assert.ok(record, `expected chat.message.remove audit record for ${sent.id}`);
      assert.equal(record.operation?.parent?.id, heldSpace.id);
      assert.equal(record.operation?.resource?.id, sent.id);
      assert.equal(record.actor.id, "alice");
      assert.equal(typeof record.at, "number");
      assert.equal(JSON.stringify(record).includes(canary), false, "audit record MUST NOT contain recalled message text");

      const dbAudits = await server.database.work.audit.list({ workspace: "default", capability: "chat.message.remove", limit: 50 });
      const dbRecord = dbAudits.find((entry) => entry.operation?.resource?.id === sent.id);
      assert.ok(dbRecord, "database audit log contains chat.message.remove entry");
      assert.equal(dbRecord.operation?.parent?.id, heldSpace.id);
      assert.equal(dbRecord.actor.id, "alice");
      assert.equal(JSON.stringify(dbRecord).includes(canary), false, "database audit record MUST NOT contain recalled text");

      // Clean up hold & expiry policy.
      await okHttp<ChatPolicyView>("chat.policy.update", { messageExpiryDays: 0 }, ada);
      await okHttp(retentionCapabilities.holdRelease.id, { id: hold.id, reason: "Hold test complete" }, ada);
    });

    // =========================================================================
    // 7. Agent undo (`undo: "chat.message.remove"`) inside vs after window (CHAT-113)
    // =========================================================================
    await t.test("7. Agent undo (identity.activity.undo) succeeds inside window & refused past window (CHAT-113)", async () => {
      clockMs = Date.now();
      const agentGrantApp = await server.app(
        "Alice Personal Agent",
        alice,
        "read write",
        "default",
        undefined,
        { trust: "PT8H" },
      );

      // (a) Agent posts a message as Alice -> within window, identity.activity.undo recalls it!
      const msg1 = await okHttp<ChatMessageView>("chat.message.send", {
        conversation: space.id,
        text: "Agent post undone inside recall window",
      }, agentGrantApp.headers);

      const activity1 = await okHttp<{ tasks: ActivityTask[] }>("identity.activity.list", { limit: 50 }, alice);
      const step1 = activity1.tasks
        .flatMap((task) => task.steps)
        .find((step) => step.capability === "chat.message.send" && step.resource?.id === msg1.id);
      assert.ok(step1, `expected activity step for agent chat.message.send (${msg1.id})`);
      assert.equal(step1.undo.available, true);
      assert.equal(step1.undo.capability, "chat.message.remove");

      clockMs = msg1.sentAt + 10 * MINUTE_MS;
      const undone1 = await okHttp<ActivityStep>("identity.activity.undo", { operation: step1.operation }, alice);
      assert.equal(undone1.undo.available, false);
      assert.equal(typeof undone1.undo.undoneAt, "number");

      const msg1After = await okHttp<ChatMessageView>("chat.message.get", { conversation: space.id, message: msg1.id }, bob);
      assert.equal(msg1After.removed?.by, "author");
      assert.equal(msg1After.removed?.kind, "recall");
      assert.equal(msg1After.removed?.mode, "recall");

      // (b) Agent posts a second message as Alice -> advance clock by 25h -> identity.activity.undo refused!
      const msg2 = await okHttp<ChatMessageView>("chat.message.send", {
        conversation: space.id,
        text: "Agent post stays after recall window passes",
      }, agentGrantApp.headers);

      const activity2 = await okHttp<{ tasks: ActivityTask[] }>("identity.activity.list", { limit: 50 }, alice);
      const step2 = activity2.tasks
        .flatMap((task) => task.steps)
        .find((step) => step.capability === "chat.message.send" && step.resource?.id === msg2.id);
      assert.ok(step2, `expected activity step for second agent chat.message.send (${msg2.id})`);
      assert.equal(step2.undo.available, true);

      clockMs = msg2.sentAt + 25 * HOUR_MS;
      const lateUndo = await callHttp("identity.activity.undo", { operation: step2.operation }, alice);
      assert.equal(lateUndo.status, 412);
      const lateErr = lateUndo.body as ErrorPayload;
      assert.equal(lateErr.code, "precondition_failed");
      assert.equal(lateErr.detail?.reason, "recall_window_passed");

      // Message stays intact.
      const msg2After = await okHttp<ChatMessageView>("chat.message.get", { conversation: space.id, message: msg2.id }, bob);
      assert.equal(msg2After.text, "Agent post stays after recall window passes");
      assert.equal(msg2After.removed, undefined);
    });

    // =========================================================================
    // 8. Flows integration (CHAT-117)
    // =========================================================================
    await t.test("8. Flows catalog lists chat.message.remove & chat.message.removed (with kind) and triggers on recall (CHAT-117)", async () => {
      clockMs = Date.now();

      // Verify chat.message.remove is listed in Flows functions.
      const functions = await okHttp<FlowFunction[]>("automation.function.list", {}, alice);
      assert.ok(functions.some((fn) => fn.id === "chat.message.remove"), "chat.message.remove must be listed in automation.function.list");

      // Verify chat.message.removed is listed in Flows starters and declares `kind`.
      const starters = await okHttp<FlowStarter[]>("automation.starter.list", {}, alice);
      const removedStarter = starters.find((s) => s.type === "chat.message.removed");
      assert.ok(removedStarter, "chat.message.removed must be listed in automation.starter.list");
      const kindProp = removedStarter.data?.properties?.kind;
      assert.ok(kindProp, "chat.message.removed starter schema must declare `kind`");
      assert.deepEqual(kindProp.enum, ["remove", "recall"]);

      // Create and enable a Flow triggered by chat.message.removed that posts the received `kind` & `message` into Alice's self-chat.
      const selfChat = await okHttp<ConversationView>("chat.conversation.self", {}, alice);
      const flow = await okHttp<{ id: string; draftRevision: number }>("automation.flow.create", {
        definition: {
          document: {
            dsl: "1.0.0",
            namespace: "default",
            name: "recall-event-watcher",
            version: "1.0.0",
            title: "Log recalled messages",
          },
          schedule: {
            on: {
              one: {
                with: {
                  type: "chat.message.removed",
                  data: { conversation: space.id },
                },
              },
            },
          },
          do: [{
            record: {
              call: "chat.message.send:2@default",
              with: {
                conversation: selfChat.id,
                text: '${ "Removed kind=" + $workflow.input[0].data.kind + " message=" + $workflow.input[0].data.message }',
              },
            },
          }],
        },
      }, alice);
      const verified = await okHttp<{ findings: { severity: string; message: string }[] }>("automation.flow.verify", {
        id: flow.id,
        revision: flow.draftRevision,
      }, alice);
      assert.deepEqual(verified.findings.filter((f) => f.severity === "error"), []);
      await okHttp("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, alice);

      // Alice sends and recalls a message in the space -> Flow runs and receives kind === "recall".
      const sent = await okHttp<ChatMessageView>("chat.message.send", {
        conversation: space.id,
        text: "Trigger recall flow message",
      }, alice);
      clockMs = sent.sentAt + MINUTE_MS;
      const recalled = await okHttp<RemoveMessageResult>("chat.message.remove", {
        conversation: space.id,
        message: sent.id,
      }, alice);
      assert.equal(recalled.mode, "recall");

      const expectedText = `Removed kind=recall message=${sent.id}`;
      const flowPost = await untilFlush(async () => {
        const list = await okHttp<{ messages: ChatMessageView[] }>("chat.message.list", { conversation: selfChat.id }, alice);
        return list.messages.find((m) => m.text === expectedText);
      }, `Flow delivery with "${expectedText}"`);
      assert.equal(flowPost.text, expectedText);
    });
  });
}
