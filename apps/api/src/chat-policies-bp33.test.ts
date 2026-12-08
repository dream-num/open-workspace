import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { standInModels } from "@open-workspace/chat-server/space-agent-testing";
import { toolName } from "@open-workspace/core/capability";
import { retentionCapabilities } from "@open-workspace/core/retention";
import { trustedDomainCapabilities } from "@open-workspace/core/trusted-domains";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS } from "@open-workspace/server-core/events";
import { MENTIONABLE } from "@open-workspace/server-core/mentionable";
import { MENTION_TASKS } from "@open-workspace/server-core/mention-tasks";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { MODELS } from "@open-workspace/server-core/models";
import { TIME } from "@open-workspace/server-core/time";
import { homeserver, MATRIX_KEY } from "./chat-space-agent.testing.ts";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP33: Chat policies (CHT-BP-001 to CHT-BP-012; CHT-BP-AT-01 to CHT-BP-AT-12), over HTTP and MCP,
 * on SQLite and on PostgreSQL:
 *   - Organization history defaults & lock, per-conversation history toggle (migration 525)
 *   - Automatic message expiry as the FIRST consumer of BP21 RETENTION_PORT with injectable TIME clock
 *     and legal-hold preservation + admin.retention.deleted audit trail
 *   - Auto-accept invitations vs. pending invitation queue (chat_invitations, migration 525)
 *   - External messaging & external spaces policies honoring organization.trustedDomainsOnly
 *   - Direct & external group messages with guests
 *   - File sharing limits (all / internal_only / off + externalFileSharing)
 *   - Third-party Chat application controls (allowed / trusted_only / off + allowlist + identity.appAccess)
 *   - Summarizing conversations together with readable attached Drive files (never leaking unreadable files)
 */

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
}
interface ConversationView {
  id: string;
  external: boolean;
  allowsGuests: boolean;
  historyEnabled: boolean;
  historyLocked: boolean;
  mentionableConnectors: { id: string; name: string }[];
  may: {
    post: { allowed: boolean };
    toggleHistory: { allowed: boolean };
    shareFiles: { allowed: boolean };
    enableApps: { allowed: boolean };
  };
}
interface ChatInvitationView {
  id: string;
  conversation: string;
  state: "pending" | "accepted" | "declined";
}
interface RetentionSweepResult {
  dryRun: boolean;
  checked: number;
  removed: number;
  preservedByHold: number;
  preservedByRule: number;
  asOf: number;
}
interface ConversationSummary {
  conversation: string;
  messageCount: number;
  points: { text: string; links: { message: string }[] }[];
  includedFiles: { id: string; name: string; kind: string }[];
  skippedFiles: number;
}

const DAY_MS = 24 * 60 * 60 * 1000;

