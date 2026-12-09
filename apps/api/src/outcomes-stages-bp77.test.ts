import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, test, type TestContext } from "node:test";
import { API, type Session } from "@open-workspace/core/api";
import { toolName, type CatalogEntry } from "@open-workspace/core/capability";
import type { DecisionRecord, EvidenceItem } from "@open-workspace/core/decisions";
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
          evidenceCalls.push({
            decisionId: input.decisionId,
            stepKey: input.stepKey,
            gradedOutcome: input.gradedOutcome,
            ...(input.summary ? { summary: input.summary } : {}),
            ...(input.validFrom ? { validFrom: input.validFrom } : {}),
            ...(input.validTo ? { validTo: input.validTo } : {}),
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
  });
}
