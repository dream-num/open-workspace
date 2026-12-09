import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { retentionCapabilities } from "@open-workspace/core/retention";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * CL4: Ordinary conversation history switch (`on -> off -> on`), admin toggle policy
 * (`chat.historyToggleAllowedBy` + `chat.historyDefaultLocked`), and send-based 24-hour
 * expiry deadlines (`chat.historyOffExpiryHours`) over HTTP and MCP on SQLite and PostgreSQL
 * (CHAT-004, CHAT-071, CHAT-157, CHAT-162, CHAT-AT-157).
 */

interface ChatPolicyView {
  historyDefault: "on" | "off";
  historyDefaultLocked: boolean;
  historyToggleAllowedBy: "participants" | "managers" | "admins";
  historyOffExpiryHours: number;
  messageExpiryDays: number;
}

interface ConversationView {
  id: string;
  historyEnabled: boolean;
  historyLocked: boolean;
  historyOffExpiryHours?: number;
  may: {
    toggleHistory: { allowed: boolean; why?: string; reason?: string };
  };
}

interface ChatMessageView {
  id: string;
  conversation: string;
  sentAt: number;
  text: string;
  expiresAt?: number;
  notice?: { kind: string; enabled?: boolean };
}

interface RetentionSweepResult {
  dryRun: boolean;
  checked: number;
  removed: number;
  preservedByHold: number;
  preservedByRule: number;
  asOf: number;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function cl4Fixture(options: {
  now: () => number;
  published: { type: string; data: unknown }[];
  onServices: (refs: { events: Events; tasks: Tasks }) => void;
}): ServerModule {
  return {
    manifest: {
      id: "cl4fixture",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      provides: [TIME],
      requires: [EVENTS, TASKS],
    },
    async start(_host, services) {
      const events = services.get(EVENTS);
      const tasks = services.get(TASKS);
      options.onServices({ events, tasks });
      services.provide(TIME, { now: () => new Date(options.now()).toISOString() } as never);
      events.subscribe({
        name: "cl4fixture.capture",
        types: ["chat.conversation.history.changed", "chat.message.removed", "chat.policy.changed", "admin.retention.deleted"],
        async handle(event) {
          options.published.push({ type: event.type, data: event.data });
        },
      });
      return { status: () => ({ ready: true }) };
    },
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: CL4 history on->off->on, toggle policy, 24h send-based expiry and legal holds pass over HTTP and MCP`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    let clockMs = Date.UTC(2026, 11, 1, 12, 0, 0);
    let events!: Events;
    let tasks!: Tasks;
    const published: { type: string; data: unknown }[] = [];
    const fixture = cl4Fixture({
      now: () => clockMs,
      published,
      onServices: (refs) => { events = refs.events; tasks = refs.tasks; },
    });
    const flush = async (rounds = 25) => {
      for (let i = 0; i < rounds; i++) {
        await events.dispatch();
        await tasks.tick();
        await tasks.idle();
      }
    };

    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,cl4fixture",
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "off",
      WORKSPACE_CHAT_PROVIDER: "builtin",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture]);

    const { database } = server;

    // Users: Ada (owner/admin), Grace (member), Bob (member), Partner (guest).
    const ada = await server.person("ada", "owner", "default", 365 * DAY_MS);
    const grace = await server.person("grace", "member", "default", 365 * DAY_MS);
    const bob = await server.person("bob", "member", "default", 365 * DAY_MS);
    const guest = await server.person("partner", "guest", "default", 365 * DAY_MS);
    await database.accounts.putUser({ id: "partner", name: "Partner Guest", email: "partner@partner.example" }, clockMs);

    // Enable MCP administration so admin capabilities can be exercised over HTTP and MCP.
    const settingsList = (await server.capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
    const mcpAdminVer = settingsList.find((entry) => entry.key === "workspace.mcpAdministration")?.own?.version ?? 0;
    assert.equal((await server.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpAdminVer }, ada)).status, 200);

    const adminApp = await server.app("CL4 Admin CLI", ada, "read write administer");
    const graceApp = await server.app("CL4 Grace CLI", grace, "read write");
    const bobApp = await server.app("CL4 Bob CLI", bob, "read write");

    async function callHttp(capability: string, input: object, who: Headers) {
      const answer = await server.capability(capability, input, who);
      return { status: answer.status, body: answer.body, error: answer.status >= 400 };
    }
    async function callMcp(capability: string, input: object, who: Headers) {
      const answer = await server.mcp("tools/call", { name: toolName(capability), arguments: input }, who);
      const result = answer.body?.result;
      if (!result) return { error: true, body: answer.body as unknown };
      const text = (result.content as { text: string }[]).map((part) => part.text).join("");
      let parsed: unknown = text;
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
      return { error: Boolean(result.isError), body: result.structuredContent ?? parsed };
    }
    const okHttp = async <T>(capability: string, input: object, who: Headers) => {
      const res = await callHttp(capability, input, who);
      assert.equal(res.error, false, `HTTP ${capability}: ${JSON.stringify(res.body)}`);
      return res.body as T;
    };
    const okMcp = async <T>(capability: string, input: object, who: Headers) => {
      let res = await callMcp(capability, input, who);
      if (res.error) {
        const detail = (res.body as { detail?: { resolution?: string; request?: { id: string } } } | undefined)?.detail;
        if (detail?.resolution === "approve_yourself" && detail.request?.id) {
          const approver = who === adminApp.headers ? ada : who === graceApp.headers ? grace : bob;
          await okHttp("workspace.request.decide", { id: detail.request.id, decision: "approve" }, approver);
          res = await callMcp(capability, input, who);
        }
      }
      assert.equal(res.error, false, `MCP ${capability}: ${JSON.stringify(res.body)}`);
      return res.body as T;
    };

    // -------------------------------------------------------------------------
    // 1. Default CL4 policy values exposed over HTTP and MCP
    // -------------------------------------------------------------------------
    const initialPolicy = await okHttp<ChatPolicyView>("chat.policy.get", {}, ada);
    assert.equal(initialPolicy.historyDefault, "on");
    assert.equal(initialPolicy.historyDefaultLocked, false);
    assert.equal(initialPolicy.historyToggleAllowedBy, "participants");
    assert.equal(initialPolicy.historyOffExpiryHours, 24);

    const mcpPolicy = await okMcp<ChatPolicyView>("chat.policy.get", {}, adminApp.headers);
    assert.equal(mcpPolicy.historyToggleAllowedBy, "participants");
    assert.equal(mcpPolicy.historyOffExpiryHours, 24);

    // -------------------------------------------------------------------------
    // 2. Ordinary conversation history switch on -> off -> on & 24h boundary
    //    (with worker paused: server enforces exact sentAt + 24h boundary)
    // -------------------------------------------------------------------------
    const dm = await okHttp<ConversationView>("chat.conversation.create", { kind: "direct", people: ["bob"] }, grace);
    assert.equal(dm.historyEnabled, true);
    assert.equal(dm.historyOffExpiryHours, 24);
    assert.equal(dm.may.toggleHistory.allowed, true);

    // Message sent while history is ON -> no expiry deadline.
    const msgBeforeOff = await okHttp<ChatMessageView>("chat.message.send", {
      conversation: dm.id, text: "Before history off",
    }, grace);
    assert.equal(msgBeforeOff.expiresAt, undefined);

    // Turn history OFF via MCP as Grace.
    clockMs += 5_000;
    const turnedOff = await okMcp<ConversationView>("chat.conversation.history.set", {
      conversation: dm.id, historyEnabled: false,
    }, graceApp.headers);
    assert.equal(turnedOff.historyEnabled, false);
    assert.equal(turnedOff.historyOffExpiryHours, 24);

    // Send ordinary message while history is OFF -> exact sentAt + 24h deadline.
    clockMs += 5_000;
    const msgWhileOff = await okHttp<ChatMessageView>("chat.message.send", {
      conversation: dm.id, text: "Secret off-history message", id: "cl4-off-msg-1",
    }, grace);
    assert.equal(msgWhileOff.sentAt, clockMs);
    assert.equal(msgWhileOff.expiresAt, msgWhileOff.sentAt + 24 * HOUR_MS);

    // Editing an off-history message preserves its original send-based expiry deadline.
    clockMs += 10 * 60_000;
    const editedOff = await okHttp<ChatMessageView>("chat.message.edit", {
      conversation: dm.id, message: msgWhileOff.id, text: "Secret off-history message (edited)",
    }, grace);
    assert.equal(editedOff.expiresAt, msgWhileOff.expiresAt);

    // Turn history BACK ON via HTTP as Bob -> previously accepted deadlines stay intact!
    clockMs += 5_000;
    const turnedBackOn = await okHttp<ConversationView>("chat.conversation.history.set", {
      conversation: dm.id, historyEnabled: true,
    }, bob);
    assert.equal(turnedBackOn.historyEnabled, true);

    // Send a new message after history is back ON -> no 24h deadline.
    clockMs += 5_000;
    const msgAfterOn = await okHttp<ChatMessageView>("chat.message.send", {
      conversation: dm.id, text: "After history back on",
    }, bob);
    assert.equal(msgAfterOn.expiresAt, undefined);

    // At sentAt + 24h - 1ms (worker paused): msgWhileOff is STILL readable via HTTP & MCP.
    clockMs = msgWhileOff.expiresAt! - 1;
    const beforeBoundaryHttp = await okHttp<ChatMessageView>("chat.message.get", {
      conversation: dm.id, message: msgWhileOff.id,
    }, bob);
    assert.equal(beforeBoundaryHttp.text, "Secret off-history message (edited)");
    assert.equal(beforeBoundaryHttp.expiresAt, msgWhileOff.expiresAt);

    const beforeBoundaryMcp = await okMcp<ChatMessageView>("chat.message.get", {
      conversation: dm.id, message: msgWhileOff.id,
    }, bobApp.headers);
    assert.equal(beforeBoundaryMcp.id, msgWhileOff.id);

    const searchBefore = await okHttp<{ results: ChatMessageView[] }>("chat.message.search", {
      query: "Secret", conversation: dm.id,
    }, bob);
    assert.equal(searchBefore.results.some((m) => m.id === msgWhileOff.id), true);

    // At exact sentAt + 24h (worker STILL paused): msgWhileOff is UNREADABLE over HTTP & MCP!
    clockMs = msgWhileOff.expiresAt!;
    assert.equal((await callHttp("chat.message.get", { conversation: dm.id, message: msgWhileOff.id }, bob)).status, 404);
    assert.equal((await callHttp("chat.message.get", { conversation: dm.id, message: msgWhileOff.id }, grace)).status, 404);
    assert.equal((await callMcp("chat.message.get", { conversation: dm.id, message: msgWhileOff.id }, bobApp.headers)).error, true);

    const listAtBoundary = await okHttp<{ messages: ChatMessageView[] }>("chat.message.list", { conversation: dm.id }, bob);
    const nonNoticeIds = listAtBoundary.messages.filter((m) => !m.notice).map((m) => m.id);
    assert.deepEqual(nonNoticeIds, [msgBeforeOff.id, msgAfterOn.id], "messages sent while history was on stay readable; off-history message disappears at 24h even after history was turned back on");

    const locateExpired = await okHttp<{ message: string }>("chat.message.locate", {
      conversation: dm.id, message: msgWhileOff.id,
    }, bob);
    assert.equal(locateExpired.message, "missing");

    const searchAfter = await okHttp<{ results: ChatMessageView[] }>("chat.message.search", {
      query: "Secret", conversation: dm.id,
    }, bob);
    assert.equal(searchAfter.results.some((m) => m.id === msgWhileOff.id), false);

    // -------------------------------------------------------------------------
    // 3. Admin toggle policy: participants, managers, admins, and locked
    // -------------------------------------------------------------------------
    const policySpace = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "space", name: "Toggle Policy Space", people: ["ada", "grace"],
    }, bob); // Bob is space manager (non-admin), Ada is org admin (member), Grace is regular member.
    const guestDm = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "direct", people: ["partner"],
    }, grace);

    // Guest is always refused.
    const guestView = await okHttp<ConversationView>("chat.conversation.get", { conversation: guestDm.id }, guest);
    assert.equal(guestView.may.toggleHistory.allowed, false);
    assert.equal(guestView.may.toggleHistory.why, "guest");
    assert.equal((await callHttp("chat.conversation.history.set", { conversation: guestDm.id, historyEnabled: false }, guest)).status, 403);

    // Mode: "participants" (default)
    // Space: manager (Bob) and org admin (Ada) allowed; regular member (Grace) refused (`managers`).
    const graceSpacePart = await okHttp<ConversationView>("chat.conversation.get", { conversation: policySpace.id }, grace);
    assert.equal(graceSpacePart.may.toggleHistory.allowed, false);
    assert.equal(graceSpacePart.may.toggleHistory.why, "managers");
    assert.equal((await callHttp("chat.conversation.history.set", { conversation: policySpace.id, historyEnabled: false }, grace)).status, 403);
    assert.equal((await okHttp<ConversationView>("chat.conversation.history.set", { conversation: policySpace.id, historyEnabled: false }, bob)).historyEnabled, false);
    assert.equal((await okHttp<ConversationView>("chat.conversation.history.set", { conversation: policySpace.id, historyEnabled: true }, ada)).historyEnabled, true);

    // Mode: "managers"
    await okMcp<ChatPolicyView>("chat.policy.update", { historyToggleAllowedBy: "managers" }, adminApp.headers);
    // DM: non-admin participant (Grace) is now refused (`managers`) over HTTP & MCP.
    const graceDmManagers = await okHttp<ConversationView>("chat.conversation.get", { conversation: dm.id }, grace);
    assert.equal(graceDmManagers.may.toggleHistory.allowed, false);
    assert.equal(graceDmManagers.may.toggleHistory.why, "managers");
    assert.equal((await callHttp("chat.conversation.history.set", { conversation: dm.id, historyEnabled: false }, grace)).status, 403);
    assert.equal((await callMcp("chat.conversation.history.set", { conversation: dm.id, historyEnabled: false }, graceApp.headers)).error, true);
    // Space: space manager (Bob) is allowed; regular member (Grace) refused.
    assert.equal((await okHttp<ConversationView>("chat.conversation.history.set", { conversation: policySpace.id, historyEnabled: false }, bob)).historyEnabled, false);
    assert.equal((await callHttp("chat.conversation.history.set", { conversation: policySpace.id, historyEnabled: true }, grace)).status, 403);

    // Mode: "admins"
    await okHttp<ChatPolicyView>("chat.policy.update", { historyToggleAllowedBy: "admins" }, ada);
    // Space manager (Bob, non-admin) is now refused (`adminsOnly`) over HTTP & MCP!
    const bobSpaceAdmins = await okHttp<ConversationView>("chat.conversation.get", { conversation: policySpace.id }, bob);
    assert.equal(bobSpaceAdmins.may.toggleHistory.allowed, false);
    assert.equal(bobSpaceAdmins.may.toggleHistory.why, "adminsOnly");
    assert.equal((await callHttp("chat.conversation.history.set", { conversation: policySpace.id, historyEnabled: true }, bob)).status, 403);
    assert.equal((await callMcp("chat.conversation.history.set", { conversation: policySpace.id, historyEnabled: true }, bobApp.headers)).error, true);
    // Org admin (Ada) IS allowed over HTTP & MCP!
    const adaSpaceAdmins = await okHttp<ConversationView>("chat.conversation.get", { conversation: policySpace.id }, ada);
    assert.equal(adaSpaceAdmins.may.toggleHistory.allowed, true);
    assert.equal((await okMcp<ConversationView>("chat.conversation.history.set", { conversation: policySpace.id, historyEnabled: true }, adminApp.headers)).historyEnabled, true);

    // Locked (`historyDefaultLocked: true`) refuses everyone including org admin (Ada).
    await okHttp<ChatPolicyView>("chat.policy.update", { historyDefaultLocked: true }, ada);
    const adaLocked = await okHttp<ConversationView>("chat.conversation.get", { conversation: policySpace.id }, ada);
    assert.equal(adaLocked.may.toggleHistory.allowed, false);
    assert.equal(adaLocked.may.toggleHistory.why, "historyLocked");
    assert.equal((await callHttp("chat.conversation.history.set", { conversation: policySpace.id, historyEnabled: false }, ada)).status, 403);
    assert.equal((await callMcp("chat.conversation.history.set", { conversation: policySpace.id, historyEnabled: false }, adminApp.headers)).error, true);

    // Unlock and restore participants policy for remaining scenarios.
    await okHttp<ChatPolicyView>("chat.policy.update", { historyDefaultLocked: false, historyToggleAllowedBy: "participants" }, ada);

    // -------------------------------------------------------------------------
    // 4. Custom chat.historyOffExpiryHours (6h) applies only to new off-history sends
    // -------------------------------------------------------------------------
    const customPolicy = await okMcp<ChatPolicyView>("chat.policy.update", { historyOffExpiryHours: 6 }, adminApp.headers);
    assert.equal(customPolicy.historyOffExpiryHours, 6);

    const customDm = await okHttp<ConversationView>("chat.conversation.create", { kind: "direct", people: ["bob"] }, ada);
    assert.equal(customDm.historyOffExpiryHours, 6);
    await okHttp<ConversationView>("chat.conversation.history.set", { conversation: customDm.id, historyEnabled: false }, ada);

    clockMs += 10_000;
    const sixHourMsg = await okHttp<ChatMessageView>("chat.message.send", {
      conversation: customDm.id, text: "Expires in 6 hours",
    }, ada);
    assert.equal(sixHourMsg.expiresAt, sixHourMsg.sentAt + 6 * HOUR_MS);

    // Changing historyOffExpiryHours to 12h does NOT mutate sixHourMsg's already-accepted deadline.
    await okHttp<ChatPolicyView>("chat.policy.update", { historyOffExpiryHours: 12 }, ada);
    clockMs += 10_000;
    const twelveHourMsg = await okHttp<ChatMessageView>("chat.message.send", {
      conversation: customDm.id, text: "Expires in 12 hours",
    }, ada);
    assert.equal(twelveHourMsg.expiresAt, twelveHourMsg.sentAt + 12 * HOUR_MS);

    // Advance past 6h (still before 12h): sixHourMsg expires, twelveHourMsg remains readable!
    clockMs = sixHourMsg.expiresAt!;
    assert.equal((await callHttp("chat.message.get", { conversation: customDm.id, message: sixHourMsg.id }, bob)).status, 404);
    assert.equal((await okHttp<ChatMessageView>("chat.message.get", { conversation: customDm.id, message: twelveHourMsg.id }, bob)).text, "Expires in 12 hours");

    // -------------------------------------------------------------------------
    // 5. Existing CHAT-004 new-member history visibility works alongside history-off expiry
    // -------------------------------------------------------------------------
    const joinSpace = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "space", name: "Join History Space", people: ["grace"],
    }, ada);
    clockMs += 1_000;
    const earlyOn = await okHttp<ChatMessageView>("chat.message.send", { conversation: joinSpace.id, text: "Early on-history" }, ada);
    clockMs += 1_000;
    const recentOn = await okHttp<ChatMessageView>("chat.message.send", { conversation: joinSpace.id, text: "Recent on-history" }, ada);
    await okHttp<ConversationView>("chat.conversation.history.set", { conversation: joinSpace.id, historyEnabled: false }, ada);
    clockMs += 1_000;
    const joinOff = await okHttp<ChatMessageView>("chat.message.send", { conversation: joinSpace.id, text: "Recent off-history" }, ada);

    // Add Bob with CHAT-004 grant: last 2 messages (recentOn + joinOff, NOT earlyOn).
    await okHttp("chat.member.add", {
      conversation: joinSpace.id, people: ["bob"], history: { mode: "last", count: 2 },
    }, ada);
    const bobBeforeJoinExpiry = await okHttp<{ messages: ChatMessageView[] }>("chat.message.list", { conversation: joinSpace.id }, bob);
    assert.deepEqual(bobBeforeJoinExpiry.messages.filter((m) => !m.notice).map((m) => m.id), [recentOn.id, joinOff.id]);
    assert.equal((await callHttp("chat.message.get", { conversation: joinSpace.id, message: earlyOn.id }, bob)).status, 404);

    // Advance past joinOff's 12h expiry: Bob now sees only recentOn; Ada still sees earlyOn + recentOn.
    clockMs = joinOff.expiresAt!;
    const bobAfterJoinExpiry = await okHttp<{ messages: ChatMessageView[] }>("chat.message.list", { conversation: joinSpace.id }, bob);
    assert.deepEqual(bobAfterJoinExpiry.messages.filter((m) => !m.notice).map((m) => m.id), [recentOn.id]);
    const adaAfterJoinExpiry = await okHttp<{ messages: ChatMessageView[] }>("chat.message.list", { conversation: joinSpace.id }, ada);
    assert.deepEqual(adaAfterJoinExpiry.messages.filter((m) => !m.notice).map((m) => m.id), [earlyOn.id, recentOn.id]);

    // -------------------------------------------------------------------------
    // 6. Batched expiry sweep, RETENTION_PORT legal hold preservation,
    //    idempotency/non-resurrection, and org retention coexistence
    // -------------------------------------------------------------------------
    const heldSpace = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "space", name: "Held History-Off Space", people: ["grace"],
    }, ada);
    await okHttp<ConversationView>("chat.conversation.history.set", { conversation: heldSpace.id, historyEnabled: false }, ada);
    clockMs += 1_000;
    const heldOffMsg = await okHttp<ChatMessageView>("chat.message.send", {
      conversation: heldSpace.id, text: "Preserved under legal hold after 12h expiry",
    }, ada);
    const hold = await okHttp<{ id: string }>(retentionCapabilities.holdCreate.id, {
      name: "CL4 Legal Hold",
      app: "chat",
      targetResources: [heldSpace.id],
      reason: "Litigation preservation",
    }, ada);

    // Advance clock past heldOffMsg's expiry (all earlier off-history msgs are also due now).
    clockMs = heldOffMsg.expiresAt!;

    // Even under legal hold, ordinary readers cannot read heldOffMsg past its expiry deadline!
    assert.equal((await callHttp("chat.message.get", { conversation: heldSpace.id, message: heldOffMsg.id }, grace)).status, 404);

    // Preview sweep via MCP reports held preservation and due removals without deleting.
    const drySweep = await okMcp<RetentionSweepResult>("chat.retention.sweep", { dryRun: true }, adminApp.headers);
    assert.equal(drySweep.dryRun, true);
    assert.equal(drySweep.preservedByHold, 1);
    assert.ok(drySweep.removed >= 4, `expected due off-history messages counted in preview: ${JSON.stringify(drySweep)}`);

    await flush();
    published.length = 0;

    // Live sweep via HTTP expires allowed due messages and preserves heldOffMsg!
    const liveSweep = await okHttp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, ada);
    assert.equal(liveSweep.dryRun, false);
    assert.equal(liveSweep.preservedByHold, 1);
    assert.ok(liveSweep.removed >= 4, `expected due off-history messages removed: ${JSON.stringify(liveSweep)}`);
    await flush();

    // Verify tombstoned message in DB has removedBy === "expiry" and provider content is gone;
    // heldOffMsg has removedAt === undefined and provider content is preserved!
    const storedOff1 = await database.chat.message("default", msgWhileOff.id);
    assert.equal(storedOff1?.removedBy, "expiry");
    assert.equal(storedOff1?.removedKind, "remove");
    const storedHeld = await database.chat.message("default", heldOffMsg.id);
    assert.equal(storedHeld?.removedAt, undefined);
    const heldConv = (await database.chat.conversation("default", heldSpace.id))!;
    const heldProviderEvents = await database.chat.providerEventsByIds("default", heldConv.room!, [storedHeld!.eventId]);
    assert.equal(heldProviderEvents.length, 1);
    assert.equal(heldProviderEvents[0].redactedAt, undefined, "held message provider body MUST remain intact for legal hold");

    const dmConv = (await database.chat.conversation("default", dm.id))!;
    const expiredProviderEvents = await database.chat.providerEventsByIds("default", dmConv.room!, [storedOff1!.eventId, storedOff1!.editEvent!]);
    assert.equal(expiredProviderEvents.length, 0, "expired unheld message and edit provider events MUST be redacted");
    const redactedOriginal = await database.chat.providerEvent("default", storedOff1!.eventId);
    assert.ok(redactedOriginal?.redactedAt !== undefined, "original provider event MUST carry redactedAt");
    assert.deepEqual(redactedOriginal?.payload, {}, "original provider payload MUST be cleared");
    const redactedEdit = await database.chat.providerEvent("default", storedOff1!.editEvent!);
    assert.ok(redactedEdit?.redactedAt !== undefined, "edit provider event MUST carry redactedAt");
    assert.deepEqual(redactedEdit?.payload, {}, "edit provider payload MUST be cleared");

    // Verify chat.message.removed event emitted with by: "expiry", kind: "remove" and audit recorded.
    const expiryRemovedEvents = published.filter((e) => e.type === "chat.message.removed");
    assert.ok(expiryRemovedEvents.some((e) => {
      const data = e.data as { message: string; by: string; kind: string };
      return data.message === msgWhileOff.id && data.by === "expiry" && data.kind === "remove";
    }));
    const auditEntries = await okHttp<{ capability: string }[]>("admin.audit.list", { kind: "admin.retention.", limit: 20 }, ada);
    assert.ok(auditEntries.some((entry) => entry.capability === "admin.retention.deleted"));

    // Idempotency & non-resurrection: re-sweeping removes 0 more; retrying send with same client id refuses.
    const repeatSweep = await okHttp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, ada);
    assert.equal(repeatSweep.removed, 0);
    assert.equal(repeatSweep.preservedByHold, 1);
    assert.equal((await callHttp("chat.message.send", { conversation: dm.id, text: "Retry resurrect", id: "cl4-off-msg-1" }, grace)).status, 404);

    // Release legal hold -> next sweep removes heldOffMsg cleanly!
    await okHttp(retentionCapabilities.holdRelease.id, { id: hold.id, reason: "Hold lifted" }, ada);
    const postReleaseSweep = await okMcp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, adminApp.headers);
    assert.equal(postReleaseSweep.preservedByHold, 0);
    assert.equal(postReleaseSweep.removed, 1);
    assert.equal((await database.chat.message("default", heldOffMsg.id))?.removedBy, "expiry");

    // Org retention (`chat.messageExpiryDays`) still applies to history-on messages!
    await okHttp<ChatPolicyView>("chat.policy.update", { messageExpiryDays: 7 }, ada);
    clockMs += 8 * DAY_MS;
    const orgSweep = await okHttp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, ada);
    assert.ok(orgSweep.removed >= 2, `expected org retention to expire older history-on messages: ${JSON.stringify(orgSweep)}`);
    const dmAfterOrgRetention = await okHttp<{ messages: ChatMessageView[] }>("chat.message.list", { conversation: dm.id }, bob);
    assert.deepEqual(dmAfterOrgRetention.messages.filter((m) => !m.notice), []);
  });
}