function bp33Fixture(options: { models: ReturnType<typeof standInModels>; now: () => number; published: { type: string; data: unknown }[] }): ServerModule {
  const connectors = [
    { id: "app-trusted", name: "TrustedBot", kind: "agent" as const, description: "Trusted third-party bot" },
    { id: "app-untrusted", name: "UntrustedBot", kind: "agent" as const, description: "Untrusted third-party bot" },
  ];
  return {
    manifest: {
      id: "bp33fixture",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      provides: [MODELS, TIME, MENTIONABLE, MENTION_TASKS],
      optional: [EVENTS],
    },
    async start(_host, services) {
      services.provide(MODELS, options.models.port);
      services.provide(TIME, { now: () => new Date(options.now()).toISOString() } as never);
      services.provide(MENTIONABLE, {
        list: async () => connectors,
        get: async (_workspace, _user, _place, id) => connectors.find((entry) => entry.id === id),
      });
      services.provide(MENTION_TASKS, { start: async () => undefined });
      services.find(EVENTS)?.subscribe({
        name: "bp33fixture.capture",
        types: ["chat.conversation.history.changed", "chat.invitation.created", "chat.invitation.responded", "chat.policy.changed", "admin.retention.deleted"],
        async handle(event) {
          options.published.push({ type: event.type, data: event.data });
        },
      });
      return { status: () => ({ ready: true }) };
    },
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP33 Chat policies (CHT-BP-AT-01 to CHT-BP-AT-12) pass over HTTP and MCP`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const matrix = await homeserver(t);
    // Anchor the injectable clock to wall-clock time so +10 day advances always
    // clear the 7-day expiry window for messages stamped by the Matrix stand-in.
    let clockMs = Date.now();
    const models = standInModels();
    const published: { type: string; data: unknown }[] = [];
    const fixture = bp33Fixture({ models, now: () => clockMs, published });

    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,notifications,bp33fixture",
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "off",
      WORKSPACE_CHAT_MATRIX_URL: matrix,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, [...installed, fixture]);

    const { database } = server;

    // Users: Ada (owner/admin), Grace (member), Bob (member), Partner (guest @partner.example), Outsider (guest @other.example).
    const ada = await server.person("ada", "owner", "default", 3_600_000);
    const grace = await server.person("grace", "member", "default", 3_600_000);
    const bob = await server.person("bob", "member", "default", 3_600_000);
    const guestPartner = await server.person("partner", "guest", "default", 3_600_000);
    await database.accounts.putUser({ id: "partner", name: "Partner Guest", email: "partner@partner.example" }, clockMs);
    const guestOutsider = await server.person("outsider", "guest", "default", 3_600_000);
    await database.accounts.putUser({ id: "outsider", name: "Outsider Guest", email: "outsider@other.example" }, clockMs);

    // Enable MCP administration so admin capabilities can be exercised over both HTTP and MCP.
    const settingsList = (await server.capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
    const mcpAdminVer = settingsList.find((entry) => entry.key === "workspace.mcpAdministration")?.own?.version ?? 0;
    assert.equal((await server.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpAdminVer }, ada)).status, 200);

    const adminApp = await server.app("BP33 Admin CLI", ada, "read write administer");
    const memberApp = await server.app("BP33 Member CLI", grace, "read write");
    const bobApp = await server.app("BP33 Bob CLI", bob, "read write");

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
          await okHttp("workspace.request.decide", { id: detail.request.id, decision: "approve" }, ada);
          res = await callMcp(capability, input, who);
        }
      }
      assert.equal(res.error, false, `MCP ${capability}: ${JSON.stringify(res.body)}`);
      return res.body as T;
    };

    // -------------------------------------------------------------------------
    // Authz check: non-admin refused on chat.policy.* and chat.retention.sweep over HTTP & MCP
    // -------------------------------------------------------------------------
    for (const cap of ["chat.policy.get", "chat.policy.update", "chat.retention.sweep"]) {
      const h = await callHttp(cap, {}, grace);
      assert.equal(h.status, 403, `HTTP non-admin ${cap} must be 403`);
      const m = await callMcp(cap, {}, memberApp.headers);
      assert.equal(m.error, true, `MCP non-admin ${cap} must be refused`);
    }

    // -------------------------------------------------------------------------
    // CHT-BP-AT-01 & CHT-BP-AT-02: Org history default, lock, and per-conversation toggle
    // -------------------------------------------------------------------------
    const initialPolicy = await okHttp<ChatPolicyView>("chat.policy.get", {}, ada);
    assert.equal(initialPolicy.historyDefault, "on");
    assert.equal(initialPolicy.historyDefaultLocked, false);

    // Update via MCP: historyDefault = "off", locked = true
    const lockedPolicy = await okMcp<ChatPolicyView>("chat.policy.update", {
      historyDefault: "off", historyDefaultLocked: true,
    }, adminApp.headers);
    assert.equal(lockedPolicy.historyDefault, "off");
    assert.equal(lockedPolicy.historyDefaultLocked, true);

    // New space inherits historyEnabled: false and historyLocked: true
    const histSpace = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "space", name: "History Policy Space", people: ["grace"],
    }, ada);
    assert.equal(histSpace.historyEnabled, false);
    assert.equal(histSpace.historyLocked, true);
    assert.equal(histSpace.may.toggleHistory.allowed, false);

    // Attempting to toggle history while locked is refused on HTTP and MCP
    assert.equal((await callHttp("chat.conversation.history.set", { conversation: histSpace.id, historyEnabled: true }, ada)).status, 403);
    assert.equal((await callMcp("chat.conversation.history.set", { conversation: histSpace.id, historyEnabled: true }, adminApp.headers)).error, true);

    // Unlock and toggle history on via MCP, then back off via HTTP
    await okHttp<ChatPolicyView>("chat.policy.update", { historyDefault: "on", historyDefaultLocked: false }, ada);
    const turnedOn = await okMcp<ConversationView>("chat.conversation.history.set", {
      conversation: histSpace.id, historyEnabled: true,
    }, adminApp.headers);
    assert.equal(turnedOn.historyEnabled, true);
    // Non-manager member (Grace) cannot toggle space history
    assert.equal((await callHttp("chat.conversation.history.set", { conversation: histSpace.id, historyEnabled: false }, grace)).status, 403);
    const turnedOff = await okHttp<ConversationView>("chat.conversation.history.set", {
      conversation: histSpace.id, historyEnabled: false,
    }, ada);
    assert.equal(turnedOff.historyEnabled, false);

    // -------------------------------------------------------------------------
    // CHT-BP-AT-03: Automatic message expiry via BP21 RETENTION_PORT + legal hold preservation
    // -------------------------------------------------------------------------
    const heldSpace = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "space", name: "Legal Hold Space", people: ["grace"],
    }, ada);
    const expirySpace = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "space", name: "Auto Expiry Space", people: ["grace"],
    }, ada);

    const heldMsg = await okHttp<{ id: string }>("chat.message.send", {
      conversation: heldSpace.id, text: "Preserved under legal hold",
    }, ada);
    const expiringMsg = await okHttp<{ id: string }>("chat.message.send", {
      conversation: expirySpace.id, text: "Should expire after 7 days",
    }, ada);

    // Place a legal hold covering heldSpace via BP21 admin.retention.hold.create
    const hold = await okHttp<{ id: string }>(retentionCapabilities.holdCreate.id, {
      name: "Matter 42 Hold",
      app: "chat",
      targetResources: [heldSpace.id],
      reason: "Active litigation hold",
    }, ada);

    // Enable 7-day automatic message expiry
    await okHttp<ChatPolicyView>("chat.policy.update", { messageExpiryDays: 7 }, ada);

    // Advance injectable TIME clock by 10 days past the Matrix stand-in's wall clock
    clockMs = Math.max(clockMs, Date.now()) + 10 * DAY_MS;

    // Preview sweep via MCP (dryRun: true) does not delete anything
    const preview = await okMcp<RetentionSweepResult>("chat.retention.sweep", { dryRun: true }, adminApp.headers);
    assert.equal(preview.dryRun, true);
    assert.ok(preview.preservedByHold >= 1, `expected held message preserved in preview: ${JSON.stringify(preview)}`);
    assert.ok(preview.removed >= 1, `expected expiring message counted in preview: ${JSON.stringify(preview)}`);
    const afterDry = await okHttp<{ messages: { id: string }[] }>("chat.message.list", { conversation: expirySpace.id }, grace);
    assert.ok(afterDry.messages.some((m) => m.id === expiringMsg.id));

    // Execute real sweep via HTTP
    const sweep1 = await okHttp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, ada);
    assert.equal(sweep1.dryRun, false);
    assert.ok(sweep1.removed >= 1);
    assert.ok(sweep1.preservedByHold >= 1);

    // Expiring message is gone; held message is STILL preserved!
    const expiryList = await okHttp<{ messages: { id: string }[] }>("chat.message.list", { conversation: expirySpace.id }, grace);
    assert.equal(expiryList.messages.some((m) => m.id === expiringMsg.id), false, "expired message must be deleted");
    const heldList = await okHttp<{ messages: { id: string }[] }>("chat.message.list", { conversation: heldSpace.id }, grace);
    assert.equal(heldList.messages.some((m) => m.id === heldMsg.id), true, "message under legal hold MUST be preserved");

    // Verify durable audit record was recorded by RETENTION_PORT (`admin.retention.deleted`)
    const auditEntries = await okHttp<{ capability: string }[]>("admin.audit.list", { kind: "admin.retention.", limit: 20 }, ada);
    assert.ok(auditEntries.some((entry) => entry.capability === "admin.retention.deleted"), "audit entry recorded for policy deletion");

    // Release legal hold and sweep again -> held message now expires cleanly!
    await okHttp(retentionCapabilities.holdRelease.id, { id: hold.id, reason: "Matter closed" }, ada);
    const sweep2 = await okMcp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, adminApp.headers);
    assert.equal(sweep2.preservedByHold, 0);
    assert.ok(sweep2.removed >= 1);
    const heldListAfter = await okHttp<{ messages: { id: string }[] }>("chat.message.list", { conversation: heldSpace.id }, grace);
    assert.equal(heldListAfter.messages.some((m) => m.id === heldMsg.id), false, "message expires once hold is released");

    // Reset expiry to 0 so subsequent tests stay clean
    await okHttp<ChatPolicyView>("chat.policy.update", { messageExpiryDays: 0 }, ada);

    // -------------------------------------------------------------------------
    // CHT-BP-AT-04: Auto-accept invitations vs. pending invitation queue
    // -------------------------------------------------------------------------
    await okHttp<ChatPolicyView>("chat.policy.update", { autoAcceptInvitations: false }, ada);
    const inviteSpace = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "space", name: "Invite Only Space", people: ["grace", "bob"],
    }, ada);
    // Neither Grace nor Bob is an active member yet; both have pending invitations
    assert.equal((await callHttp("chat.conversation.get", { conversation: inviteSpace.id }, grace)).status, 404);
    const graceInvites = await okHttp<ChatInvitationView[]>("chat.invitation.list", {}, grace);
    const graceInv = graceInvites.find((inv) => inv.conversation === inviteSpace.id);
    assert.ok(graceInv, "Grace has a pending invitation");
    const bobInvites = await okMcp<ChatInvitationView[]>("chat.invitation.list", {}, bobApp.headers);
    const bobInv = bobInvites.find((inv) => inv.conversation === inviteSpace.id);
    assert.ok(bobInv, "Bob has a pending invitation over MCP");

    // Grace accepts via HTTP -> becomes active member; Bob declines via MCP -> stays out
    const accepted = await okHttp<{ accepted: boolean }>("chat.invitation.respond", { invitation: graceInv.id, accept: true }, grace);
    assert.equal(accepted.accepted, true);
    const joinedView = await okHttp<ConversationView>("chat.conversation.get", { conversation: inviteSpace.id }, grace);
    assert.equal(joinedView.id, inviteSpace.id);

    const declined = await okMcp<{ accepted: boolean }>("chat.invitation.respond", { invitation: bobInv.id, accept: false }, bobApp.headers);
    assert.equal(declined.accepted, false);
    assert.equal((await callHttp("chat.conversation.get", { conversation: inviteSpace.id }, bob)).status, 404);

    // Re-enable autoAcceptInvitations
    await okHttp<ChatPolicyView>("chat.policy.update", { autoAcceptInvitations: true }, ada);

    // -------------------------------------------------------------------------
    // CHT-BP-AT-05, 06, 07, 08: External messaging, external spaces, trusted domains & external groups
    // -------------------------------------------------------------------------
    await okHttp(trustedDomainCapabilities.add.id, { domain: "partner.example", note: "Approved partner" }, ada);

    // Block external messaging & spaces
    await okHttp<ChatPolicyView>("chat.policy.update", { externalMessaging: "off", externalSpaces: "off" }, ada);
    assert.equal((await callHttp("chat.conversation.create", { kind: "direct", people: ["partner"] }, ada)).status, 403);
    assert.equal((await callHttp("chat.conversation.create", { kind: "group", people: ["grace", "partner"], allowsGuests: true }, ada)).status, 403);
    assert.equal((await callHttp("chat.conversation.create", { kind: "space", name: "Blocked Ext", people: ["partner"], allowsGuests: true }, ada)).status, 403);

    // Switch to trusted_domains: partner.example allowed, other.example refused
    await okHttp<ChatPolicyView>("chat.policy.update", { externalMessaging: "trusted_domains", externalSpaces: "trusted_domains" }, ada);
    const extDm = await okHttp<ConversationView>("chat.conversation.create", { kind: "direct", people: ["partner"] }, ada);
    assert.equal(extDm.external, true);
    assert.equal((await callHttp("chat.conversation.create", { kind: "direct", people: ["outsider"] }, ada)).status, 403);

    const extGroup = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "group", people: ["grace", "partner"], allowsGuests: true,
    }, ada);
    assert.equal(extGroup.external, true);
    assert.equal(extGroup.allowsGuests, true);
    assert.equal((await callHttp("chat.conversation.create", { kind: "group", people: ["grace", "outsider"], allowsGuests: true }, ada)).status, 403);

    const extSpace = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "space", name: "Partner Space", people: ["grace", "partner"], allowsGuests: true,
    }, ada);
    assert.equal(extSpace.external, true);
    assert.equal((await callHttp("chat.member.add", { conversation: extSpace.id, people: ["outsider"] }, ada)).status, 403);

    // Even if chat.externalMessaging = "anyone", organization.trustedDomainsOnly = true still blocks outsider!
    await okHttp<ChatPolicyView>("chat.policy.update", { externalMessaging: "anyone", externalSpaces: "anyone" }, ada);
    const tdList = (await server.capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
    const tdVer = tdList.find((entry) => entry.key === "organization.trustedDomainsOnly")?.own?.version ?? 0;
    assert.equal((await server.capability("admin.setting.change", { key: "organization.trustedDomainsOnly", value: true, expectedVersion: tdVer }, ada)).status, 200);
    assert.equal((await callHttp("chat.conversation.create", { kind: "direct", people: ["outsider"] }, ada)).status, 403);
    assert.equal((await server.capability("admin.setting.change", { key: "organization.trustedDomainsOnly", value: false, expectedVersion: tdVer + 1 }, ada)).status, 200);

    // -------------------------------------------------------------------------
    // CHT-BP-AT-09: Limit file sharing in conversations
    // -------------------------------------------------------------------------
    const internalSpace = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "space", name: "Internal Docs Space", people: ["grace", "bob"],
    }, ada);
    const sharedDocId = randomUUID();
    await database.files.put("default", "ada", { id: sharedDocId, name: "Q4 Launch Plan", kind: "doc", parentId: null, createdAt: clockMs, modifiedAt: clockMs, preview: "Budget approved at 420k for Q4 launch." });
    await database.files.putContent("default", sharedDocId, { kind: "snapshot", body: JSON.stringify({ body: { dataStream: "Budget approved at 420k for Q4 launch.\r\n" } }) });
    const privateDocId = randomUUID();
    await database.files.put("default", "ada", { id: privateDocId, name: "Executive Secret", kind: "doc", parentId: null, createdAt: clockMs, modifiedAt: clockMs, preview: "Secret salary 999k confidential." });
    await database.files.putContent("default", privateDocId, { kind: "snapshot", body: JSON.stringify({ body: { dataStream: "Secret salary 999k confidential.\r\n" } }) });

    // internal_only: allowed in internalSpace, refused in extSpace
    await okHttp<ChatPolicyView>("chat.policy.update", { fileSharing: "internal_only" }, ada);
    const extViewRestricted = await okHttp<ConversationView>("chat.conversation.get", { conversation: extSpace.id }, ada);
    assert.equal(extViewRestricted.may.shareFiles.allowed, false);
    assert.equal((await callHttp("chat.upload.prepare", { conversation: extSpace.id }, ada)).status, 403);
    assert.equal((await callHttp("chat.message.send", { conversation: extSpace.id, text: "file", files: [sharedDocId] }, ada)).status, 403);
    assert.equal((await callHttp("chat.file.grant", { conversation: extSpace.id, files: [sharedDocId], to: "conversation", role: "viewer" }, ada)).status, 403);
    assert.equal((await callHttp("chat.upload.prepare", { conversation: internalSpace.id }, ada)).status, 200);

    // off: refused everywhere (including internalSpace)
    await okHttp<ChatPolicyView>("chat.policy.update", { fileSharing: "off" }, ada);
    assert.equal((await callHttp("chat.upload.prepare", { conversation: internalSpace.id }, ada)).status, 403);
    assert.equal((await callHttp("chat.message.send", { conversation: internalSpace.id, text: "blocked", files: [sharedDocId] }, ada)).status, 403);

    // Restore fileSharing = "all"
    await okHttp<ChatPolicyView>("chat.policy.update", { fileSharing: "all", externalFileSharing: true }, ada);

    // -------------------------------------------------------------------------
    // CHT-BP-AT-10: Control third-party Chat applications
    // -------------------------------------------------------------------------
    await okHttp<ChatPolicyView>("chat.policy.update", { thirdPartyApps: "off" }, ada);
    const viewAppsOff = await okHttp<ConversationView>("chat.conversation.get", { conversation: internalSpace.id }, ada);
    assert.deepEqual(viewAppsOff.mentionableConnectors, []);
    assert.equal(viewAppsOff.may.enableApps.allowed, false);
    const untrustedMention = {
      ref: { kind: "connector" as const, id: "app-untrusted", resource: { workspace: "default", type: "chat.conversation", id: internalSpace.id } },
      start: 0, length: "@UntrustedBot".length,
    };
    const trustedMention = {
      ref: { kind: "connector" as const, id: "app-trusted", resource: { workspace: "default", type: "chat.conversation", id: internalSpace.id } },
      start: 0, length: "@TrustedBot".length,
    };
    assert.equal((await callHttp("chat.message.send", { conversation: internalSpace.id, text: "@TrustedBot help", mentions: [trustedMention] }, ada)).status, 403);

    await okHttp<ChatPolicyView>("chat.policy.update", { thirdPartyApps: "trusted_only", thirdPartyAppsAllowlist: ["app-trusted"] }, ada);
    const viewAppsTrusted = await okHttp<ConversationView>("chat.conversation.get", { conversation: internalSpace.id }, ada);
    assert.deepEqual(viewAppsTrusted.mentionableConnectors.map((c) => c.id), ["app-trusted"]);
    assert.equal((await callHttp("chat.message.send", { conversation: internalSpace.id, text: "@UntrustedBot help", mentions: [untrustedMention] }, ada)).status, 403);
    assert.equal((await callHttp("chat.message.send", { conversation: internalSpace.id, text: "@TrustedBot help", mentions: [trustedMention] }, ada)).status, 200);

    // -------------------------------------------------------------------------
    // CHT-BP-AT-12: Summarize conversations and attached Drive files together
    // -------------------------------------------------------------------------
    await okHttp("chat.file.grant", { conversation: internalSpace.id, files: [sharedDocId], to: "conversation", role: "viewer" }, ada);
    await okHttp("chat.message.send", {
      conversation: internalSpace.id,
      text: "Please review both attached launch documents before Friday.",
      files: [sharedDocId, privateDocId],
    }, ada);

    const beforeCalls = models.calls.length;
    const summaryHttp = await okHttp<ConversationSummary>("chat.summary.create", {
      conversation: internalSpace.id, includeFiles: true,
    }, bob);
    assert.equal(summaryHttp.conversation, internalSpace.id);
    assert.ok(summaryHttp.messageCount >= 1);
    assert.deepEqual(summaryHttp.includedFiles.map((f) => f.id), [sharedDocId]);
    assert.equal(summaryHttp.skippedFiles, 1, "unreadable private doc must be counted in skippedFiles");
    assert.equal(models.calls.length, beforeCalls + 1);
    const promptSent = models.calls.at(-1)!.prompt;
    assert.ok(promptSent.includes("Budget approved at 420k"), "readable attached file content reaches model");
    assert.ok(!promptSent.includes("Secret salary 999k"), "unreadable file content MUST NOT leak");
    assert.ok(!promptSent.includes("Executive Secret"), "unreadable file title MUST NOT leak");

    // Also verify chat.summary.create over MCP!
    const summaryMcp = await okMcp<ConversationSummary>("chat.summary.create", {
      conversation: internalSpace.id, includeFiles: true,
    }, bobApp.headers);
    assert.deepEqual(summaryMcp.includedFiles.map((f) => f.id), [sharedDocId]);
    assert.equal(summaryMcp.skippedFiles, 1);

    // When chat.catchUp is disabled, chat.summary.create refuses cleanly
    models.state.available["chat.catchUp"] = { state: "not_enabled", reason: "Catch-up in Chat is turned off." };
    const disabledRes = await callHttp("chat.summary.create", { conversation: internalSpace.id }, bob);
    assert.equal(disabledRes.status, 403);
    delete models.state.available["chat.catchUp"];

    // -------------------------------------------------------------------------
    // Regression 1: Scoped RETENTION_PORT expire rule only deletes in-scope messages
    // -------------------------------------------------------------------------
    await okHttp<ChatPolicyView>("chat.policy.update", { messageExpiryDays: 0, autoAcceptInvitations: true, externalMessaging: "anyone", externalSpaces: "anyone", fileSharing: "all" }, ada);
    const tempSpace = await okHttp<ConversationView>("chat.conversation.create", { kind: "space", name: "Scoped Temp Space", people: ["grace"] }, ada);
    const keepSpace = await okHttp<ConversationView>("chat.conversation.create", { kind: "space", name: "Unrelated Keep Space", people: ["grace"] }, ada);
    const keepDm = await okHttp<ConversationView>("chat.conversation.create", { kind: "direct", people: ["grace"] }, ada);
    const tempMsg = await okHttp<{ id: string }>("chat.message.send", { conversation: tempSpace.id, text: "Expires only via scoped rule" }, ada);
    const keepSpaceMsg = await okHttp<{ id: string }>("chat.message.send", { conversation: keepSpace.id, text: "Unrelated space message MUST survive" }, ada);
    const keepDmMsg = await okHttp<{ id: string }>("chat.message.send", { conversation: keepDm.id, text: "Unrelated DM message MUST survive" }, ada);

    const scopedRule = await okHttp<{ id: string }>(retentionCapabilities.ruleSave.id, {
      name: "Temp Space 7-day expire",
      app: "chat",
      scope: tempSpace.id,
      action: "expire",
      retentionDays: 7,
      enabled: true,
    }, ada);
    clockMs = Math.max(clockMs, Date.now()) + 10 * DAY_MS;
    const scopedSweep = await okHttp<RetentionSweepResult>("chat.retention.sweep", { dryRun: false }, ada);
    assert.equal(scopedSweep.checked, 1, `scoped expire rule must only check in-scope message, got ${JSON.stringify(scopedSweep)}`);
    assert.equal(scopedSweep.removed, 1, `scoped expire rule must only remove in-scope message, got ${JSON.stringify(scopedSweep)}`);
    assert.equal((await okHttp<{ messages: { id: string }[] }>("chat.message.list", { conversation: tempSpace.id }, grace)).messages.some((m) => m.id === tempMsg.id), false, "in-scope message must expire");
    assert.equal((await okHttp<{ messages: { id: string }[] }>("chat.message.list", { conversation: keepSpace.id }, grace)).messages.some((m) => m.id === keepSpaceMsg.id), true, "unrelated space message MUST be preserved");
    assert.equal((await okHttp<{ messages: { id: string }[] }>("chat.message.list", { conversation: keepDm.id }, grace)).messages.some((m) => m.id === keepDmMsg.id), true, "unrelated DM message MUST be preserved");
    await okHttp(retentionCapabilities.ruleDelete.id, { id: scopedRule.id }, ada);

    // -------------------------------------------------------------------------
    // Regression 2: chat.externalMessaging = "off" blocks text, voice & edit in external groups
    // -------------------------------------------------------------------------
    const extGroupMsg = await okHttp<{ id: string }>("chat.message.send", { conversation: extGroup.id, text: "Before external off" }, ada);
    await okHttp<ChatPolicyView>("chat.policy.update", { externalMessaging: "off" }, ada);
    const extGroupViewOff = await okHttp<ConversationView>("chat.conversation.get", { conversation: extGroup.id }, ada);
    assert.equal(extGroupViewOff.may.post.allowed, false, "external group must disallow posting when externalMessaging=off");
    assert.equal((await callHttp("chat.message.send", { conversation: extGroup.id, text: "Blocked text" }, ada)).status, 403);
    assert.equal((await callHttp("chat.message.edit", { conversation: extGroup.id, message: extGroupMsg.id, text: "Blocked edit" }, ada)).status, 403);
    // Minimal 44-byte valid WAV header for voice message check
    const wav = Buffer.alloc(44);
    wav.write("RIFF", 0); wav.writeUInt32LE(36, 4); wav.write("WAVEfmt ", 8); wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28);
    wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write("data", 36); wav.writeUInt32LE(0, 40);
    assert.equal((await callHttp("chat.voice.send", {
      conversation: extGroup.id, audio: wav.toString("base64"), mediaType: "audio/wav", seconds: 1, waveform: [10],
    }, ada)).status, 403, "voice message in external group must be blocked when externalMessaging=off");

    // -------------------------------------------------------------------------
    // Regression 3: chat.externalSpaces = "off"/"trusted_domains" blocks group->space promotion & guest space creation
    // -------------------------------------------------------------------------
    await okHttp<ChatPolicyView>("chat.policy.update", { externalMessaging: "anyone", externalSpaces: "off" }, ada);
    assert.equal((await callHttp("chat.conversation.update", { conversation: extGroup.id, space: true, name: "Promoted Blocked" }, ada)).status, 403, "group->space promotion refused when externalSpaces=off");
    const outsiderGroup = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "group", people: ["grace", "outsider"], allowsGuests: true,
    }, ada);
    await okHttp<ChatPolicyView>("chat.policy.update", { externalSpaces: "trusted_domains" }, ada);
    assert.equal((await callHttp("chat.conversation.update", { conversation: outsiderGroup.id, space: true, name: "Promoted Untrusted" }, ada)).status, 403, "group->space promotion refused for untrusted guest");

    // Enable chat.guests.createSpaces to verify guest cannot bypass externalSpaces or create non-external space
    const csList = (await server.capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
    const csVer = csList.find((entry) => entry.key === "chat.guests.createSpaces")?.own?.version ?? 0;
    assert.equal((await server.capability("admin.setting.change", { key: "chat.guests.createSpaces", value: true, expectedVersion: csVer }, ada)).status, 200);
    assert.equal((await callHttp("chat.conversation.create", { kind: "space", name: "Guest Sneak", people: ["ada"] }, guestPartner)).status, 403, "guest must set allowsGuests to create space");
    assert.equal((await callHttp("chat.conversation.create", { kind: "space", name: "Outsider Space", people: ["ada"], allowsGuests: true }, guestOutsider)).status, 403, "untrusted guest refused under externalSpaces=trusted_domains");
    await okHttp<ChatPolicyView>("chat.policy.update", { externalSpaces: "off" }, ada);
    assert.equal((await callHttp("chat.conversation.create", { kind: "space", name: "Partner Space Off", people: ["ada"], allowsGuests: true }, guestPartner)).status, 403, "guest space creation refused when externalSpaces=off");
    assert.equal((await server.capability("admin.setting.change", { key: "chat.guests.createSpaces", value: false, expectedVersion: csVer + 1 }, ada)).status, 200);

    // -------------------------------------------------------------------------
    // Regression 4 & 6: Stale pending invitations after tightening policy + DM creation without UNIQUE 500
    // -------------------------------------------------------------------------
    await okHttp<ChatPolicyView>("chat.policy.update", { externalMessaging: "anyone", externalSpaces: "anyone", autoAcceptInvitations: false }, ada);
    // Guest initiates external group with bob -> queues pending invite for bob
    const guestInitGroup = await okHttp<ConversationView>("chat.conversation.create", {
      kind: "group", people: ["ada", "bob"], allowsGuests: true,
    }, guestOutsider);
    const bobInvitesBefore = await okHttp<ChatInvitationView[]>("chat.invitation.list", {}, bob);
    const staleInvite = bobInvitesBefore.find((inv) => inv.conversation === guestInitGroup.id);
    assert.ok(staleInvite, "bob should have pending invitation to guest-initiated group");
    // Admin tightens externalMessaging to trusted_domains -> bob accepting stale invite MUST be refused!
    await okHttp<ChatPolicyView>("chat.policy.update", { externalMessaging: "trusted_domains" }, ada);
    assert.equal((await callHttp("chat.invitation.respond", { invitation: staleInvite!.id, accept: true }, bob)).status, 403, "stale pending invitation to external group must be refused after policy tightened");

    // Regression 6: DM creation when autoAcceptInvitations=false does not crash with UNIQUE 500
    const dmWithBob = await okHttp<ConversationView>("chat.conversation.create", { kind: "direct", people: ["bob"] }, ada);
    // Bob also calls chat.conversation.create({ kind: "direct", people: ["ada"] }) while his invite is pending -> accepts cleanly and returns same DM!
    const bobCreatesSameDm = await okHttp<ConversationView>("chat.conversation.create", { kind: "direct", people: ["ada"] }, bob);
    assert.equal(bobCreatesSameDm.id, dmWithBob.id, "DM creation by invitee accepts pending invite cleanly without UNIQUE 500");

    // Declined DM invite + re-create by decliner re-activates cleanly without UNIQUE 500
    const dmWithPartner = await okHttp<ConversationView>("chat.conversation.create", { kind: "direct", people: ["partner"] }, bob);
    const partnerInv = (await okHttp<ChatInvitationView[]>("chat.invitation.list", {}, guestPartner)).find((i) => i.conversation === dmWithPartner.id);
    assert.ok(partnerInv, "partner has pending DM invite");
    await okHttp("chat.invitation.respond", { invitation: partnerInv!.id, accept: false }, guestPartner);
    const partnerRecreatesDm = await okHttp<ConversationView>("chat.conversation.create", { kind: "direct", people: ["bob"] }, guestPartner);
    assert.equal(partnerRecreatesDm.id, dmWithPartner.id, "re-creating previously declined DM succeeds cleanly without UNIQUE 500");

    // Polish: text-only edit of an older message carrying a file succeeds even when chat.fileSharing = "off"
    await okHttp<ChatPolicyView>("chat.policy.update", { autoAcceptInvitations: true, fileSharing: "all" }, ada);
    const msgWithFile = await okHttp<{ id: string }>("chat.message.send", { conversation: internalSpace.id, text: "Original caption", files: [sharedDocId] }, ada);
    await okHttp<ChatPolicyView>("chat.policy.update", { fileSharing: "off" }, ada);
    const editedWithFile = await okHttp<{ text: string }>("chat.message.edit", { conversation: internalSpace.id, message: msgWithFile.id, text: "Updated caption" }, ada);
    assert.equal(editedWithFile.text, "Updated caption");
  });
}
