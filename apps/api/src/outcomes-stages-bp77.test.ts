import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, test, type TestContext } from "node:test";
import { API, type Session } from "@open-workspace/core/api";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import type { DecisionRecord, EvidenceItem } from "@open-workspace/core/decisions";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  AUTOMATION_OUTCOME_CAPABILITIES,
  AUTOMATION_STAGE_CAPABILITIES,
  DECISION_OUTCOME_CAPABILITIES,
  FAILURE_CLASSES,
  MODELS_OUTCOME_LABEL_CAPABILITIES,
  OUTCOMES_STAGES_EVENTS,
  STAGE_TIME_CLASSES,
  type AttributedBusinessOutcomeLabel,
  type DecisionOutcomeLadderResult,
  type DecisionOutcomeStepView,
  type GradedOutcomeSummary,
  type N6LabelWeightEntry,
  type OutsideGradedOutcomeRecord,
  type ProcessStageSummary,
  type ProcessStageTimingRecord,
} from "@open-workspace/core/outcomes-stages";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { DECISION_EVIDENCE_PORT, type DecisionEvidencePort } from "@open-workspace/server-core/decisions";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

/*
 * BP77 — Separated Stage Times & Failure Classes (Y.2), Graded Outcomes & Isolated Unknown (Y.3),
 * Highest-Weight Business Labels in N.6 (Y.9), and Bitemporal Decision Outcome Ladder (Z.17 E.6).
 *
 * Verified across BOTH SQLite and PostgreSQL over BOTH HTTP and MCP:
 *   - Part P.3 (Model-free operation): stages, graded outcomes, and decision outcome ladder work cleanly
 *     with zero model configured (AI/learning hooks cleanly no-op), while models.learning.outcomes.* report
 *     `not_configured` and stay absent from MCP tools/list.
 *   - XSY-BP-AT-01 (stages): all 6 StageTimeClass & 6 FailureClass values; LLMOps counts ONLY
 *     `model_output_invalid` (never inflated by outside_error/declined_by_person/refused_by_policy/
 *     expired_waiting); `outside_error` routes to AIOps (`admin.aiops.incidents`); human waiting feeds
 *     lead-time breakdown; S.1 department privacy suppression enforced.
 *   - XSY-BP-AT-02 (graded outcomes): connection operation declares confirmationMethod; progression
 *     sent -> accepted -> stored -> completed_in_business_terms vs unknown; `unknown` strictly separated
 *     from succeeded/failed rates and excluded from learning/eval exports.
 *   - XSY-BP-AT-03 & XSY-BP-AT-07 (Y.9 highest-weight business labels): `completed_in_business_terms` sits
 *     strictly above human confirmation in N.6 weight table (100 > 90 > 80 > 50); weeks-later confirmation
 *     attributes back via correlationId to leading AI output, task, and decision, and enters eval_set while
 *     `unknown` is strictly excluded.
 *   - DEC-AT-101 & DEC-AT-107 (Z.17 E.6 bitemporal outcome ladder): default ordered discount steps
 *     (approved -> quote_sent -> accepted_by_customer -> contract_signed -> paid), custom steps, optional
 *     DECISION_EVIDENCE_PORT call, withdrawal reversal 7 days later where live view shows withdrawn while
 *     `knownAt: signingDay` still answers "accepted" and review view displays withdrawals.
 */

const STUB_KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };

const MODEL_FREE_BP77_CAPS = [
  AUTOMATION_STAGE_CAPABILITIES.record,
  AUTOMATION_STAGE_CAPABILITIES.summary,
  AUTOMATION_OUTCOME_CAPABILITIES.record,
  AUTOMATION_OUTCOME_CAPABILITIES.list,
  AUTOMATION_OUTCOME_CAPABILITIES.summary,
  DECISION_OUTCOME_CAPABILITIES.recordStep,
  DECISION_OUTCOME_CAPABILITIES.withdrawStep,
  DECISION_OUTCOME_CAPABILITIES.list,
] as const;

const MODEL_DEPENDENT_BP77_CAPS = [
  MODELS_OUTCOME_LABEL_CAPABILITIES.table,
  MODELS_OUTCOME_LABEL_CAPABILITIES.list,
  MODELS_OUTCOME_LABEL_CAPABILITIES.attribute,
] as const;

before(async () => {
  const stubPath = fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url));
  const child = spawn(process.execPath, [stubPath], { stdio: ["ignore", "pipe", "inherit"] });
  const rl = createInterface({ input: child.stdout });
  const line = await new Promise<string>((resolve) => rl.once("line", resolve));
  rl.close();
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});

after(() => {
  stub.stop();
});

