import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { toolName } from "@open-workspace/core/capability";
import { retentionCapabilities } from "@open-workspace/core/retention";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { DATA_EXPORTERS, type DataExporters, type DataExportWriter } from "@open-workspace/server-core/data-export";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Integration tests for CL5 (CHAT-158 to CHAT-162; CHAT-AT-158 to CHAT-AT-162):
 * Distinct 1:1 ephemeral plain-text conversations alongside ordinary DMs,
 * read-triggered countdown, multi-device semantics, manual removal, end-for-both,
 * worker-paused server enforcement, zero leakage, and legal-hold precedence,
 * exercised over HTTP and MCP on BOTH SQLite and PostgreSQL.
 */

const SECOND_MS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

interface EphemeralPolicy {
  enabled: boolean;
  minReadSeconds: number;
  maxReadSeconds: number;
  defaultReadSeconds: number;
  minUnreadSeconds: number;
  maxUnreadSeconds: number;
  defaultUnreadSeconds: number;
}

const defaultEphemeralPolicy: EphemeralPolicy = {
  enabled: false,
  minReadSeconds: 5,
  maxReadSeconds: 604_800,
  defaultReadSeconds: 30,
  minUnreadSeconds: 300,
  maxUnreadSeconds: 604_800,
  defaultUnreadSeconds: 86_400,
};

interface ChatPolicyView {
  ephemeral?: EphemeralPolicy;
}

interface ConversationView {
  id: string;
  kind: string;
  historyEnabled: boolean;
  last?: { snippet: string };
  ephemeral?: {
    initiator: string;
    readSeconds: number;
    unreadSeconds: number;
    endedAt?: number;
    endedBy?: string;
  };
  may: {
    endEphemeral?: { allowed: boolean };
    shareFiles: { allowed: boolean };
    toggleHistory: { allowed: boolean };
    addMembers: { allowed: boolean };
  };
}

interface ChatMessage {
  id: string;
  conversation: string;
  position: number;
  sentAt: number;
  text: string;
  expiresAt?: number;
  readTriggeredAt?: number;
  removed?: { at: number; by: string; kind?: string; mode?: string };
}

interface DisplayResult {
  updated: { id: string; expiresAt: number; readTriggeredAt: number }[];
}

interface EndResult {
  conversation: string;
  endedAt: number;
  endedBy: string;
}

interface RetentionSweepResult {
  dryRun: boolean;
  checked: number;
  removed: number;
  preservedByHold: number;
  preservedByRule: number;
  asOf: number;
}

interface LocateResult {
  conversation: string;
  message?: string;
  reason?: string;
}

