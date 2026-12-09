import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { slackStanceProposalRequest } from "@open-workspace/connector-slack";
import { mention, signed, testSecret } from "@open-workspace/connector-slack/testing";
import { routes, type Session } from "@open-workspace/core/api";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import { chatPlatformCapabilities } from "@open-workspace/core/chat-platform-installations";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { DecisionOption, DecisionRecord, EvidenceItem } from "@open-workspace/core/decisions";
import type { EventEnvelope } from "@open-workspace/core/event";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { AGENT_DELEGATIONS, withAppointment, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import { AGENT_ACCOUNTS, type AgentAccounts } from "@open-workspace/server-core/agents";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import {
  DECISION_EVIDENCE_PORT,
  DECISION_RIGHTS_PORT,
  type DecisionEvidencePort,
  type DecisionRightsPort,
  type DecisionRightsQuery,
  type SetDecisionStanceInput,
} from "@open-workspace/server-core/decisions";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP90 — Stances in One Action (Part Z.17 E.15; DEC-BP-114, DEC-BP-115;
 * DEC-AT-111 to DEC-AT-115, DEC-AT-117).
 *
 * Dual-DB (SQLite + PostgreSQL) acceptance suite verifying:
 *   - DEC-AT-115: 100% model-free parity — zero models configured, all 5 decisions.stance.* capabilities
 *     ready in HTTP catalog and exposed on MCP, zero model calls.
 *   - DEC-AT-111: Chat proposal ("Propose for decision …") allowed ONLY for author or decision owner;
 *     ordinary Chat message shows ZERO stance proposals; finance lead sets `agree_with_conditions`
 *     ("only with prepayment") -> `assertion: "stated"` on option v2; changing to `agree` closes
 *     `validTo` & `supersededAt` bitemporally while preserving full history; decider notice names the
 *     sales director ("Stances inform the decision; <decider> decides"); dual-read privacy enforces
 *     read access to BOTH decision AND proposal source.
 *   - DEC-AT-112: Three "agree" stances with no decider decision leave the decision in `"ready"`
 *     (NEVER `"decided"`); Chat thumbs-up emoji reaction (`chat.reaction.add`) adds ZERO stances.
 *   - DEC-AT-113: Consulted people named by decision rights get STRICTLY ONE Part K attention item
 *     (`decisions.stance.requested`) per proposal (idempotent across repeated calls); non-consulted
 *     people (owner, decider, informed, non-participants) get ZERO reminders; `decisions.stance.measures`
 *     respects S.1 minimum group size and NEVER exposes per-person stats or user IDs.
 *   - DEC-AT-114: Slack proposal builds 4 stance buttons + non-voting footer; signed Slack `block_actions`
 *     from an AGP-060 linked speaker records a `stated` stance with `sourcePlatform: "slack"`;
 *     Slack `+1` `reaction_added` and unlinked strangers record ZERO stances.
 *   - DEC-AT-117: ALL 5 `decisions.stance.*` capabilities (`propose`, `set`, `withdraw`, `list`, `measures`)
 *     and all 3 events (`decisions.stance.proposed`, `decisions.stance.set`, `decisions.stance.withdrawn`)
 *     verified over BOTH HTTP (capabilities + REST routes) and MCP on BOTH SQLite and PostgreSQL.
 *   - Agent delegation: delegated OAuth agent sets stance marked `setByAgentId` + `onBehalfOfUserId`
 *     and cannot spoof another user; undelegated bare agent is refused (403).
 *   - Optional on-use integration: when `DECISION_EVIDENCE_PORT` (BP89) and `DECISION_RIGHTS_PORT` (BP74)
 *     are registered, stances mirror cleanly into `DECISION_EVIDENCE_PORT.{setStance,withdrawStance}`
 *     and decider/consulted resolution reads `DECISION_RIGHTS_PORT.whoDecides`.
 */

const BOT_TOKEN = "fixture-only-bp90-slack-bot-token";
const ORIGIN = "https://workspace.bp90.test";
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const STANCE_CAPABILITY_IDS = [
  "decisions.stance.propose",
  "decisions.stance.set",
  "decisions.stance.withdraw",
  "decisions.stance.list",
  "decisions.stance.measures",
] as const;

let pgServer: TestPostgres | undefined;
after(async () => {
  await pgServer?.stop();
});

async function until<T>(read: () => Promise<T | undefined | false>, what: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read().catch(() => undefined);
    if (value) return value;
    await delay(40);
  }
  assert.fail(`Timed out waiting for ${what}.`);
}

interface StanceView {
  id: string;
  decisionId: string;
  proposalId?: string;
  optionId: string;
  optionVersion: number;
  userId: string;
  userName?: string;
  stance: "agree" | "disagree" | "agree_with_conditions" | "question";
  conditionText?: string;
  questionText?: string;
  assertion: "stated";
  setByAgentId?: string;
  onBehalfOfUserId?: string;
  sourcePlatform?: string;
  validFrom: string;
  validTo?: string;
  recordedAt: string;
  supersededAt?: string;
  supersededById?: string;
}

interface StanceListResponse {
  decisionId?: string;
  decisionState?: string;
  proposals: Array<{
    id: string;
    decisionId: string;
    optionId: string;
    optionVersion: number;
    sourceKind: string;
    sourceId: string;
    proposedBy: string;
    remindedConsultedIds?: string[];
  }>;
  stances: StanceView[];
  history?: StanceView[];
  deciders: Array<{ userId: string; name: string }>;
  deciderNotice: string;
}

