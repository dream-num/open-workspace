import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import type { Session } from "@open-workspace/core/api";
import type { AnchorResolutionResult } from "@open-workspace/core/anchors";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_CAPABILITIES,
  DECISION_EVENTS,
  type DecisionOption,
  type DecisionRecord,
  type EvidenceExplanation,
  type EvidenceItem,
} from "@open-workspace/core/decisions";
import { isPassageAnchor } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import {
  DECISION_EVIDENCE_PORT,
  type DecisionEvidencePort,
} from "@open-workspace/server-core/decisions";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import {
  computeLineage,
  createDecisionEvidenceService,
  MAX_LINEAGE_DEPTH,
  type EvidenceListResult,
  type MyInferredEvidenceEntry,
} from "@open-workspace/decisions-server/evidence-service";
import {
  memoryDecisionEvidenceRepository,
  type StoredDecisionEvidence,
} from "@open-workspace/decisions-server/evidence-repository";
import {
  memoryDecisionsRepository,
  type StoredDecision,
} from "@open-workspace/decisions-server/repository";
import { createDecisionPassageSource } from "@open-workspace/decisions-server/knowledge-decision-anchor";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP89 — Decision Evidence, PROV-O Lineage, Option Versions, Live Source Redaction, & `decision` Anchors
 * (Z.17 E.1–E.4, E.9, E.11, E.14, E.16; DEC-AT-101, DEC-AT-108, DEC-AT-109, DEC-AT-117).
 *
 * Verified on BOTH SQLite and PostgreSQL across BOTH HTTP and MCP:
 *   - DEC-AT-101: Discount story (agent recommends 80% v1, sales lead proposes 85% v2 linked to proposing evidence,
 *     manager comment on cell A1 stated `agree_with_conditions` with 2 conditions & `this_case_only`, minutes + mail
 *     restatements grouped as `"same source"` and counted ONCE, outcome steps advanced in order, agent recommendation
 *     labelled & persisted as `"modified_then_adopted"` preference pair [v1 -> v2], NEVER `"adopted"`).
 *   - DEC-AT-108: Live source-rights redaction — member without quote sheet access sees redacted stub (`redacted: true`,
 *     anchor kind `"comment"`, ZERO secret text/conditions/stance/author/fileId leaked); zero cross-person position lookup.
 *   - DEC-AT-109: Model-free manual recording end to end with zero models configured and zero inferred items.
 *   - DEC-AT-117: ALL `decisions.evidence.*` capabilities (`add`, `update`, `withdraw`, `list`, `confirm`, `explain`)
 *     and ALL 4 declared events (`added`, `confirmed`, `withdrawn`, `corrected`) verified over BOTH HTTP and MCP.
 *   - E.3: Anti-spoofing (outside agents & extraction runs forced to `inferred`), non-author confirm/reject refusal,
 *     author-only confirm/reject + "My inferred positions" review view.
 *   - BP68: Bitemporal `asOf` / `knownAt` queries & append-only immutability on correction/withdrawal.
 *   - E.4: Cycle-safe lineage resolution with cycle detection.
 *   - E.9: Canonical `decision` PassageAnchor producer + live-rights anchor resolution.
 *   - DECISION_EVIDENCE_PORT: `addEvidence`, `confirmEvidence`, `withdrawEvidence`, `listEvidence`,
 *     `setStance`, `withdrawStance`, `recordOutcomeEvidence`.
 */

const BP89_CAPABILITY_IDS = [
  DECISION_CAPABILITIES.evidenceAdd,
  DECISION_CAPABILITIES.evidenceUpdate,
  DECISION_CAPABILITIES.evidenceWithdraw,
  DECISION_CAPABILITIES.evidenceList,
  DECISION_CAPABILITIES.evidenceConfirm,
  DECISION_CAPABILITIES.evidenceExplain,
  "decisions.evidence.mine",
  "decisions.anchor.resolve",
] as const;

async function setupServer(context: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());

  let evidencePort: DecisionEvidencePort | undefined;

  const probe: ServerModule = {
    manifest: {
      id: "bp89probe",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      requires: [],
      optional: [
        { ...DECISION_EVIDENCE_PORT, lookup: "on-use" },
      ],
      provides: [],
    },
    start(_host, services) {
      queueMicrotask(() => {
        evidencePort = services.find(DECISION_EVIDENCE_PORT);
      });
      return {};
    },
  };

  let clockNow = Date.parse("2026-12-09T10:00:00.000Z");
  const harness = await accountsServer(
    context,
    {
      WORKSPACE_TESTING: "1",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    },
    [...installed, probe],
    { clock: () => clockNow },
  );

  const advanceClock = (ms: number) => {
    clockNow += ms;
    return clockNow;
  };
  const currentIso = () => new Date(clockNow).toISOString();

  const callHttp = (id: string, input: object = {}, headers: Headers = {}) => harness.capability(id, input, headers);
  const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
    const res = await harness.capability(id, input, headers);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };
  const callMcp = async (name: string, args: object = {}, headers: Headers = {}) => {
    const res = await harness.mcp("tools/call", { name, arguments: args }, headers);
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
      const res = await harness.mcp("tools/list", cursor ? { cursor } : {}, headers);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const result = (res.body as { result: { tools: { name: string }[]; nextCursor?: string } }).result;
      names.push(...result.tools.map((t) => t.name));
      cursor = result.nextCursor;
    } while (cursor);
    return names;
  };

  return {
    ...harness,
    advanceClock,
    currentIso,
    getEvidencePort: () => {
      assert.ok(evidencePort, "DECISION_EVIDENCE_PORT must be registered by modules/decisions");
      return evidencePort;
    },
    callHttp,
    okHttp,
    callMcp,
    listMcpTools,
  };
}

function makeSystemCtx(workspace: string): ExecutionContext {
  return {
    workspace,
    actor: { kind: "system", id: "system:bp89-test", name: "BP89 Test" },
    role: "owner",
    scopes: ["read", "write", "admin"],
    channel: "http",
    requestId: randomUUID(),
    correlationId: randomUUID(),
  };
}

function makePersonCtx(workspace: string, userId: string, name: string): ExecutionContext {
  return {
    workspace,
    actor: { kind: "person", id: userId, name },
    role: "member",
    scopes: ["read", "write"],
    channel: "http",
    requestId: randomUUID(),
    correlationId: randomUUID(),
  };
}

test("E.4 pure unit check: computeLineage detects cycles deterministically without infinite recursion", () => {
  const mk = (id: string, derivedFrom: string[]): StoredDecisionEvidence => ({
    id,
    workspaceId: "default",
    decisionId: "dec-cyc",
    kind: "position",
    stance: "agree",
    anchor: {
      resource: { workspace: "default", type: "decisions.decision", id: "dec-cyc" },
      anchor: { kind: "decision", decisionId: "dec-cyc" },
    },
    authorId: "u-ada",
    authorKind: "person",
    validFrom: 1000,
    validTo: null,
    recordedAt: 1000,
    supersededAt: null,
    assertion: "stated",
    provenance: {
      wasAttributedTo: "u-ada",
      wasGeneratedBy: { kind: "person_act", actorId: "u-ada" },
      wasDerivedFrom: derivedFrom,
      generatedAtTime: new Date(1000).toISOString(),
      assertion: "stated",
    },
  });

  const a = mk("ev-a", ["ev-b"]);
  const b = mk("ev-b", ["ev-a"]);
  const map = new Map<string, StoredDecisionEvidence>([["ev-a", a], ["ev-b", b]]);

  const linA = computeLineage("ev-a", map);
  const linB = computeLineage("ev-b", map);
  assert.equal(linA.rootOriginId, "ev-a");
  assert.equal(linB.rootOriginId, "ev-a", "Both cycle members must converge to the same deterministic root origin");
  assert.ok(linA.chainIds.includes("ev-a") && linA.chainIds.includes("ev-b"));
  assert.equal(linA.hasUnresolvedAncestor, false);
  assert.equal(linA.truncated, false);
});

test("E.4 pure unit check: computeLineage is O(V + E) on 30-level diamond DAG and enforces MAX_LINEAGE_DEPTH", () => {
  const mk = (id: string, derivedFrom: string[]): StoredDecisionEvidence => ({
    id,
    workspaceId: "default",
    decisionId: "dec-dag",
    kind: "fact",
    anchor: {
      resource: { workspace: "default", type: "decisions.decision", id: "dec-dag" },
      anchor: { kind: "decision", decisionId: "dec-dag" },
    },
    authorId: "u-ada",
    authorKind: "person",
    validFrom: 1000,
    validTo: null,
    recordedAt: 1000,
    supersededAt: null,
    assertion: "stated",
    provenance: {
      wasAttributedTo: "u-ada",
      wasGeneratedBy: { kind: "person_act", actorId: "u-ada" },
      wasDerivedFrom: derivedFrom,
      generatedAtTime: new Date(1000).toISOString(),
      assertion: "stated",
    },
  });

  // 30-level diamond DAG -> 2^30 (~1 billion) paths if unmemoized, only 91 nodes & 120 edges.
  const dag = new Map<string, StoredDecisionEvidence>();
  dag.set("d-0", mk("d-0", []));
  for (let i = 1; i <= 30; i++) {
    const prev = `d-${i - 1}`;
    const left = `d-${i}-L`;
    const right = `d-${i}-R`;
    const join = `d-${i}`;
    dag.set(left, mk(left, [prev]));
    dag.set(right, mk(right, [prev]));
    dag.set(join, mk(join, [left, right]));
  }
  const t0 = performance.now();
  const dagLin = computeLineage("d-30", dag);
  const elapsedMs = performance.now() - t0;
  assert.equal(dagLin.rootOriginId, "d-0");
  assert.equal(dagLin.hasUnresolvedAncestor, false);
  assert.equal(dagLin.truncated, false);
  assert.ok(elapsedMs < 200, `30-level diamond DAG must resolve in O(V + E) milliseconds (took ${elapsedMs.toFixed(1)}ms)`);

  // Depth cap check: 70-node linear chain exceeds MAX_LINEAGE_DEPTH (64) and flags `truncated: true`.
  const deep = new Map<string, StoredDecisionEvidence>();
  deep.set("chain-0", mk("chain-0", []));
  for (let i = 1; i <= MAX_LINEAGE_DEPTH + 6; i++) {
    deep.set(`chain-${i}`, mk(`chain-${i}`, [`chain-${i - 1}`]));
  }
  const deepLin = computeLineage(`chain-${MAX_LINEAGE_DEPTH + 6}`, deep);
  assert.equal(deepLin.truncated, true, "Lineage deeper than MAX_LINEAGE_DEPTH must flag truncated");
});

