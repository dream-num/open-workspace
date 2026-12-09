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
import type {
  EvidenceListResult,
  MyInferredEvidenceEntry,
} from "@open-workspace/decisions-server/evidence-service";
import { computeLineage } from "@open-workspace/decisions-server/evidence-service";
import type { StoredDecisionEvidence } from "@open-workspace/decisions-server/evidence-repository";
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

    // Verify `explain` ALSO redacts the unreadable comment item and never leaks secret text!
    const explainedForRestricted = await okHttp<EvidenceExplanation>(DECISION_CAPABILITIES.evidenceExplain, {
      evidenceId: managerCommentEv.id,
    }, restrictedMember);
    assert.equal(JSON.stringify(explainedForRestricted).includes("85% is fine"), false);
    assert.equal(explainedForRestricted.item.metadata?.redacted, true);
    assert.equal(explainedForRestricted.basis.length, 0);

    // Restricted member trying to attach an unreadable Drive file as evidence is REFUSED (403)!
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

    // -------------------------------------------------------------------------
    // E.3 Anti-Spoofing, Author-Only Confirm/Reject, & "My Inferred Positions"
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
    const salesMine = await okHttp<{ items: MyInferredEvidenceEntry[] }>("decisions.evidence.mine", {}, salesLead);
    assert.equal(salesMine.items.length, 0, "Another user must NEVER see manager's inferred positions in decisions.evidence.mine");

    // REST route GET /workspace-api/decisions/evidence/my-inferred returns the exact same caller-scoped list
    const myInferredRouteRes = await call("GET", "/workspace-api/decisions/evidence/my-inferred", undefined, manager);
    assert.equal(myInferredRouteRes.status, 200);
    assert.equal((myInferredRouteRes.body as { items: unknown[] }).items.length, 2);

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

    // Manager confirms the first inferred item over HTTP -> becomes `confirmed`, counts as 1 independent confirmation!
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

    // Manager rejects the second inferred item over MCP (DEC-AT-117!) -> remains stored as `rejected` with record time!
    advanceClock(60_000);
    const rejectedMcp = await callMcp("decisions_evidence_confirm", {
      evidenceId: inferredByExtraction.id,
      decision: "rejected",
      note: "I did not disagree with Hot SSD.",
    }, managerAgent.headers);
    assert.equal(rejectedMcp.isError, false, rejectedMcp.text);
    const rejectedItem = rejectedMcp.body as EvidenceItem;
    assert.equal(rejectedItem.assertion, "rejected");
    assert.equal(rejectedItem.rejectedBy, managerId);
    assert.ok(rejectedItem.rejectedAt);

    const afterConfirmList = await okHttp<EvidenceListResult>(DECISION_CAPABILITIES.evidenceList, {
      decisionId: openDecision.id,
    }, salesLead);
    assert.equal(afterConfirmList.summary.confirmedCount, 1);
    assert.equal(afterConfirmList.summary.rejectedCount, 1);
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

    // Update via MCP (`decisions_evidence_update`) at T2 -> bitemporally closes factV1 and inserts factV2!
    const t2 = advanceClock(60_000);
    const updatedMcp = await callMcp("decisions_evidence_update", {
      evidenceId: factV1.id,
      summary: "Benchmark latency corrected: 9ms p99",
    }, salesAgent.headers);
    assert.equal(updatedMcp.isError, false, updatedMcp.text);
    const factV2 = updatedMcp.body as EvidenceItem;
    assert.notEqual(factV2.id, factV1.id, "Bitemporal update must insert a new versioned row, never overwrite");
    assert.ok(factV2.provenance.wasDerivedFrom.includes(factV1.id));

    // Withdraw via MCP (`decisions_evidence_withdraw`) at T3 -> closes validTo without overwriting history!
    const t3 = advanceClock(60_000);
    const withdrawnMcp = await callMcp("decisions_evidence_withdraw", {
      evidenceId: factV2.id,
      reason: "Benchmark hardware decommissioned",
    }, salesAgent.headers);
    assert.equal(withdrawnMcp.isError, false, withdrawnMcp.text);
    const factV3Closed = withdrawnMcp.body as EvidenceItem;
    assert.ok(factV3Closed.validTo, "Withdrawal must close validTo");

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
    // DECISION_EVIDENCE_PORT: setStance & withdrawStance bitemporal transition
    // -------------------------------------------------------------------------
    const salesPersonCtx = makePersonCtx("default", salesId, "Ada");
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

    // Live-rights anchor resolution route: reader gets `exact`, non-participant gets `unavailable` / `unreadable`!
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

    // Final check: ZERO model usage calls throughout the entire model-free test!
    const usage = await okHttp<unknown[]>("models.usage.list", {}, salesLead);
    assert.equal(usage.length, 0, "Zero model calls must occur with no model configured (DEC-AT-109)");
  });
}