interface StatusView {
  configured: boolean;
  ready: boolean;
  ephemeral?: EphemeralPolicy;
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: CL5 1:1 ephemeral plain-text conversations end-to-end (CHAT-158 to CHAT-162)`, { timeout: 180_000 }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    let clockMs = Date.now();
    let events!: Events;
    let tasks!: Tasks;
    let exporters!: DataExporters;
    const published: { type: string; data: Record<string, unknown> }[] = [];

    const fixture: ServerModule = {
      manifest: {
        id: "ephemeralfixture",
        version: "0.1.0",
        platform: PLATFORM_API,
        testing: true,
        provides: [TIME],
        requires: [EVENTS, TASKS, DATA_EXPORTERS],
      },
      async start(_host, services) {
        events = services.get(EVENTS);
        tasks = services.get(TASKS);
        exporters = services.get(DATA_EXPORTERS);
        services.provide(TIME, { now: () => new Date(clockMs).toISOString() } as never);
        events.subscribe({
          name: "ephemeralfixture.capture",
          types: [
            "chat.policy.changed",
            "chat.message.created",
            "chat.message.removed",
            "chat.ephemeral.timer.changed",
            "chat.ephemeral.displayed",
            "chat.ephemeral.ended",
          ],
          async handle(event) {
            published.push({ type: event.type, data: event.data as Record<string, unknown> });
          },
        });
        return { status: () => ({ ready: true }) };
      },
    };

    // WORKSPACE_WORKER: "off" explicitly pauses the background expiry sweep worker.
    const server = await accountsServer(t, {
      WORKSPACE_URL: "https://workspace.test",
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "off",
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,knowledge,automation,ephemeralfixture",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture]);

    const sessionMs = 30 * DAY_MS;
    const ada = await server.person("ada", "owner", "default", sessionMs);
    const alice = await server.person("alice", "member", "default", sessionMs);
    const bob = await server.person("bob", "member", "default", sessionMs);
    await server.database.accounts.putUser({ id: "ada", name: "Ada Lovelace", email: "ada@example.com" }, clockMs, true);
    await server.database.accounts.putUser({ id: "alice", name: "Alice Chen", email: "alice@example.com" }, clockMs, true);
    await server.database.accounts.putUser({ id: "bob", name: "Bob Smith", email: "bob@example.com" }, clockMs, true);

    async function callHttp(capability: string, input: object, who: Headers) {
      const res = await server.capability(capability, input, who);
      return { status: res.status, body: res.body as Record<string, unknown>, error: res.status >= 400 };
    }
    async function okHttp<T>(capability: string, input: object, who: Headers): Promise<T> {
      const res = await callHttp(capability, input, who);
      assert.equal(res.error, false, `HTTP ${capability} failed (${res.status}): ${JSON.stringify(res.body)}`);
      return res.body as T;
    }
    async function callMcp(capability: string, input: object, who: Headers) {
      const res = await server.mcp("tools/call", { name: toolName(capability), arguments: input }, who);
      const result = res.body?.result;
      if (!result) return { error: true, body: res.body as Record<string, unknown> };
      const text = (result.content as { text: string }[]).map((part) => part.text).join("");
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
      return { error: Boolean(result.isError), body: (result.structuredContent ?? parsed) as Record<string, unknown> };
    }
    async function okMcp<T>(capability: string, input: object, who: Headers): Promise<T> {
      const res = await callMcp(capability, input, who);
      assert.equal(res.error, false, `MCP ${capability} failed: ${JSON.stringify(res.body)}`);
      return res.body as T;
    }

    const flush = async (passes = 4) => {
      for (let i = 0; i < passes; i++) {
        await events.dispatch();
        await tasks.tick();
        await tasks.idle();
      }
    };
    const untilFlush = async <T>(read: () => Promise<T | undefined | false> | T | undefined | false, what: string, timeoutMs = 10_000): Promise<T> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await flush(2);
        const value = await read();
        if (value) return value;
        await delay(20);
      }
      assert.fail(`Timed out waiting for ${what}`);
    };

    const aliceMcp = await server.app("Alice MCP", alice, "read write", "default", undefined, { trust: "PT8H" });
    const bobMcp = await server.app("Bob MCP", bob, "read write", "default", undefined, { trust: "PT8H" });

    // Create an ordinary 1:1 DM between Alice and Bob before anything ephemeral happens.
    const ordinaryDm = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "direct",
      people: ["bob"],
    }, alice);
    const ordinaryMsg = await okHttp<ChatMessage>("chat.message.send", {
      conversation: ordinaryDm.id,
      text: "Ordinary DM stays completely untouched",
    }, alice);

    // =========================================================================
    // 1. Default-off policy, admin validation, status exposure & Flows exclusion (CHAT-158)
    // =========================================================================
    await t.test("1. Default-off policy, bounds validation, regular-user status & Flows exclusion", async () => {
      const policy = await okHttp<ChatPolicyView>("chat.policy.get", {}, ada);
      assert.deepEqual(policy.ephemeral, defaultEphemeralPolicy);
      assert.equal(policy.ephemeral?.enabled, false);

      // Regular users read bounds from chat.status.get.
      const statusBefore = await okHttp<StatusView>("chat.status.get", {}, alice);
      assert.equal(statusBefore.ephemeral?.enabled, false);
      assert.equal(statusBefore.ephemeral?.defaultReadSeconds, 30);

      // Creation refused while default-off over both HTTP and MCP.
      const refusedHttp = await callHttp("chat.ephemeral.create", { person: "bob" }, alice);
      assert.equal(refusedHttp.error, true);
      assert.equal(refusedHttp.body.code, "not_enabled");
      const refusedMcp = await callMcp("chat.ephemeral.create", { person: "bob" }, aliceMcp.headers);
      assert.equal(refusedMcp.error, true);

      // Non-admin refused on policy update.
      assert.equal((await callHttp("chat.policy.update", { ephemeral: { enabled: true } }, alice)).status, 403);

      // Invalid bounds rejected.
      assert.equal((await callHttp("chat.policy.update", {
        ephemeral: { minReadSeconds: 60, maxReadSeconds: 30 },
      }, ada)).status, 400);
      assert.equal((await callHttp("chat.policy.update", {
        ephemeral: { minReadSeconds: 10, maxReadSeconds: 60, defaultReadSeconds: 90 },
      }, ada)).status, 400);
      assert.equal((await callHttp("chat.policy.update", {
        ephemeral: { minUnreadSeconds: 600, maxUnreadSeconds: 300 },
      }, ada)).status, 400);
      assert.equal((await callHttp("chat.policy.update", {
        ephemeral: { minUnreadSeconds: 120, maxUnreadSeconds: 600, defaultUnreadSeconds: 90 },
      }, ada)).status, 400);

      // Admin enables ephemeral chat with explicit bounds.
      const updated = await okHttp<ChatPolicyView>("chat.policy.update", {
        ephemeral: {
          enabled: true,
          minReadSeconds: 5,
          maxReadSeconds: 300,
          defaultReadSeconds: 30,
          minUnreadSeconds: 60,
          maxUnreadSeconds: 3600,
          defaultUnreadSeconds: 180,
        },
      }, ada);
      assert.equal(updated.ephemeral?.enabled, true);
      assert.equal(updated.ephemeral?.defaultReadSeconds, 30);
      assert.equal(updated.ephemeral?.defaultUnreadSeconds, 180);

      const statusAfter = await okHttp<StatusView>("chat.status.get", {}, alice);
      assert.equal(statusAfter.ephemeral?.enabled, true);
      assert.equal(statusAfter.ephemeral?.maxReadSeconds, 300);

      // Ephemeral capabilities must never appear in Flows (automation channel).
      const functions = await okHttp<{ id: string }[]>("automation.function.list", {}, ada);
      const ephFuncs = functions.filter((fn) => fn.id.startsWith("chat.ephemeral."));
      assert.deepEqual(ephFuncs, [], "Ephemeral capabilities must be excluded from Flows");
    });

    // =========================================================================
    // 2. Distinct creation alongside ordinary DM & unread expiry with worker paused (CHAT-158, CHAT-160)
    // =========================================================================
    await t.test("2. Distinct 1:1 creation alongside ordinary DM & unread expiry with cleanup worker paused", async () => {
      // Self-ephemeral and out-of-bounds timers refused.
      assert.equal((await callHttp("chat.ephemeral.create", { person: "alice" }, alice)).status, 400);
      assert.equal((await callHttp("chat.ephemeral.create", { person: "bob", readSeconds: 4 }, alice)).status, 400);
      assert.equal((await callHttp("chat.ephemeral.create", { person: "bob", unreadSeconds: 5000 }, alice)).status, 400);

      const eph = await okHttp<ConversationView>("chat.ephemeral.create", {
        person: "bob",
        readSeconds: 30,
        unreadSeconds: 180,
      }, alice);
      assert.equal(eph.kind, "ephemeral");
      assert.notEqual(eph.id, ordinaryDm.id, "Ephemeral chat must be distinct from ordinary DM");
      assert.equal(eph.historyEnabled, false);
      assert.equal(eph.ephemeral?.initiator, "alice");
      assert.equal(eph.ephemeral?.readSeconds, 30);
      assert.equal(eph.ephemeral?.unreadSeconds, 180);
      assert.equal(eph.may.endEphemeral?.allowed, true);
      assert.equal(eph.may.shareFiles.allowed, false);
      assert.equal(eph.may.toggleHistory.allowed, false);
      assert.equal(eph.may.addMembers.allowed, false);

      // Second ephemeral chat for the same pair is also distinct and leaves ordinary DM untouched.
      const eph2 = await okMcp<ConversationView>("chat.ephemeral.create", { person: "bob" }, aliceMcp.headers);
      assert.equal(eph2.kind, "ephemeral");
      assert.notEqual(eph2.id, eph.id);
      assert.notEqual(eph2.id, ordinaryDm.id);
      await okMcp<EndResult>("chat.ephemeral.end", { conversation: eph2.id }, aliceMcp.headers);

      // Send an unread ephemeral message.
      const sent = await okHttp<ChatMessage>("chat.message.send", {
        conversation: eph.id,
        text: "Unread secret payload 101",
      }, alice);
      assert.equal(sent.expiresAt, sent.sentAt + 180 * SECOND_MS);
      assert.equal(sent.readTriggeredAt, undefined);

      // Prefetch (list/get), sender display, and ordinary read.mark NEVER start the read countdown.
      const bobListBefore = await okHttp<{ messages: ChatMessage[] }>("chat.message.list", { conversation: eph.id }, bob);
      assert.equal(bobListBefore.messages.length, 1);
      assert.equal(bobListBefore.messages[0].readTriggeredAt, undefined);
      assert.equal(bobListBefore.messages[0].expiresAt, sent.sentAt + 180 * SECOND_MS);

      const senderDisplay = await okHttp<DisplayResult>("chat.ephemeral.display", {
        conversation: eph.id,
        messages: [sent.id],
      }, alice);
      assert.deepEqual(senderDisplay.updated, []);

      await okHttp("chat.read.mark", { conversation: eph.id, message: sent.id }, bob);
      const afterOrdinaryRead = await okMcp<ChatMessage>("chat.message.get", {
        conversation: eph.id,
        message: sent.id,
      }, bobMcp.headers);
      assert.equal(afterOrdinaryRead.readTriggeredAt, undefined);
      assert.equal(afterOrdinaryRead.expiresAt, sent.sentAt + 180 * SECOND_MS);

      // Advance clock past unread deadline while cleanup worker is PAUSED (WORKSPACE_WORKER=off).
      clockMs = sent.sentAt + 180 * SECOND_MS + 1;

      // Server enforces expiry on every read path immediately without worker cleanup.
      const listAlice = await okHttp<{ messages: ChatMessage[] }>("chat.message.list", { conversation: eph.id }, alice);
      const listBob = await okMcp<{ messages: ChatMessage[] }>("chat.message.list", { conversation: eph.id }, bobMcp.headers);
      assert.equal(listAlice.messages.length, 0, "Expired unread message must vanish from list for sender");
      assert.equal(listBob.messages.length, 0, "Expired unread message must vanish from list for recipient");

      assert.equal((await callHttp("chat.message.get", { conversation: eph.id, message: sent.id }, bob)).status, 404);
      assert.equal((await callMcp("chat.message.get", { conversation: eph.id, message: sent.id }, bobMcp.headers)).error, true);

      const located = await okHttp<LocateResult>("chat.message.locate", { conversation: eph.id, message: sent.id }, bob);
      assert.equal(located.message, "missing");

      const convList = await okHttp<ConversationView[]>("chat.conversation.list", {}, bob);
      const ephView = convList.find((c) => c.id === eph.id);
      assert.ok(ephView);
      assert.equal(ephView.last?.snippet ?? "", "", "Expired ephemeral preview must remain content-free");

      // Ordinary DM between Alice and Bob stays completely untouched and readable.
      const dmCheck = await okHttp<ChatMessage>("chat.message.get", {
        conversation: ordinaryDm.id,
        message: ordinaryMsg.id,
      }, bob);
      assert.equal(dmCheck.text, "Ordinary DM stays completely untouched");

      // Run explicit due-time cleanup sweep -> redacts due message idempotently.
      const sweep1 = await okHttp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, ada);
      assert.ok(sweep1.removed >= 1, `Expected due expired message redacted: ${JSON.stringify(sweep1)}`);
      const sweep2 = await okHttp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, ada);
      assert.equal(sweep2.removed, 0, "Repeated cleanup sweep must be idempotent");
    });

    // =========================================================================
    // 3. First recipient display countdown, clamping, multi-device & timer updates (CHAT-158, CHAT-159)
    // =========================================================================
    await t.test("3. First recipient display countdown, clamping to unread deadline, Device 2 non-extension & future-only timer update", async () => {
      clockMs = Date.now() + 10 * 60 * SECOND_MS;
      const eph = await okHttp<ConversationView>("chat.ephemeral.create", {
        person: "bob",
        readSeconds: 30,
        unreadSeconds: 180,
      }, alice);

      const m1 = await okHttp<ChatMessage>("chat.message.send", { conversation: eph.id, text: "First display test" }, alice);
      const mClamp = await okHttp<ChatMessage>("chat.message.send", { conversation: eph.id, text: "Clamping test" }, alice);

      // Advance +10s; Bob Device 1 displays m1 -> expiresAt = min(sentAt+180s, now+30s) = now+30s.
      clockMs = m1.sentAt + 10 * SECOND_MS;
      const d1 = await okHttp<DisplayResult>("chat.ephemeral.display", {
        conversation: eph.id,
        messages: [m1.id],
      }, bob);
      assert.equal(d1.updated.length, 1);
      assert.equal(d1.updated[0].id, m1.id);
      assert.equal(d1.updated[0].readTriggeredAt, clockMs);
      assert.equal(d1.updated[0].expiresAt, clockMs + 30 * SECOND_MS);
      const originalDeadline = d1.updated[0].expiresAt;

      // Verify content-free chat.ephemeral.displayed event.
      const dispEvent = await untilFlush(
        () => published.find((e) => e.type === "chat.ephemeral.displayed" && e.data.message === m1.id),
        "chat.ephemeral.displayed event",
      );
      assert.equal(dispEvent.data.expiresAt, originalDeadline);
      assert.equal(JSON.stringify(dispEvent).includes("First display test"), false);

      // Advance +12s; Bob Device 2 (MCP) confirms display of the same m1 -> NEVER extends expiresAt!
      clockMs += 12 * SECOND_MS;
      const d2 = await okMcp<DisplayResult>("chat.ephemeral.display", {
        conversation: eph.id,
        messages: [m1.id],
      }, bobMcp.headers);
      assert.deepEqual(d2.updated, [], "Repeat display from Device 2 must not restart or extend countdown");
      const m1Check = await okHttp<ChatMessage>("chat.message.get", { conversation: eph.id, message: m1.id }, bob);
      assert.equal(m1Check.expiresAt, originalDeadline);
      assert.equal(m1Check.readTriggeredAt, d1.updated[0].readTriggeredAt);

      // Advance past m1's read-triggered deadline (worker still paused) -> m1 vanishes immediately.
      clockMs = originalDeadline + 1;
      assert.equal((await callHttp("chat.message.get", { conversation: eph.id, message: m1.id }, bob)).status, 404);

      // Test clamping: mClamp has unreadExpiresAt = mClamp.sentAt + 180s. At +170s only 10s remain (< 30s readSeconds).
      clockMs = mClamp.sentAt + 170 * SECOND_MS;
      const dClamp = await okHttp<DisplayResult>("chat.ephemeral.display", {
        conversation: eph.id,
        messages: [mClamp.id],
      }, bob);
      assert.equal(dClamp.updated.length, 1);
      assert.equal(dClamp.updated[0].expiresAt, mClamp.sentAt + 180 * SECOND_MS, "Read trigger must clamp to unreadExpiresAt");

      // Timer update: non-initiator refused; initiator updates for future sends only.
      clockMs = mClamp.sentAt + 200 * SECOND_MS;
      const mBeforeTimer = await okHttp<ChatMessage>("chat.message.send", { conversation: eph.id, text: "Sent under 30s/180s" }, alice);
      assert.equal(mBeforeTimer.expiresAt, mBeforeTimer.sentAt + 180 * SECOND_MS);

      assert.equal((await callHttp("chat.ephemeral.timer.set", {
        conversation: eph.id,
        readSeconds: 15,
        unreadSeconds: 120,
      }, bob)).status, 403, "Non-initiator cannot change ephemeral timers");

      const updatedConv = await okMcp<ConversationView>("chat.ephemeral.timer.set", {
        conversation: eph.id,
        readSeconds: 15,
        unreadSeconds: 120,
      }, aliceMcp.headers);
      assert.equal(updatedConv.ephemeral?.readSeconds, 15);
      assert.equal(updatedConv.ephemeral?.unreadSeconds, 120);

      // Existing message keeps its original deadline; new message uses updated 120s unread lifetime.
      const mBeforeAfter = await okHttp<ChatMessage>("chat.message.get", { conversation: eph.id, message: mBeforeTimer.id }, bob);
      assert.equal(mBeforeAfter.expiresAt, mBeforeTimer.sentAt + 180 * SECOND_MS);

      const mAfterTimer = await okHttp<ChatMessage>("chat.message.send", { conversation: eph.id, text: "Sent under 15s/120s" }, alice);
      assert.equal(mAfterTimer.expiresAt, mAfterTimer.sentAt + 120 * SECOND_MS);
    });

    // =========================================================================
    // 4. Manual removal, concurrent sends, non-resurrection & end-for-both after disable (CHAT-160)
    // =========================================================================
    await t.test("4. Manual removal, concurrent sends, retry non-resurrection & end-for-both after feature disabled", async () => {
      clockMs = Date.now() + 20 * 60 * SECOND_MS;
      const eph = await okHttp<ConversationView>("chat.ephemeral.create", {
        person: "bob",
        readSeconds: 20,
        unreadSeconds: 120,
      }, alice);

      // Early manual removal by sender.
      const mRemove = await okHttp<ChatMessage>("chat.message.send", {
        conversation: eph.id,
        id: `eph-remove-${Date.now()}`,
        text: "Manual remove before expiry",
      }, alice);
      const removedRes = await okHttp<{ removed: boolean; mode: string; recalledText?: unknown }>("chat.message.remove", {
        conversation: eph.id,
        message: mRemove.id,
      }, alice);
      assert.equal(removedRes.removed, true);
      assert.equal(removedRes.mode, "remove");
      assert.equal(removedRes.recalledText, undefined);
      const afterRemove = await okHttp<ChatMessage>("chat.message.get", { conversation: eph.id, message: mRemove.id }, bob);
      assert.equal(afterRemove.text, "", "Removed ephemeral message body must be stripped immediately");
      assert.equal(afterRemove.removed?.by, "author");

      // Retrying the same removed message id must NOT resurrect the body.
      const retryRemoved = await callHttp("chat.message.send", {
        conversation: eph.id,
        id: mRemove.id,
        text: "Manual remove before expiry",
      }, alice);
      assert.equal(retryRemoved.error, true, "Retry with already-removed ephemeral message id must not resurrect body");

      // Concurrent sends converge cleanly.
      const concurrent = await Promise.all([
        okHttp<ChatMessage>("chat.message.send", { conversation: eph.id, text: "Concurrent A" }, alice),
        okHttp<ChatMessage>("chat.message.send", { conversation: eph.id, text: "Concurrent B" }, bob),
        okHttp<ChatMessage>("chat.message.send", { conversation: eph.id, text: "Concurrent C" }, alice),
      ]);
      assert.equal(new Set(concurrent.map((m) => m.position)).size, 3);

      // Admin turns ephemeral feature OFF -> new creates & sends refused, but participant can STILL end-for-both!
      await okHttp<ChatPolicyView>("chat.policy.update", { ephemeral: { enabled: false } }, ada);
      assert.equal((await callHttp("chat.ephemeral.create", { person: "bob" }, alice)).body.code, "not_enabled");
      assert.equal((await callHttp("chat.message.send", { conversation: eph.id, text: "Should fail when off" }, alice)).body.code, "not_enabled");

      // Bob (non-initiator!) ends the session for both via MCP even while feature is off.
      const ended1 = await okMcp<EndResult>("chat.ephemeral.end", { conversation: eph.id }, bobMcp.headers);
      assert.equal(ended1.conversation, eph.id);
      assert.equal(ended1.endedBy, "bob");
      // Idempotent second call returns identical endedAt/endedBy.
      const ended2 = await okHttp<EndResult>("chat.ephemeral.end", { conversation: eph.id }, alice);
      assert.equal(ended2.endedAt, ended1.endedAt);
      assert.equal(ended2.endedBy, "bob");

      // All messages in ended ephemeral session immediately unreadable for both participants.
      assert.equal((await okHttp<{ messages: ChatMessage[] }>("chat.message.list", { conversation: eph.id }, alice)).messages.length, 0);
      assert.equal((await okHttp<{ messages: ChatMessage[] }>("chat.message.list", { conversation: eph.id }, bob)).messages.length, 0);
      assert.equal((await callHttp("chat.message.get", { conversation: eph.id, message: concurrent[0].id }, alice)).status, 404);

      // Re-enable for remaining scenarios; sending into ended session still refused.
      await okHttp<ChatPolicyView>("chat.policy.update", { ephemeral: { enabled: true } }, ada);
      assert.equal((await callHttp("chat.message.send", { conversation: eph.id, text: "After end" }, alice)).status, 412);

      // Ordinary DM still untouched.
      const dmStill = await okHttp<ChatMessage>("chat.message.get", { conversation: ordinaryDm.id, message: ordinaryMsg.id }, alice);
      assert.equal(dmStill.text, "Ordinary DM stays completely untouched");
    });

    // =========================================================================
    // 5. Strict plain-text-only boundary & zero leakage (CHAT-161)
    // =========================================================================
    await t.test("5. Strict plain-text-only boundary & zero leakage across search, Knowledge, notifications, previews & audit", async () => {
      clockMs = Date.now() + 30 * 60 * SECOND_MS;
      const eph = await okHttp<ConversationView>("chat.ephemeral.create", {
        person: "bob",
        readSeconds: 60,
        unreadSeconds: 600,
      }, alice);

      const canary = "ZERO_LEAK_CANARY_7741";
      const plain = await okHttp<ChatMessage>("chat.message.send", {
        conversation: eph.id,
        text: `Secret note ${canary}`,
      }, alice);

      // Plain-text-only boundary: non-text features refused on ephemeral conversations.
      assert.equal((await callHttp("chat.message.send", { conversation: eph.id, text: "with thread", thread: plain.id }, bob)).status, 403);
      assert.equal((await callHttp("chat.message.send", { conversation: eph.id, text: "with quote", quote: plain.id }, bob)).status, 403);
      assert.equal((await callHttp("chat.message.send", { conversation: eph.id, text: "everyone", everyone: true }, alice)).status, 403);
      assert.equal((await callHttp("chat.message.send", { conversation: eph.id, text: "meeting", meeting: { title: "Sync", link: "https://example.com/m" } }, alice)).status, 403);
      assert.equal((await callHttp("chat.message.send", { conversation: eph.id, text: "   " }, alice)).status, 400);
      assert.equal((await callHttp("chat.message.edit", { conversation: eph.id, message: plain.id, text: "edited" }, alice)).status, 403);
      assert.equal((await callHttp("chat.message.pin", { conversation: eph.id, message: plain.id }, alice)).status, 403);
      assert.equal((await callHttp("chat.conversation.history.set", { conversation: eph.id, historyEnabled: true }, alice)).status, 403);
      assert.equal((await callHttp("chat.poll.create", { conversation: eph.id, question: "Q?", options: ["A", "B"] }, alice)).status, 403);
      assert.equal((await callHttp("chat.survey.create", {
        conversation: eph.id,
        title: "Survey",
        questions: [{ prompt: "Q?", kind: "text" }],
      }, alice)).status, 403);
      assert.equal((await callHttp("chat.forward.preview", {
        conversation: eph.id,
        message: plain.id,
        recipients: [{ recipient: { kind: "conversation", id: ordinaryDm.id } }],
      }, alice)).status, 403);
      assert.equal((await callHttp("chat.message.forward", {
        conversation: eph.id,
        message: plain.id,
        recipients: [{ recipient: { kind: "conversation", id: ordinaryDm.id } }],
        preview: "0".repeat(64),
        operation: "fwd-from-eph-1",
      }, alice)).status, 403);
      const fwdInto = await okHttp<{ destinations: { refusal?: string }[] }>("chat.forward.preview", {
        conversation: ordinaryDm.id,
        message: ordinaryMsg.id,
        recipients: [{ recipient: { kind: "conversation", id: eph.id } }],
      }, alice);
      assert.equal(fwdInto.destinations[0]?.refusal, "unavailable");

      await flush();

      // Zero leakage checks:
      // (a) Audit logs (before any search query is executed) carry zero ephemeral body text.
      const auditsBeforeSearch = await okHttp<unknown[]>("admin.audit.list", { limit: 100 }, ada);
      assert.equal(JSON.stringify(auditsBeforeSearch).includes(canary), false, "Audit logs must never leak ephemeral body");

      // (b) ConversationView.last.snippet is content-free.
      const convView = await okHttp<ConversationView>("chat.conversation.get", { conversation: eph.id }, bob);
      assert.equal(convView.last?.snippet ?? "", "");
      assert.equal(JSON.stringify(convView).includes(canary), false);

      // (c) Search (both global and scoped) excludes ephemeral conversations.
      const globalSearch = await okHttp<{ results: ChatMessage[] }>("chat.message.search", { query: canary }, bob);
      assert.equal(globalSearch.results.length, 0);
      const scopedSearch = await okHttp<{ results: ChatMessage[] }>("chat.message.search", {
        query: canary,
        conversation: eph.id,
      }, bob);
      assert.equal(scopedSearch.results.length, 0);

      // (d) Recipient search excludes ephemeral conversations.
      const recips = await okHttp<{ recipients?: { ref?: { id?: string } }[] }>("chat.recipient.search", { query: "Bob" }, alice);
      assert.equal(JSON.stringify(recips).includes(eph.id), false);

      // (e) Knowledge excludes ephemeral messages.
      await delay(50);
      const know = await callHttp("knowledge.search", { query: canary }, bob);
      if (!know.error) {
        assert.equal(JSON.stringify(know.body).includes(canary), false, "Knowledge must never index ephemeral bodies");
      }

      // (f) Notifications, events and chat mutation audit logs carry zero ephemeral body text.
      const notifs = await okHttp<unknown>("notifications.notification.list", {}, bob);
      assert.equal(JSON.stringify(notifs).includes(canary), false, "Notifications must never leak ephemeral body");
      assert.equal(JSON.stringify(published).includes(canary), false, "Published events must never leak ephemeral body");
      const chatAudits = await okHttp<{ capability?: string }[]>("admin.audit.list", { limit: 100 }, ada);
      const nonSearchAudits = chatAudits.filter((entry) => !entry.capability?.endsWith(".search"));
      assert.equal(JSON.stringify(nonSearchAudits).includes(canary), false, "Chat/ephemeral audit logs must never leak ephemeral body");
    });

    // =========================================================================
    // 6. Legal hold & keep-rule precedence (CHAT-162)
    // =========================================================================
    await t.test("6. Legal hold blocks new ephemeral creation/sends & preserves existing held records while expiring participant access", async () => {
      clockMs = Date.now() + 40 * 60 * SECOND_MS;

      // (a) Active user legal hold covering Alice blocks creating a new ephemeral chat.
      const userHold = await okHttp<{ id: string }>(retentionCapabilities.holdCreate.id, {
        name: "Alice Litigation Hold",
        app: "chat",
        targetUsers: ["alice"],
        reason: "Litigation hold blocks ephemeral deletion",
      }, ada);

      const blockedCreate = await callHttp("chat.ephemeral.create", { person: "bob" }, alice);
      assert.equal(blockedCreate.status, 412, `Expected legal hold to refuse ephemeral create: ${JSON.stringify(blockedCreate.body)}`);
      assert.equal(blockedCreate.body.code, "precondition_failed");
      await okHttp(retentionCapabilities.holdRelease.id, { id: userHold.id, reason: "Release before phase (b)" }, ada);

      // (b) Create ephemeral chat, send a message, then impose a legal hold on that conversation.
      const heldEph = await okHttp<ConversationView>("chat.ephemeral.create", {
        person: "bob",
        readSeconds: 30,
        unreadSeconds: 120,
      }, alice);
      const holdCanary = "LEGAL_HOLD_EPHEMERAL_8821";
      const heldMsg = await okHttp<ChatMessage>("chat.message.send", {
        conversation: heldEph.id,
        text: `Held ephemeral message ${holdCanary}`,
      }, alice);

      const convHold = await okHttp<{ id: string }>(retentionCapabilities.holdCreate.id, {
        name: "Ephemeral Conversation Hold",
        app: "chat",
        targetResources: [heldEph.id],
        reason: "Preserve existing ephemeral record under newly imposed hold",
      }, ada);

      // Further sends into the newly held ephemeral conversation are refused.
      assert.equal((await callHttp("chat.message.send", {
        conversation: heldEph.id,
        text: "Blocked by newly imposed hold",
      }, alice)).status, 412);

      // Advance clock past heldMsg's expiry -> participant access STILL expires!
      clockMs = heldMsg.sentAt + 120 * SECOND_MS + 1;
      assert.equal((await okHttp<{ messages: ChatMessage[] }>("chat.message.list", { conversation: heldEph.id }, alice)).messages.length, 0);
      assert.equal((await okHttp<{ messages: ChatMessage[] }>("chat.message.list", { conversation: heldEph.id }, bob)).messages.length, 0);
      assert.equal((await callHttp("chat.message.get", { conversation: heldEph.id, message: heldMsg.id }, bob)).status, 404);
      assert.equal((await callMcp("chat.message.get", { conversation: heldEph.id, message: heldMsg.id }, bobMcp.headers)).error, true);

      // Batched expiry sweep respects legal hold: preserves record instead of deleting it!
      const sweepHeld = await okHttp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, ada);
      assert.ok(sweepHeld.preservedByHold >= 1, `Expected held ephemeral message preserved: ${JSON.stringify(sweepHeld)}`);

      // Authorized organization retention export receives the held ephemeral message body, while personal export excludes it.
      const chatExporter = exporters.get("chat");
      assert.ok(chatExporter, "chat data exporter registered");
      const captureExport = async (scope: "organization" | "personal", users?: string[]) => {
        const files = new Map<string, unknown>();
        const writer: DataExportWriter = {
          add(path: string, data: Uint8Array | string) { files.set(path, data); },
          addJson(path: string, value: unknown) { files.set(path, value); },
        };
        await chatExporter.export({
          workspace: "default",
          scope,
          ...(users ? { users } : {}),
        }, writer);
        return files;
      };

      const orgExport = await captureExport("organization");
      const orgMsgs = (orgExport.get("messages.json") as { messages: { id: string; text?: string }[] }).messages;
      const exportedHeld = orgMsgs.find((m) => m.id === heldMsg.id);
      assert.ok(exportedHeld, "Authorized org export must include legal-hold ephemeral message");
      assert.equal(exportedHeld.text, `Held ephemeral message ${holdCanary}`);

      const personalExport = await captureExport("personal", ["alice"]);
      const personalMsgs = (personalExport.get("messages.json") as { messages: { id: string }[] }).messages;
      assert.equal(personalMsgs.some((m) => m.id === heldMsg.id), false, "Personal export must never include ephemeral messages");

      // Release hold -> subsequent sweep now redacts the expired message cleanly!
      await okHttp(retentionCapabilities.holdRelease.id, { id: convHold.id, reason: "Release after export verification" }, ada);
      const sweepAfterRelease = await okHttp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, ada);
      assert.ok(sweepAfterRelease.removed >= 1, `Expected released expired ephemeral message redacted: ${JSON.stringify(sweepAfterRelease)}`);
    });
  });
}