test("Fix #12 pure unit check: DECISION_RIGHTS_PORT dynamically grants consulted user read & setStance access", async () => {
  const decisionsRepo = memoryDecisionsRepository();
  const evidenceRepo = memoryDecisionEvidenceRepository();
  const nowMs = Date.parse("2026-12-09T12:00:00.000Z");

  const stored: StoredDecision = {
    id: "dec-dyn-1",
    workspaceId: "default",
    question: "Approve vendor SLA exception?",
    typeId: "vendor_exception",
    state: "open",
    sourcePath: "manual",
    source: { path: "manual" },
    ownerId: "u-owner",
    deciderIds: ["u-owner"],
    consultedIds: [],
    informedIds: [],
    deadlineAt: null,
    chosenOptionId: null,
    chosenOptionVersion: null,
    decidedBy: null,
    decidedByKind: null,
    decidedAt: null,
    rationale: null,
    rationaleDraftedByAi: false,
    conditions: [],
    scope: "this_case_only",
    reversibility: "reversible",
    departmentId: null,
    projectId: null,
    sensitivityLabelId: null,
    expectedOutcome: null,
    time: {},
    contextCompleteness: {
      score: 1,
      workspaceItemsCount: 0,
      outsideReferencesCount: 0,
      bySourcePath: {},
      knownGaps: [],
      partialOutsideWorkspace: false,
    },
    reopenCount: 0,
    recommendations: [],
    agentDecision: null,
    policiesApplied: [],
    exceptions: [],
    assumptions: [],
    dependsOnIds: [],
    outcomeSteps: [],
    fields: null,
    version: 1,
    createdBy: "u-owner",
    createdAt: nowMs,
    updatedAt: nowMs,
  };
  await decisionsRepo.putDecision(stored);
  await decisionsRepo.putOption({
    id: "opt-1",
    workspaceId: "default",
    decisionId: stored.id,
    title: "Option 1",
    currentVersion: 1,
    createdAt: nowMs,
    updatedAt: nowMs,
  });
  await decisionsRepo.putOptionVersion({
    id: "opt-1-v1",
    workspaceId: "default",
    decisionId: stored.id,
    optionId: "opt-1",
    version: 1,
    summary: "Standard SLA",
    risks: [],
    needs: [],
    createdAt: nowMs,
  });

  const svc = createDecisionEvidenceService({
    evidenceRepository: evidenceRepo,
    decisionsRepository: decisionsRepo,
    events: { publish: async () => undefined } as unknown as Parameters<typeof createDecisionEvidenceService>[0]["events"],
    decisionRights: () => ({
      whoDecides: async (_ctx, query) => ({
        decisionTypeId: query.decisionTypeId,
        matchedRuleIds: ["rule-1"],
        deciders: [{ userId: "u-owner", sourceRuleId: "rule-1" }],
        consulted: [{ userId: "u-dynamic-consulted", sourceRuleId: "rule-1" }],
        informed: [],
        drivers: [],
        agentDecision: "not_allowed",
        callerMayDecide: false,
        explanation: "Dynamic consulted role via BP74 rule",
      }),
      canUserDecide: async () => false,
      agentDecisionMode: async () => ({ mode: "not_allowed" }),
    }),
    now: () => nowMs,
  });

  const dynCtx = makePersonCtx("default", "u-dynamic-consulted", "Dynamic Consulted");
  const stance = await svc.evidencePort.setStance(dynCtx, {
    decisionId: stored.id,
    optionId: "opt-1",
    optionVersion: 1,
    stance: "agree",
    anchor: {
      resource: { workspace: "default", type: "decisions.decision", id: stored.id },
      anchor: { kind: "decision", decisionId: stored.id, optionId: "opt-1", version: 1 },
    },
    sourcePlatform: "slack",
  });
  assert.equal(stance.stance, "agree");
  assert.equal(stance.authorId, "u-dynamic-consulted");
  const listed = await svc.evidencePort.listEvidence(dynCtx, stored.id);
  assert.equal(listed.length, 1);

  // Unrelated outsider still gets 404!
  const outsiderCtx = makePersonCtx("default", "u-outsider", "Outsider");
  await assert.rejects(() => svc.evidencePort.listEvidence(outsiderCtx, stored.id), /Decision not found/);
});