async function setupServer(context: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());

  const evidenceCalls: {
    decisionId: string;
    stepKey: string;
    gradedOutcome: string;
    summary?: string;
    validFrom?: string;
    validTo?: string;
    wasGeneratedBy?: { kind: string; actorId?: string; agentId?: string };
  }[] = [];

  const evidenceProbe: ServerModule = {
    manifest: {
      id: "bp77evidenceprobe",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      requires: [],
      optional: [],
      provides: [DECISION_EVIDENCE_PORT],
    },
    start(_host, services) {
      const portImpl: DecisionEvidencePort = {
        async addEvidence() {
          throw new Error("not used in bp77 probe");
        },
        async confirmEvidence() {
          throw new Error("not used in bp77 probe");
        },
        async withdrawEvidence() {
          throw new Error("not used in bp77 probe");
        },
        async listEvidence() {
          return [];
        },
        async setStance() {
          throw new Error("not used in bp77 probe");
        },
        async withdrawStance() {},
        async recordOutcomeEvidence(ctx, input): Promise<EvidenceItem> {
          if (input.stepKey === "forbidden_evidence_probe") {
            throw new WorkspaceError("forbidden", "Evidence probe denied for sentinel step.");
          }
          evidenceCalls.push({
            decisionId: input.decisionId,
            stepKey: input.stepKey,
            gradedOutcome: input.gradedOutcome,
            ...(input.summary ? { summary: input.summary } : {}),
            ...(input.validFrom ? { validFrom: input.validFrom } : {}),
            ...(input.validTo ? { validTo: input.validTo } : {}),
            wasGeneratedBy: input.provenance.wasGeneratedBy,
          });
          const id = `ev-${randomUUID().slice(0, 8)}`;
          return {
            id,
            workspaceId: ctx.workspace,
            decisionId: input.decisionId,
            kind: "outcome_step",
            anchor: input.anchor,
            provenance: input.provenance,
            authorId: ctx.actor.id,
            authorKind: "person",
            assertion: "stated",
            summary: input.summary ?? input.stepKey,
            validFrom: input.validFrom ?? new Date().toISOString(),
            ...(input.validTo ? { validTo: input.validTo } : {}),
            recordedAt: new Date().toISOString(),
            ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
          };
        },
      };
      services.provide(DECISION_EVIDENCE_PORT, portImpl);
      return {};
    },
  };

  const harness = await accountsServer(
    context,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    },
    [...installed, evidenceProbe],
  );

  const callHttp = (id: string, input: object = {}, headers: Headers = {}) => harness.capability(id, input, headers);
  const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
    const res = await harness.capability(id, input, headers);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };
  const callMcp = async (name: string, args: object = {}, headers: Headers = {}) => {
    const res = await harness.mcp("tools/call", { name, arguments: args }, headers);
    const parsed = res.body as { result?: { content?: { text: string }[]; isError?: boolean }; error?: unknown };
    return { status: res.status, raw: parsed };
  };
  const okMcp = async <T,>(capId: string, args: object = {}, headers: Headers = {}): Promise<T> => {
    const { status, raw } = await callMcp(toolName(capId), args, headers);
    assert.equal(status, 200, `MCP ${capId} HTTP status ${status}: ${JSON.stringify(raw)}`);
    assert.equal(raw.error, undefined, `MCP ${capId} protocol error: ${JSON.stringify(raw.error)}`);
    assert.notEqual(raw.result?.isError, true, `MCP ${capId} returned error: ${JSON.stringify(raw.result)}`);
    const text = raw.result?.content?.[0]?.text ?? "{}";
    return JSON.parse(text) as T;
  };
  const listMcpTools = async (headers: Headers) => {
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const res = await harness.mcp("tools/list", cursor ? { cursor } : {}, headers);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const result = (res.body as { result: { tools: { name: string }[]; nextCursor?: string } }).result;
      names.push(...result.tools.map((tool) => tool.name));
      cursor = result.nextCursor;
    } while (cursor);
    return names;
  };

  return { harness, callHttp, okHttp, callMcp, okMcp, listMcpTools, evidenceCalls };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP77 full suite on ${engine.toUpperCase()} (HTTP + MCP): P.3 model-free, Y.2 stages/attribution/S.1, Y.3 graded outcomes/unknown isolation, Y.9 highest-weight business labels, Z.17 E.6 bitemporal outcome ladder`, async (t) => {
    const { harness, callHttp, okHttp, okMcp, listMcpTools, evidenceCalls } = await setupServer(t, engine);

    const ada = await harness.person("ada", "owner", "default");
    await harness.database.accounts.addAdministrator("ada@example.com", Date.now());
    await harness.database.accounts.claimAdministrator("ada@example.com", "ada");
    const grace = await harness.person("grace", "member", "default");
    const alan = await harness.person("alan", "member", "default");
    const bob = await harness.person("bob", "member", "default");
    const carol = await harness.person("carol", "member", "default");
    const dave = await harness.person("dave", "member", "default");
    const eve = await harness.person("eve", "member", "default");
    const frank = await harness.person("frank", "member", "default");
    const gina = await harness.person("gina", "member", "default");
    const henry = await harness.person("henry", "member", "default");

    const adaSession = (await harness.call("GET", `${API}/session`, undefined, ada)).body as Session;
    const adaId = adaSession.principal!.user.id;
    const getUserId = async (headers: Headers) => ((await harness.call("GET", `${API}/session`, undefined, headers)).body as Session).principal!.user.id;
    const graceId = await getUserId(grace);
    const alanId = await getUserId(alan);
    const bobId = await getUserId(bob);
    const carolId = await getUserId(carol);
    const daveId = await getUserId(dave);
    const eveId = await getUserId(eve);
    const frankId = await getUserId(frank);
    const ginaId = await getUserId(gina);
    const henryId = await getUserId(henry);

    // Enable MCP administration & set S.1 minimum group size to 5.
    await okHttp("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);
    await okHttp("admin.setting.change", { key: "organization.privacy.minimumGroupSize", value: 5, expectedVersion: 0 }, ada);
    const adaMcp = (await harness.app("Ada BP77 MCP", ada, "read write administer")).headers;

    // Create three departments for S.1 minimum group size + complementary suppression testing:
    // - Enterprise Sales (5 people -> meets minimumGroupSize 5, stays unsuppressed!)
    // - Tiny Legal (2 people -> suppressed under S.1!)
    // - Boutique Security (3 people -> suppressed under S.1; combined suppressed complement 2 + 3 = 5 >= 5 so Sales is NOT complementarily suppressed!)
    const bigDept = await okHttp<{ id: string }>("organization.department.create", { name: "Enterprise Sales" }, ada);
    const smallDept = await okHttp<{ id: string }>("organization.department.create", { name: "Tiny Legal" }, ada);
    const smallDept2 = await okHttp<{ id: string }>("organization.department.create", { name: "Boutique Security" }, ada);
    for (const uid of [adaId, graceId, alanId, bobId, carolId]) {
      await okHttp("organization.member.departments.set", { userId: uid, primaryDepartmentId: bigDept.id }, ada);
    }
    for (const uid of [daveId, eveId]) {
      await okHttp("organization.member.departments.set", { userId: uid, primaryDepartmentId: smallDept.id }, ada);
    }
    for (const uid of [frankId, ginaId, henryId]) {
      await okHttp("organization.member.departments.set", { userId: uid, primaryDepartmentId: smallDept2.id }, ada);
    }

    // =========================================================================
    // 1. Part P.3 — Model-Free Operation (ZERO models configured)
    // =========================================================================
    assert.equal(adaSession.modelsConfigured, false, "No models configured at start");
    const catalogRes = await harness.call("GET", `${API}/capabilities`, undefined, ada);
    assert.equal(catalogRes.status, 200);
    const catalogBefore = catalogRes.body as CatalogEntry[];

    for (const capId of MODEL_FREE_BP77_CAPS) {
      const entry = catalogBefore.find((c) => c.id === capId);
      assert.ok(entry, `Model-free capability ${capId} must exist in catalog`);
      assert.equal(entry.availability.state, "ready", `${capId} must be ready without any model configured`);
    }
    for (const capId of MODEL_DEPENDENT_BP77_CAPS) {
      const entry = catalogBefore.find((c) => c.id === capId);
      assert.ok(entry, `Model-dependent capability ${capId} must exist in catalog`);
      assert.equal(entry.availability.state, "not_configured", `${capId} must report not_configured when no model is configured`);
    }

    const mcpToolsBefore = await listMcpTools(adaMcp);
    for (const capId of MODEL_FREE_BP77_CAPS) {
      assert.ok(mcpToolsBefore.includes(toolName(capId)), `MCP tools/list must include model-free ${capId}`);
    }
    for (const capId of MODEL_DEPENDENT_BP77_CAPS) {
      assert.ok(!mcpToolsBefore.includes(toolName(capId)), `MCP tools/list must omit ${capId} when no model is configured`);
    }

    // Recording a completed_in_business_terms outcome with ZERO model configured must succeed cleanly (learning hooks no-op).
    const modelFreeCorr = `corr-modelfree-${randomUUID().slice(0, 8)}`;
    const mfStage = await okHttp<{ stage: ProcessStageTimingRecord }>(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: modelFreeCorr,
      stepKey: "manual-approval",
      stageTimeClass: "waiting_for_approval",
      durationMs: 3200,
    }, ada);
    assert.equal(mfStage.stage.stageTimeClass, "waiting_for_approval");

    const mfOutcome = await okHttp<{ outcome: OutsideGradedOutcomeRecord }>(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: modelFreeCorr,
      connectionId: "erp-modelfree",
      operationId: "invoices.post",
      confirmationMethod: "erp_business_event",
      gradedOutcome: "completed_in_business_terms",
      receipt: { invoiceNo: "INV-MF-01" },
    }, ada);
    assert.equal(mfOutcome.outcome.gradedOutcome, "completed_in_business_terms");

    // =========================================================================
    // 2. XSY-BP-AT-01 (stages) — 6 StageTimeClass, 6 FailureClass, Attribution & S.1
    // =========================================================================
    const stageCorr = `corr-stages-${randomUUID().slice(0, 8)}`;
    const stageDecision = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Approve Q3 enterprise discount quote?",
      typeId: "customer-discount",
    }, ada);

    // Record 2 successful model_processing steps + 1 model_output_invalid failure => AI error rate MUST be 1/3.
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: stageCorr, decisionId: stageDecision.id, stepKey: "draft-quote-1",
      stageTimeClass: "model_processing", durationMs: 1200, modelUse: "copilot.chat",
      metadata: { departmentId: bigDept.id },
    }, ada);
    await okMcp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: stageCorr, decisionId: stageDecision.id, stepKey: "draft-quote-2",
      stageTimeClass: "model_processing", durationMs: 800, modelUse: "copilot.chat",
      metadata: { departmentId: bigDept.id },
    }, adaMcp);
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: stageCorr, decisionId: stageDecision.id, stepKey: "draft-quote-invalid",
      stageTimeClass: "model_processing", failureClass: "model_output_invalid",
      durationMs: 500, modelUse: "copilot.chat",
      metadata: { departmentId: bigDept.id },
    }, ada);

    // Record ALL other 5 StageTimeClass values and ALL other 5 non-AI FailureClass values!
    // NONE of these failures may inflate LLMOps AI error rate!
    const outsideErrRec = await okHttp<{ stage: ProcessStageTimingRecord; attributionOwner?: string; aiopsIncidentId?: string }>(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: stageCorr, decisionId: stageDecision.id, stepKey: "crm-push",
      stageTimeClass: "outside_call", failureClass: "outside_error",
      durationMs: 2400, connectionId: "crm-prod",
      metadata: { departmentId: bigDept.id },
    }, ada);
    assert.equal(outsideErrRec.attributionOwner, "aiops");
    assert.ok(outsideErrRec.aiopsIncidentId, "outside_error must route directly to AIOps and return aiopsIncidentId");
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: stageCorr, decisionId: stageDecision.id, stepKey: "policy-gate",
      stageTimeClass: "outside_call", failureClass: "refused_by_policy",
      durationMs: 150, connectionId: "crm-prod",
      metadata: { departmentId: bigDept.id },
    }, ada);
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: stageCorr, decisionId: stageDecision.id, stepKey: "rep-review",
      stageTimeClass: "waiting_for_person", failureClass: "declined_by_person",
      durationMs: 15_000,
      metadata: { departmentId: bigDept.id },
    }, ada);
    await okMcp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: stageCorr, decisionId: stageDecision.id, stepKey: "finance-signoff",
      stageTimeClass: "waiting_for_approval", failureClass: "expired_waiting",
      durationMs: 45_000,
      metadata: { departmentId: smallDept.id },
    }, adaMcp);
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: stageCorr, decisionId: stageDecision.id, stepKey: "erp-settlement",
      stageTimeClass: "waiting_for_outside_system", failureClass: "unknown",
      durationMs: 8000, connectionId: "erp-prod",
      metadata: { departmentId: smallDept2.id },
    }, ada);
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: stageCorr, decisionId: stageDecision.id, stepKey: "worker-queue",
      stageTimeClass: "queued", durationMs: 950,
      metadata: { departmentId: bigDept.id },
    }, ada);

    const stageSumHttp = await okHttp<ProcessStageSummary>(AUTOMATION_STAGE_CAPABILITIES.summary, {
      correlationId: stageCorr,
      groupByDepartment: true,
    }, ada);
    const stageSumMcp = await okMcp<ProcessStageSummary>(AUTOMATION_STAGE_CAPABILITIES.summary, {
      correlationId: stageCorr,
    }, adaMcp);

    assert.equal(stageSumHttp.totalStages, 9);
    assert.equal(stageSumHttp.succeededStages, 3);
    assert.equal(stageSumHttp.failedStages, 6);
    assert.equal(stageSumMcp.totalStages, 9);

    // Every one of the 6 StageTimeClass buckets is cleanly separated.
    for (const cls of STAGE_TIME_CLASSES) {
      const bucket = stageSumHttp.stageTimeBreakdown.find((b) => b.stageTimeClass === cls);
      assert.ok(bucket && bucket.count >= 1 && bucket.totalDurationMs > 0, `Stage class ${cls} must have recorded duration`);
    }
    // Every one of the 6 FailureClass buckets is cleanly separated.
    for (const fc of FAILURE_CLASSES) {
      const bucket = stageSumHttp.failureBreakdown.find((b) => b.failureClass === fc);
      assert.ok(bucket && bucket.count === 1, `Failure class ${fc} must have count 1`);
    }

    // Strict LLMOps isolation: ONLY `model_output_invalid` counts toward AI error rate (1 / 3)!
    assert.equal(stageSumHttp.llmOpsQuality.aiAttempts, 3);
    assert.equal(stageSumHttp.llmOpsQuality.aiAttributableFailures, 1);
    assert.ok(Math.abs(stageSumHttp.llmOpsQuality.aiErrorRate - (1 / 3)) < 0.001, `Expected 1/3 AI error rate, got ${stageSumHttp.llmOpsQuality.aiErrorRate}`);
    assert.equal(stageSumHttp.llmOpsQuality.excludedNonAiFailures, 5, "All 5 non-AI failures must be excluded from LLMOps AI error rate");

    // Strict AIOps routing: `outside_error` routed to AIOps incidents!
    assert.equal(stageSumHttp.aiOpsRouting.outsideErrorCount, 1);
    const aiopsList = await okHttp<{ id: string; category?: string; component?: string; runbookId?: string }[]>(
      "admin.incident.list",
      {},
      ada,
    );
    assert.ok(
      aiopsList.some((inc) =>
        inc.id === outsideErrRec.aiopsIncidentId
        || inc.category === "outside.connection"
        || inc.runbookId === "ops-data-sync",
      ),
      `outside_error must surface in admin.incident.list; got ${JSON.stringify(aiopsList)}`,
    );

    // Human waiting breakdown cleanly separated!
    assert.equal(stageSumHttp.humanWaiting.waitingForPersonMs, 15_000);
    assert.equal(stageSumHttp.humanWaiting.waitingForApprovalMs, 45_000);
    assert.equal(stageSumHttp.humanWaiting.totalHumanWaitingMs, 60_000);

    // S.1 minimum group size suppression on department breakdown & single-department filter!
    assert.ok(stageSumHttp.byDepartment && stageSumHttp.byDepartment.length >= 3);
    const bigRow = stageSumHttp.byDepartment.find((d) => d.departmentId === bigDept.id);
    const smallRow = stageSumHttp.byDepartment.find((d) => d.departmentId === smallDept.id);
    const smallRow2 = stageSumHttp.byDepartment.find((d) => d.departmentId === smallDept2.id);
    assert.ok(bigRow && bigRow.suppressed === false && bigRow.totalStages !== null && bigRow.totalDurationMs !== null);
    assert.ok(smallRow && smallRow.suppressed === true && smallRow.totalStages === null && smallRow.totalDurationMs === null && smallRow.aiErrorRate === null);
    assert.ok(smallRow2 && smallRow2.suppressed === true && smallRow2.totalStages === null);

    const directSmall = await okHttp<ProcessStageSummary>(AUTOMATION_STAGE_CAPABILITIES.summary, {
      correlationId: stageCorr,
      departmentId: smallDept.id,
    }, ada);
    assert.equal(directSmall.suppressed, true);
    assert.equal(directSmall.totalStages, 0);

    // =========================================================================
    // 3. XSY-BP-AT-02 — Declared confirmationMethod, Graded Progression & Isolated `unknown`
    // =========================================================================
    const connCreated = await okHttp<{ id: string; operations: { name: string; confirmationMethod?: string }[] }>(
      "automation.admin.connection.create",
      {
        name: "Acme ERP",
        address: `http://127.0.0.1:${stub.port}`,
        proof: { kind: "key" },
        secret: "test-erp-key",
        operations: [
          { name: "quotes.send", method: "POST", path: "/quotes", confirmationMethod: "webhook_receipt" },
          { name: "invoices.settle", method: "POST", path: "/invoices/settle", confirmationMethod: "erp_business_event" },
        ],
        users: { people: [adaId] },
        data: { kinds: ["*"] },
      },
      ada,
    );
    assert.equal(connCreated.operations.find((o) => o.name === "quotes.send")?.confirmationMethod, "webhook_receipt");
    assert.equal(connCreated.operations.find((o) => o.name === "invoices.settle")?.confirmationMethod, "erp_business_event");

    const gradedCorr = `corr-graded-${randomUUID().slice(0, 8)}`;
    // Record full progression on quotes.send: sent -> accepted -> stored -> completed_in_business_terms
    const gSent = await okHttp<{ outcome: OutsideGradedOutcomeRecord }>(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: gradedCorr, decisionId: stageDecision.id, connectionId: connCreated.id,
      operationId: "quotes.send", gradedOutcome: "sent",
    }, ada);
    // Confirmation method was auto-resolved from the connection operation's declared confirmationMethod!
    assert.equal(gSent.outcome.confirmationMethod, "webhook_receipt");

    await okMcp(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: gradedCorr, decisionId: stageDecision.id, connectionId: connCreated.id,
      operationId: "quotes.send", gradedOutcome: "accepted",
      receipt: { httpStatus: 202, queueId: "q-202" },
    }, adaMcp);
    await okHttp(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: gradedCorr, decisionId: stageDecision.id, connectionId: connCreated.id,
      operationId: "quotes.send", gradedOutcome: "stored",
      receipt: { crmQuoteId: "QT-881" },
    }, ada);
    await okMcp(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: gradedCorr, decisionId: stageDecision.id, connectionId: connCreated.id,
      operationId: "quotes.send", gradedOutcome: "completed_in_business_terms",
      receipt: { erpOrderId: "SO-881", settled: true },
    }, adaMcp);

    // Record a separate operation whose webhook receipt never arrives -> `unknown`!
    await okHttp(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: gradedCorr, decisionId: stageDecision.id, connectionId: connCreated.id,
      operationId: "invoices.settle", gradedOutcome: "unknown",
      receipt: { reason: "webhook_timeout" },
    }, ada);

    const listedOutcomes = await okHttp<{ outcomes: OutsideGradedOutcomeRecord[] }>(
      AUTOMATION_OUTCOME_CAPABILITIES.list,
      { correlationId: gradedCorr },
      ada,
    );
    assert.equal(listedOutcomes.outcomes.length, 2, "Superseded progression grades collapse to 2 active outcomes (completed + unknown)");

    const outcomeSumHttp = await okHttp<GradedOutcomeSummary>(
      AUTOMATION_OUTCOME_CAPABILITIES.summary,
      { correlationId: gradedCorr },
      ada,
    );
    const outcomeSumMcp = await okMcp<GradedOutcomeSummary>(
      AUTOMATION_OUTCOME_CAPABILITIES.summary,
      { correlationId: gradedCorr },
      adaMcp,
    );
    assert.equal(outcomeSumHttp.totalOutcomes, 2);
    assert.equal(outcomeSumHttp.succeededCount, 1);
    assert.equal(outcomeSumHttp.failedCount, 0);
    assert.equal(outcomeSumHttp.unknownCount, 1);
    assert.equal(outcomeSumHttp.unknownRate, 0.5);
    assert.equal(outcomeSumHttp.knownOutcomesCount, 1);
    assert.equal(outcomeSumHttp.successRate, 1, "unknown MUST NEVER be counted as failure (or success) in successRate");
    assert.equal(outcomeSumHttp.businessCompletionRate, 1);
    assert.equal(outcomeSumHttp.excludedFromLearningCount, 1);
    assert.deepEqual(outcomeSumMcp, outcomeSumHttp);

    // =========================================================================
    // 4. DEC-AT-101 & DEC-AT-107 — Z.17 E.6 Bitemporal Decision Outcome Ladder
    // =========================================================================
    const discountDecision = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Approve 12% discount for Horizon Retail annual renewal?",
      typeId: "customer-discount",
    }, ada);

    // Default ordered ladder has the 5 customer-discount steps!
    const initialLadder = await okHttp<DecisionOutcomeLadderResult>(
      DECISION_OUTCOME_CAPABILITIES.list,
      { decisionId: discountDecision.id },
      ada,
    );
    assert.deepEqual(
      initialLadder.steps.map((s) => s.stepKey),
      ["approved", "quote_sent", "accepted_by_customer", "contract_signed", "paid"],
    );

    const day1 = "2026-11-01T09:00:00.000Z";
    const day2 = "2026-11-02T10:00:00.000Z";
    const signingDay = "2026-11-03T14:00:00.000Z";
    const withdrawalDay = "2026-11-10T16:30:00.000Z"; // 7 days later!

    const evidenceCountBefore = evidenceCalls.length;
    await okHttp(DECISION_OUTCOME_CAPABILITIES.recordStep, {
      decisionId: discountDecision.id,
      stepKey: "approved",
      gradedOutcome: "stored",
      validFrom: day1,
      externalRecord: { label: "Approval #AP-77", systemName: "Open Workspace Approvals" },
    }, ada);
    assert.ok(evidenceCalls.length > evidenceCountBefore, "DECISION_EVIDENCE_PORT.recordOutcomeEvidence must be invoked when registered");
    assert.equal(evidenceCalls[evidenceCalls.length - 1]?.stepKey, "approved");

    await okHttp(DECISION_OUTCOME_CAPABILITIES.recordStep, {
      decisionId: discountDecision.id,
      stepKey: "quote_sent",
      gradedOutcome: "sent",
      validFrom: day2,
      externalRecord: { label: "Quote #Q-900", systemName: "Acme CRM", recordId: "Q-900" },
    }, ada);

    // Record accepted_by_customer via HTTP REST route and contract_signed via MCP!
    const restRecRes = await harness.call(
      "POST",
      `${API}/decisions/${encodeURIComponent(discountDecision.id)}/outcomes/steps`,
      {
        stepKey: "accepted_by_customer",
        gradedOutcome: "accepted",
        validFrom: signingDay,
        externalRecord: { label: "Quote #Q-900 Accepted", systemName: "Acme CRM", recordId: "Q-900", lastSeenStatus: "accepted" },
        reason: "Customer signed acceptance in CRM portal",
      },
      ada,
    );
    assert.equal(restRecRes.status, 200, JSON.stringify(restRecRes.body));
    const acceptedStepBody = restRecRes.body as { step: DecisionOutcomeStepView; ladder: DecisionOutcomeLadderResult };
    assert.ok(acceptedStepBody.step.evidenceId, "evidenceId from DECISION_EVIDENCE_PORT must be stored on outcome step");

    const signedMcp = await okMcp<{ step: DecisionOutcomeStepView; ladder: DecisionOutcomeLadderResult }>(
      DECISION_OUTCOME_CAPABILITIES.recordStep,
      {
        decisionId: discountDecision.id,
        stepKey: "contract_signed",
        gradedOutcome: "stored",
        validFrom: signingDay,
        externalRecord: { label: "Contract #CTR-900", systemName: "DocSign" },
      },
      adaMcp,
    );
    const signingRecordedAt = signedMcp.step.recordedAt!;

    // Mark `paid` as `unknown` (unconfirmed billing check) -> MUST be excluded from completionRate!
    const paidUnknown = await okHttp<{ ladder: DecisionOutcomeLadderResult }>(
      DECISION_OUTCOME_CAPABILITIES.recordStep,
      {
        decisionId: discountDecision.id,
        stepKey: "paid",
        gradedOutcome: "unknown",
        validFrom: signingDay,
        reason: "Billing webhook not received yet",
      },
      ada,
    );
    assert.equal(paidUnknown.ladder.summary.unknownCount, 1);
    assert.equal(paidUnknown.ladder.summary.reachedCount, 4);
    assert.equal(paidUnknown.ladder.summary.knownStepsCount, 4);
    assert.equal(paidUnknown.ladder.summary.completionRate, 1, "Unconfirmed unknown step must be excluded from completion rate");

    // 7 days later: customer withdraws acceptance -> append-only bitemporal reversal via MCP!
    const withdrawnRes = await okMcp<{ withdrawal: DecisionOutcomeStepView; endedValidTo: string; ladder: DecisionOutcomeLadderResult }>(
      DECISION_OUTCOME_CAPABILITIES.withdrawStep,
      {
        decisionId: discountDecision.id,
        stepKey: "accepted_by_customer",
        validFrom: withdrawalDay,
        reason: "Customer withdrew discount acceptance 7 days after signing",
      },
      adaMcp,
    );
    assert.equal(withdrawnRes.withdrawal.status, "withdrawn");
    assert.equal(withdrawnRes.endedValidTo, withdrawalDay);

    // 4a. Live view (asOf: now, knownAt: now) shows `withdrawn` AND exposes withdrawal in review list!
    const liveLadder = await okHttp<DecisionOutcomeLadderResult>(
      DECISION_OUTCOME_CAPABILITIES.list,
      { decisionId: discountDecision.id },
      ada,
    );
    const liveAccepted = liveLadder.steps.find((s) => s.stepKey === "accepted_by_customer")!;
    assert.equal(liveAccepted.status, "withdrawn");
    assert.equal(liveLadder.withdrawals.length, 1);
    assert.equal(liveLadder.withdrawals[0]?.stepKey, "accepted_by_customer");
    assert.match(liveLadder.withdrawals[0]?.reason ?? "", /withdrew discount acceptance/i);

    // 4b. DEC-AT-107 Bitemporal query: "What did we know on the day of signing?" (`knownAt = signingRecordedAt`)
    // MUST STILL answer `"reached"` / `"accepted"`!
    const restHistoricalRes = await harness.call(
      "GET",
      `${API}/decisions/${encodeURIComponent(discountDecision.id)}/outcomes?asOf=${encodeURIComponent(signingDay)}&knownAt=${encodeURIComponent(signingRecordedAt)}`,
      undefined,
      ada,
    );
    assert.equal(restHistoricalRes.status, 200, JSON.stringify(restHistoricalRes.body));
    const historicalLadder = restHistoricalRes.body as DecisionOutcomeLadderResult;
    const histAccepted = historicalLadder.steps.find((s) => s.stepKey === "accepted_by_customer")!;
    assert.equal(histAccepted.status, "reached", "knownAt on signing day MUST still return reached");
    assert.equal(histAccepted.gradedOutcome, "accepted", "knownAt on signing day MUST still return accepted");
    assert.equal(histAccepted.validTo, undefined, "Prior recorded row was NEVER overwritten");

    // 4c. Retrospective valid-time view (`asOf = signingDay`, `knownAt = now`): shows `reached` with `validTo = withdrawalDay`!
    const retroLadder = await okMcp<DecisionOutcomeLadderResult>(
      DECISION_OUTCOME_CAPABILITIES.list,
      { decisionId: discountDecision.id, asOf: signingDay },
      adaMcp,
    );
    const retroAccepted = retroLadder.steps.find((s) => s.stepKey === "accepted_by_customer")!;
    assert.equal(retroAccepted.status, "reached");
    assert.equal(retroAccepted.validTo, withdrawalDay);

    // 4d. Customizable step on the outcome ladder works cleanly too.
    const customStep = await okHttp<{ step: DecisionOutcomeStepView; ladder: DecisionOutcomeLadderResult }>(
      DECISION_OUTCOME_CAPABILITIES.recordStep,
      {
        decisionId: discountDecision.id,
        stepKey: "renewal_onboarded",
        stepOrder: 6,
        label: "Renewal onboarded",
        gradedOutcome: "completed_in_business_terms",
      },
      ada,
    );
    assert.ok(customStep.ladder.steps.some((s) => s.stepKey === "renewal_onboarded" && s.status === "reached"));

    // =========================================================================
    // 5. XSY-BP-AT-03 & XSY-BP-AT-07 — Y.9 Business Outcomes as Highest-Weight Labels
    // =========================================================================
    await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
    const modelConn = await okHttp<{ id: string }>("models.connection.create", {
      preset: "openai-compatible",
      name: "BP77 Model Stub",
      address: stub.url,
      key: STUB_KEY,
    }, ada);
    await okHttp("models.connection.test", { id: modelConn.id }, ada);
    await okHttp("models.default.set", { kind: "chat", model: { connection: modelConn.id, model: "gpt-4.1" } }, ada);
    await turnOnWithDefaults((id, input) => callHttp(id, input, ada), ["copilot.assistant"]);

    // Enable BP54 learning capture on `automation` for organization scope.
    await okHttp("models.learning.policy.set", {
      scopeType: "organization",
      app: "automation",
      structureCapture: true,
      contentCapture: true,
      regionalDutiesConfirmed: true,
    }, ada);

    // Verify N.6 weight table over BOTH HTTP and MCP:
    // `completed_in_business_terms` MUST sit strictly above human confirmation, and `unknown` is excluded!
    const weightTableHttp = await okHttp<{
      highestSignalKind: "completed_in_business_terms";
      excludedGrades: string[];
      entries: N6LabelWeightEntry[];
    }>(
      MODELS_OUTCOME_LABEL_CAPABILITIES.table,
      {},
      ada,
    );
    const weightTableMcp = await okMcp<{
      highestSignalKind: "completed_in_business_terms";
      excludedGrades: string[];
      entries: N6LabelWeightEntry[];
    }>(
      MODELS_OUTCOME_LABEL_CAPABILITIES.table,
      {},
      adaMcp,
    );
    assert.deepEqual(weightTableMcp, weightTableHttp);
    assert.equal(weightTableHttp.highestSignalKind, "completed_in_business_terms");
    assert.ok(weightTableHttp.excludedGrades.includes("unknown"), "unknown must be explicitly excluded from N.6 learning labels");

    const bizEntry = weightTableHttp.entries.find((e) => e.signalKind === "completed_in_business_terms")!;
    const prefEntry = weightTableHttp.entries.find((e) => e.signalKind === "preference_pair")!;
    const detailConfirmEntry = weightTableHttp.entries.find((e) => e.signalKind === "detail_confirm")!;
    const cardConfirmEntry = weightTableHttp.entries.find((e) => e.signalKind === "card_confirm")!;
    assert.ok(bizEntry && prefEntry && detailConfirmEntry && cardConfirmEntry);
    assert.ok(
      bizEntry.numericWeight > prefEntry.numericWeight
      && prefEntry.numericWeight > detailConfirmEntry.numericWeight
      && detailConfirmEntry.numericWeight > cardConfirmEntry.numericWeight,
      `Expected completed_in_business_terms (${bizEntry.numericWeight}) > preference_pair (${prefEntry.numericWeight}) > detail_confirm (${detailConfirmEntry.numericWeight}) > card_confirm (${cardConfirmEntry.numericWeight})`,
    );
    assert.equal(bizEntry.tier, "business_confirmed_highest");
    assert.ok(weightTableHttp.entries.every((e) => (e.signalKind as string) !== "unknown"), "unknown must never appear as a learnable N.6 weight entry");

    // Weeks-later attribution via correlationId (Y.1 + Y.9):
    // 1) Register a leading AI output dated 14 days ago with `correlationId` + `taskId`.
    const weeksLaterCorr = `corr-biz-14d-${randomUUID().slice(0, 8)}`;
    const leadingAiOutputId = `ai-out-${randomUUID().slice(0, 8)}`;
    const leadingTaskId = "task-discount-draft-9001";
    const fourteenDaysAgoMs = Date.now() - 14 * 86_400_000;

    await harness.database.aiFeedback.putOutput({
      workspace: "default",
      outputId: leadingAiOutputId,
      outputKind: "copilot_answer",
      app: "copilot",
      useId: "copilot.chat",
      taskId: leadingTaskId,
      modelId: "gpt-4.1",
      knowledgeSources: [],
      correlationId: weeksLaterCorr,
      recipientUserId: adaId,
      outputTextRedacted: "Recommended 12% discount tier for Horizon Retail.",
      createdAt: fourteenDaysAgoMs,
    });

    // 2) Record a leading stage linked to the same correlationId & decisionId.
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: weeksLaterCorr,
      decisionId: discountDecision.id,
      stepKey: "ai-draft-discount",
      stageTimeClass: "model_processing",
      durationMs: 1100,
      startedAt: new Date(fourteenDaysAgoMs).toISOString(),
      endedAt: new Date(fourteenDaysAgoMs + 1100).toISOString(),
      taskId: leadingTaskId,
      modelUse: "copilot.chat",
    }, ada);

    // 3) 14 days later, ERP confirms invoice paid (`completed_in_business_terms`) on the same correlationId!
    const paidConfirm = await okHttp<{ outcome: OutsideGradedOutcomeRecord }>(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: weeksLaterCorr,
      decisionId: discountDecision.id,
      connectionId: connCreated.id,
      operationId: "invoices.settle",
      gradedOutcome: "completed_in_business_terms",
      receipt: { invoiceId: "INV-900", paidUsd: 120_000 },
    }, ada);

    // Verify automatic attribution via `models.learning.outcomes.list` over HTTP and MCP!
    const attributedHttp = await okHttp<{ labels: AttributedBusinessOutcomeLabel[] }>(
      MODELS_OUTCOME_LABEL_CAPABILITIES.list,
      { correlationId: weeksLaterCorr },
      ada,
    );
    const attributedMcp = await okMcp<{ labels: AttributedBusinessOutcomeLabel[] }>(
      MODELS_OUTCOME_LABEL_CAPABILITIES.list,
      { correlationId: weeksLaterCorr },
      adaMcp,
    );
    assert.equal(attributedHttp.labels.length, 1);
    assert.equal(attributedMcp.labels.length, 1);
    const label = attributedHttp.labels[0]!;
    assert.equal(label.outcomeId, paidConfirm.outcome.id);
    assert.equal(label.weightTier, "business_confirmed_highest");
    assert.equal(label.numericWeight, 100);
    assert.equal(label.decisionId, discountDecision.id);
    assert.ok(label.attributedAiOutputIds.includes(leadingAiOutputId), "Must attribute back to leading AI output via correlationId");
    assert.ok(label.attributedTaskIds.includes(leadingTaskId), "Must attribute back to leading task via correlationId");
    assert.ok(label.lagDays >= 13.5, `Expected ~14-day lag attribution, got ${label.lagDays} days`);
    assert.ok(label.captureIds.length >= 1, "Must record highest-weight learning capture");

    // Record an `unknown` outcome on another correlationId and verify STRICT exclusion from attribution & eval sets!
    const unknownCorr = `corr-unknown-excl-${randomUUID().slice(0, 8)}`;
    const unknownOutcome = await okHttp<{ outcome: OutsideGradedOutcomeRecord }>(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: unknownCorr,
      connectionId: connCreated.id,
      operationId: "invoices.settle",
      gradedOutcome: "unknown",
    }, ada);

    const attrUnknown = await callHttp(
      MODELS_OUTCOME_LABEL_CAPABILITIES.attribute,
      { outcomeId: unknownOutcome.outcome.id },
      ada,
    );
    assert.equal(attrUnknown.status, 400, "models.learning.outcomes.attribute MUST refuse unknown graded outcomes");
    assert.match(JSON.stringify(attrUnknown.body), /excluded/i);

    const attrListUnknown = await okHttp<{ labels: AttributedBusinessOutcomeLabel[] }>(
      MODELS_OUTCOME_LABEL_CAPABILITIES.list,
      { correlationId: unknownCorr },
      ada,
    );
    assert.equal(attrListUnknown.labels.length, 0, "unknown outcomes MUST NEVER appear in attributed learning labels");

    // Build an L.5 eval_set dataset release via BP54:
    // - `completed_in_business_terms` capture IS included with numericWeight: 100
    // - `unknown` outcome is STRICTLY excluded!
    const evalDataset = await okHttp<{ id: string }>("models.learning.dataset.create", {
      name: "BP77 Business Outcomes Eval Set",
      kinds: ["eval_set"],
      apps: ["automation"],
    }, ada);
    const evalRelease = await okHttp<{ id: string; stats: { includedCount: number } }>("models.learning.release.build", {
      datasetId: evalDataset.id,
    }, ada);
    assert.ok(evalRelease.stats.includedCount >= 1, "eval_set release must include confirmed completed_in_business_terms sample");

    const reviewSamples = await okHttp<{ samples: { payload: { metadata?: Record<string, unknown> } }[] }>(
      "models.learning.sample.list",
      { releaseId: evalRelease.id },
      ada,
    );
    assert.ok(
      reviewSamples.samples.some((s) =>
        s.payload.metadata?.labelKind === "completed_in_business_terms"
        && s.payload.metadata?.numericWeight === 100,
      ),
      "eval_set must include business-confirmed highest-weight sample (numericWeight: 100)",
    );
    assert.ok(
      reviewSamples.samples.every((s) => !JSON.stringify(s.payload).includes(unknownCorr) && !JSON.stringify(s.payload).includes("graded_outcome:unknown")),
      "unknown outcome must be STRICTLY excluded from eval_set samples",
    );

    // =========================================================================
    // 6. Verify ALL 4 declared BP77 events landed in outbox!
    // =========================================================================
    const outboxEvents = await harness.database.work.outbox.list({ workspace: "default", limit: 500 });
    const eventTypes = new Set(outboxEvents.map((e) => e.type));
    assert.ok(eventTypes.has(OUTCOMES_STAGES_EVENTS.stageRecorded), "automation.stage.recorded must be published");
    assert.ok(eventTypes.has(OUTCOMES_STAGES_EVENTS.outcomeGraded), "automation.outcome.graded must be published");
    assert.ok(eventTypes.has(OUTCOMES_STAGES_EVENTS.outcomeStepRecorded), "decisions.outcome.stepRecorded must be published");
    assert.ok(eventTypes.has(OUTCOMES_STAGES_EVENTS.outcomeStepWithdrawn), "decisions.outcome.stepWithdrawn must be published");

    // =========================================================================
    // 7. Adversarial Security, S.1 Privacy, Bitemporal Races & Hardening Regressions
    // =========================================================================

    // --- Finding #12: MCP step records actorKind="agent" & provenance wasGeneratedBy.kind="outside_agent" ---
    assert.equal(signedMcp.step.actorKind, "agent", "MCP-recorded outcome step must have actorKind='agent'");
    const signedEvidence = evidenceCalls.find((c) => c.decisionId === discountDecision.id && c.stepKey === "contract_signed");
    assert.equal(signedEvidence?.wasGeneratedBy?.kind, "outside_agent", "MCP step provenance must be outside_agent");

    // --- Finding #5 (withdrawal evidence non-zero-width): validTo MUST be omitted on withdrawal evidence ---
    const withdrawEvidence = evidenceCalls.find(
      (c) => c.decisionId === discountDecision.id && c.stepKey === "accepted_by_customer" && c.gradedOutcome === "unknown",
    );
    assert.ok(withdrawEvidence?.validFrom, "Withdrawal evidence must carry validFrom");
    assert.equal(withdrawEvidence?.validTo, undefined, "Withdrawal evidence must omit validTo (never zero-width validFrom===validTo)");

    // --- Finding #7: Double-withdrawal on already-withdrawn step MUST fail with 409 conflict (never duplicate!) ---
    const secondWithdraw = await callHttp(DECISION_OUTCOME_CAPABILITIES.withdrawStep, {
      decisionId: discountDecision.id,
      stepKey: "accepted_by_customer",
      reason: "Duplicate withdrawal attempt",
    }, ada);
    assert.equal(secondWithdraw.status, 409, `Double withdrawal must fail with 409 conflict (got ${secondWithdraw.status}): ${JSON.stringify(secondWithdraw.body)}`);
    const afterDoubleWithdraw = await okHttp<DecisionOutcomeLadderResult>(
      DECISION_OUTCOME_CAPABILITIES.list,
      { decisionId: discountDecision.id },
      ada,
    );
    assert.equal(afterDoubleWithdraw.withdrawals.length, 1, "Double withdrawal must never duplicate withdrawals");

    // --- Finding #4: REST routes dispatch through CapabilityRegistry (AJV schema + audited: true) ---
    const restBadPayload = await harness.call(
      "POST",
      `${API}/decisions/${encodeURIComponent(discountDecision.id)}/outcomes/steps`,
      { stepKey: "approved", unknownInjectedProp: true },
      ada,
    );
    assert.equal(restBadPayload.status, 400, "REST outcome step route must enforce AJV additionalProperties=false via CapabilityRegistry");
    const restAuditRecords = await harness.database.work.audit.list({
      workspace: "default",
      capability: DECISION_OUTCOME_CAPABILITIES.recordStep,
      limit: 20,
    });
    assert.ok(restAuditRecords.length >= 1, "REST decisions.outcome.recordStep must write audit records via CapabilityRegistry pipeline");

    // --- Finding #1: No blanket admin bypass AND no stale `createdBy` bypass on Outcome Ladders ---
    const bobPrivate = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Private team staffing decision (no admin participant)",
      typeId: "customer_discount",
      deciderIds: [bobId],
      informedIds: [carolId],
    }, bob);

    // Org owner/admin `ada` is NOT a participant -> MUST get 404 on list, recordStep, withdrawStep, AND REST route!
    const adaReadPrivate = await callHttp(DECISION_OUTCOME_CAPABILITIES.list, { decisionId: bobPrivate.id }, ada);
    assert.equal(adaReadPrivate.status, 404, "Org admin who is not a participant must NOT read private outcome ladder");
    const adaRestPrivate = await harness.call("GET", `${API}/decisions/${encodeURIComponent(bobPrivate.id)}/outcomes`, undefined, ada);
    assert.equal(adaRestPrivate.status, 404, "REST route must also refuse non-participant org admin");
    const adaRecordPrivate = await callHttp(DECISION_OUTCOME_CAPABILITIES.recordStep, {
      decisionId: bobPrivate.id,
      stepKey: "approved",
      gradedOutcome: "accepted",
    }, ada);
    assert.equal(adaRecordPrivate.status, 404, "Non-participant org admin must NOT write private outcome ladder");

    // Read-only `informed` participant `carol` CAN read, CANNOT write or withdraw!
    const carolReadPrivate = await okHttp<DecisionOutcomeLadderResult>(DECISION_OUTCOME_CAPABILITIES.list, { decisionId: bobPrivate.id }, carol);
    assert.equal(carolReadPrivate.decisionId, bobPrivate.id);
    const carolWritePrivate = await callHttp(DECISION_OUTCOME_CAPABILITIES.recordStep, {
      decisionId: bobPrivate.id,
      stepKey: "approved",
      gradedOutcome: "accepted",
    }, carol);
    assert.equal(carolWritePrivate.status, 403, "Read-only informed viewer must NOT record outcome steps");

    // Transfer ownership away from creator `bob` to `grace`, removing `bob` from all live participant lists
    // while `bob` remains in `createdBy` -> stale `createdBy` MUST get 404!
    const storedBobPrivate = await harness.database.decisions.getDecision("default", bobPrivate.id);
    assert.ok(storedBobPrivate);
    await harness.database.decisions.putDecision({
      ...storedBobPrivate,
      ownerId: graceId,
      deciderIds: [graceId],
      consultedIds: [],
      informedIds: [carolId],
      version: storedBobPrivate.version + 1,
    });
    const staleCreatorRead = await callHttp(DECISION_OUTCOME_CAPABILITIES.list, { decisionId: bobPrivate.id }, bob);
    assert.equal(staleCreatorRead.status, 404, "Stale createdBy user removed from decision participants must NOT access outcome ladder");
    const newOwnerRead = await okHttp<DecisionOutcomeLadderResult>(DECISION_OUTCOME_CAPABILITIES.list, { decisionId: bobPrivate.id }, grace);
    assert.equal(newOwnerRead.decisionId, bobPrivate.id);

    // --- Finding #5: `sourceAnchor` fail-closed write check, live read masking, and evidencePort error propagation ---
    const privateAdaDoc = await okHttp<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "BP77 Private Pricing Doc",
    }, ada);
    const sharedWithGrace = await okHttp<DecisionRecord>("decisions.decision.create", {
      question: "Shared pricing review with private source doc",
      typeId: "customer_discount",
      deciderIds: [adaId],
      consultedIds: [graceId],
    }, ada);

    // Grace tries to attach Ada's private Drive doc as sourceAnchor -> 403!
    const graceAttachUnreadable = await callHttp(DECISION_OUTCOME_CAPABILITIES.recordStep, {
      decisionId: sharedWithGrace.id,
      stepKey: "approved",
      gradedOutcome: "accepted",
      sourceAnchor: {
        resource: { workspace: "default", type: "drive.file", id: privateAdaDoc.id },
        anchor: { kind: "file" },
      },
    }, grace);
    assert.equal(graceAttachUnreadable.status, 403, "Unreadable sourceAnchor must be rejected fail-closed");

    // Cross-workspace sourceAnchor -> 403!
    const crossWsAnchor = await callHttp(DECISION_OUTCOME_CAPABILITIES.recordStep, {
      decisionId: sharedWithGrace.id,
      stepKey: "approved",
      gradedOutcome: "accepted",
      sourceAnchor: {
        resource: { workspace: "other-org", type: "drive.file", id: privateAdaDoc.id },
        anchor: { kind: "file" },
      },
    }, ada);
    assert.equal(crossWsAnchor.status, 403, "Cross-workspace sourceAnchor must be rejected");

    // Ada attaches her private Drive doc -> Ada sees sourceAnchor, Grace sees it masked (`undefined`)!
    await okHttp(DECISION_OUTCOME_CAPABILITIES.recordStep, {
      decisionId: sharedWithGrace.id,
      stepKey: "approved",
      gradedOutcome: "accepted",
      sourceAnchor: {
        resource: { workspace: "default", type: "drive.file", id: privateAdaDoc.id },
        anchor: { kind: "file" },
      },
    }, ada);
    const adaSharedLadder = await okHttp<DecisionOutcomeLadderResult>(DECISION_OUTCOME_CAPABILITIES.list, { decisionId: sharedWithGrace.id }, ada);
    const graceSharedLadder = await okHttp<DecisionOutcomeLadderResult>(DECISION_OUTCOME_CAPABILITIES.list, { decisionId: sharedWithGrace.id }, grace);
    assert.equal(adaSharedLadder.steps.find((s) => s.stepKey === "approved")?.sourceAnchor?.resource.id, privateAdaDoc.id);
    assert.equal(graceSharedLadder.steps.find((s) => s.stepKey === "approved")?.sourceAnchor, undefined, "Unreadable sourceAnchor must be masked on read");

    // Evidence port WorkspaceError propagation (sentinel `forbidden_evidence_probe` throws 403)!
    const evidenceErr = await callHttp(DECISION_OUTCOME_CAPABILITIES.recordStep, {
      decisionId: sharedWithGrace.id,
      stepKey: "forbidden_evidence_probe",
      gradedOutcome: "accepted",
    }, ada);
    assert.equal(evidenceErr.status, 403, "WorkspaceError from DECISION_EVIDENCE_PORT must propagate instead of being swallowed");

    // --- Finding #2 & #6: Write/read authorization, AIOps incident gating & redaction, duplicate `input.id` 409 ---
    // Unprivileged member `bob` cannot record or read org-wide stages or outcomes!
    assert.equal((await callHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: "unauth-stage",
      stepKey: "step",
      stageTimeClass: "outside_call",
      durationMs: 100,
    }, bob)).status, 403, "Unprivileged member must NOT record org-wide stage timings");
    assert.equal((await callHttp(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: "unauth-outcome",
      connectionId: connCreated.id,
      operationId: "invoices.settle",
      gradedOutcome: "completed_in_business_terms",
    }, bob)).status, 403, "Unprivileged member must NOT fabricate org-wide graded outcomes");
    assert.equal((await callHttp(AUTOMATION_STAGE_CAPABILITIES.summary, {}, bob)).status, 403, "Unprivileged member must NOT read org-wide stage summary");
    assert.equal((await callHttp(AUTOMATION_OUTCOME_CAPABILITIES.list, {}, bob)).status, 403, "Unprivileged member must NOT list org-wide outcomes");
    assert.equal((await callHttp(AUTOMATION_OUTCOME_CAPABILITIES.summary, {}, bob)).status, 403, "Unprivileged member must NOT summarize org-wide outcomes");
    assert.equal((await callHttp(MODELS_OUTCOME_LABEL_CAPABILITIES.list, {}, bob)).status, 403, "Non-admin must NOT list attributed business outcome labels");
    assert.equal((await callHttp(MODELS_OUTCOME_LABEL_CAPABILITIES.attribute, { outcomeId: paidConfirm.outcome.id }, bob)).status, 403, "Non-admin must NOT invoke models.learning.outcomes.attribute");

    // Non-participant admin `ada` cannot inspect stages/outcomes scoped to `bobPrivate` (now owned by `grace`)!
    assert.equal((await callHttp(AUTOMATION_STAGE_CAPABILITIES.summary, { decisionId: bobPrivate.id }, ada)).status, 404);
    assert.equal((await callHttp(AUTOMATION_OUTCOME_CAPABILITIES.list, { decisionId: bobPrivate.id }, ada)).status, 404);

    // Unprivileged decision owner `grace` recording `outside_error` on her OWN decision:
    // - succeeds (200),
    // - does NOT create a new AIOps incident (incident count stays unchanged!),
    // - receives NO `aiopsIncidentId`!
    const incidentsBeforeGrace = (await okHttp<unknown[]>("admin.incident.list", {}, ada)).length;
    const graceOwnStage = await okHttp<{ stage: ProcessStageTimingRecord; aiopsIncidentId?: string }>(
      AUTOMATION_STAGE_CAPABILITIES.record,
      {
        correlationId: `corr-grace-own-${randomUUID().slice(0, 8)}`,
        decisionId: bobPrivate.id,
        stepKey: "grace-outside-step",
        stageTimeClass: "outside_call",
        failureClass: "outside_error",
        durationMs: 300,
      },
      grace,
    );
    const incidentsAfterGrace = (await okHttp<unknown[]>("admin.incident.list", {}, ada)).length;
    assert.equal(incidentsAfterGrace, incidentsBeforeGrace, "Unprivileged decision editor must NOT create P1 AIOps incidents");
    assert.equal(graceOwnStage.aiopsIncidentId, undefined, "Unprivileged caller must never receive aiopsIncidentId");

    // Admin `ada` records an `outside_error` on `sharedWithGrace` -> creates/correlates an AIOps incident,
    // visible to `ada` in decision summary, but STRIPPED (`[]`) for non-AIOps participant `grace`!
    const adaSharedOutside = await okHttp<{ aiopsIncidentId?: string }>(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: `corr-shared-aiops-${randomUUID().slice(0, 8)}`,
      decisionId: sharedWithGrace.id,
      stepKey: "erp-shared-fail",
      stageTimeClass: "outside_call",
      failureClass: "outside_error",
      durationMs: 500,
      httpStatus: 503,
    }, ada);
    assert.ok(adaSharedOutside.aiopsIncidentId);
    const adaSharedSummary = await okHttp<ProcessStageSummary>(AUTOMATION_STAGE_CAPABILITIES.summary, { decisionId: sharedWithGrace.id }, ada);
    const graceSharedSummary = await okHttp<ProcessStageSummary>(AUTOMATION_STAGE_CAPABILITIES.summary, { decisionId: sharedWithGrace.id }, grace);
    assert.ok(adaSharedSummary.aiOpsRouting.incidentIds.includes(adaSharedOutside.aiopsIncidentId));
    assert.deepEqual(graceSharedSummary.aiOpsRouting.incidentIds, [], "Non-AIOps participant must have aiOpsRouting.incidentIds redacted");

    // Duplicate `input.id` MUST fail with 409 conflict (no silent overwrite via ON CONFLICT DO UPDATE)!
    const fixedStageId = `fixed-stage-${randomUUID().slice(0, 8)}`;
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      id: fixedStageId,
      correlationId: `corr-dup-stage-${randomUUID().slice(0, 8)}`,
      stepKey: "orig-step",
      stageTimeClass: "model_processing",
      durationMs: 123,
    }, ada);
    const dupStageRes = await callHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      id: fixedStageId,
      correlationId: `corr-dup-stage-${randomUUID().slice(0, 8)}`,
      stepKey: "overwritten-step",
      stageTimeClass: "queued",
      durationMs: 999,
    }, ada);
    assert.equal(dupStageRes.status, 409, "Duplicate stage input.id must fail with 409 conflict");

    const fixedOutcomeId = `fixed-outcome-${randomUUID().slice(0, 8)}`;
    await okHttp(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      id: fixedOutcomeId,
      correlationId: `corr-dup-out-${randomUUID().slice(0, 8)}`,
      connectionId: connCreated.id,
      operationId: "invoices.settle",
      gradedOutcome: "accepted",
    }, ada);
    const dupOutcomeRes = await callHttp(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      id: fixedOutcomeId,
      correlationId: `corr-dup-out-${randomUUID().slice(0, 8)}`,
      connectionId: connCreated.id,
      operationId: "invoices.settle",
      gradedOutcome: "completed_in_business_terms",
    }, ada);
    assert.equal(dupOutcomeRes.status, 409, "Duplicate outcome input.id must fail with 409 conflict");

    // Non-admin decision owner `grace` CANNOT supersede an existing org-wide outcome by reusing its correlationId!
    const hijackOutcome = await callHttp(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: weeksLaterCorr,
      decisionId: bobPrivate.id,
      connectionId: connCreated.id,
      operationId: "invoices.settle",
      gradedOutcome: "unknown",
    }, grace);
    assert.equal(hijackOutcome.status, 403, "Non-admin decision editor must NOT supersede another process's genuine outcome");

    // --- Finding #10: `aiAttempts` MUST NOT be diluted by non-AI stage carrying `modelUse` ---
    const dilutionCorr = `corr-no-dilution-${randomUUID().slice(0, 8)}`;
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: dilutionCorr,
      stepKey: "human-review-tagged",
      stageTimeClass: "waiting_for_person",
      durationMs: 12000,
      modelUse: "copilot.chat",
    }, ada);
    const dilutionSum = await okHttp<ProcessStageSummary>(AUTOMATION_STAGE_CAPABILITIES.summary, { correlationId: dilutionCorr }, ada);
    assert.equal(dilutionSum.llmOpsQuality.aiAttempts, 0, "waiting_for_person with modelUse tag must NOT dilute aiAttempts");

    // --- Finding #9: `automation.outcomes.summary` scoped per `processId` & `departmentId` ---
    const procACorr = `corr-proc-a-${randomUUID().slice(0, 8)}`;
    const procBCorr = `corr-proc-b-${randomUUID().slice(0, 8)}`;
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: procACorr,
      stepKey: "proc-a-step",
      stageTimeClass: "outside_call",
      durationMs: 200,
      processId: "proc-alpha",
      departmentId: bigDept.id,
    }, ada);
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: procBCorr,
      stepKey: "proc-b-step",
      stageTimeClass: "outside_call",
      durationMs: 200,
      processId: "proc-beta",
      departmentId: bigDept.id,
    }, ada);
    await okHttp(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: procACorr,
      connectionId: connCreated.id,
      operationId: "invoices.settle",
      gradedOutcome: "completed_in_business_terms",
    }, ada);
    await okHttp(AUTOMATION_OUTCOME_CAPABILITIES.record, {
      correlationId: procBCorr,
      connectionId: connCreated.id,
      operationId: "invoices.settle",
      gradedOutcome: "unknown",
    }, ada);
    const procASum = await okHttp<GradedOutcomeSummary>(AUTOMATION_OUTCOME_CAPABILITIES.summary, { processId: "proc-alpha" }, ada);
    assert.equal(procASum.totalOutcomes, 1, "processId filter must return ONLY proc-alpha outcomes");
    assert.equal(procASum.byGrade.completed_in_business_terms, 1);
    assert.equal(procASum.unknownCount, 0);
    const smallDeptOutcomeSum = await okHttp<GradedOutcomeSummary>(AUTOMATION_OUTCOME_CAPABILITIES.summary, { departmentId: smallDept.id }, ada);
    assert.equal(smallDeptOutcomeSum.totalOutcomes, 0, "Small department outcome summary must be S.1 suppressed");

    // --- Finding #3: ALL Part S.1 minimum group size & complementary suppression bypasses closed ---
    // 3a. Combined-filter narrowing exclusively to smallDept (2 members < 5) -> suppressed!
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: `corr-small-narrow-${randomUUID().slice(0, 8)}`,
      stepKey: "narrow-step",
      stageTimeClass: "model_processing",
      durationMs: 500,
      modelUse: "bp77.narrow.small.only",
      departmentId: smallDept.id,
    }, ada);
    const narrowSmallSum = await okHttp<ProcessStageSummary>(
      AUTOMATION_STAGE_CAPABILITIES.summary,
      { modelUse: "bp77.narrow.small.only" },
      ada,
    );
    assert.equal(narrowSmallSum.suppressed, true, "Combined filter narrowing exclusively to <5 department must be suppressed");
    assert.equal(narrowSmallSum.totalStages, 0);

    // 3b. Org-wide `< minGroupSize` (3 active members < 5) -> top-level summary suppressed!
    await harness.organization("org-tiny-s1", "Tiny Org S1");
    const t1 = await harness.person("tiny1", "owner", "org-tiny-s1");
    await harness.person("tiny2", "member", "org-tiny-s1");
    await harness.person("tiny3", "member", "org-tiny-s1");
    await okHttp("admin.setting.change", { key: "organization.privacy.minimumGroupSize", value: 5, expectedVersion: 0 }, t1);
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: "tiny-corr",
      stepKey: "tiny-step",
      stageTimeClass: "model_processing",
      durationMs: 250,
    }, t1);
    const tinyOrgSum = await okHttp<ProcessStageSummary>(AUTOMATION_STAGE_CAPABILITIES.summary, {}, t1);
    assert.equal(tinyOrgSum.suppressed, true, "Org with <5 active members must suppress top-level stage summary");
    assert.equal(tinyOrgSum.totalStages, 0);

    // 3c. Total-minus-single-department subtraction (org-sub: big 5 + small 2 = 7):
    // Org total is safe (>=5), BOTH `groupByDepartment` AND single-department `departmentId: big` MUST be suppressed!
    await harness.organization("org-sub-s1", "Subtraction Org S1");
    const subOwner = await harness.person("sub1", "owner", "org-sub-s1");
    await okHttp("admin.setting.change", { key: "organization.privacy.minimumGroupSize", value: 5, expectedVersion: 0 }, subOwner);
    const subMemberIds: string[] = [await getUserId(subOwner)];
    for (let i = 2; i <= 7; i += 1) {
      const h = await harness.person(`sub${i}`, "member", "org-sub-s1");
      subMemberIds.push(await getUserId(h));
    }
    const subBigDept = await okHttp<{ id: string }>("organization.department.create", { name: "SubBig" }, subOwner);
    const subSmallDept = await okHttp<{ id: string }>("organization.department.create", { name: "SubSmall" }, subOwner);
    for (const uid of subMemberIds.slice(0, 5)) {
      await okHttp("organization.member.departments.set", { userId: uid, primaryDepartmentId: subBigDept.id }, subOwner);
    }
    for (const uid of subMemberIds.slice(5, 7)) {
      await okHttp("organization.member.departments.set", { userId: uid, primaryDepartmentId: subSmallDept.id }, subOwner);
    }
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: "sub-corr",
      stepKey: "sub-big-step",
      stageTimeClass: "model_processing",
      durationMs: 400,
      departmentId: subBigDept.id,
    }, subOwner);
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: "sub-corr",
      stepKey: "sub-small-step",
      stageTimeClass: "model_processing",
      durationMs: 600,
      departmentId: subSmallDept.id,
    }, subOwner);
    const subOrgTotal = await okHttp<ProcessStageSummary>(AUTOMATION_STAGE_CAPABILITIES.summary, { groupByDepartment: true }, subOwner);
    assert.notEqual(subOrgTotal.suppressed, true, "Org total of 7 active members must remain visible");
    assert.equal(subOrgTotal.byDepartment?.find((d) => d.departmentId === subBigDept.id)?.suppressed, true, "Complementary suppression must suppress SubBig (7-5=2<5)");
    assert.equal(subOrgTotal.byDepartment?.find((d) => d.departmentId === subSmallDept.id)?.suppressed, true);
    const subSingleBig = await okHttp<ProcessStageSummary>(AUTOMATION_STAGE_CAPABILITIES.summary, { departmentId: subBigDept.id }, subOwner);
    assert.equal(subSingleBig.suppressed, true, "Single-department query for SubBig must ALSO be complementarily suppressed");

    // 3d. Parent-minus-child subtraction (org-tree: parent = childBig(5) + childSmall(2), plus otherBig(5) = 12):
    // `parent` & `otherBig` stay visible; `childSmall` AND `childBig` are BOTH suppressed!
    await harness.organization("org-tree-s1", "Tree Org S1");
    const treeOwner = await harness.person("tree1", "owner", "org-tree-s1");
    await okHttp("admin.setting.change", { key: "organization.privacy.minimumGroupSize", value: 5, expectedVersion: 0 }, treeOwner);
    const treeMemberIds: string[] = [await getUserId(treeOwner)];
    for (let i = 2; i <= 12; i += 1) {
      const h = await harness.person(`tree${i}`, "member", "org-tree-s1");
      treeMemberIds.push(await getUserId(h));
    }
    const parentDept = await okHttp<{ id: string }>("organization.department.create", { name: "DivisionA" }, treeOwner);
    const childBig = await okHttp<{ id: string }>("organization.department.create", { name: "ChildBig", parentId: parentDept.id }, treeOwner);
    const childSmall = await okHttp<{ id: string }>("organization.department.create", { name: "ChildSmall", parentId: parentDept.id }, treeOwner);
    const otherBig = await okHttp<{ id: string }>("organization.department.create", { name: "DivisionB" }, treeOwner);
    for (const uid of treeMemberIds.slice(0, 5)) {
      await okHttp("organization.member.departments.set", { userId: uid, primaryDepartmentId: childBig.id }, treeOwner);
    }
    for (const uid of treeMemberIds.slice(5, 7)) {
      await okHttp("organization.member.departments.set", { userId: uid, primaryDepartmentId: childSmall.id }, treeOwner);
    }
    for (const uid of treeMemberIds.slice(7, 12)) {
      await okHttp("organization.member.departments.set", { userId: uid, primaryDepartmentId: otherBig.id }, treeOwner);
    }
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: "tree-corr",
      stepKey: "tree-cb",
      stageTimeClass: "model_processing",
      durationMs: 300,
      departmentId: childBig.id,
    }, treeOwner);
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: "tree-corr",
      stepKey: "tree-cs",
      stageTimeClass: "model_processing",
      durationMs: 300,
      departmentId: childSmall.id,
    }, treeOwner);
    await okHttp(AUTOMATION_STAGE_CAPABILITIES.record, {
      correlationId: "tree-corr",
      stepKey: "tree-ob",
      stageTimeClass: "model_processing",
      durationMs: 300,
      departmentId: otherBig.id,
    }, treeOwner);
    const treeSum = await okHttp<ProcessStageSummary>(AUTOMATION_STAGE_CAPABILITIES.summary, { groupByDepartment: true }, treeOwner);
    assert.equal(treeSum.byDepartment?.find((d) => d.departmentId === parentDept.id)?.suppressed, false);
    assert.equal(treeSum.byDepartment?.find((d) => d.departmentId === otherBig.id)?.suppressed, false);
    assert.equal(treeSum.byDepartment?.find((d) => d.departmentId === childSmall.id)?.suppressed, true);
    assert.equal(treeSum.byDepartment?.find((d) => d.departmentId === childBig.id)?.suppressed, true, "Parent-minus-child suppression must suppress ChildBig");
    const singleChildBig = await okHttp<ProcessStageSummary>(AUTOMATION_STAGE_CAPABILITIES.summary, { departmentId: childBig.id }, treeOwner);
    assert.equal(singleChildBig.suppressed, true, "Single-department query for ChildBig must also be suppressed");

    // --- Finding #11: Block spoofable label:/label_weight:/weight_score: prefixes in models.learning.capture.record ---
    const spoofLabel = await callHttp("models.learning.capture.record", {
      kind: "ai_outcome",
      app: "automation",
      outcome: "accepted",
      objectTypes: ["label:completed_in_business_terms"],
    }, bob);
    assert.equal(spoofLabel.status, 400, "Spoofed label: prefix in models.learning.capture.record must be rejected");
    const spoofWeight = await callHttp("models.learning.capture.record", {
      kind: "ai_outcome",
      app: "automation",
      outcome: "accepted",
      objectTypes: ["weight_score:100"],
    }, bob);
    assert.equal(spoofWeight.status, 400, "Spoofed weight_score: prefix in models.learning.capture.record must be rejected");

    // --- Finding #8: True idempotency, departmentId population, primaryUserId opt-out & structureCapture=false ---
    // 8a. Repeated calls to `models.learning.outcomes.attribute` MUST reuse exact same captureIds (zero duplicates)!
    const reAttr1 = await okHttp<{ attributed: boolean; label: AttributedBusinessOutcomeLabel }>(
      MODELS_OUTCOME_LABEL_CAPABILITIES.attribute,
      { outcomeId: paidConfirm.outcome.id },
      ada,
    );
    const reAttr2 = await okHttp<{ attributed: boolean; label: AttributedBusinessOutcomeLabel }>(
      MODELS_OUTCOME_LABEL_CAPABILITIES.attribute,
      { outcomeId: paidConfirm.outcome.id },
      ada,
    );
    assert.deepEqual(reAttr1.label.captureIds, label.captureIds, "Re-attributing same outcome must be idempotent");
    assert.deepEqual(reAttr2.label.captureIds, label.captureIds, "Repeated attribution must never create duplicate captures");

    // Verify `departmentId` was populated on Ada's attributed capture (Ada belongs to bigDept)!
    const autoCaptures = await harness.database.learning.listCaptures("default", { app: "automation", limit: 200 });
    const paidCap = autoCaptures.find((c) => c.id === label.captureIds[0]);
    assert.equal(paidCap?.departmentId, bigDept.id, "Attributed business-outcome capture must populate contributor departmentId");

    // 8b. Primary contributor (`grace`) opts out -> Ada recording `completed_in_business_terms` on Grace's AI output
    // MUST refuse attribution (`contributor_opted_out`) and write ZERO captures!
    await okHttp("models.learning.optout.set", { structureOptOut: true }, grace);
    const optOutCorr = `corr-grace-optout-${randomUUID().slice(0, 8)}`;
    await harness.database.aiFeedback.putOutput({
      workspace: "default",
      outputId: `ai-out-grace-${randomUUID().slice(0, 8)}`,
      outputKind: "copilot_answer",
      app: "copilot",
      useId: "copilot.chat",
      modelId: "gpt-4.1",
      knowledgeSources: [],
      correlationId: optOutCorr,
      recipientUserId: graceId,
      outputTextRedacted: "Grace draft output",
      createdAt: Date.now() - 86_400_000,
    });
    const optOutRec = await okHttp<{ outcome: OutsideGradedOutcomeRecord; labelAttribution?: { attributed: boolean; reason?: string } }>(
      AUTOMATION_OUTCOME_CAPABILITIES.record,
      {
        correlationId: optOutCorr,
        connectionId: connCreated.id,
        operationId: "invoices.settle",
        gradedOutcome: "completed_in_business_terms",
      },
      ada,
    );
    assert.equal(optOutRec.labelAttribution?.attributed, false, "Opted-out contributor's AI output must NOT be attributed for learning");
    assert.equal(optOutRec.labelAttribution?.reason, "contributor_opted_out");

    // 8c. Disabling `structureCapture: false` on `automation` policy blocks attribution cleanly!
    await okHttp("models.learning.policy.set", {
      scopeType: "organization",
      app: "automation",
      structureCapture: false,
      contentCapture: false,
    }, ada);
    const disabledCorr = `corr-policy-off-${randomUUID().slice(0, 8)}`;
    const policyOffRec = await okHttp<{ labelAttribution?: { attributed: boolean; reason?: string } }>(
      AUTOMATION_OUTCOME_CAPABILITIES.record,
      {
        correlationId: disabledCorr,
        connectionId: connCreated.id,
        operationId: "invoices.settle",
        gradedOutcome: "completed_in_business_terms",
      },
      ada,
    );
    assert.equal(policyOffRec.labelAttribution?.attributed, false);
    assert.equal(policyOffRec.labelAttribution?.reason, "capture_disabled_by_policy");
  });
}