interface MeasuresResponse {
  suppressed: boolean;
  headcount: number;
  minimumGroupSize: number;
  message?: string;
  totalProposals?: number;
  proposalsWithStances?: number;
  proposalsWithStancesRate?: number;
  decidedProposalsCount?: number;
  medianHoursFromProposalToDecision?: number | null;
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP90 (${engine}): DEC-AT-111, DEC-AT-112, DEC-AT-113, DEC-AT-114, DEC-AT-115, DEC-AT-117, agent delegation & dual-read privacy over HTTP + MCP`, { timeout: 180_000 }, async (t: TestContext) => {
    let dbVars: Record<string, string> = {};
    if (engine === "postgres") {
      pgServer ??= await startTestPostgres();
      dbVars = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer.database() };
    }

    let currentNow = Date.now() - 2 * HOUR_MS;
    const observedEvents: EventEnvelope[] = [];
    let capabilityRegistry: CapabilityRegistry | undefined;
    let agentDelegationsSvc: AgentDelegations | undefined;
    let agentAccountsSvc: AgentAccounts | undefined;

    const observer: ServerModule = {
      manifest: {
        id: "bp90observer",
        platform: PLATFORM_API,
        version: "1.0.0",
        testing: true,
        requires: [EVENTS],
        optional: [
          { ...CAPABILITIES, lookup: "on-use" },
          { ...AGENT_DELEGATIONS, lookup: "on-use" },
          { ...AGENT_ACCOUNTS, lookup: "on-use" },
        ],
      },
      start(_ctx, services) {
        queueMicrotask(() => {
          capabilityRegistry = services.find(CAPABILITIES);
          agentDelegationsSvc = services.find(AGENT_DELEGATIONS);
          agentAccountsSvc = services.find(AGENT_ACCOUNTS);
        });
        const stop = services.get(EVENTS).listen((ev) => {
          observedEvents.push(ev);
        });
        return { close() { stop(); } };
      },
    };

    const slackInvitations = new Map<string, string>();
    const ws = await accountsServer(
      t,
      {
        ...dbVars,
        WORKSPACE_TESTING: "1",
        WORKSPACE_URL: ORIGIN,
        WORKSPACE_WORKER: "embedded",
        WORKSPACE_WORKER_INTERVAL: "50",
      },
      [...installed, observer],
      {
        clock: () => currentNow,
        async outsideTransport(request) {
          assert.equal(request.headers.authorization, `Bearer ${BOT_TOKEN}`);
          const method = new URL(request.url).pathname;
          if (method === "/api/auth.test") {
            return { status: 200, body: JSON.stringify({ ok: true, user_id: "U0BP90BOT", bot_id: "B0BP90" }) };
          }
          const parsed = JSON.parse(request.body) as { user?: string; text?: string };
          const linkMatch =
            method === "/api/chat.postEphemeral" && parsed.text
              ? /#\/platform-link\/([\w-]{43})$/.exec(parsed.text)
              : null;
          if (linkMatch && parsed.user) {
            slackInvitations.set(parsed.user, linkMatch[1]!);
            return { status: 200, body: JSON.stringify({ ok: true, message_ts: "100.1" }) };
          }
          return { status: 200, body: JSON.stringify({ ok: true, ts: "1800000001.0001" }) };
        },
      },
    );

    const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
      const res = await ws.capability(id, input, headers);
      assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
      return res.body as T;
    };
    const callMcp = async (name: string, args: object = {}, headers: Headers = {}) => {
      const res = await ws.mcp("tools/call", { name, arguments: args }, headers);
      const parsed = res.body as { result?: { content?: { text: string }[]; isError?: boolean }; error?: unknown };
      const text = parsed.result?.content?.[0]?.text ?? JSON.stringify(parsed);
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return {
        status: res.status,
        isError: Boolean(parsed.result?.isError || parsed.error),
        text,
        body,
      };
    };
    const listMcpTools = async (headers: Headers) => {
      const names: string[] = [];
      let cursor: string | undefined;
      do {
        const res = await ws.mcp("tools/list", cursor ? { cursor } : {}, headers);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        const result = (res.body as { result: { tools: { name: string }[]; nextCursor?: string } }).result;
        names.push(...result.tools.map((tool) => tool.name));
        cursor = result.nextCursor;
      } while (cursor);
      return names;
    };

    const longSession = 30 * DAY_MS;
    await ws.database.accounts.addAdministrator("ada@example.com", currentNow);
    const ada = await ws.person("ada", "owner", "default", longSession);
    await ws.database.accounts.claimAdministrator("ada@example.com", "ada");

    const salesDirector = await ws.person("sales-director", "member", "default", longSession);
    const financeLead = await ws.person("finance-lead", "member", "default", longSession);
    const informedMember = await ws.person("informed-member", "member", "default", longSession);
    const chatOnlyMember = await ws.person("chat-only", "member", "default", longSession);
    const decisionOnlyMember = await ws.person("decision-only", "member", "default", longSession);

    const sessionIdOf = async (hdrs: Headers) => {
      const sess = (await ws.call("GET", "/workspace-api/session", undefined, hdrs)).body as Session;
      return { id: sess.principal!.user.id, name: sess.principal!.user.name, modelsConfigured: sess.modelsConfigured };
    };
    const adaInfo = await sessionIdOf(ada);
    const salesInfo = await sessionIdOf(salesDirector);
    const financeInfo = await sessionIdOf(financeLead);
    const informedInfo = await sessionIdOf(informedMember);
    const chatOnlyInfo = await sessionIdOf(chatOnlyMember);
    const decisionOnlyInfo = await sessionIdOf(decisionOnlyMember);

    // =========================================================================
    // 1. DEC-AT-115: Model-free parity (P.3) — zero models configured,
    //    all 5 decisions.stance.* capabilities ready in HTTP catalog & MCP!
    // =========================================================================
    assert.equal(adaInfo.modelsConfigured, false, "Zero models configured");
    const connections = await okHttp<unknown[]>("models.connection.list", {}, ada);
    assert.equal(connections.length, 0, "Zero model connections configured");

    const catalogRes = await ws.call("GET", "/workspace-api/capabilities", undefined, ada);
    assert.equal(catalogRes.status, 200);
    const catalog = catalogRes.body as CatalogEntry[];
    for (const id of STANCE_CAPABILITY_IDS) {
      const entry = catalog.find((c) => c.id === id);
      assert.ok(entry, `${id} must be registered in HTTP capability catalog`);
      assert.equal(entry.availability.state, "ready", `${id} must be ready without any configured model`);
    }

    const adaMcp = (await ws.app("Ada MCP Agent", ada, "read write")).headers;
    const financeMcp = (await ws.app("Finance Delegated Agent", financeLead, "read write")).headers;
    const mcpTools = await listMcpTools(adaMcp);
    for (const id of STANCE_CAPABILITY_IDS) {
      assert.ok(mcpTools.includes(toolName(id)), `MCP tools/list must advertise ${toolName(id)} without a model`);
    }

    // =========================================================================
    // 2. DEC-AT-111: Chat proposal vs ordinary message, bitemporal history,
    //    decider notice, and dual-read privacy!
    // =========================================================================
    const decision = await okHttp<DecisionRecord>(
      "decisions.decision.create",
      {
        question: "Extend 12% annual discount to Acme Corp?",
        deciderIds: [salesInfo.id],
        consultedIds: [financeInfo.id],
        informedIds: [informedInfo.id, decisionOnlyInfo.id],
      },
      ada,
    );

    const optV1 = await okHttp<{ decision: DecisionRecord; option: DecisionOption }>(
      "decisions.option.add",
      {
        decisionId: decision.id,
        title: "12% discount with annual contract",
        summary: "Standard net-30 payment terms",
        cost: "$12k discount",
      },
      ada,
    );
    assert.equal(optV1.option.currentVersion, 1);

    // Update option -> version 2 (immutable v1 retained)
    const optV2 = await okHttp<{ decision: DecisionRecord; option: DecisionOption }>(
      "decisions.option.update",
      {
        decisionId: decision.id,
        optionId: optV1.option.id,
        summary: "12% discount with annual contract and Q1 lock-in",
        cost: "$12k discount",
      },
      ada,
    );
    assert.equal(optV2.option.currentVersion, 2);

    // Move decision into "ready" state
    const readyDec = await okHttp<DecisionRecord>(
      "decisions.decision.update",
      { id: decision.id, state: "ready" },
      ada,
    );
    assert.equal(readyDec.state, "ready");

    // Create a Chat space containing ada, salesDirector, financeLead, informedMember, chatOnlyMember
    // (NOT decisionOnlyMember — tests dual-read privacy!)
    const chatRoom = await okHttp<{ id: string }>(
      "chat.conversation.create",
      {
        kind: "space",
        name: "Acme Renewal Deal Desk",
        people: [salesInfo.id, financeInfo.id, informedInfo.id, chatOnlyInfo.id],
      },
      ada,
    );

    const ordinaryMsg = await okHttp<{ id: string }>(
      "chat.message.send",
      { conversation: chatRoom.id, text: "Coffee is fresh in the pantry." },
      ada,
    );
    const proposalMsg = await okHttp<{ id: string }>(
      "chat.message.send",
      { conversation: chatRoom.id, text: "Proposal: offer Acme 12% discount with annual contract (v2)." },
      ada,
    );

    const proposalSourceId = `${chatRoom.id}:${proposalMsg.id}`;
    const ordinarySourceId = `${chatRoom.id}:${ordinaryMsg.id}`;
    const proposalAnchor = {
      resource: { workspace: "default", type: "chat.message", id: proposalMsg.id },
      anchor: {
        kind: "message" as const,
        conversation: chatRoom.id,
        quote: { exact: "Proposal: offer Acme 12% discount with annual contract (v2)." },
      },
    };

    // Authorization check: non-author & non-owner (`financeLead`) CANNOT propose `ada`'s message (403)!
    const unauthorizedPropose = await ws.capability(
      "decisions.stance.propose",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        sourceKind: "chat_message",
        sourceId: proposalSourceId,
        anchor: proposalAnchor,
      },
      financeLead,
    );
    assert.equal(unauthorizedPropose.status, 403, "Only message author or decision owner may link a proposal");

    // Author / decision owner (`ada`) proposes `proposalMsg` for option v2!
    const proposed = await okHttp<{
      proposal: { id: string; optionVersion: number; remindedConsultedIds?: string[] };
      deciders: Array<{ userId: string; name: string }>;
      deciderNotice: string;
    }>(
      "decisions.stance.propose",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        sourceKind: "chat_message",
        sourceId: proposalSourceId,
        anchor: proposalAnchor,
      },
      ada,
    );
    assert.equal(proposed.proposal.optionVersion, 2);
    assert.deepEqual(proposed.proposal.remindedConsultedIds, [financeInfo.id]);
    assert.equal(proposed.deciderNotice, `Stances inform the decision; ${salesInfo.name} decides`);

    // Ordinary message NEVER appears as a stance proposal!
    const containerProposalsRes = await ws.call(
      "GET",
      `/workspace-api/decisions/stance-proposals?sourceKind=chat_message&sourcePrefix=${encodeURIComponent(`${chatRoom.id}:`)}`,
      undefined,
      financeLead,
    );
    assert.equal(containerProposalsRes.status, 200);
    const containerProposals = (containerProposalsRes.body as { proposals: Array<{ sourceId: string }> }).proposals;
    assert.equal(containerProposals.length, 1);
    assert.equal(containerProposals[0]!.sourceId, proposalSourceId);
    assert.ok(!containerProposals.some((p) => p.sourceId === ordinarySourceId), "Ordinary message must NEVER have stance controls");

    const ordinaryList = await okHttp<StanceListResponse>(
      "decisions.stance.list",
      { sourceKind: "chat_message", sourceId: ordinarySourceId },
      financeLead,
    );
    assert.deepEqual(ordinaryList.proposals, []);
    assert.deepEqual(ordinaryList.stances, []);

    // Missing required conditionText on agree_with_conditions -> 400 invalid_input
    const missingCondition = await ws.capability(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        proposalId: proposed.proposal.id,
        stance: "agree_with_conditions",
      },
      financeLead,
    );
    assert.equal(missingCondition.status, 400);

    // Finance lead sets `agree_with_conditions` ("only with prepayment") on v2
    currentNow += 5 * 60_000;
    const finCondRes = await okHttp<{
      stance: StanceView;
      supersededStanceIds: string[];
      deciderNotice: string;
    }>(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        proposalId: proposed.proposal.id,
        stance: "agree_with_conditions",
        conditionText: "only with prepayment",
      },
      financeLead,
    );
    assert.equal(finCondRes.stance.assertion, "stated");
    assert.equal(finCondRes.stance.stance, "agree_with_conditions");
    assert.equal(finCondRes.stance.conditionText, "only with prepayment");
    assert.equal(finCondRes.stance.optionVersion, 2);
    assert.deepEqual(finCondRes.supersededStanceIds, []);
    assert.equal(finCondRes.deciderNotice, `Stances inform the decision; ${salesInfo.name} decides`);

    // Finance lead changes stance to `agree` -> bitemporally closes prior stance & keeps BOTH in history!
    currentNow += 5 * 60_000;
    const finAgreeRes = await okHttp<{
      stance: StanceView;
      supersededStanceIds: string[];
      deciderNotice: string;
    }>(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        proposalId: proposed.proposal.id,
        stance: "agree",
      },
      financeLead,
    );
    assert.equal(finAgreeRes.stance.stance, "agree");
    assert.equal(finAgreeRes.stance.assertion, "stated");
    assert.deepEqual(finAgreeRes.supersededStanceIds, [finCondRes.stance.id]);

    const listWithHistory = await okHttp<StanceListResponse>(
      "decisions.stance.list",
      { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2, includeHistory: true },
      salesDirector,
    );
    assert.equal(listWithHistory.stances.length, 1);
    assert.equal(listWithHistory.stances[0]!.id, finAgreeRes.stance.id);
    assert.equal(listWithHistory.stances[0]!.stance, "agree");
    assert.equal(listWithHistory.deciderNotice, `Stances inform the decision; ${salesInfo.name} decides`);
    assert.ok(listWithHistory.history && listWithHistory.history.length === 2, "Bitemporal history must retain both stances");
    const supersededRow = listWithHistory.history!.find((s) => s.id === finCondRes.stance.id)!;
    assert.ok(supersededRow.validTo, "Prior stance must have validTo closed");
    assert.ok(supersededRow.supersededAt, "Prior stance must have supersededAt set");
    assert.equal(supersededRow.supersededById, finAgreeRes.stance.id);
    assert.equal(supersededRow.conditionText, "only with prepayment");

    // Dual-read privacy check (DEC-BP-114 / E.14):
    // (a) `chatOnlyMember` can read Chat room, CANNOT read decision -> 404 on decisionId, empty on sourceId!
    const chatOnlyByDec = await ws.capability("decisions.stance.list", { decisionId: decision.id }, chatOnlyMember);
    assert.equal(chatOnlyByDec.status, 404);
    const chatOnlyBySrc = await okHttp<StanceListResponse>(
      "decisions.stance.list",
      { sourceKind: "chat_message", sourceId: proposalSourceId },
      chatOnlyMember,
    );
    assert.deepEqual(chatOnlyBySrc.proposals, []);
    assert.deepEqual(chatOnlyBySrc.stances, []);

    // (b) `decisionOnlyMember` is `informed` on decision, CANNOT read Chat room -> cannot see Chat proposal or stances!
    const decOnlyList = await okHttp<StanceListResponse>(
      "decisions.stance.list",
      { decisionId: decision.id, includeHistory: true },
      decisionOnlyMember,
    );
    assert.deepEqual(decOnlyList.proposals, [], "User without read access to Chat room must not see Chat proposal");
    assert.deepEqual(decOnlyList.stances, [], "User without read access to Chat room must not see Chat-linked stances");
    const decOnlySetAttempt = await ws.capability(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        proposalId: proposed.proposal.id,
        stance: "agree",
      },
      decisionOnlyMember,
    );
    assert.equal(decOnlySetAttempt.status, 403, "User without read access to Chat source cannot bind stance to its proposal");

    // =========================================================================
    // 3. DEC-AT-112: Three "agree" stances NEVER decide the decision, and
    //    thumbs-up emoji reactions NEVER create stances!
    // =========================================================================
    await okHttp(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        proposalId: proposed.proposal.id,
        stance: "agree",
      },
      ada,
    );
    await okHttp(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        proposalId: proposed.proposal.id,
        stance: "agree",
      },
      informedMember,
    );

    const afterThreeAgrees = await okHttp<StanceListResponse>(
      "decisions.stance.list",
      { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2 },
      salesDirector,
    );
    assert.equal(afterThreeAgrees.stances.length, 3, "Three active agree stances recorded");
    assert.ok(afterThreeAgrees.stances.every((s) => s.stance === "agree" && s.assertion === "stated"));

    // Decision MUST STILL BE `"ready"` (NEVER `"decided"`)!
    const decisionStillReady = await okHttp<DecisionRecord>("decisions.decision.get", { id: decision.id }, salesDirector);
    assert.equal(decisionStillReady.state, "ready", "Stances are NEVER votes — decision must remain ready");
    assert.equal(decisionStillReady.choice, undefined, "No decision choice may be recorded without decider action");

    // Add thumbs-up emoji reaction in Chat -> ZERO stances created!
    await okHttp(
      "chat.reaction.add",
      { conversation: chatRoom.id, message: proposalMsg.id, emoji: "\u{1F44D}" },
      salesDirector,
    );
    const afterReaction = await okHttp<StanceListResponse>(
      "decisions.stance.list",
      { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2 },
      salesDirector,
    );
    assert.equal(afterReaction.stances.length, 3, "Emoji reactions stay reactions and NEVER create stances");
    assert.ok(!afterReaction.stances.some((s) => s.userId === salesInfo.id));

    // =========================================================================
    // 4. DEC-AT-113 (Part 1): Consulted-only single Part K attention item!
    // =========================================================================
    // Calling propose again is idempotent and MUST NOT send a second reminder!
    const reproposed = await okHttp<{ proposal: { id: string; remindedConsultedIds?: string[] } }>(
      "decisions.stance.propose",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        sourceKind: "chat_message",
        sourceId: proposalSourceId,
        anchor: proposalAnchor,
      },
      ada,
    );
    assert.equal(reproposed.proposal.id, proposed.proposal.id);
    assert.deepEqual(reproposed.proposal.remindedConsultedIds, [], "Second propose must NOT re-remind consulted user");

    const stanceRemindersFor = async (hdrs: Headers) => {
      const att = await okHttp<{ items: Array<{ kind: string; level: string }> }>(
        "notifications.attention.list",
        { status: "all", limit: 100 },
        hdrs,
      );
      return att.items.filter((it) => it.kind === "decisions.stance.requested");
    };

    const financeReminders = await stanceRemindersFor(financeLead);
    assert.equal(financeReminders.length, 1, "Consulted person must receive STRICTLY ONE Part K attention item");
    assert.equal(financeReminders[0]!.level, "P2");

    // Non-consulted people get ZERO reminders!
    assert.equal((await stanceRemindersFor(salesDirector)).length, 0, "Decider (not consulted) must get 0 reminders");
    assert.equal((await stanceRemindersFor(informedMember)).length, 0, "Informed person must get 0 reminders");
    assert.equal((await stanceRemindersFor(ada)).length, 0, "Owner/proposer must get 0 reminders");
    assert.equal((await stanceRemindersFor(chatOnlyMember)).length, 0, "Non-participant must get 0 reminders");

    // =========================================================================
    // 5. DEC-AT-114: Slack 4-stance buttons + signed block_actions -> stated
    //    stance with sourcePlatform: "slack" (reactions & strangers ignored)!
    // =========================================================================
    const createdSlack = await okHttp<{ installation: { id: string; requestUrl: string } }>(
      chatPlatformCapabilities.create.id,
      { platform: "slack", installation: mention.team_id, appName: "BP90 Decisions Bot" },
      ada,
    );
    const slackCfg = await okHttp<{ state: string; botUserId: string }>(
      chatPlatformCapabilities.update.id,
      { id: createdSlack.installation.id, credentials: { botToken: BOT_TOKEN, signingSecret: testSecret } },
      ada,
    );
    assert.equal(slackCfg.state, "active");
    assert.equal(slackCfg.botUserId, "U0BP90BOT");

    const slackTs = () => String(Math.floor(Date.now() / 1000));
    const slackPath = new URL(createdSlack.installation.requestUrl).pathname;

    // Link financeLead to Slack user "UFINANCE" via AGP-060 mention + link confirmation.
    const linkBody = JSON.stringify({
      ...mention,
      event_id: "EvBP90LinkFinance",
      event: { ...mention.event, user: "UFINANCE", text: "<@U0BP90BOT> link me" },
    });
    const linkRes = await ws.call("POST", slackPath, linkBody, {
      "content-type": "application/json",
      ...(signed(linkBody, slackTs()).headers as Headers),
    });
    assert.equal(linkRes.status, 200);
    const linkToken = await until(async () => slackInvitations.get("UFINANCE"), "Slack AGP-060 invitation for financeLead");
    const preview = await ws.call("POST", routes.platformLinkRequest, { token: linkToken }, financeLead);
    assert.equal(preview.status, 200);
    const confirmed = await ws.call(
      "POST",
      routes.platformLinkConfirm,
      { token: linkToken, selected: [{ index: 0, duration: "P7D" }] },
      { ...financeLead, "if-match": String(preview.headers.etag) },
    );
    assert.equal(confirmed.status, 204);

    // Build Slack 4-stance proposal message and verify 4 buttons + decider footer!
    const slackReq = slackStanceProposalRequest(
      { conversation: mention.event.channel },
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        proposalId: proposed.proposal.id,
        question: decision.question,
        optionTitle: optV2.option.title,
        deciderName: salesInfo.name,
      },
    );
    assert.equal(slackReq.kind, "request");
    const slackMsgBody = JSON.parse(slackReq.body) as {
      blocks: Array<{ type: string; elements?: Array<{ action_id?: string; value?: string; text?: { text: string } }> }>;
    };
    const slackButtons = slackMsgBody.blocks.find((b) => b.type === "actions")!.elements!;
    assert.equal(slackButtons.length, 4);
    const disagreeBtn = slackButtons.find((b) => b.action_id === "ow_stance_disagree")!;
    assert.ok(disagreeBtn);

    // Signed Slack `block_actions` click by linked financeLead -> records stated stance with sourcePlatform: "slack"!
    currentNow += 5 * 60_000;
    const slackActionPayload = JSON.stringify({
      type: "block_actions",
      trigger_id: "trig-bp90-slack-disagree",
      team: { id: mention.team_id },
      user: { id: "UFINANCE", team_id: mention.team_id },
      channel: { id: mention.event.channel },
      message: { ts: "1800000001.0001" },
      actions: [{ block_id: "ow_stance", action_id: disagreeBtn.action_id, value: disagreeBtn.value, action_ts: "1800000002.0001" }],
    });
    const slackActionForm = new URLSearchParams({ payload: slackActionPayload }).toString();
    const slackActionRes = await ws.call("POST", slackPath, slackActionForm, {
      "content-type": "application/x-www-form-urlencoded",
      ...(signed(slackActionForm, slackTs()).headers as Headers),
    });
    assert.equal(slackActionRes.status, 200);

    const afterSlack = await until(async () => {
      const list = await okHttp<StanceListResponse>(
        "decisions.stance.list",
        { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2, includeHistory: true },
        salesDirector,
      );
      const finStance = list.stances.find((s) => s.userId === financeInfo.id);
      return finStance?.stance === "disagree" ? { list, finStance } : false;
    }, "Slack stance click to record stated stance");
    assert.equal(afterSlack.finStance.assertion, "stated");
    assert.equal(afterSlack.finStance.sourcePlatform, "slack");

    // Slack emoji reaction (+1) from linked UFINANCE -> ZERO stance mutation!
    const slackEmojiBody = JSON.stringify({
      type: "event_callback",
      team_id: mention.team_id,
      event_id: "EvBP90Emoji",
      is_ext_shared_channel: false,
      event: {
        type: "reaction_added",
        user: "UFINANCE",
        reaction: "+1",
        item: { type: "message", channel: mention.event.channel, ts: "1800000001.0001" },
        event_ts: "1800000003.0001",
      },
    });
    const emojiRes = await ws.call("POST", slackPath, slackEmojiBody, {
      "content-type": "application/json",
      ...(signed(slackEmojiBody, slackTs()).headers as Headers),
    });
    assert.equal(emojiRes.status, 200);

    // Unlinked stranger clicking Slack agree button -> ignored!
    const agreeBtn = slackButtons.find((b) => b.action_id === "ow_stance_agree")!;
    const strangerPayload = JSON.stringify({
      type: "block_actions",
      trigger_id: "trig-bp90-stranger",
      team: { id: mention.team_id },
      user: { id: "USTRANGER", team_id: mention.team_id },
      channel: { id: mention.event.channel },
      message: { ts: "1800000001.0001" },
      actions: [{ block_id: "ow_stance", action_id: agreeBtn.action_id, value: agreeBtn.value, action_ts: "1800000004.0001" }],
    });
    const strangerForm = new URLSearchParams({ payload: strangerPayload }).toString();
    assert.equal(
      (
        await ws.call("POST", slackPath, strangerForm, {
          "content-type": "application/x-www-form-urlencoded",
          ...(signed(strangerForm, slackTs()).headers as Headers),
        })
      ).status,
      200,
    );

    const afterSlackNoise = await okHttp<StanceListResponse>(
      "decisions.stance.list",
      { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2 },
      salesDirector,
    );
    assert.equal(afterSlackNoise.stances.find((s) => s.userId === financeInfo.id)?.stance, "disagree");
    assert.equal(afterSlackNoise.stances.length, 3);

    // =========================================================================
    // 6. Agent Delegation + Anti-Spoofing + DEC-AT-117 Full MCP & REST Parity!
    // =========================================================================
    // Delegated OAuth MCP agent sets stance -> marked `setByAgentId` + `onBehalfOfUserId`!
    currentNow += 5 * 60_000;
    const mcpSet = await callMcp(
      toolName("decisions.stance.set"),
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        proposalId: proposed.proposal.id,
        stance: "question",
        questionText: "Does annual billing cover support renewals?",
      },
      financeMcp,
    );
    assert.equal(mcpSet.isError, false, `MCP set failed: ${mcpSet.text}`);
    const mcpSetBody = mcpSet.body as { stance: StanceView };
    assert.equal(mcpSetBody.stance.stance, "question");
    assert.equal(mcpSetBody.stance.questionText, "Does annual billing cover support renewals?");
    assert.equal(mcpSetBody.stance.assertion, "stated");
    assert.ok(mcpSetBody.stance.setByAgentId, "Delegated agent stance must record setByAgentId");
    assert.equal(mcpSetBody.stance.onBehalfOfUserId, financeInfo.id, "Delegated agent stance must record onBehalfOfUserId");

    // Agent attempting to spoof another person's `onBehalfOfUserId` -> refused!
    const spoofAttempt = await callMcp(
      toolName("decisions.stance.set"),
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        stance: "agree",
        onBehalfOfUserId: adaInfo.id,
      },
      financeMcp,
    );
    assert.equal(spoofAttempt.isError, true, "Delegated agent must NOT spoof another user's onBehalfOfUserId");

    // Undelegated bare agent actor executing capability directly -> refused (403)!
    assert.ok(capabilityRegistry, "Capability registry must be available");
    await assert.rejects(
      () =>
        capabilityRegistry!.execute(
          "decisions.stance.set",
          { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2, stance: "agree" },
          {
            workspace: "default",
            role: "member",
            actor: { kind: "agent", id: "rogue-agent-99", name: "Rogue Agent" },
            scopes: ["read", "write"],
            channel: "mcp",
            requestId: randomUUID(),
          },
        ),
      (err: unknown) => (err as { code?: string })?.code === "forbidden",
      "Undelegated bare agent must be refused with forbidden",
    );

    // MCP `decisions.stance.list`
    const mcpList = await callMcp(
      toolName("decisions.stance.list"),
      { decisionId: decision.id, includeHistory: true },
      adaMcp,
    );
    assert.equal(mcpList.isError, false, mcpList.text);
    const mcpListBody = mcpList.body as StanceListResponse;
    assert.ok(mcpListBody.stances.some((s) => s.userId === financeInfo.id && s.setByAgentId));
    assert.ok(mcpListBody.history && mcpListBody.history.length >= 4);

    // MCP `decisions.stance.withdraw` -> closes active stance bitemporally, history preserved!
    currentNow += 5 * 60_000;
    const mcpWithdraw = await callMcp(
      toolName("decisions.stance.withdraw"),
      { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2 },
      financeMcp,
    );
    assert.equal(mcpWithdraw.isError, false, mcpWithdraw.text);
    assert.equal((mcpWithdraw.body as { withdrawn: boolean }).withdrawn, true);

    const afterWithdraw = await okHttp<StanceListResponse>(
      "decisions.stance.list",
      { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2, includeHistory: true },
      salesDirector,
    );
    assert.ok(!afterWithdraw.stances.some((s) => s.userId === financeInfo.id), "Withdrawn stance no longer active");
    assert.ok(
      afterWithdraw.history!.filter((s) => s.userId === financeInfo.id).length >= 4,
      "All historical stances preserved after withdrawal",
    );

    // Direct REST routes (`GET`, `POST`, `DELETE /workspace-api/decisions/:id/stances`)
    const restPost = await ws.call(
      "POST",
      `/workspace-api/decisions/${encodeURIComponent(decision.id)}/stances`,
      { optionId: optV2.option.id, optionVersion: 2, stance: "agree" },
      salesDirector,
    );
    assert.equal(restPost.status, 200);
    const restGet = await ws.call(
      "GET",
      `/workspace-api/decisions/${encodeURIComponent(decision.id)}/stances?optionId=${encodeURIComponent(optV2.option.id)}&optionVersion=2&includeHistory=true`,
      undefined,
      salesDirector,
    );
    assert.equal(restGet.status, 200);
    assert.ok((restGet.body as StanceListResponse).stances.some((s) => s.userId === salesInfo.id));
    const restDel = await ws.call(
      "DELETE",
      `/workspace-api/decisions/${encodeURIComponent(decision.id)}/stances?optionId=${encodeURIComponent(optV2.option.id)}&optionVersion=2`,
      undefined,
      salesDirector,
    );
    assert.equal(restDel.status, 200);
    assert.equal((restDel.body as { withdrawn: boolean }).withdrawn, true);

    // MCP `decisions.stance.propose` for an Office comment anchor (drive.file) + Minutes item anchor
    const officeFile = await okHttp<{ id: string }>(
      "office.document.create",
      { name: "Acme Discount Model", kind: "doc" },
      ada,
    );
    const officePropMcp = await callMcp(
      toolName("decisions.stance.propose"),
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        sourceKind: "office_comment",
        sourceId: `${officeFile.id}:thread-1`,
        anchor: {
          resource: { workspace: "default", type: "drive.file", id: officeFile.id },
          anchor: {
            kind: "comment",
            subUnitId: "sheet-1",
            threadId: "thread-1",
            commentId: "comment-1",
            quote: { exact: "Check margin impact on v2" },
          },
        },
      },
      adaMcp,
    );
    assert.equal(officePropMcp.isError, false, officePropMcp.text);

    // Fail-closed check: proposing an unreadable/nonexistent minutes summary is refused (403)
    const fakeMinutesAttempt = await ws.capability(
      "decisions.stance.propose",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        sourceKind: "minutes_item",
        sourceId: "min-sum-nonexistent:item-0",
        anchor: {
          resource: { workspace: "default", type: "minutes.summary", id: "min-sum-nonexistent" },
          anchor: {
            kind: "minutes",
            item: 0,
            revision: 1,
            segmentId: "seg-0",
            startMs: 1000,
            endMs: 5000,
            href: "#/meet/minutes/min-sum-nonexistent",
            quote: { exact: "Confirm 12% Acme discount tier" },
          },
        },
      },
      ada,
    );
    assert.equal(fakeMinutesAttempt.status, 403, "Nonexistent/unreadable minutes summary must be refused fail-closed");

    // External chat_platform proposal (e.g. Slack posted proposal)
    const platformPropHttp = await okHttp<{ proposal: { id: string; sourceKind: string } }>(
      "decisions.stance.propose",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        sourceKind: "chat_platform",
        sourceId: `slack:${mention.event.channel}:1800000001.0001`,
        sourcePlatform: "slack",
        anchor: {
          resource: { workspace: "default", type: "decisions.decision", id: decision.id },
          anchor: { kind: "decision", decisionId: decision.id, optionId: optV2.option.id, version: 2 },
        },
      },
      ada,
    );
    assert.equal(platformPropHttp.proposal.sourceKind, "chat_platform");

    // Verify all 3 stance events were emitted!
    const eventTypes = new Set(observedEvents.map((e) => e.type));
    assert.ok(eventTypes.has("decisions.stance.proposed"), "decisions.stance.proposed event must be emitted");
    assert.ok(eventTypes.has("decisions.stance.set"), "decisions.stance.set event must be emitted");
    assert.ok(eventTypes.has("decisions.stance.withdrawn"), "decisions.stance.withdrawn event must be emitted");

    // =========================================================================
    // 7. DEC-AT-113 (Part 2): S.1 Minimum Group Size & Zero Per-Person Stats!
    // =========================================================================
    // Currently cohort size is 4 (< default minimumGroupSize 10) -> MUST be suppressed over BOTH HTTP and MCP!
    const measuresSuppressedHttp = await okHttp<MeasuresResponse>("decisions.stance.measures", {}, ada);
    assert.equal(measuresSuppressedHttp.suppressed, true);
    assert.equal(measuresSuppressedHttp.proposalsWithStancesRate, undefined);
    assert.equal(measuresSuppressedHttp.medianHoursFromProposalToDecision, undefined);

    const measuresSuppressedMcp = await callMcp(toolName("decisions.stance.measures"), {}, adaMcp);
    assert.equal(measuresSuppressedMcp.isError, false);
    assert.equal((measuresSuppressedMcp.body as MeasuresResponse).suppressed, true);

    // Lower organization.privacy.minimumGroupSize to S.1 hard floor (5) and add 5th distinct participant
    await okHttp("admin.setting.change", { key: "organization.privacy.minimumGroupSize", value: 5, expectedVersion: 0 }, ada);
    const fifthMember = await ws.person("fifth-member", "member", "default", longSession);
    const fifthInfo = await sessionIdOf(fifthMember);

    // Decide the decision 2 hours after proposal to exercise medianHoursFromProposalToDecision
    currentNow += 2 * HOUR_MS;
    await okHttp(
      "decisions.decision.update",
      { id: decision.id, informedIds: [informedInfo.id, decisionOnlyInfo.id, fifthInfo.id] },
      ada,
    );
    await okHttp(
      "decisions.stance.set",
      { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2, stance: "agree" },
      fifthMember,
    );
    await okHttp(
      "decisions.decide",
      { decisionId: decision.id, optionId: optV2.option.id, rationale: "Approved by Sales Director after Finance review." },
      salesDirector,
    );

    const measuresVisibleHttp = await okHttp<MeasuresResponse>("decisions.stance.measures", {}, ada);
    assert.equal(measuresVisibleHttp.suppressed, false, "Measures visible once cohort >= minimumGroupSize (5)");
    assert.ok((measuresVisibleHttp.totalProposals ?? 0) >= 3);
    assert.ok((measuresVisibleHttp.proposalsWithStancesRate ?? 0) > 0 && (measuresVisibleHttp.proposalsWithStancesRate ?? 0) <= 1);
    assert.ok(typeof measuresVisibleHttp.medianHoursFromProposalToDecision === "number" && measuresVisibleHttp.medianHoursFromProposalToDecision > 0);

    // STRICTLY NEVER per person: zero user IDs anywhere in measures output!
    const measuresJson = JSON.stringify(measuresVisibleHttp);
    for (const uid of [adaInfo.id, salesInfo.id, financeInfo.id, informedInfo.id, fifthInfo.id]) {
      assert.ok(!measuresJson.includes(uid), `Measures response must NEVER leak userId ${uid}`);
    }

    const measuresVisibleMcp = await callMcp(toolName("decisions.stance.measures"), {}, adaMcp);
    assert.equal(measuresVisibleMcp.isError, false);
    assert.equal((measuresVisibleMcp.body as MeasuresResponse).suppressed, false);

    // Confirm ZERO model calls occurred throughout the entire suite (DEC-AT-115 / P.3)!
    const usage = await okHttp<{ entries?: unknown[]; items?: unknown[] } | unknown[]>("models.usage.list", {}, ada);
    const usageCount = Array.isArray(usage) ? usage.length : (usage.entries?.length ?? usage.items?.length ?? 0);
    assert.equal(usageCount, 0, "Zero model calls may occur for stance workflows");

    // =========================================================================
    // 8. Adversarial Security & Hardening Regressions (Findings #1–#10)
    // =========================================================================

    // Finding #2: sourceId MUST match anchor exactly (400 invalid_input on mismatch)
    const mismatchedSource = await ws.capability(
      "decisions.stance.propose",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        sourceKind: "chat_message",
        sourceId: `${chatRoom.id}:wrong-message-id`,
        anchor: proposalAnchor,
      },
      ada,
    );
    assert.equal(mismatchedSource.status, 400, "Mismatched sourceId vs anchor must be rejected with 400");

    // Finding #3 & #8: Guest rejection, strict REST body schema, single-container sourcePrefix & container read gate
    const guestHeaders = await ws.person("guest-user", "guest", "default", longSession);
    const guestStanceGet = await ws.call(
      "GET",
      `/workspace-api/decisions/${encodeURIComponent(decision.id)}/stances`,
      undefined,
      guestHeaders,
    );
    assert.equal(guestStanceGet.status, 501, "Guest must be refused via CapabilityRegistry memberAvailability on REST stance GET");
    assert.equal((guestStanceGet.body as { code?: string }).code, "unsupported");
    const guestPropGet = await ws.call(
      "GET",
      `/workspace-api/decisions/stance-proposals?sourceKind=chat_message&sourcePrefix=${encodeURIComponent(`${chatRoom.id}:`)}`,
      undefined,
      guestHeaders,
    );
    assert.equal(guestPropGet.status, 403, "Guest must be refused on REST stance-proposals GET");

    const invalidRestBody = await ws.call(
      "POST",
      `/workspace-api/decisions/${encodeURIComponent(decision.id)}/stances`,
      { optionId: optV2.option.id, optionVersion: 2, stance: "agree", injectedExtra: true },
      salesDirector,
    );
    assert.equal(invalidRestBody.status, 400, "REST POST must enforce additionalProperties: false");

    const badPrefix = await ws.call(
      "GET",
      `/workspace-api/decisions/stance-proposals?sourceKind=chat_message&sourcePrefix=no-trailing-colon`,
      undefined,
      ada,
    );
    assert.equal(badPrefix.status, 400, "sourcePrefix without trailing ':' must be refused");

    const unreadableContainerPrefix = await ws.call(
      "GET",
      `/workspace-api/decisions/stance-proposals?sourceKind=chat_message&sourcePrefix=${encodeURIComponent(`${chatRoom.id}:`)}`,
      undefined,
      decisionOnlyMember,
    );
    assert.equal(unreadableContainerPrefix.status, 200);
    assert.deepEqual((unreadableContainerPrefix.body as { proposals: unknown[] }).proposals, []);

    // Finding #4: proposalId option/version mismatch refused (400), private-file standalone anchor masked fail-closed!
    const versionMismatch = await ws.capability(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 1,
        proposalId: proposed.proposal.id,
        stance: "agree",
      },
      financeLead,
    );
    assert.equal(versionMismatch.status, 400, "Setting stance on v1 with a v2 proposalId must be refused");

    const privateFileAnchor = {
      resource: { workspace: "default", type: "drive.file", id: officeFile.id },
      anchor: { kind: "file" as const },
    };
    const finPrivateAnchorAttempt = await ws.capability(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        stance: "agree",
        anchor: privateFileAnchor,
      },
      financeLead,
    );
    assert.equal(finPrivateAnchorAttempt.status, 403, "Cannot attach stance to an unreadable private file anchor");

    // Ada attaches a standalone stance anchored to her private file; financeLead MUST NOT see it!
    await okHttp(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        stance: "disagree",
        anchor: privateFileAnchor,
      },
      ada,
    );
    const finAfterPrivate = await okHttp<StanceListResponse>(
      "decisions.stance.list",
      { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2 },
      financeLead,
    );
    assert.ok(
      !finAfterPrivate.stances.some((s) => s.userId === adaInfo.id),
      "Standalone stance anchored to Ada's private doc MUST be hidden from financeLead (fail-closed)",
    );

    // Finding #5: Non-owner CANNOT propose an office_comment they did not author (fail-closed!)
    const nonOwnerOfficeAttempt = await ws.capability(
      "decisions.stance.propose",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        sourceKind: "office_comment",
        sourceId: `${officeFile.id}:sheet-1:thread-99`,
        anchor: {
          resource: { workspace: "default", type: "drive.file", id: officeFile.id },
          anchor: {
            kind: "comment",
            subUnitId: "sheet-1",
            threadId: "thread-99",
            commentId: "comment-99",
          },
        },
      },
      financeLead,
    );
    assert.equal(nonOwnerOfficeAttempt.status, 403, "Non-owner cannot propose an unverified/unauthored office comment");

    // Finding #10: Untrusted HTTP/MCP caller CANNOT spoof external sourcePlatform: "slack" (403),
    // while signed Slack one-click `agree_with_conditions` without modal state SUCCEEDS cleanly!
    const spoofPlatformHttp = await ws.capability(
      "decisions.stance.set",
      {
        decisionId: decision.id,
        optionId: optV2.option.id,
        optionVersion: 2,
        stance: "agree",
        sourcePlatform: "slack",
      },
      financeLead,
    );
    assert.equal(spoofPlatformHttp.status, 403, "Untrusted HTTP caller must NOT spoof sourcePlatform: slack");

    const condBtn = slackButtons.find((b) => b.action_id === "ow_stance_agree_with_conditions")!;
    assert.ok(condBtn);
    const slackCondPayload = JSON.stringify({
      type: "block_actions",
      trigger_id: "trig-bp90-slack-cond-nomodal",
      team: { id: mention.team_id },
      user: { id: "UFINANCE", team_id: mention.team_id },
      channel: { id: mention.event.channel },
      message: { ts: "1800000001.0001" },
      actions: [{ block_id: "ow_stance", action_id: condBtn.action_id, value: condBtn.value, action_ts: "1800000009.0001" }],
    });
    const slackCondForm = new URLSearchParams({ payload: slackCondPayload }).toString();
    assert.equal(
      (
        await ws.call("POST", slackPath, slackCondForm, {
          "content-type": "application/x-www-form-urlencoded",
          ...(signed(slackCondForm, slackTs()).headers as Headers),
        })
      ).status,
      200,
    );
    const afterSlackCond = await until(async () => {
      const list = await okHttp<StanceListResponse>(
        "decisions.stance.list",
        { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2 },
        salesDirector,
      );
      const st = list.stances.find((s) => s.userId === financeInfo.id);
      return st?.stance === "agree_with_conditions" ? st : false;
    }, "Slack one-click agree_with_conditions without modal to record cleanly");
    assert.equal(afterSlackCond.sourcePlatform, "slack");
    assert.ok(afterSlackCond.conditionText && afterSlackCond.conditionText.length > 0);

    // Finding #9: Concurrent proposeStance calls resolve cleanly to the SAME proposal id!
    const [pRace1, pRace2] = await Promise.all([
      okHttp<{ proposal: { id: string } }>(
        "decisions.stance.propose",
        {
          decisionId: decision.id,
          optionId: optV2.option.id,
          optionVersion: 2,
          sourceKind: "chat_platform",
          sourceId: `slack:${mention.event.channel}:race-1`,
          anchor: {
            resource: { workspace: "default", type: "decisions.decision", id: decision.id },
            anchor: { kind: "decision", decisionId: decision.id, optionId: optV2.option.id, version: 2 },
          },
        },
        ada,
      ),
      okHttp<{ proposal: { id: string } }>(
        "decisions.stance.propose",
        {
          decisionId: decision.id,
          optionId: optV2.option.id,
          optionVersion: 2,
          sourceKind: "chat_platform",
          sourceId: `slack:${mention.event.channel}:race-1`,
          anchor: {
            resource: { workspace: "default", type: "decisions.decision", id: decision.id },
            anchor: { kind: "decision", decisionId: decision.id, optionId: optV2.option.id, version: 2 },
          },
        },
        ada,
      ),
    ]);
    assert.equal(pRace1.proposal.id, pRace2.proposal.id, "Concurrent proposeStance must be idempotent");

    // Finding #7: S.1 measures strictly filters stances by departmentId (zero cross-department cohort leak)
    const emptyDeptMeasures = await okHttp<MeasuresResponse>(
      "decisions.stance.measures",
      { departmentId: "dept-empty-nonexistent" },
      ada,
    );
    assert.equal(emptyDeptMeasures.suppressed, true);
    assert.equal(emptyDeptMeasures.headcount, 0, "Filtered department must not leak cohort headcount from other departments");

    // Finding #1: AX1 positive `free` allowlist + run-bound `appointmentMark` + withdraw check + bare agent explicit onBehalfOfUserId!
    assert.ok(agentDelegationsSvc && agentAccountsSvc && capabilityRegistry);
    const finCtx: ExecutionContext = {
      workspace: "default",
      role: "member",
      actor: { kind: "person", id: financeInfo.id, name: financeInfo.name },
      scopes: ["read", "write"],
      channel: "page",
      requestId: randomUUID(),
    };
    const finAgent = await agentAccountsSvc!.open("default", { id: financeInfo.id, name: financeInfo.name }, "Finance Personal Agent");
    // Appointment permitting ONLY `decisions.stance.set` (NOT `decisions.stance.withdraw`)
    const setOnlyDelegation = await agentDelegationsSvc!.appoint(finCtx, {
      place: { type: "chat.conversation", id: chatRoom.id },
      role: "spaceAgent",
      appointedBy: financeInfo.id,
      source: "consent",
      agent: { kind: "personal", id: finAgent.id, name: finAgent.name, person: finAgent.person },
      free: ["decisions.stance.set"],
      ask: [],
      never: [],
    });

    const unmarkedPersonalAgentCtx: ExecutionContext = {
      workspace: "default",
      role: "member",
      actor: { kind: "person", id: financeInfo.id, name: financeInfo.name, agent: { id: finAgent.id, name: finAgent.name } },
      scopes: ["read", "write"],
      channel: "mcp",
      requestId: randomUUID(),
    };
    // Without run-bound appointmentMark -> REFUSED (403), even though an active appointment exists!
    await assert.rejects(
      () =>
        capabilityRegistry!.execute(
          "decisions.stance.set",
          { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2, stance: "agree" },
          unmarkedPersonalAgentCtx,
        ),
      (err: unknown) => (err as { code?: string })?.code === "forbidden",
      "Personal agent without run-bound appointmentMark must be refused",
    );

    const markedPersonalAgentCtx = withAppointment(unmarkedPersonalAgentCtx, setOnlyDelegation);
    // With run-bound appointmentMark where `free` includes `decisions.stance.set` -> SUCCEEDS!
    const ax1SetRes = (await capabilityRegistry!.execute(
      "decisions.stance.set",
      { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2, stance: "agree" },
      markedPersonalAgentCtx,
    )) as { stance: StanceView };
    assert.equal(ax1SetRes.stance.setByAgentId, finAgent.id);
    assert.equal(ax1SetRes.stance.onBehalfOfUserId, financeInfo.id);

    // Same run-bound appointment does NOT include `decisions.stance.withdraw` in `free` -> REFUSED (403)!
    await assert.rejects(
      () =>
        capabilityRegistry!.execute(
          "decisions.stance.withdraw",
          { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2 },
          markedPersonalAgentCtx,
        ),
      (err: unknown) => (err as { code?: string })?.code === "forbidden",
      "Personal agent cannot withdraw stance when decisions.stance.withdraw is absent from delegation.free",
    );

    // Bare `actor.kind === "agent"` WITHOUT explicit `onBehalfOfUserId` -> REFUSED (403) even with appointmentMark!
    const bareMarkedCtx = withAppointment(
      {
        workspace: "default",
        role: "member",
        actor: { kind: "agent", id: finAgent.id, name: finAgent.name },
        scopes: ["read", "write"],
        channel: "mcp",
        requestId: randomUUID(),
      },
      setOnlyDelegation,
    );
    await assert.rejects(
      () =>
        capabilityRegistry!.execute(
          "decisions.stance.set",
          { decisionId: decision.id, optionId: optV2.option.id, optionVersion: 2, stance: "disagree" },
          bareMarkedCtx,
        ),
      (err: unknown) => (err as { code?: string })?.code === "forbidden",
      "Bare agent actor without explicit onBehalfOfUserId must be refused",
    );
  });
}

test("BP90 optional on-use integration: mirrors stances to DECISION_EVIDENCE_PORT (BP89) and resolves deciders/consulted via DECISION_RIGHTS_PORT (BP74)", { timeout: 60_000 }, async (t) => {
  const mirroredSets: Array<{ ctx: ExecutionContext; input: SetDecisionStanceInput }> = [];
  const mirroredWithdraws: Array<{ decisionId: string; optionId: string; optionVersion?: number }> = [];
  const observedRightsQueries: DecisionRightsQuery[] = [];
  let dynamicConsultedId = "";
  let dynamicDeciderId = "";
  let dynamicDriverId = "";

  const fakeEvidencePort: DecisionEvidencePort = {
    async addEvidence() {
      throw new Error("not used");
    },
    async confirmEvidence() {
      throw new Error("not used");
    },
    async withdrawEvidence() {
      throw new Error("not used");
    },
    async listEvidence() {
      return [];
    },
    async setStance(ctx, input) {
      mirroredSets.push({ ctx, input });
      const iso = new Date().toISOString();
      const item: EvidenceItem = {
        id: `ev-${mirroredSets.length}`,
        workspaceId: "default",
        decisionId: input.decisionId,
        kind: "position",
        stance: input.stance,
        optionId: input.optionId,
        optionVersion: input.optionVersion,
        anchor: input.anchor,
        authorId: ctx.actor.id,
        authorKind: ctx.delegation || ctx.actor.kind === "agent" || ctx.actor.agent ? "agent" : "person",
        validFrom: iso,
        recordedAt: iso,
        assertion: "stated",
        provenance: {
          wasAttributedTo: ctx.actor.id,
          wasGeneratedBy: { kind: "person_act", actorId: ctx.actor.id },
          wasDerivedFrom: [],
          generatedAtTime: iso,
          assertion: "stated",
        },
      };
      return item;
    },
    async withdrawStance(_ctx, input) {
      mirroredWithdraws.push(input);
    },
    async recordOutcomeEvidence() {
      throw new Error("not used");
    },
  };

  const fakeRightsPort: DecisionRightsPort = {
    async whoDecides(_ctx, query) {
      observedRightsQueries.push(query);
      return {
        decisionTypeId: query.decisionTypeId,
        matchedRuleIds: ["rule-discount"],
        deciders: [{ userId: dynamicDeciderId, name: "VP Commercial", sourceRuleId: "rule-discount" }],
        consulted: [{ userId: dynamicConsultedId, name: "Dynamic Finance Reviewer", sourceRuleId: "rule-discount" }],
        informed: [],
        drivers: dynamicDriverId ? [{ userId: dynamicDriverId, name: "Deal Driver", sourceRuleId: "rule-discount" }] : [],
        agentDecision: "with_review",
        callerMayDecide: false,
        explanation: "VP Commercial decides discounts > 10%; Finance is consulted.",
      };
    },
    async canUserDecide() {
      return false;
    },
    async agentDecisionMode() {
      return { mode: "with_review" };
    },
  };

  const portsProvider: ServerModule = {
    manifest: {
      id: "bp90portsprobe",
      version: "1.0.0",
      platform: PLATFORM_API,
      testing: true,
      requires: [],
      provides: [DECISION_EVIDENCE_PORT, DECISION_RIGHTS_PORT],
    },
    start(_ctx, services) {
      services.provide(DECISION_EVIDENCE_PORT, fakeEvidencePort);
      services.provide(DECISION_RIGHTS_PORT, fakeRightsPort);
      return {};
    },
  };

  const ws = await accountsServer(t, { WORKSPACE_TESTING: "1" }, [...installed, portsProvider]);
  const ada = await ws.person("ada", "owner");
  const vp = await ws.person("vp-commercial", "member");
  const dynFin = await ws.person("dyn-finance", "member");
  const dynDriver = await ws.person("dyn-driver", "member");

  const vpSession = (await ws.call("GET", "/workspace-api/session", undefined, vp)).body as Session;
  const finSession = (await ws.call("GET", "/workspace-api/session", undefined, dynFin)).body as Session;
  const driverSession = (await ws.call("GET", "/workspace-api/session", undefined, dynDriver)).body as Session;
  dynamicDeciderId = vpSession.principal!.user.id;
  dynamicConsultedId = finSession.principal!.user.id;
  dynamicDriverId = driverSession.principal!.user.id;

  const decRes = await ws.capability(
    "decisions.decision.create",
    {
      question: "Discount exception > 10%?",
      typeId: "discount-exception",
      fields: { amount: 25000, currency: "USD" },
    },
    ada,
  );
  assert.equal(decRes.status, 200);
  const decision = decRes.body as DecisionRecord;

  const optRes = await ws.capability(
    "decisions.option.add",
    { decisionId: decision.id, title: "15% multi-year tier", summary: "3-year commitment" },
    ada,
  );
  assert.equal(optRes.status, 200);
  const option = (optRes.body as { option: DecisionOption }).option;

  // Propose -> DECISION_RIGHTS_PORT receives forwarded amount & currency, supplies VP Commercial, notifies Dynamic Finance Reviewer!
  const docRes = await ws.capability("office.document.create", { name: "Discount Memo", kind: "doc" }, ada);
  assert.equal(docRes.status, 200);
  const doc = docRes.body as { id: string };

  const propRes = await ws.capability(
    "decisions.stance.propose",
    {
      decisionId: decision.id,
      optionId: option.id,
      optionVersion: 1,
      sourceKind: "office_comment",
      sourceId: `${doc.id}:sheet-1:thread-1`,
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: doc.id },
        anchor: {
          kind: "comment",
          subUnitId: "sheet-1",
          threadId: "thread-1",
          commentId: "comment-1",
          quote: { exact: "15% multi-year tier" },
        },
      },
    },
    ada,
  );
  assert.equal(propRes.status, 200, JSON.stringify(propRes.body));
  const propBody = propRes.body as { proposal: { id: string; remindedConsultedIds?: string[] }; deciderNotice: string };
  assert.equal(propBody.deciderNotice, "Stances inform the decision; VP Commercial decides");
  assert.deepEqual(propBody.proposal.remindedConsultedIds, [dynamicConsultedId]);
  assert.ok(
    observedRightsQueries.some((q) => q.amount === 25000 && q.currency === "USD"),
    "whoDecides must receive forwarded amount & currency from decision.fields",
  );

  // Dynamically resolved driver can read & set stance (Finding #11: resolved.drivers included)
  const driverSet = await ws.capability(
    "decisions.stance.set",
    { decisionId: decision.id, optionId: option.id, optionVersion: 1, stance: "agree" },
    dynDriver,
  );
  assert.equal(driverSet.status, 200, "Resolved driver from DECISION_RIGHTS_PORT must be allowed to set a stance");

  // Delegated agent for dynFin sets stance -> mirrors to DECISION_EVIDENCE_PORT preserving delegation provenance
  // and NEVER passing `sp-<uuid>` as `proposalEvidenceId`!
  const dynFinAgent = (await ws.app("DynFin Agent", dynFin, "read write")).headers;
  const setRes = await ws.capability(
    "decisions.stance.set",
    {
      decisionId: decision.id,
      optionId: option.id,
      optionVersion: 1,
      stance: "agree_with_conditions",
      conditionText: "requires annual upfront invoice",
    },
    dynFinAgent,
  );
  assert.equal(setRes.status, 200, JSON.stringify(setRes.body));
  const mirroredFin = mirroredSets.at(-1)!;
  assert.equal(mirroredFin.input.decisionId, decision.id);
  assert.equal(mirroredFin.input.stance, "agree_with_conditions");
  assert.deepEqual(mirroredFin.input.conditions, ["requires annual upfront invoice"]);
  assert.equal(mirroredFin.input.proposalEvidenceId, undefined, "Never pass foreign sp-<uuid> as BP89 proposalEvidenceId");
  assert.ok(mirroredFin.ctx.delegation, "Agent delegation provenance must be preserved when mirroring to DECISION_EVIDENCE_PORT");

  // Withdraw -> mirrors cleanly to DECISION_EVIDENCE_PORT.withdrawStance!
  const withdrawRes = await ws.capability(
    "decisions.stance.withdraw",
    { decisionId: decision.id, optionId: option.id, optionVersion: 1 },
    dynFin,
  );
  assert.equal(withdrawRes.status, 200);
  assert.equal(mirroredWithdraws.length, 1);
  assert.equal(mirroredWithdraws[0]!.decisionId, decision.id);
});