test("Fix #17 pure unit check: createDecisionPassageSource.existing paginates past 500 decisions", async () => {
  const repo = memoryDecisionsRepository();
  const baseMs = Date.parse("2026-12-09T12:00:00.000Z");
  const total = 540;
  for (let i = 0; i < total; i++) {
    const id = `dec-${String(i).padStart(4, "0")}`;
    await repo.putDecision({
      id,
      workspaceId: "default",
      question: `Question ${i}`,
      typeId: null,
      state: "open",
      sourcePath: "manual",
      source: { path: "manual" },
      ownerId: "u-owner",
      deciderIds: ["u-owner"],
      consultedIds: [],
      informedIds: [],
      deadlineAt: null,
      chosenOptionId: null,
      chosenOptionVersion: null,
      decidedBy: null,
      decidedByKind: null,
      decidedAt: null,
      rationale: null,
      rationaleDraftedByAi: false,
      conditions: [],
      scope: "this_case_only",
      reversibility: "reversible",
      departmentId: null,
      projectId: null,
      sensitivityLabelId: null,
      expectedOutcome: null,
      time: {},
      contextCompleteness: {
      score: 1,
      workspaceItemsCount: 0,
      outsideReferencesCount: 0,
      bySourcePath: {},
      knownGaps: [],
      partialOutsideWorkspace: false,
    },
      reopenCount: 0,
      recommendations: [],
      agentDecision: null,
      policiesApplied: [],
      exceptions: [],
      assumptions: [],
      dependsOnIds: [],
      outcomeSteps: [],
      fields: null,
      version: 1,
      createdBy: "u-owner",
      createdAt: baseMs + i,
      updatedAt: baseMs + i,
    });
  }

  const source = createDecisionPassageSource({ repository: repo });
  const collected: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await source.existing("default", cursor, 200);
    collected.push(...page.resources.map((r) => r.id));
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(collected.length, total, "PassageSource.existing must paginate past 500 decisions without dropping any");
  assert.equal(new Set(collected).size, total);
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP89 (${engine}): DEC-AT-101 discount story, DEC-AT-108 redaction, DEC-AT-109 model-free, DEC-AT-117 HTTP+MCP, bitemporal time-travel, E.3 anti-spoofing, DECISION_EVIDENCE_PORT, and decision anchors`, async (context) => {
    const {
      call,
      database,
      person,
      organization,
      app,
      advanceClock,
      currentIso,
      getEvidencePort,
      callHttp,
      okHttp,
      callMcp,
      listMcpTools,
    } = await setupServer(context, engine);

    await organization("org-b", "Isolated Org B");
    const salesLead = await person("ada", "owner", "default");
    const manager = await person("bob", "member", "default");
    const restrictedMember = await person("dana", "member", "default");
    const outsiderOrgB = await person("cara", "owner", "org-b");
    // BP93: Enable `decisions.governance` (default OFF) before testing `decisions.evidence.explain` & `decisions.evidence.mine`.
    await okHttp("admin.featureSuites.set", { suiteId: "decisions.governance", enabled: true }, salesLead);
    await okHttp("admin.featureSuites.set", { suiteId: "decisions.governance", enabled: true }, outsiderOrgB);

    const salesSession = (await call("GET", "/workspace-api/session", undefined, salesLead)).body as Session;
    const managerSession = (await call("GET", "/workspace-api/session", undefined, manager)).body as Session;
    const restrictedSession = (await call("GET", "/workspace-api/session", undefined, restrictedMember)).body as Session;
    const salesId = salesSession.principal!.user.id;
    const managerId = managerSession.principal!.user.id;
    const restrictedId = restrictedSession.principal!.user.id;

    // -------------------------------------------------------------------------
    // DEC-AT-109 & DEC-AT-117: Zero models configured — ALL BP89 capabilities ready in HTTP & MCP
    // -------------------------------------------------------------------------
    assert.equal(salesSession.modelsConfigured, false, "No models configured");
    const connections = await okHttp<unknown[]>("models.connection.list", {}, salesLead);
    assert.equal(connections.length, 0);

    const catalogRes = await call("GET", "/workspace-api/capabilities", undefined, salesLead);
    assert.equal(catalogRes.status, 200);
    const catalog = catalogRes.body as CatalogEntry[];
    for (const capId of BP89_CAPABILITY_IDS) {
      const entry = catalog.find((c) => c.id === capId);
      assert.ok(entry, `HTTP catalog must declare ${capId}`);
      assert.equal(entry.availability.state, "ready", `${capId} must be ready without any model`);
    }

    // Privacy invariant (DEC-AT-108 / E.14): NO capability in the catalog accepts another user's ID to list positions across decisions.
    for (const entry of catalog) {
      if (entry.id.startsWith("decisions.evidence.")) {
        const props = (entry.input as { properties?: Record<string, unknown> })?.properties ?? {};
        if (entry.id !== DECISION_CAPABILITIES.evidenceAdd) {
          assert.equal("authorId" in props, false, `${entry.id} must NOT filter by another person's authorId`);
          assert.equal("userId" in props, false, `${entry.id} must NOT accept another person's userId`);
        }
      }
    }

    const salesAgent = await app("SalesAssistant", salesLead, "read write");
    const managerAgent = await app("ManagerAssistant", manager, "read write");
    const mcpTools = await listMcpTools(salesAgent.headers);
    for (const capId of BP89_CAPABILITY_IDS) {
      assert.ok(mcpTools.includes(toolName(capId)), `MCP tools/list must include ${toolName(capId)}`);
    }

    // -------------------------------------------------------------------------
    // DEC-AT-101: Full Discount Story (80% v1 -> 85% v2 -> manager comment -> minutes -> mail -> decided)
    // -------------------------------------------------------------------------
    // Create a private quote sheet owned by salesLead and shared ONLY with manager (NOT restrictedMember!).
    const quoteSheetRes = await call("POST", "/workspace-api/files", {
      kind: "sheet",
      name: "Q4 Enterprise Quote Sheet",
      parentId: null,
    }, salesLead);
    assert.equal(quoteSheetRes.status, 201, JSON.stringify(quoteSheetRes.body));
    const quoteSheet = quoteSheetRes.body as { id: string };
    await database.access.putGrant("default", {
      type: "drive.file",
      resource: quoteSheet.id,
      subject: { kind: "user", id: managerId },
      role: "commenter",
      grantedBy: salesId,
      grantedAt: Date.now(),
    });

    // Create decision: salesLead is owner, manager is decider, restrictedMember is informed (can read decision, CANNOT read quote sheet!).
    const discountDecision = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Approve Q4 renewal discount for Acme Corp?",
      typeId: "discount_exception",
      ownerId: salesId,
      deciderIds: [managerId],
      consultedIds: [salesId],
      informedIds: [restrictedId],
      scope: "this_case_only",
      options: [
        { title: "Renewal discount tier", summary: "80% list price (20% discount), standard net-30" },
      ],
    }, salesLead);
    const discountOpt = discountDecision.options[0];
    assert.equal(discountOpt.currentVersion, 1);

    // 1. Agent recommends 80% (version 1) over MCP!
    const agentRecMcp = await callMcp("decisions_recommend", {
      decisionId: discountDecision.id,
      optionId: discountOpt.id,
      optionVersion: 1,
      confidence: 0.79,
      whatWouldChangeIt: "If Acme commits to a full year prepaid",
      briefSummary: "80% preserves margin floor while meeting quarterly target.",
    }, salesAgent.headers);
    assert.equal(agentRecMcp.isError, false, agentRecMcp.text);

    // 2. Sales lead proposes 85% (version 2) linked cleanly to proposing stated evidence!
    advanceClock(60_000);
    const proposalEvidence = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: discountDecision.id,
      kind: "proposal",
      optionId: discountOpt.id,
      optionVersion: 1,
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: quoteSheet.id },
        anchor: {
          kind: "cell",
          sheetId: "sheet-1",
          row: 1,
          column: 1,
          quote: { exact: "Propose 85% price (15% discount) with annual prepayment" },
        },
        revision: "rev-quote-1",
      },
      assertion: "stated",
      summary: "Sales lead proposes 85% tier with annual prepayment.",
    }, salesLead);
    assert.equal(proposalEvidence.assertion, "stated");
    assert.equal(proposalEvidence.provenance.wasAttributedTo, salesId);
    assert.equal(proposalEvidence.provenance.wasGeneratedBy.kind, "person_act");

    const updatedOptRes = await okHttp<{ decision: DecisionRecord; option: DecisionOption }>(
      DECISION_CAPABILITIES.optionUpdate,
      {
        decisionId: discountDecision.id,
        optionId: discountOpt.id,
        summary: "85% list price (15% discount), this order only, full year paid in advance",
        proposedByEvidenceId: proposalEvidence.id,
      },
      salesLead,
    );
    assert.equal(updatedOptRes.option.currentVersion, 2);
    const v2 = updatedOptRes.option.versions.find((v) => v.version === 2);
    assert.equal(v2?.proposedByEvidenceId, proposalEvidence.id, "Option version 2 must record proposing evidence ID (E.2)");

    // 3. Manager comments on cell A1: "85% is fine, this order only, with a full year paid in advance" (stated, agree_with_conditions, 2 conditions, this_case_only)
    advanceClock(60_000);
    const secretCommentQuote = "85% is fine, this order only, with a full year paid in advance";
    const managerCommentEv = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: discountDecision.id,
      kind: "position",
      stance: "agree_with_conditions",
      optionId: discountOpt.id,
      optionVersion: 2,
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: quoteSheet.id },
        anchor: {
          kind: "comment",
          subUnitId: "sheet-1",
          threadId: "th-a1",
          commentId: "cm-a1",
          quote: { exact: secretCommentQuote, prefix: "Cell A1: ", suffix: " — Bob" },
        },
        revision: "rev-quote-2",
      },
      assertion: "stated",
      conditions: ["This order only", "Full year paid in advance"],
      scope: "this_case_only",
      summary: "Manager agrees to 85% for this order only with annual prepayment.",
    }, manager);
    assert.equal(managerCommentEv.assertion, "stated");
    assert.equal(managerCommentEv.stance, "agree_with_conditions");
    assert.equal(managerCommentEv.optionVersion, 2);
    assert.equal(managerCommentEv.scope, "this_case_only");
    assert.deepEqual(managerCommentEv.conditions, ["This order only", "Full year paid in advance"]);
    assert.equal(managerCommentEv.quote?.exact, secretCommentQuote);

    // 4. Minutes restatement + follow-up mail restatement both derive from managerCommentEv -> grouped as "same source", counted ONCE!
    advanceClock(60_000);
    const minutesRestatement = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: discountDecision.id,
      kind: "position",
      stance: "agree_with_conditions",
      optionId: discountOpt.id,
      optionVersion: 2,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: discountDecision.id },
        anchor: { kind: "decision", decisionId: discountDecision.id, optionId: discountOpt.id, version: 2 },
        revision: String(updatedOptRes.decision.version),
      },
      authorId: managerId,
      quote: { exact: secretCommentQuote },
      derivedFrom: [managerCommentEv.id],
      conditions: ["This order only", "Full year paid in advance"],
      scope: "this_case_only",
      summary: "Meeting minutes restatement of manager's 85% conditional approval.",
    }, manager);

    advanceClock(60_000);
    const mailRestatement = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: discountDecision.id,
      kind: "position",
      stance: "agree_with_conditions",
      optionId: discountOpt.id,
      optionVersion: 2,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: discountDecision.id },
        anchor: { kind: "decision", decisionId: discountDecision.id, optionId: discountOpt.id, version: 2 },
        revision: String(updatedOptRes.decision.version),
      },
      authorId: managerId,
      derivedFrom: [minutesRestatement.id],
      summary: "Follow-up mail summarizing minutes of manager's 85% conditional approval.",
    }, manager);

    // Verify independent origin grouping & deduplicated counting!
    const listedForManager = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: discountDecision.id,
    }, manager);
    assert.equal(listedForManager.summary.inferredCount, 0, "DEC-AT-109: Manual model-free flow produces ZERO inferred items");
    assert.equal(listedForManager.summary.independentConfirmations, 1, "Comment + minutes + mail from same source must count as 1 independent confirmation");

    const managerGroup = listedForManager.groups.find((g) => g.rootOriginId === managerCommentEv.id);
    assert.ok(managerGroup, "Manager comment root origin group must exist");
    assert.equal(managerGroup.sameSource, true);
    assert.equal(managerGroup.appearancesCount, 3, "Comment + minutes + mail = 3 appearances");
    assert.equal(managerGroup.restatementCount, 2, "2 restatements under root origin");
    assert.equal(managerGroup.countsAsIndependent, true);

    // Verify `decisions.evidence.explain` traces full 3-step lineage chain back to managerCommentEv!
    const explainedMail = await okHttp<EvidenceExplanation>(DECISION_CAPABILITIES.evidenceExplain, {
      evidenceId: mailRestatement.id,
    }, manager);
    assert.equal(explainedMail.rootOriginId, managerCommentEv.id);
    assert.deepEqual(
      explainedMail.lineageChain.map((i) => i.id),
      [managerCommentEv.id, minutesRestatement.id, mailRestatement.id],
    );
    assert.equal(explainedMail.independentCount, 1);
    assert.equal(explainedMail.restatements.length, 2);
    assert.equal(explainedMail.item.provenance.wasAttributedTo, managerId);

    // -------------------------------------------------------------------------
    // DEC-AT-108: Live Source-Rights Redaction for Member Without Quote Sheet Access
    // -------------------------------------------------------------------------
    const listedForRestricted = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: discountDecision.id,
    }, restrictedMember);
    const serializedRestricted = JSON.stringify(listedForRestricted);
    assert.equal(
      serializedRestricted.includes("85% is fine"),
      false,
      "DEC-AT-108: Quote sheet comment text must NEVER leak to a member without quote sheet read access",
    );
    assert.equal(
      serializedRestricted.includes(quoteSheet.id),
      false,
      "DEC-AT-108: Private quote sheet file ID must NEVER leak in redacted stubs",
    );
    assert.equal(
      serializedRestricted.includes("th-a1"),
      false,
      "DEC-AT-108: Private comment thread ID must NEVER leak in redacted stubs",
    );
    const redactedCommentEntry = listedForRestricted.entries.find((e) => e.item.id === managerCommentEv.id);
    assert.ok(redactedCommentEntry, "Restricted viewer must still see redacted stub for cited comment");
    assert.equal(redactedCommentEntry.redacted, true);
    assert.equal(redactedCommentEntry.item.anchor.anchor.kind, "comment", "Viewer knows a comment was cited");
    assert.equal(redactedCommentEntry.item.quote, undefined, "Quote stripped");
    assert.equal(redactedCommentEntry.item.conditions, undefined, "Conditions stripped");
    assert.equal(redactedCommentEntry.item.stance, undefined, "Stance stripped");
    assert.equal(redactedCommentEntry.item.authorId, "restricted", "Author stripped");
    assert.match(redactedCommentEntry.item.summary ?? "", /cited comment is restricted/i);
    assert.ok(listedForRestricted.summary.redactedCount >= 2, "Both proposal cell and manager comment on quote sheet must be redacted");

    // Verify no 1-bit redacted stance side-channel: restricted viewer cannot infer agree vs disagree from independentConfirmations!
    assert.equal(
      listedForRestricted.summary.independentConfirmations,
      0,
      "Redacted stances must NOT contribute to summary.independentConfirmations",
    );

    // Verify `explain` ALSO redacts the unreadable comment item and never leaks secret text or hidden stance counts!
    const explainedForRestricted = await okHttp<EvidenceExplanation>(DECISION_CAPABILITIES.evidenceExplain, {
      evidenceId: managerCommentEv.id,
    }, restrictedMember);
    assert.equal(JSON.stringify(explainedForRestricted).includes("85% is fine"), false);
    assert.equal(explainedForRestricted.item.metadata?.redacted, true);
    assert.equal(explainedForRestricted.basis.length, 0);
    assert.equal(explainedForRestricted.independentCount, 0);

    // Fix #4: Anti-laundering across ALL anchor resource types (not just `decisions.decision`)!
    // Manager creates a shared Drive file readable by restrictedMember, and restates the private comment there.
    // RestrictedMember MUST STILL see the shared-file restatement REDACTED because its ancestor is unreadable!
    const sharedFileRes = await call("POST", "/workspace-api/files", {
      kind: "doc",
      name: "Shared Q4 Notes",
      parentId: null,
    }, manager);
    assert.equal(sharedFileRes.status, 201, JSON.stringify(sharedFileRes.body));
    const sharedFile = sharedFileRes.body as { id: string };
    await database.access.putGrant("default", {
      type: "drive.file",
      resource: sharedFile.id,
      subject: { kind: "user", id: restrictedId },
      role: "viewer",
      grantedBy: managerId,
      grantedAt: Date.now(),
    });
    const sharedFileRestatement = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: discountDecision.id,
      kind: "position",
      stance: "agree_with_conditions",
      optionId: discountOpt.id,
      optionVersion: 2,
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: sharedFile.id },
        anchor: { kind: "file" },
      },
      quote: { exact: secretCommentQuote },
      derivedFrom: [managerCommentEv.id],
      summary: "Shared notes restating private quote sheet comment.",
    }, manager);
    const listedAfterSharedRestatement = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: discountDecision.id,
    }, restrictedMember);
    const sharedEntryForRestricted = listedAfterSharedRestatement.entries.find((e) => e.item.id === sharedFileRestatement.id);
    assert.ok(sharedEntryForRestricted);
    assert.equal(sharedEntryForRestricted.redacted, true, "Non-decision restatement derived from private ancestor MUST be redacted");
    assert.equal(JSON.stringify(listedAfterSharedRestatement).includes("85% is fine"), false);

    // Fix #1 & #10: Restricted member trying to attach an unreadable Drive file as evidence is REFUSED (403),
    // including spoofed `outsideRecord` / `resource.source` bypass attempts and mismatched decision/mail IDs!
    const attachPrivateDenied = await callHttp(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: discountDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: quoteSheet.id },
        anchor: { kind: "file" },
      },
      summary: "Attempt to attach private sheet",
    }, restrictedMember);
    assert.equal(attachPrivateDenied.status, 403);

    // Also test as salesLead/manager (editable participant) vs restrictedMember on a decision where restrictedMember is consulted:
    const aclBypassDecision = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "ACL bypass verification decision",
      ownerId: salesId,
      deciderIds: [salesId],
      consultedIds: [restrictedId, managerId],
      options: [{ title: "Opt A", summary: "Summary A" }],
    }, salesLead);

    // Bypass attempt 1a: `drive.file` paired with `outsideRecord` anchor kind -> MUST be 403!
    const bypassOutsideAnchor = await callHttp(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: aclBypassDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: quoteSheet.id },
        anchor: { kind: "outsideRecord", connectionId: "fake", recordId: quoteSheet.id },
      },
      summary: "Spoofed outsideRecord anchor on private drive file",
    }, restrictedMember);
    assert.equal(bypassOutsideAnchor.status, 403, "drive.file + outsideRecord anchor must fail closed (403)");

    // Bypass attempt 1b: `drive.file` paired with spoofed `resource.source` -> MUST be 403!
    const bypassResourceSource = await callHttp(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: aclBypassDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: quoteSheet.id, source: { connection: "fake", id: "1" } },
        anchor: { kind: "file" },
      },
      summary: "Spoofed resource.source on private drive file",
    }, restrictedMember);
    assert.equal(bypassResourceSource.status, 403, "drive.file + resource.source must fail closed (403)");

    // Bypass attempt 1c: `outside.record` WITHOUT `resource.source` or WITHOUT `outsideRecord` anchor -> MUST be 403!
    const bypassOutsideIncomplete = await callHttp(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: aclBypassDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "outside.record", id: "rec-1" },
        anchor: { kind: "outsideRecord", connectionId: "c1", recordId: "rec-1" },
      },
      summary: "outside.record missing resource.source",
    }, restrictedMember);
    assert.equal(bypassOutsideIncomplete.status, 403, "outside.record without resource.source must fail closed");

    // Fix #10: mismatched `decisions.decision` anchor.decisionId !== resource.id -> MUST be 403!
    const mismatchDecisionAnchor = await callHttp(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: aclBypassDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: discountDecision.id },
        anchor: { kind: "decision", decisionId: aclBypassDecision.id },
      },
      summary: "Mismatched decision anchor id",
    }, restrictedMember);
    assert.equal(mismatchDecisionAnchor.status, 403, "Mismatched decision resource.id vs anchor.decisionId must fail closed");

    // Fix #10: mismatched `mail.message` resource.id vs mailPart anchor -> MUST be 403!
    const mismatchMailAnchor = await callHttp(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: aclBypassDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "mail.message", id: JSON.stringify(["other@example.com", "msg-1"]) },
        anchor: { kind: "mailPart", mailboxId: "ada@example.com", messageId: "msg-1", mimePart: "1", startOffset: 0 },
      },
      summary: "Mismatched mailPart anchor",
    }, salesLead);
    assert.equal(mismatchMailAnchor.status, 403, "Mismatched mail.message resource.id vs mailPart must fail closed");

    // Fix #4: `wasDerivedFrom` validation on write — unknown / cross-decision IDs (400) and unreadable IDs (403)!
    const unknownDerived = await callHttp(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: aclBypassDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: aclBypassDecision.id },
        anchor: { kind: "decision", decisionId: aclBypassDecision.id },
      },
      derivedFrom: ["nonexistent-evidence-id"],
      summary: "Derived from nonexistent ID",
    }, salesLead);
    assert.equal(unknownDerived.status, 400, "Unknown wasDerivedFrom ID must return 400 invalid_input");

    const crossDecisionDerived = await callHttp(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: aclBypassDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: aclBypassDecision.id },
        anchor: { kind: "decision", decisionId: aclBypassDecision.id },
      },
      derivedFrom: [managerCommentEv.id],
      summary: "Derived from another decision's evidence",
    }, salesLead);
    assert.equal(crossDecisionDerived.status, 400, "Cross-decision wasDerivedFrom ID must return 400 invalid_input");

    // Give restrictedMember edit rights on a test decision with a private evidence item, then verify deriving from it is 403!
    const privateOnBypass = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: aclBypassDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: quoteSheet.id },
        anchor: { kind: "file" },
      },
      summary: "Private quote sheet fact on bypass decision",
    }, salesLead);
    const unreadableDerivedWrite = await callHttp(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: aclBypassDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: aclBypassDecision.id },
        anchor: { kind: "decision", decisionId: aclBypassDecision.id },
      },
      derivedFrom: [privateOnBypass.id],
      summary: "Restricted member tries to derive from unreadable evidence",
    }, restrictedMember);
    assert.equal(unreadableDerivedWrite.status, 403, "Deriving from unreadable evidence on write must return 403");

    // Cross-workspace isolation: Cara in org-b gets 404 on default workspace decision evidence!
    const crossOrgList = await callHttp(DECISION_CAPABILITIES.evidenceList, {
      decisionId: discountDecision.id,
    }, outsiderOrgB);
    assert.equal(crossOrgList.status, 404);
    const crossOrgExplain = await callHttp(DECISION_CAPABILITIES.evidenceExplain, {
      evidenceId: managerCommentEv.id,
    }, outsiderOrgB);
    assert.equal(crossOrgExplain.status, 404);

    // -------------------------------------------------------------------------
    // DEC-AT-101 cont.: Decide on v2 -> Agent's v1 rec is `"modified_then_adopted"` (NEVER `"adopted"`) + Outcome Ladder
    // -------------------------------------------------------------------------
    advanceClock(60_000);
    const decidedRecord = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decide, {
      decisionId: discountDecision.id,
      optionId: discountOpt.id,
      optionVersion: 2,
      rationale: "Approved 85% tier for this order only with annual prepayment.",
      conditions: ["This order only", "Full year paid in advance"],
      scope: "this_case_only",
    }, manager);
    assert.equal(decidedRecord.state, "decided");
    assert.equal(decidedRecord.choice?.optionVersion, 2);
    assert.equal(decidedRecord.recommendations[0]?.adoptionLabel, "modified_then_adopted");
    assert.notEqual(decidedRecord.recommendations[0]?.adoptionLabel, "adopted");

    const afterDecideList = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: discountDecision.id,
    }, salesLead);
    assert.equal(afterDecideList.recommendationLabels.length, 1);
    const recLabel = afterDecideList.recommendationLabels[0];
    assert.equal(recLabel.adoptionLabel, "modified_then_adopted");
    assert.equal(recLabel.recommendedVersion, 1);
    assert.equal(recLabel.chosenVersion, 2);
    assert.equal(recLabel.preferencePair?.recommendedVersion, 1);
    assert.equal(recLabel.preferencePair?.finalVersion, 2);
    assert.equal(recLabel.preferencePair?.proposingEvidenceId, proposalEvidence.id);

    // Advance outcome ladder via DECISION_EVIDENCE_PORT.recordOutcomeEvidence (customer accepted -> signed -> ERP paid)
    const evidencePort = getEvidencePort();
    const sysCtx = makeSystemCtx("default");
    advanceClock(60_000);
    await evidencePort.recordOutcomeEvidence(sysCtx, {
      decisionId: discountDecision.id,
      stepKey: "accepted_by_customer",
      gradedOutcome: "accepted",
      anchor: {
        resource: { workspace: "default", type: "outside.record", id: "mail-cust-1", source: { connection: "crm", id: "mail-cust-1" } },
        anchor: { kind: "outsideRecord", connectionId: "crm", recordId: "mail-cust-1", field: "status" },
      },
      provenance: {
        wasAttributedTo: "customer:acme",
        wasGeneratedBy: { kind: "person_act", actorId: salesId },
        wasDerivedFrom: [],
        generatedAtTime: currentIso(),
        assertion: "stated",
      },
      summary: "Customer confirmed 85% prepaid quote by email.",
    });
    advanceClock(60_000);
    await evidencePort.recordOutcomeEvidence(sysCtx, {
      decisionId: discountDecision.id,
      stepKey: "paid_in_erp",
      gradedOutcome: "completed_in_business_terms",
      anchor: {
        resource: { workspace: "default", type: "outside.record", id: "erp-inv-901", source: { connection: "erp", id: "erp-inv-901" } },
        anchor: { kind: "outsideRecord", connectionId: "erp", recordId: "erp-inv-901", field: "payment_status" },
      },
      provenance: {
        wasAttributedTo: "erp:ledger",
        wasGeneratedBy: { kind: "person_act", actorId: "system:erp" },
        wasDerivedFrom: [],
        generatedAtTime: currentIso(),
        assertion: "stated",
      },
      summary: "Annual prepayment cleared in ERP.",
    });

    const decidedWithOutcomes = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decisionGet, {
      id: discountDecision.id,
    }, salesLead);
    assert.deepEqual(
      decidedWithOutcomes.outcomeSteps.map((s) => `${s.stepKey}:${s.gradedOutcome}`),
      ["accepted_by_customer:accepted", "paid_in_erp:completed_in_business_terms"],
    );

    // Fix #12: `recordOutcomeEvidence` MUST reject `assertion: "rejected"` rather than converting it to `"stated"`!
    await assert.rejects(
      () => evidencePort.recordOutcomeEvidence(sysCtx, {
        decisionId: discountDecision.id,
        stepKey: "bogus_rejected_step",
        gradedOutcome: "accepted",
        anchor: {
          resource: { workspace: "default", type: "outside.record", id: "erp-rej", source: { connection: "erp", id: "erp-rej" } },
          anchor: { kind: "outsideRecord", connectionId: "erp", recordId: "erp-rej" },
        },
        provenance: {
          wasAttributedTo: "erp:ledger",
          wasGeneratedBy: { kind: "person_act", actorId: "system:erp" },
          wasDerivedFrom: [],
          generatedAtTime: currentIso(),
          assertion: "rejected",
        },
      }),
      /cannot be recorded directly/i,
    );

    // Fix #12: withdrawing an outcome_step evidence item re-syncs & clears that step from `decisions.outcomeSteps`!
    const tempOutcomeEv = await evidencePort.recordOutcomeEvidence(sysCtx, {
      decisionId: discountDecision.id,
      stepKey: "temp_shipped_step",
      gradedOutcome: "accepted",
      anchor: {
        resource: { workspace: "default", type: "outside.record", id: "erp-tmp", source: { connection: "erp", id: "erp-tmp" } },
        anchor: { kind: "outsideRecord", connectionId: "erp", recordId: "erp-tmp" },
      },
      provenance: {
        wasAttributedTo: "erp:ledger",
        wasGeneratedBy: { kind: "person_act", actorId: "system:erp" },
        wasDerivedFrom: [],
        generatedAtTime: currentIso(),
        assertion: "stated",
      },
    });
    let withTempStep = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decisionGet, { id: discountDecision.id }, salesLead);
    assert.ok(withTempStep.outcomeSteps.some((s) => s.stepKey === "temp_shipped_step"));
    await evidencePort.withdrawEvidence(sysCtx, tempOutcomeEv.id, "Erroneous ERP webhook");
    withTempStep = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decisionGet, { id: discountDecision.id }, salesLead);
    assert.equal(withTempStep.outcomeSteps.some((s) => s.stepKey === "temp_shipped_step"), false, "Withdrawing outcome evidence must re-sync decisions.outcomeSteps");

    // -------------------------------------------------------------------------
    // E.3 Anti-Spoofing, Author-Only Human Confirm/Reject, Third-Party Forgery & Provenance Hardening
    // -------------------------------------------------------------------------
    const openDecision = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Select telemetry storage tier for Q1",
      ownerId: salesId,
      deciderIds: [salesId],
      consultedIds: [managerId],
      options: [
        { title: "Hot SSD", summary: "Fast 90-day query tier" },
        { title: "Cold archive", summary: "Low-cost S3 Glacier tier" },
      ],
    }, salesLead);
    const hotOpt = openDecision.options[0];

    // Fix #3: Third-party `stated` forgery closed — salesLead claiming `assertion: "stated"` for managerId EVEN WITH a verbatim quote on a comment anchor MUST be forced to `inferred`,
    // AND caller-supplied `authorKind`/`agentId`/`delegationId`/`releaseId`/`sourcePlatform` MUST be ignored in favor of ExecutionContext!
    advanceClock(60_000);
    const forgedThirdParty = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: openDecision.id,
      kind: "position",
      stance: "agree",
      optionId: hotOpt.id,
      optionVersion: 1,
      authorId: managerId,
      authorKind: "agent",
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: quoteSheet.id },
        anchor: {
          kind: "comment",
          subUnitId: "sheet-1",
          threadId: "th-forgery",
          commentId: "cm-forgery",
          quote: { exact: "Fake quote attributed to manager" },
        },
      },
      assertion: "stated",
      provenance: {
        wasGeneratedBy: {
          kind: "person_act",
          agentId: "spoofed-agent",
          delegationId: "spoofed-del",
          releaseId: "spoofed-rel",
          sourcePlatform: "slack",
        },
      },
      summary: "Third-party forged statement attempt",
    }, salesLead);
    assert.equal(forgedThirdParty.assertion, "inferred", "Non-system caller MUST NEVER forge stated evidence for another person, even with a quote");
    assert.equal(forgedThirdParty.authorKind, "person", "authorKind must be derived strictly from ExecutionContext");
    assert.equal(forgedThirdParty.provenance.wasGeneratedBy.kind, "person_act");
    assert.equal(forgedThirdParty.provenance.wasGeneratedBy.actorId, salesId);
    assert.equal(forgedThirdParty.provenance.wasGeneratedBy.agentId, undefined, "Caller-supplied agentId must be stripped");
    assert.equal(forgedThirdParty.provenance.wasGeneratedBy.delegationId, undefined, "Caller-supplied delegationId must be stripped");
    assert.equal(forgedThirdParty.provenance.wasGeneratedBy.releaseId, undefined, "Caller-supplied releaseId must be stripped");
    assert.equal(forgedThirdParty.provenance.wasGeneratedBy.sourcePlatform, undefined, "Caller-supplied sourcePlatform must be stripped");
    // Clean up this test item by rejecting as manager so subsequent counts remain exact
    const rejectedForged = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceConfirm, {
      evidenceId: forgedThirdParty.id,
      decision: "rejected",
      note: "Not my statement.",
    }, manager);
    assert.equal(rejectedForged.assertion, "rejected");

    // Fix #13: Inferred proposal evidence must NOT auto-link `proposedByEvidenceId`, and `option.update` must refuse rejected evidence!
    const inferredProposalMcp = await callMcp("decisions_evidence_add", {
      decisionId: openDecision.id,
      kind: "proposal",
      optionId: hotOpt.id,
      optionVersion: 1,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
      },
      assertion: "stated",
      summary: "Agent-inferred proposal should not auto-link option v1",
    }, salesAgent.headers);
    assert.equal(inferredProposalMcp.isError, false, inferredProposalMcp.text);
    const inferredProposal = inferredProposalMcp.body as EvidenceItem;
    assert.equal(inferredProposal.assertion, "inferred");
    const openDecAfterInfProp = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decisionGet, { id: openDecision.id }, salesLead);
    assert.equal(openDecAfterInfProp.options[0].versions[0].proposedByEvidenceId, undefined, "Inferred proposal must NOT auto-link proposedByEvidenceId");
    // Withdraw inferred proposal via MCP (verifying MCP can update/withdraw its own inferred item!)
    const mcpUpdatedInfProp = await callMcp("decisions_evidence_update", {
      evidenceId: inferredProposal.id,
      summary: "Agent refined its own inferred proposal",
    }, salesAgent.headers);
    assert.equal(mcpUpdatedInfProp.isError, false, mcpUpdatedInfProp.text);
    const mcpWithdrawnInfProp = await callMcp("decisions_evidence_withdraw", {
      evidenceId: (mcpUpdatedInfProp.body as EvidenceItem).id,
      reason: "Cleanup inferred proposal",
    }, salesAgent.headers);
    assert.equal(mcpWithdrawnInfProp.isError, false, mcpWithdrawnInfProp.text);

    // Refusing rejected or superseded evidence in `decisions.option.update` (`proposedByEvidenceId`)!
    const linkRejectedRes = await callHttp(DECISION_CAPABILITIES.optionUpdate, {
      decisionId: openDecision.id,
      optionId: hotOpt.id,
      summary: "Attempt linking rejected evidence",
      proposedByEvidenceId: rejectedForged.id,
    }, salesLead);
    assert.equal(linkRejectedRes.status, 400, "Linking rejected evidence to an option version must fail (400)");
    const linkSupersededRes = await callHttp(DECISION_CAPABILITIES.optionUpdate, {
      decisionId: openDecision.id,
      optionId: hotOpt.id,
      summary: "Attempt linking superseded evidence",
      proposedByEvidenceId: forgedThirdParty.id,
    }, salesLead);
    assert.equal(linkSupersededRes.status, 400, "Linking superseded evidence to an option version must fail (400)");

    // Outside agent over MCP tries to SPOOF `assertion: "stated"` -> server MUST force `assertion: "inferred"`!
    advanceClock(60_000);
    const spoofedMcp = await callMcp("decisions_evidence_add", {
      decisionId: openDecision.id,
      kind: "position",
      stance: "agree",
      optionId: hotOpt.id,
      optionVersion: 1,
      authorId: managerId,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
      },
      assertion: "stated",
      confidence: 0.72,
      basis: ["Free-text summary inferred agreement"],
      summary: "Inferred manager agreement on Hot SSD.",
    }, salesAgent.headers);
    assert.equal(spoofedMcp.isError, false, spoofedMcp.text);
    const inferredForManager = spoofedMcp.body as EvidenceItem;
    assert.equal(inferredForManager.assertion, "inferred", "Outside agent MUST NEVER spoof assertion='stated'");
    assert.equal(inferredForManager.provenance.wasGeneratedBy.kind, "outside_agent");
    assert.equal(inferredForManager.provenance.confidence, 0.72);
    assert.ok(inferredForManager.basis && inferredForManager.basis.length > 0);

    // System extraction run attempting `assertion: "stated"` -> ALSO forced to `inferred`!
    const inferredByExtraction = await evidencePort.addEvidence(sysCtx, {
      decisionId: openDecision.id,
      kind: "position",
      stance: "disagree",
      optionId: hotOpt.id,
      optionVersion: 1,
      authorId: managerId,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
      },
      assertion: "stated",
      provenance: {
        wasAttributedTo: managerId,
        wasGeneratedBy: { kind: "extraction_run", modelId: "gpt-4.1", useId: "decisions.extract" },
        wasDerivedFrom: [],
        generatedAtTime: currentIso(),
        assertion: "stated",
        confidence: 0.61,
      },
      basis: ["Paraphrased remark"],
      summary: "Extraction inferred manager disagreed with Hot SSD.",
    });
    assert.equal(inferredByExtraction.assertion, "inferred", "Extraction run MUST NEVER produce stated evidence");

    // Inferred items NEVER count toward independentConfirmations or independentCount!
    const beforeConfirmList = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: openDecision.id,
    }, salesLead);
    assert.equal(beforeConfirmList.summary.inferredCount, 2);
    assert.equal(beforeConfirmList.summary.independentCount, 0);
    assert.equal(beforeConfirmList.summary.independentConfirmations, 0);

    // "My inferred positions": manager sees BOTH items; salesLead sees ZERO!
    const managerMine = await okHttp<{ items: MyInferredEvidenceEntry[] }>("decisions.evidence.mine", {}, manager);
    assert.equal(managerMine.items.length, 2);
    const managerMineLimit1 = await okHttp<{ items: MyInferredEvidenceEntry[] }>("decisions.evidence.mine", { limit: 1 }, manager);
    assert.equal(managerMineLimit1.items.length, 1);
    const salesMine = await okHttp<{ items: MyInferredEvidenceEntry[] }>("decisions.evidence.mine", {}, salesLead);
    assert.equal(salesMine.items.length, 0, "Another user must NEVER see manager's inferred positions in decisions.evidence.mine");

    // REST route GET /workspace-api/decisions/evidence/my-inferred returns the exact same caller-scoped list
    const myInferredRouteRes = await call("GET", "/workspace-api/decisions/evidence/my-inferred", undefined, manager);
    assert.equal(myInferredRouteRes.status, 200);
    assert.equal((myInferredRouteRes.body as { items: unknown[] }).items.length, 2);

    // Fix #6: REST route POST /confirm with missing or invalid `decision` MUST fail with 400 (NEVER silently reject)!
    const invalidConfirmRoute = await call(
      "POST",
      `/workspace-api/decisions/evidence/${encodeURIComponent(inferredForManager.id)}/confirm`,
      { decision: "maybe" },
      manager,
    );
    assert.equal(invalidConfirmRoute.status, 400, "Invalid confirm decision via REST must return 400 invalid_input");
    const missingConfirmRoute = await call(
      "POST",
      `/workspace-api/decisions/evidence/${encodeURIComponent(inferredForManager.id)}/confirm`,
      {},
      manager,
    );
    assert.equal(missingConfirmRoute.status, 400, "Missing confirm decision via REST must return 400 invalid_input");
    await assert.rejects(
      () => evidencePort.confirmEvidence(makePersonCtx("default", managerId, "Bob"), inferredForManager.id, "invalid" as "confirmed"),
      /confirmed.*rejected/i,
    );

    // Non-author (salesLead) attempting to confirm or reject manager's inferred position MUST be refused (403)!
    const wrongAuthorConfirm = await callHttp(DECISION_CAPABILITIES.evidenceConfirm, {
      evidenceId: inferredForManager.id,
      decision: "confirmed",
    }, salesLead);
    assert.equal(wrongAuthorConfirm.status, 403, "Non-author must be refused confirming another person's position");

    const wrongAuthorReject = await callHttp(DECISION_CAPABILITIES.evidenceConfirm, {
      evidenceId: inferredByExtraction.id,
      decision: "rejected",
    }, salesLead);
    assert.equal(wrongAuthorReject.status, 403, "Non-author must be refused rejecting another person's position");

    // Fix #2: Outside agent over MCP attempting to self-confirm or reject inferred evidence MUST be REFUSED (forbidden)!
    const confirmMcpRefused = await callMcp("decisions_evidence_confirm", {
      evidenceId: inferredByExtraction.id,
      decision: "rejected",
      note: "Agent attempting self-rejection",
    }, managerAgent.headers);
    assert.equal(confirmMcpRefused.isError, true, "Outside agent over MCP MUST NEVER confirm or reject inferred evidence (E.3)");

    // Manager confirms the first inferred item directly over HTTP -> becomes `confirmed`, counts as 1 independent confirmation!
    advanceClock(60_000);
    const confirmedItem = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceConfirm, {
      evidenceId: inferredForManager.id,
      decision: "confirmed",
      note: "Yes, I agree with Hot SSD.",
    }, manager);
    assert.equal(confirmedItem.assertion, "confirmed");
    assert.equal(confirmedItem.confirmedBy, managerId);
    assert.ok(confirmedItem.confirmedAt);
    assert.ok(confirmedItem.provenance.wasDerivedFrom.includes(inferredForManager.id));

    // Manager rejects the second inferred item directly over HTTP -> remains stored as `rejected` with record time!
    advanceClock(60_000);
    const rejectedItem = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceConfirm, {
      evidenceId: inferredByExtraction.id,
      decision: "rejected",
      note: "I did not disagree with Hot SSD.",
    }, manager);
    assert.equal(rejectedItem.assertion, "rejected");
    assert.equal(rejectedItem.rejectedBy, managerId);
    assert.ok(rejectedItem.rejectedAt);

    // Fix #9: Updating or withdrawing a `rejected` row MUST fail with 409 conflict (never resurrect rejected evidence)!
    const resurrectRejected = await callHttp(DECISION_CAPABILITIES.evidenceUpdate, {
      evidenceId: rejectedItem.id,
      summary: "Attempt to resurrect rejected evidence",
    }, manager);
    assert.equal(resurrectRejected.status, 409, "Updating rejected evidence must fail with 409 conflict");
    const withdrawRejected = await callHttp(DECISION_CAPABILITIES.evidenceWithdraw, {
      evidenceId: rejectedItem.id,
      reason: "Attempt to withdraw rejected evidence",
    }, manager);
    assert.equal(withdrawRejected.status, 409, "Withdrawing rejected evidence must fail with 409 conflict");

    const afterConfirmList = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: openDecision.id,
    }, salesLead);
    assert.equal(afterConfirmList.summary.confirmedCount, 1);
    assert.equal(afterConfirmList.summary.rejectedCount, 2); // rejectedForged + rejectedItem
    assert.equal(afterConfirmList.summary.independentConfirmations, 1);

    // -------------------------------------------------------------------------
    // Bitemporal `asOf` / `knownAt` Queries + Append-Only Update & Withdraw (HTTP + MCP, DEC-AT-117)
    // -------------------------------------------------------------------------
    const t1 = advanceClock(60_000);
    const factV1 = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: openDecision.id,
      kind: "fact",
      optionId: hotOpt.id,
      optionVersion: 1,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
      },
      summary: "Benchmark latency: 12ms p99",
    }, salesLead);

    // Fix #9: Outside agent over MCP attempting to overwrite/downgrade or withdraw a human `stated` item MUST be refused!
    const agentOverwriteHuman = await callMcp("decisions_evidence_update", {
      evidenceId: factV1.id,
      summary: "Agent trying to overwrite human stated fact",
    }, salesAgent.headers);
    assert.equal(agentOverwriteHuman.isError, true, "Outside agent must NOT overwrite/downgrade human stated evidence");
    const agentWithdrawHuman = await callMcp("decisions_evidence_withdraw", {
      evidenceId: factV1.id,
      reason: "Agent trying to withdraw human stated fact",
    }, salesAgent.headers);
    assert.equal(agentWithdrawHuman.isError, true, "Outside agent must NOT withdraw human stated evidence");

    // Update via HTTP (`decisions.evidence.update`) as author at T2 -> bitemporally closes factV1 and inserts factV2 (`stated`)!
    const t2 = advanceClock(60_000);
    const factV2 = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceUpdate, {
      evidenceId: factV1.id,
      summary: "Benchmark latency corrected: 9ms p99",
    }, salesLead);
    assert.notEqual(factV2.id, factV1.id, "Bitemporal update must insert a new versioned row, never overwrite");
    assert.equal(factV2.assertion, "stated");
    assert.ok(factV2.provenance.wasDerivedFrom.includes(factV1.id));

    // Fix #9: Another human (`manager`) altering `summary` on `salesLead`'s `stated` fact must NOT preserve `stated` for `salesLead`!
    const thirdPartyEditFact = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: aclBypassDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: aclBypassDecision.id },
        anchor: { kind: "decision", decisionId: aclBypassDecision.id },
      },
      summary: "Original author fact",
    }, salesLead);
    const alteredByOtherHuman = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceUpdate, {
      evidenceId: thirdPartyEditFact.id,
      summary: "Altered by manager",
    }, manager);
    assert.equal(alteredByOtherHuman.assertion, "inferred", "Altering another person's stated evidence must downgrade to inferred");
    await okHttp(DECISION_CAPABILITIES.evidenceWithdraw, { evidenceId: alteredByOtherHuman.id }, salesLead);

    // Round 2 nit #2: Re-targeting `optionId`/`optionVersion` on another person's `stated` fact must ALSO downgrade to `inferred`!
    const retargetSourceFact = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: aclBypassDecision.id,
      kind: "fact",
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: aclBypassDecision.id },
        anchor: { kind: "decision", decisionId: aclBypassDecision.id },
      },
      summary: "Unbound stated fact from sales lead",
    }, salesLead);
    const retargetedByManager = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceUpdate, {
      evidenceId: retargetSourceFact.id,
      optionId: aclBypassDecision.options[0].id,
      optionVersion: 1,
    }, manager);
    assert.equal(retargetedByManager.assertion, "inferred", "Re-targeting another person's stated evidence optionVersion must downgrade to inferred");
    await okHttp(DECISION_CAPABILITIES.evidenceWithdraw, { evidenceId: retargetedByManager.id }, salesLead);

    // Withdraw via HTTP (`decisions.evidence.withdraw`) at T3 -> closes validTo without overwriting history!
    const t3 = advanceClock(60_000);
    const factV3Closed = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceWithdraw, {
      evidenceId: factV2.id,
      reason: "Benchmark hardware decommissioned",
    }, salesLead);
    assert.ok(factV3Closed.validTo, "Withdrawal must close validTo");

    // Fix #9: Updating or re-withdrawing an already-withdrawn row MUST fail with 409 conflict!
    const reWithdraw = await callHttp(DECISION_CAPABILITIES.evidenceWithdraw, {
      evidenceId: factV3Closed.id,
      reason: "Double withdraw attempt",
    }, salesLead);
    assert.equal(reWithdraw.status, 409, "Re-withdrawing an already-withdrawn item must fail with 409 conflict");
    const updateWithdrawn = await callHttp(DECISION_CAPABILITIES.evidenceUpdate, {
      evidenceId: factV3Closed.id,
      summary: "Update withdrawn item",
    }, salesLead);
    assert.equal(updateWithdrawn.status, 409, "Updating an already-withdrawn item must fail with 409 conflict");

    // Verify `decisions_evidence_list` and `decisions_evidence_explain` over MCP as well (DEC-AT-117)!
    const listMcpRes = await callMcp("decisions_evidence_list", {
      decisionId: openDecision.id,
      kind: "fact",
      knownAt: new Date(t1 + 1000).toISOString(),
    }, salesAgent.headers);
    assert.equal(listMcpRes.isError, false, listMcpRes.text);
    const listAtT1 = listMcpRes.body as EvidenceListResult;
    assert.equal(listAtT1.items.length, 1);
    assert.equal(listAtT1.items[0].id, factV1.id);
    assert.equal(listAtT1.items[0].summary, "Benchmark latency: 12ms p99", "knownAt T1 must still see original un-corrected row");

    const listAtT2 = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: openDecision.id,
      kind: "fact",
      knownAt: new Date(t2 + 1000).toISOString(),
    }, salesLead);
    assert.equal(listAtT2.items.length, 1);
    assert.equal(listAtT2.items[0].id, factV2.id);
    assert.equal(listAtT2.items[0].summary, "Benchmark latency corrected: 9ms p99");

    // What was valid at T2 + 1s, given what we know TODAY (after T3 withdrawal)? -> still valid at T2 + 1s!
    const validAtT2KnownNow = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: openDecision.id,
      kind: "fact",
      asOf: new Date(t2 + 1000).toISOString(),
      knownAt: new Date(t3 + 1000).toISOString(),
    }, salesLead);
    assert.equal(validAtT2KnownNow.items.length, 1);
    assert.equal(validAtT2KnownNow.items[0].id, factV3Closed.id);
    assert.equal(validAtT2KnownNow.items[0].validTo, new Date(t3).toISOString());

    // Current live list (after T3) excludes the withdrawn fact, while includeSuperseded returns all 3 immutable rows!
    advanceClock(1000);
    const currentFacts = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: openDecision.id,
      kind: "fact",
    }, salesLead);
    assert.equal(currentFacts.items.length, 0, "Withdrawn fact must be excluded from current active list");

    const allFactVersions = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: openDecision.id,
      kind: "fact",
      includeSuperseded: true,
    }, salesLead);
    assert.equal(allFactVersions.items.length, 3, "All 3 append-only bitemporal rows must remain preserved");

    const explainMcpRes = await callMcp("decisions_evidence_explain", {
      evidenceId: factV3Closed.id,
    }, salesAgent.headers);
    assert.equal(explainMcpRes.isError, false, explainMcpRes.text);
    const explainedFact = explainMcpRes.body as EvidenceExplanation;
    assert.equal(explainedFact.rootOriginId, factV1.id);

    // -------------------------------------------------------------------------
    // DECISION_EVIDENCE_PORT: Fix #5 (`setStance` independence), Fix #8 (withdrawn/rejected root exclusion),
    // Fix #12 (exact quick-stance matching does not clobber regular positions), & Fix #13 (reopen clears labels)
    // -------------------------------------------------------------------------
    const salesPersonCtx = makePersonCtx("default", salesId, "Ada");
    const managerPersonCtx = makePersonCtx("default", managerId, "Bob");
    const coldOpt = openDecision.options[1];

    // Fix #5 & #12: Ada & Bob both set stance "agree" on the SAME `proposalEvidenceId` -> MUST stay 2 independent stances!
    // Also attach a regular (non-quickStance) position by Ada first to verify `setStance` does NOT clobber it!
    const coldProposalEv = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: openDecision.id,
      kind: "proposal",
      optionId: coldOpt.id,
      optionVersion: 1,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: coldOpt.id, version: 1 },
      },
      summary: "Proposal P for Cold Archive",
    }, salesLead);

    const adaRegularPos = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: openDecision.id,
      kind: "position",
      stance: "agree_with_conditions",
      optionId: coldOpt.id,
      optionVersion: 1,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: coldOpt.id, version: 1 },
      },
      summary: "Regular written comment on Cold Archive (must not be clobbered by quick stance)",
    }, salesLead);

    advanceClock(60_000);
    const adaStance = await evidencePort.setStance(salesPersonCtx, {
      decisionId: openDecision.id,
      optionId: coldOpt.id,
      optionVersion: 1,
      stance: "agree",
      proposalEvidenceId: coldProposalEv.id,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: coldOpt.id, version: 1 },
      },
      sourcePlatform: "slack",
    });
    const bobStance = await evidencePort.setStance(managerPersonCtx, {
      decisionId: openDecision.id,
      optionId: coldOpt.id,
      optionVersion: 1,
      stance: "agree",
      proposalEvidenceId: coldProposalEv.id,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: coldOpt.id, version: 1 },
      },
      sourcePlatform: "feishu",
    });
    assert.equal(adaStance.provenance.wasDerivedFrom.includes(coldProposalEv.id), false, "proposalEvidenceId must NOT enter wasDerivedFrom");
    assert.equal(bobStance.provenance.wasDerivedFrom.includes(coldProposalEv.id), false, "proposalEvidenceId must NOT enter wasDerivedFrom");
    assert.equal(adaStance.metadata?.proposalEvidenceId, coldProposalEv.id);
    assert.equal(bobStance.metadata?.proposalEvidenceId, coldProposalEv.id);

    const coldPositions = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: openDecision.id,
      kind: "position",
      optionId: coldOpt.id,
      optionVersion: 1,
    }, salesLead);
    assert.ok(coldPositions.items.some((e) => e.id === adaRegularPos.id), "setStance MUST NOT clobber regular non-quickStance positions");
    // adaRegularPos + adaStance + bobStance = 3 distinct independent confirmations (Alice and Bob NOT collapsed into 1!)
    assert.equal(coldPositions.summary.independentConfirmations, 3, "Alice and Bob agreeing on same proposal must count as separate independent confirmations");

    // Fix #8: Withdrawing a root origin excludes its restatements from active independent support!
    const rootWithRestatement = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: openDecision.id,
      kind: "position",
      stance: "agree",
      optionId: hotOpt.id,
      optionVersion: 1,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
      },
      summary: "Root agreement to be withdrawn",
    }, salesLead);
    const restatementOfWithdrawnRoot = await okHttp<EvidenceItem>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: openDecision.id,
      kind: "position",
      stance: "agree",
      optionId: hotOpt.id,
      optionVersion: 1,
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
      },
      derivedFrom: [rootWithRestatement.id],
      summary: "Restatement of soon-to-be-withdrawn root",
    }, salesLead);
    advanceClock(1000);
    await okHttp(DECISION_CAPABILITIES.evidenceWithdraw, {
      evidenceId: rootWithRestatement.id,
      reason: "Author changed mind",
    }, salesLead);
    advanceClock(1000);
    const hotPositionsAfterRootWithdraw = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: openDecision.id,
      kind: "position",
      optionId: hotOpt.id,
      optionVersion: 1,
    }, salesLead);
    const withdrawnRootGroup = hotPositionsAfterRootWithdraw.groups.find((g) => g.rootOriginId === rootWithRestatement.id);
    assert.ok(withdrawnRootGroup, "Restatement remains visible under its root origin group");
    assert.equal(withdrawnRootGroup.countsAsIndependent, false, "Restatement of a withdrawn root origin MUST NOT count as independent support");
    assert.equal(hotPositionsAfterRootWithdraw.summary.independentConfirmations, 1, "Only manager's confirmed position counts; withdrawn root + restatement count as 0");
    // Clean up restatement
    await okHttp(DECISION_CAPABILITIES.evidenceWithdraw, { evidenceId: restatementOfWithdrawnRoot.id }, salesLead);

    advanceClock(60_000);
    const stance1 = await evidencePort.setStance(salesPersonCtx, {
      decisionId: openDecision.id,
      optionId: hotOpt.id,
      optionVersion: 1,
      stance: "agree_with_conditions",
      conditions: ["Only under $2k/mo"],
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
      },
      sourcePlatform: "workspace",
    });
    assert.equal(stance1.assertion, "stated");
    assert.equal(stance1.stance, "agree_with_conditions");

    advanceClock(60_000);
    const stance2 = await evidencePort.setStance(salesPersonCtx, {
      decisionId: openDecision.id,
      optionId: hotOpt.id,
      optionVersion: 1,
      stance: "agree",
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
      },
      sourcePlatform: "workspace",
    });
    assert.equal(stance2.stance, "agree");
    assert.ok(stance2.provenance.wasDerivedFrom.includes(stance1.id));
    // Verify stance replacement still counts as active independent support (replacedByStanceId followed cleanly)!
    const hotListWithStance2 = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: openDecision.id,
      kind: "position",
      optionId: hotOpt.id,
      optionVersion: 1,
    }, salesLead);
    assert.equal(hotListWithStance2.summary.independentConfirmations, 2, "Replaced active stance + manager confirmed position = 2 independent confirmations");

    await evidencePort.withdrawStance(salesPersonCtx, {
      decisionId: openDecision.id,
      optionId: hotOpt.id,
      optionVersion: 1,
    });
    const stancesAfterWithdraw = await evidencePort.listEvidence(salesPersonCtx, openDecision.id, {
      kind: "position",
      optionId: hotOpt.id,
      optionVersion: 1,
    });
    assert.equal(stancesAfterWithdraw.some((e) => e.authorId === salesId && e.assertion === "stated"), false);

    // Round 2 Fix #1: Delegated / MCP agent `setStance -> setStance -> withdrawStance` succeeds on its OWN delegated quick stance,
    // while STILL being refused (403) when attempting to overwrite or withdraw a human `person_act` quick stance or stated position!
    const delegatedAgentCtx: ExecutionContext = {
      ...salesPersonCtx,
      channel: "mcp",
      delegation: {
        grant: "grant-stance-1",
        client: "agent-stance-bot",
        name: "Stance Bot",
      },
    };
    const otherDelegatedAgentCtx: ExecutionContext = {
      ...salesPersonCtx,
      channel: "mcp",
      delegation: {
        grant: "grant-stance-other",
        client: "agent-other-bot",
        name: "Other Bot",
      },
    };

    advanceClock(1000);
    const agentStance1 = await evidencePort.setStance(delegatedAgentCtx, {
      decisionId: openDecision.id,
      optionId: hotOpt.id,
      optionVersion: 1,
      stance: "agree",
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
      },
      sourcePlatform: "mcp",
    });
    assert.equal(agentStance1.provenance.wasGeneratedBy.kind, "outside_agent");
    assert.equal(agentStance1.provenance.wasGeneratedBy.agentId, "agent-stance-bot");
    assert.equal(agentStance1.provenance.wasGeneratedBy.delegationId, "grant-stance-1");

    // A DIFFERENT delegated agent cannot overwrite or withdraw the first agent's delegated stance!
    await assert.rejects(
      () => evidencePort.setStance(otherDelegatedAgentCtx, {
        decisionId: openDecision.id,
        optionId: hotOpt.id,
        optionVersion: 1,
        stance: "disagree",
        anchor: {
          resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
          anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
        },
      }),
      /own delegated quick stance/i,
    );
    await assert.rejects(
      () => evidencePort.withdrawStance(otherDelegatedAgentCtx, {
        decisionId: openDecision.id,
        optionId: hotOpt.id,
        optionVersion: 1,
      }),
      /cannot withdraw stated or confirmed human evidence/i,
    );

    // Same delegated agent replaces and withdraws its own delegated quick stance cleanly!
    advanceClock(1000);
    const agentStance2 = await evidencePort.setStance(delegatedAgentCtx, {
      decisionId: openDecision.id,
      optionId: hotOpt.id,
      optionVersion: 1,
      stance: "agree_with_conditions",
      conditions: ["SLA confirmed"],
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
      },
      sourcePlatform: "mcp",
    });
    assert.equal(agentStance2.stance, "agree_with_conditions");
    await evidencePort.withdrawStance(delegatedAgentCtx, {
      decisionId: openDecision.id,
      optionId: hotOpt.id,
      optionVersion: 1,
    });
    const afterAgentWithdraw = await evidencePort.listEvidence(salesPersonCtx, openDecision.id, {
      kind: "position",
      optionId: hotOpt.id,
      optionVersion: 1,
    });
    assert.equal(afterAgentWithdraw.some((e) => e.id === agentStance2.id), false, "Delegated agent must be able to withdraw its own delegated quick stance");

    // Now human sets a `person_act` quick stance -> delegated agent MUST be refused (403) overwriting OR withdrawing it,
    // and STILL refused withdrawing a human `person_act` regular stated position (`adaRegularPos`)!
    advanceClock(1000);
    const humanStance = await evidencePort.setStance(salesPersonCtx, {
      decisionId: openDecision.id,
      optionId: hotOpt.id,
      optionVersion: 1,
      stance: "agree",
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
        anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
      },
      sourcePlatform: "workspace",
    });
    assert.equal(humanStance.provenance.wasGeneratedBy.kind, "person_act");
    await assert.rejects(
      () => evidencePort.setStance(delegatedAgentCtx, {
        decisionId: openDecision.id,
        optionId: hotOpt.id,
        optionVersion: 1,
        stance: "disagree",
        anchor: {
          resource: { workspace: "default", type: "decisions.decision", id: openDecision.id },
          anchor: { kind: "decision", decisionId: openDecision.id, optionId: hotOpt.id, version: 1 },
        },
      }),
      /cannot overwrite a human's own stated stance/i,
    );
    await assert.rejects(
      () => evidencePort.withdrawStance(delegatedAgentCtx, {
        decisionId: openDecision.id,
        optionId: hotOpt.id,
        optionVersion: 1,
      }),
      /cannot withdraw stated or confirmed human evidence/i,
    );
    await assert.rejects(
      () => evidencePort.withdrawEvidence(delegatedAgentCtx, adaRegularPos.id, "Agent attempting withdraw of human stated position"),
      /cannot withdraw stated or confirmed human evidence/i,
    );
    // Human withdraws their own stance cleanly
    await evidencePort.withdrawStance(salesPersonCtx, {
      decisionId: openDecision.id,
      optionId: hotOpt.id,
      optionVersion: 1,
    });

    // Fix #13: Reopening a decided decision clears stale `adoptionLabel`s and `decision_recommendation_labels`!
    const reopenedDiscount = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decisionReopen, {
      id: discountDecision.id,
      reason: "Customer asked for revised payment schedule",
    }, manager);
    assert.equal(reopenedDiscount.recommendations[0]?.adoptionLabel, undefined, "Reopening must clear stale recommendation adoptionLabel");
    const afterReopenEvidenceList = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: discountDecision.id,
    }, salesLead);
    assert.equal(afterReopenEvidenceList.recommendationLabels.length, 0, "Reopening must clear stale decision_recommendation_labels rows");

    // -------------------------------------------------------------------------
    // Verify ALL 4 Evidence Events were published in the outbox (DEC-AT-117)
    // -------------------------------------------------------------------------
    const outboxBatch = await database.work.outbox.list({ workspace: "default", limit: 200 });
    const publishedTypes = new Set(outboxBatch.map((e) => e.type));
    assert.ok(publishedTypes.has(DECISION_EVENTS.evidenceAdded), "Must publish decisions.evidence.added");
    assert.ok(publishedTypes.has(DECISION_EVENTS.evidenceConfirmed), "Must publish decisions.evidence.confirmed");
    assert.ok(publishedTypes.has(DECISION_EVENTS.evidenceWithdrawn), "Must publish decisions.evidence.withdrawn");
    assert.ok(publishedTypes.has(DECISION_EVENTS.evidenceCorrected), "Must publish decisions.evidence.corrected");

    // -------------------------------------------------------------------------
    // E.9 `decision` Anchor Kind Producer & Live-Rights Resolution
    // -------------------------------------------------------------------------
    const decisionSource = createDecisionPassageSource({ repository: database.decisions });
    const snap = await decisionSource.read({
      workspace: "default",
      type: "decisions.decision",
      id: discountDecision.id,
    });
    assert.ok(snap, "Decision PassageSource must produce a snapshot");
    assert.ok(snap.passages.length >= 3, "Must emit decision passage + v1 + v2 option version passages");
    for (const passage of snap.passages) {
      assert.equal(passage.anchor.kind, "decision");
      assert.equal(isPassageAnchor(passage.anchor), true, `Anchor must be strictly schema-valid: ${JSON.stringify(passage.anchor)}`);
    }
    const v2Passage = snap.passages.find(
      (p) => p.anchor.kind === "decision" && p.anchor.optionId === discountOpt.id && p.anchor.version === 2,
    );
    assert.ok(v2Passage, "Must emit canonical decision anchor for option v2");
    const readableRevs = await decisionSource.readableRevisions(
      salesPersonCtx,
      [
        { workspace: "default", type: "decisions.decision", id: discountDecision.id },
        { workspace: "default", type: "decisions.decision", id: "nonexistent-id" },
      ],
    );
    assert.ok(readableRevs[0], "Readable decision must return live revision");
    assert.equal(readableRevs[1], undefined, "Missing/unreadable decision must return undefined");

    // Live-rights anchor resolution route & MCP capability: reader gets `exact`, non-participant AND nonexistent ID BOTH get `unavailable` / `unreadable` (zero existence oracle, Fix #6 & #11)!
    const anchorOkRes = await call(
      "GET",
      `/workspace-api/decisions/${encodeURIComponent(discountDecision.id)}/anchor?option=${encodeURIComponent(discountOpt.id)}&version=2`,
      undefined,
      salesLead,
    );
    assert.equal(anchorOkRes.status, 200);
    const anchorOk = anchorOkRes.body as AnchorResolutionResult;
    assert.equal(anchorOk.status, "exact");
    assert.equal(anchorOk.resolvedAnchor?.kind, "decision");

    const anchorMcpRes = await callMcp("decisions_anchor_resolve", {
      decisionId: discountDecision.id,
      optionId: discountOpt.id,
      version: 2,
    }, salesAgent.headers);
    assert.equal(anchorMcpRes.isError, false, anchorMcpRes.text);
    assert.equal((anchorMcpRes.body as AnchorResolutionResult).status, "exact");

    // Non-participant (`restrictedMember` is NOT on `openDecision`) gets `unavailable` with `reason: "unreadable"`!
    const anchorDeniedRes = await call(
      "GET",
      `/workspace-api/decisions/${encodeURIComponent(openDecision.id)}/anchor?option=${encodeURIComponent(hotOpt.id)}&version=1`,
      undefined,
      restrictedMember,
    );
    assert.equal(anchorDeniedRes.status, 200);
    const anchorDenied = anchorDeniedRes.body as AnchorResolutionResult;
    assert.equal(anchorDenied.status, "unavailable");
    assert.equal(anchorDenied.reason, "unreadable");

    // Fix #11: Nonexistent decision ID returns the EXACT same `unavailable` / `unreadable` (no private existence oracle)!
    const anchorMissingRes = await call(
      "GET",
      "/workspace-api/decisions/nonexistent-decision-id-999/anchor",
      undefined,
      restrictedMember,
    );
    assert.equal(anchorMissingRes.status, 200);
    const anchorMissing = anchorMissingRes.body as AnchorResolutionResult;
    assert.equal(anchorMissing.status, "unavailable");
    assert.equal(anchorMissing.reason, "unreadable");

    // Final check: ZERO model usage calls throughout the entire model-free test!
    const usage = await okHttp<unknown[]>("models.usage.list", {}, salesLead);
    assert.equal(usage.length, 0, "Zero model calls must occur with no model configured (DEC-AT-109)");
  });
}
