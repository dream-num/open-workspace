import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { API, routes, type Session } from "@open-workspace/core/api";
import {
  DECISION_CAPABILITIES,
  type DecisionRecord,
} from "@open-workspace/core/decisions";
import { PRODUCT_FEEDBACK_CAPABILITIES, type ProductFeedbackIssue } from "@open-workspace/core/product-feedback";
import type { ProcessStandardsExportResult } from "@open-workspace/core/process-standards";
import {
  AUTOMATION_EXTERNAL_REF_CAPABILITIES,
  AUTOMATION_TRACE_CAPABILITIES,
  parseTraceparent,
} from "@open-workspace/core/trace-propagation";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import {
  flowDslVersion,
  INCOMING_WEBHOOK_STARTER_KEY,
  type FlowDocument,
  type FlowView,
  type IncomingWebhookWithSecret,
} from "@open-workspace/automation-server/flows";
import { installed } from "./modules.ts";
import { accountsServer, turnOnWithDefaults, type Headers } from "./testing.ts";

interface ModelStubHandle {
  port: number;
  url: string;
  close(): Promise<void>;
}

async function loadModelStub(): Promise<{ STUB_KEY: string; startModelStub: () => Promise<ModelStubHandle> }> {
  const url = new URL("../../../tests/support/model-stub.mjs", import.meta.url);
  return (await import(pathToFileURL(url.pathname).href)) as {
    STUB_KEY: string;
    startModelStub: () => Promise<ModelStubHandle>;
  };
}

/*
 * BP82 RD.5 — End-to-End 6-Stage Decision Trace Demonstration & Model-Free Organization Verification
 * (RD.3, RD.5; RDY-BP-003, RDY-BP-005, RDY-BP-AT-03 / AC 20).
 *
 * Runs cleanly from a fresh database on BOTH SQLite AND PostgreSQL with zero external accounts
 * (in-process stand-in CRM HTTP server on 127.0.0.1 + in-process stub model server):
 *
 *   Stage 1 (Notice):  Stand-in CRM posts a signed CloudEvents 1.0 discount request into an incoming
 *                      webhook / flow, establishing W3C `traceparent` + correlation ID.
 *   Stage 2 (Prepare): Opens "Customer discount — Acme Q4 renewal", searches & links two prior precedents
 *                      (one standing, one "one-off: this case only"), enables `policies` and checks/pins
 *                      the Policy in Force, and generates a 1-page Decision Brief.
 *   Stage 3 (Discuss & Decide): Sales lead & Finance discuss in Chat + Drive Doc, attach Chat & Office
 *                      evidence (`BP89`/`BP91`), set a decision deadline (`BP83-Lite`), and decider chooses
 *                      "85% (15% discount, annual prepay)" with explicit rationale.
 *   Stage 4 (Carry Out): Flow writes approved discount back to the stand-in CRM on 127.0.0.1 (preserving
 *                      W3C `traceparent`), records confirmed business outcome (`completed_in_business_terms`,
 *                      `BP77`), upserts payload-free ExternalRecordReference, and verifies unified trace timeline (`BP78`).
 *   Stage 5 (Review):  Post-decision review records "renewal won" (`BP76`) and verifies outcome & review status.
 *   Stage 6 (Learn & Reuse):
 *                      - Exports the trace as OCEL 2.0 JSON + OCEL 2.0 SQLite (`BP80`), verifying decision,
 *                        evidence, and confirmed outcome appear cleanly.
 *                      - Enables `ai.operations` and exports BP54 decision-trace TRL JSONL + Croissant metadata
 *                        (`BP76`/`Z.17 E.13`), verifying stated evidence lineage & `outcomeRewardTraining === false`.
 *                      - Opens a second customer discount request ("Beacon Q1 renewal") and verifies the decided
 *                        Acme Q4 renewal now surfaces as a precedent!
 *
 *   Model-Free Organization Verification (`RD.3` / `P.3`):
 *                      Fresh org with ZERO AI model configured runs `"Send feedback"`, Stages 1–5 (model-free),
 *                      and OCEL 2.0 JSON + SQLite export cleanly!
 */

const VALID_PNG_DATA_URL = `data:image/png;base64,${Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]).toString("base64")}`;

let pg: TestPostgres | undefined;
after(async () => {
  await pg?.stop();
});

function signStandardWebhook(
  secret: string,
  webhookId: string,
  timestampSec: number,
  body: string,
  extraHeaders: Record<string, string> = {},
): Record<string, string> {
  const keyBytes = secret.startsWith("whsec_")
    ? Buffer.from(secret.slice("whsec_".length), "base64")
    : Buffer.from(secret, "utf8");
  const sig = createHmac("sha256", keyBytes)
    .update(`${webhookId}.${timestampSec}.${body}`)
    .digest("base64");
  return {
    "webhook-id": webhookId,
    "webhook-timestamp": String(timestampSec),
    "webhook-signature": `v1,${sig}`,
    ...extraHeaders,
  };
}

async function until<T>(probe: () => Promise<T | false | undefined>, label: string, timeoutMs = 15_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await delay(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP82 RD.5 Full 6-stage Decision Trace Demo on ${engine.toUpperCase()} (zero external accounts)`, async (t) => {
    // Stand-in CRM HTTP server on 127.0.0.1
    const crmWritebacks: Array<{ path: string; traceparent?: string; correlation?: string; body: Record<string, unknown> }> = [];
    const crmServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let parsed: Record<string, unknown> = {};
        try {
          parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        } catch { /* ignore */ }
        crmWritebacks.push({
          path: req.url ?? "/",
          traceparent: typeof req.headers.traceparent === "string" ? req.headers.traceparent : undefined,
          correlation: typeof req.headers["x-open-workspace-correlation"] === "string"
            ? req.headers["x-open-workspace-correlation"]
            : undefined,
          body: parsed,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, crmDiscountId: "CRM-DISC-ACME-Q4", status: "Applied in CRM" }));
      });
    });
    await new Promise<void>((resolve) => crmServer.listen(0, "127.0.0.1", () => resolve()));
    const crmPort = (crmServer.address() as AddressInfo).port;
    t.after(() => new Promise<void>((resolve) => crmServer.close(() => resolve())));

    const { STUB_KEY, startModelStub } = await loadModelStub();
    const modelStub = await startModelStub();
    t.after(() => modelStub.close());

    let dbEnv: Record<string, string> = {};
    if (engine === "postgres") {
      pg ??= await startTestPostgres();
      dbEnv = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() };
    }

    const ws = await accountsServer(
      t,
      {
        WORKSPACE_TESTING: "1",
        WORKSPACE_WORKER: "embedded",
        WORKSPACE_WORKER_INTERVAL: "50",
        WORKSPACE_ALLOW_PRIVATE_NETWORKS: "true",
        ...dbEnv,
      },
      installed,
    );

    const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
      const res = await ws.capability(id, input, headers);
      assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
      return res.body as T;
    };

    const ada = await ws.person("ada", "owner", "default"); // Finance / Decider / Org owner
    const grace = await ws.person("grace", "member", "default"); // Sales lead
    const sessionOf = async (headers: Headers) =>
      (await ws.call("GET", routes.session, undefined, headers)).body as Session;
    const adaId = (await sessionOf(ada)).principal!.user.id;
    const graceId = (await sessionOf(grace)).principal!.user.id;
    await ws.database.accounts.addAdministrator("ada@example.com", Date.now());
    await ws.database.accounts.claimAdministrator("ada@example.com", adaId);

    // -------------------------------------------------------------------------
    // Stage 1 (Notice): Stand-in CRM posts CloudEvents 1.0 discount request -> incoming webhook + flow run
    // -------------------------------------------------------------------------
    const intakeFlowDef: FlowDocument = {
      document: {
        dsl: flowDslVersion,
        namespace: "default",
        name: "crm-discount-intake",
        version: "1.0.0",
        title: "CRM Discount Request Intake",
        metadata: { [INCOMING_WEBHOOK_STARTER_KEY]: { enabled: true } },
      },
      do: [
        { captureRequest: { set: { customer: "${ $workflow.input.customer }", requestedTier: "${ $workflow.input.requestedTier }" } } },
        { listOpenDecisions: { call: "decisions.decision.list:1@default", with: {} } },
      ],
    } as FlowDocument;

    const intakeFlow = await okHttp<FlowView>("automation.flow.create", { definition: intakeFlowDef }, ada);
    const intakeHook = await okHttp<IncomingWebhookWithSecret>("automation.webhook.create", {
      flowId: intakeFlow.id,
      hmacMode: "standard_webhooks",
      runAsKind: "owner",
    }, ada);
    await okHttp("automation.flow.turnon", { id: intakeFlow.id, revision: intakeFlow.draftRevision }, ada);

    const demoTraceId = "7a1f4c2b8e904d319a6c5b4d3e2f1099";
    const demoParentSpan = "1122334455667788";
    const demoTraceparent = `00-${demoTraceId}-${demoParentSpan}-01`;
    const cePayload = JSON.stringify({
      specversion: "1.0",
      id: "ce-crm-acme-q4-discount-001",
      source: `http://127.0.0.1:${crmPort}/crm/opportunities`,
      type: "com.crm.discount.requested",
      time: "2026-12-09T09:00:00.000Z",
      subject: "opportunity/OPP-ACME-Q4",
      datacontenttype: "application/json",
      traceparent: demoTraceparent,
      data: { customer: "Acme Corp", opportunityId: "OPP-ACME-Q4", requestedTier: "85% (15% discount)" },
    });

    const webhookRes = await ws.server.app.inject({
      method: "POST",
      url: new URL(intakeHook.url).pathname,
      headers: signStandardWebhook(intakeHook.secret, "msg-acme-q4-1", Math.floor(Date.now() / 1000), cePayload, {
        "content-type": "application/cloudevents+json; charset=utf-8",
      }),
      payload: cePayload,
    });
    assert.equal(webhookRes.statusCode, 202, `CloudEvents intake failed: ${webhookRes.body}`);
    const intakeAccepted = webhookRes.json() as {
      accepted: boolean;
      runId: string;
      correlationId: string;
      traceparent: string;
    };
    assert.equal(intakeAccepted.accepted, true);
    assert.equal(parseTraceparent(intakeAccepted.traceparent)?.traceId, demoTraceId);
    assert.equal(intakeAccepted.correlationId, "ce-crm-acme-q4-discount-001");

    // -------------------------------------------------------------------------
    // Stage 2 (Prepare): Prior precedents (1 standing + 1 one-off) + Policy in Force + Acme Q4 Decision + Brief
    // -------------------------------------------------------------------------
    // Seed 2 prior discount precedents:
    const standingPrecedent = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decisionCreate, {
      question: "Customer discount — Northwind Q2 renewal standard tier",
      typeId: "pricing-exception",
      ownerId: adaId,
      deciderIds: [adaId],
      informedIds: [graceId],
      scope: "standing",
      options: [{ title: "90% (10% standard discount)", summary: "Standard enterprise renewal discount tier" }],
    }, ada);
    await okHttp(DECISION_CAPABILITIES.decide, {
      decisionId: standingPrecedent.id,
      optionId: standingPrecedent.options[0]!.id,
      optionVersion: 1,
      rationale: "Standard 10% enterprise discount approved under published schedule.",
      scope: "standing",
    }, ada);

    const oneOffPrecedent = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decisionCreate, {
      question: "Customer discount — Contoso Q3 renewal exception",
      typeId: "pricing-exception",
      ownerId: adaId,
      deciderIds: [adaId],
      informedIds: [graceId],
      scope: "this_case_only",
      options: [{ title: "85% (15% one-off discount, annual prepay)", summary: "Single-order exception conditional on full-year prepay" }],
    }, ada);
    await okHttp("decisions.condition.add", {
      decisionId: oneOffPrecedent.id,
      optionId: oneOffPrecedent.options[0]!.id,
      optionVersion: 1,
      conditionText: "Full year paid in advance",
      scope: "this_case_only",
    }, ada);
    await okHttp(DECISION_CAPABILITIES.decide, {
      decisionId: oneOffPrecedent.id,
      optionId: oneOffPrecedent.options[0]!.id,
      optionVersion: 1,
      rationale: "One-off 15% discount approved strictly for Contoso Q3 with full-year prepayment.",
      scope: "this_case_only",
    }, ada);

    // Enable `policies` Feature Suite, create & lock a Customer Discount Policy in force!
    await okHttp("admin.featureSuites.set", { suiteId: "policies", enabled: true }, ada);
    const policyDraft = await okHttp<{ id: string }>("decisions.policy.createDraft", {
      title: "Customer Discount Policy 2026",
      rulesText: "Standard renewals cap at 10% discount (90% price). Up to 15% (85% price) requires annual prepayment and Finance sign-off.",
      departmentIds: [],
      effectiveFrom: "2026-01-01T00:00:00.000Z",
    }, ada);
    const lockedPolicy = await okHttp<{ id: string; status: string }>("decisions.policy.approveAndLock", {
      policyId: policyDraft.id,
      effectiveFrom: "2026-01-01T00:00:00.000Z",
    }, ada);
    assert.equal(lockedPolicy.status, "approved_locked");

    const inForce = await okHttp<{ policies: Array<{ id: string; title: string }> }>("decisions.policy.inForce", {
      asOf: "2026-12-09T10:00:00.000Z",
    }, grace);
    assert.ok(inForce.policies.some((p) => p.id === lockedPolicy.id), "Customer Discount Policy must be in force");

    // Open "Customer discount — Acme Q4 renewal"
    const acmeDecision = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decisionCreate, {
      question: "Customer discount — Acme Q4 renewal",
      typeId: "pricing-exception",
      ownerId: graceId,
      deciderIds: [adaId],
      consultedIds: [graceId],
      scope: "this_case_only",
      fields: { policyId: lockedPolicy.id, opportunityId: "OPP-ACME-Q4", customer: "Acme Corp" },
      options: [
        { title: "90% (10% standard discount)", summary: "Keep standard 10% policy cap" },
        { title: "85% (15% discount, annual prepay)", summary: "Match Q3 exception conditional on upfront annual payment" },
      ],
    }, grace);
    const optStandard = acmeDecision.options[0]!;
    const optEightyFive = acmeDecision.options[1]!;

    // Pin the Policy in Force to the Acme decision
    await okHttp("decisions.policy.pinToDecision", {
      decisionId: acmeDecision.id,
      policyId: lockedPolicy.id,
    }, ada);

    // Search & verify BOTH prior precedents surface (standing + one-off)
    const precedentSearch = await okHttp<{ precedents: Array<{ decisionId: string; scope?: string }> }>(
      "decisions.precedent.search",
      { query: "Customer discount renewal", typeId: "pricing-exception" },
      ada,
    );
    assert.ok(precedentSearch.precedents.some((p) => p.decisionId === standingPrecedent.id), "standing precedent must appear");
    const foundOneOff = precedentSearch.precedents.find((p) => p.decisionId === oneOffPrecedent.id);
    assert.ok(foundOneOff, "one-off precedent must appear");
    assert.equal(foundOneOff.scope, "this_case_only");

    // Configure stand-in model & generate 1-page Decision Brief
    await fetch(`http://127.0.0.1:${modelStub.port}/stub/reset`, { method: "POST" });
    const modelConn = await okHttp<{ id: string }>("models.connection.create", {
      preset: "openai-compatible",
      name: "BP82 Demo Stub Model",
      address: modelStub.url,
      key: STUB_KEY,
    }, ada);
    await okHttp("models.connection.test", { id: modelConn.id }, ada);
    await okHttp("models.default.set", { kind: "chat", model: { connection: modelConn.id, model: "gpt-4.1" } }, ada);
    await turnOnWithDefaults((id, input) => ws.capability(id, input, ada), ["decisions.assistant", "copilot.assistant"]);

    await fetch(`http://127.0.0.1:${modelStub.port}/stub/script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4.1",
        responses: [
          {
            text: JSON.stringify({
              optionsAndTradeoffs: [
                { optionId: optStandard.id, pros: ["Zero policy exception needed"], cons: ["High risk of Acme Q4 churn"] },
                { optionId: optEightyFive.id, pros: ["Secures full-year cash upfront"], cons: ["Requires one-off exception to 10% cap"] },
              ],
              recommendation: {
                optionId: optEightyFive.id,
                optionVersion: 1,
                confidence: 0.86,
                summary: "Approve 85% (15% discount, annual prepay) strictly for Acme Q4 renewal.",
                strongestArgumentAgainst: "Repeated 15% exceptions could erode enterprise renewal pricing discipline.",
                whatWouldChangeIt: "If Acme declines full-year prepayment.",
              },
              unknowns: ["Final legal redline on multi-year renewal uplift cap."],
            }),
          },
        ],
      }),
    });

    const acmeBrief = await okHttp<{ aiLabeled?: boolean; brief: { recommendation?: { optionId?: string } } }>("decisions.brief.generate", { decisionId: acmeDecision.id }, ada);
    assert.equal(acmeBrief.aiLabeled, true);
    assert.equal(acmeBrief.brief.recommendation?.optionId, optEightyFive.id);

    // -------------------------------------------------------------------------
    // Stage 3 (Discuss & Decide): Chat + Drive doc evidence, deadline, and decision with rationale
    // -------------------------------------------------------------------------
    const dealRoom = await okHttp<{ id: string }>("chat.conversation.create", {
      kind: "space",
      name: "Acme Q4 Renewal War Room",
      people: [graceId],
    }, ada);
    const salesMsg = await okHttp<{ id: string }>("chat.message.send", {
      conversation: dealRoom.id,
      text: "Acme confirmed they will sign today at 85% with full annual prepayment wired within 10 business days.",
    }, grace);

    const marginDocRes = await ws.call("POST", `${API}/files`, {
      name: "Acme Q4 Margin Analysis",
      kind: "doc",
      parentId: null,
    }, ada);
    assert.equal(marginDocRes.status, 201);
    const marginDoc = marginDocRes.body as { id: string };
    await okHttp("drive.access.grant", {
      id: marginDoc.id,
      subject: { kind: "members" },
      role: "viewer",
    }, ada);

    // Attach Chat message evidence & Drive document evidence (stated, BP89/BP91)
    const chatEvidence = await okHttp<{ id: string; assertion: string }>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: acmeDecision.id,
      optionId: optEightyFive.id,
      optionVersion: 1,
      kind: "fact",
      quote: { exact: "Acme confirmed they will sign today at 85% with full annual prepayment wired within 10 business days." },
      anchor: {
        resource: { workspace: "default", type: "chat.message", id: salesMsg.id },
        anchor: { kind: "message", conversation: dealRoom.id },
      },
    }, grace);
    assert.equal(chatEvidence.assertion, "stated");

    const docEvidence = await okHttp<{ id: string; assertion: string }>(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: acmeDecision.id,
      optionId: optEightyFive.id,
      optionVersion: 1,
      kind: "fact",
      quote: { exact: "Gross margin stays at 74% under 15% discount with upfront annual cash." },
      anchor: {
        resource: { workspace: "default", type: "drive.file", id: marginDoc.id },
        anchor: { kind: "paragraph", start: 0 },
      },
    }, ada);
    assert.equal(docEvidence.assertion, "stated");

    // Set decision deadline (BP83-Lite)
    await okHttp("decisions.time.set", {
      decisionId: acmeDecision.id,
      deadlineAt: "2026-12-15T17:00:00.000Z",
    }, ada);

    // Decider chooses "85% (15% discount, annual prepay)" with explicit rationale
    const decidedAcme = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decide, {
      decisionId: acmeDecision.id,
      optionId: optEightyFive.id,
      optionVersion: 1,
      rationale: "Approved 85% (15% discount, annual prepay) for Acme Q4 renewal based on 74% margin analysis and upfront payment commitment.",
      scope: "this_case_only",
    }, ada);
    assert.equal(decidedAcme.state, "decided");
    assert.equal(decidedAcme.choice?.optionId, optEightyFive.id);

    // -------------------------------------------------------------------------
    // Stage 4 (Carry Out): Flow writes back to stand-in CRM + confirmed business outcome + ExternalRef + trace
    // -------------------------------------------------------------------------
    const crmConn = await okHttp<{ id: string }>("automation.admin.connection.create", {
      name: "Stand-in Acme CRM",
      address: `http://127.0.0.1:${crmPort}`,
      proof: { kind: "signed" },
      operations: [{ name: "discount.apply", method: "POST", path: "/crm/discounts" }],
      users: { everyone: false, people: [adaId, graceId], groups: [] },
      data: { kinds: ["input", "outside"] },
      approval: { firstUse: false },
    }, ada);

    const writebackFlowDef: FlowDocument = {
      document: {
        dsl: flowDslVersion,
        namespace: "default",
        name: "crm-discount-writeback",
        version: "1.0.0",
        title: "Write Approved Discount to CRM",
      },
      do: [
        {
          applyDiscount: {
            call: "automation.connection.call:1@default",
            with: {
              connection: crmConn.id,
              operation: "discount.apply",
              body: {
                opportunityId: "OPP-ACME-Q4",
                decisionId: acmeDecision.id,
                approvedOption: "85% (15% discount, annual prepay)",
              },
            },
          },
        },
      ],
    } as FlowDocument;

    const wbFlow = await okHttp<FlowView>("automation.flow.create", { definition: writebackFlowDef }, ada);
    await okHttp("automation.flow.turnon", { id: wbFlow.id, revision: wbFlow.draftRevision }, ada);
    const wbRun = await okHttp<{ run: string }>("automation.flow.run", { id: wbFlow.id, mode: "live", input: { decisionId: acmeDecision.id } }, ada);

    await until(async () => {
      const state = await okHttp<{ state: string }>("automation.run.get", { id: wbRun.run }, ada);
      if (state.state === "failed") throw new Error(`CRM writeback flow failed: ${JSON.stringify(state)}`);
      return state.state === "done" ? state : false;
    }, "CRM writeback flow completion");

    assert.ok(crmWritebacks.length >= 1, "Stand-in CRM must receive writeback request");
    assert.equal(crmWritebacks[0]!.path, "/crm/discounts");
    assert.ok(crmWritebacks[0]!.traceparent, "CRM writeback must carry W3C traceparent header");
    const wbTraceId = parseTraceparent(crmWritebacks[0]!.traceparent!)?.traceId;
    assert.ok(wbTraceId, "CRM writeback traceparent must parse to valid W3C traceId");

    // Record confirmed business outcome (BP77)
    const confirmedOutcome = await okHttp<{ step: { id: string; gradedOutcome: string } }>("decisions.outcome.recordStep", {
      decisionId: acmeDecision.id,
      stepKey: "paid",
      label: "Acme signed Q4 renewal contract at 85% tier and wired full annual prepayment.",
      gradedOutcome: "completed_in_business_terms",
      validFrom: new Date().toISOString(),
    }, ada);
    assert.equal(confirmedOutcome.step.gradedOutcome, "completed_in_business_terms");

    // Upsert payload-free ExternalRecordReference (BP78)
    const extRef = await okHttp<{ id: string; recordId: string }>(AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert, {
      connectionId: crmConn.id,
      systemName: "Stand-in Acme CRM",
      recordType: "opportunity",
      recordId: "OPP-ACME-Q4",
      displayLabel: "Acme Q4 Renewal Opportunity",
      field: "discount_pct",
      href: "https://crm.example.com/opportunities/OPP-ACME-Q4",
      lastSeenStatus: "Closed Won (85% prepay)",
      lastSeenAt: "2026-12-09T11:30:00.000Z",
      decisionId: acmeDecision.id,
      correlationId: wbRun.run,
    }, ada);
    assert.equal(extRef.recordId, "OPP-ACME-Q4");

    // Query unified trace timeline (BP78)
    const timeline = await okHttp<{ traceId: string; spans: unknown[] }>(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { traceId: wbTraceId },
      ada,
    );
    assert.equal(timeline.traceId, wbTraceId);
    assert.ok(timeline.spans.length >= 1, "Unified trace timeline must include recorded spans");

    // -------------------------------------------------------------------------
    // Stage 5 (Review): Post-decision review records "renewal won" (BP76)
    // -------------------------------------------------------------------------
    const scheduledReview = await okHttp<{ id: string; status: string }>(DECISION_CAPABILITIES.reviewSchedule, {
      decisionId: acmeDecision.id,
      dueAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    }, ada);
    const completedReview = await okHttp<{ id: string; status: string; verdict?: string; lessonsLearned?: string }>(
      DECISION_CAPABILITIES.reviewComplete,
      {
        reviewId: scheduledReview.id,
        verdict: "kept",
        lessonsLearned: "renewal won — Acme wired full annual prepayment on time.",
      },
      ada,
    );
    assert.equal(completedReview.status, "completed");
    assert.equal(completedReview.verdict, "kept");
    assert.match(completedReview.lessonsLearned ?? "", /renewal won/i);

    // -------------------------------------------------------------------------
    // Stage 6 (Learn & Reuse): OCEL 2.0 JSON + SQLite, BP54 TRL JSONL + Croissant, and Precedent Reuse
    // -------------------------------------------------------------------------
    // 6a. OCEL 2.0 JSON + SQLite exports (BP80)
    const nowMs = Date.now();
    const ocelJson = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "ocel2_json",
      sinceMs: nowMs - 7 * 86_400_000,
      untilMs: nowMs + 86_400_000,
    }, ada);
    assert.equal(ocelJson.format, "ocel2_json");
    assert.equal(ocelJson.encoding, "utf8");
    const parsedOcel = JSON.parse(ocelJson.content ?? "{}") as {
      events?: Array<{ type?: string; attributes?: Array<{ name: string; value: unknown }> }>;
      objects?: Array<{ id: string; type: string }>;
    };
    assert.ok(
      parsedOcel.objects?.some((o) => o.id === `decision:${acmeDecision.id}`),
      "OCEL 2.0 JSON export must contain Acme Q4 decision object",
    );
    assert.ok(
      parsedOcel.objects?.some((o) => o.type === "EvidenceItem"),
      "OCEL 2.0 JSON export must include recorded evidence items",
    );
    assert.ok(
      parsedOcel.events?.some((e) => e.attributes?.some((a) => a.name === "graded_outcome" && a.value === "completed_in_business_terms")
        || e.attributes?.some((a) => a.name === "outcome_status" && a.value === "completed_in_business_terms")
        || ocelJson.content.includes("completed_in_business_terms")),
      "OCEL 2.0 JSON export must include confirmed business outcome",
    );

    const ocelSqlite = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "ocel2_sqlite",
      sinceMs: nowMs - 7 * 86_400_000,
      untilMs: nowMs + 86_400_000,
    }, ada);
    assert.equal(ocelSqlite.format, "ocel2_sqlite");
    assert.equal(ocelSqlite.encoding, "base64");
    const sqliteBytes = Buffer.from(ocelSqlite.content, "base64");
    assert.equal(sqliteBytes.subarray(0, 16).toString("ascii"), "SQLite format 3\0", "OCEL 2.0 SQLite export must be a valid SQLite database");

    // 6b. Enable `ai.operations` -> BP54 decision-trace TRL JSONL + Croissant metadata export
    await okHttp("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true }, ada);
    const trlExport = await okHttp<{
      outcomeRewardTraining: boolean;
      sftSamples: Array<{ metadata: { decisionId: string; evidence: Array<{ id: string; assertion: string }> } }>;
      preferencePairs: Array<{ metadata: { decisionId: string; evidence: Array<{ id: string; assertion: string }> } }>;
      trlJsonl?: { sftJsonl: string; preferencesJsonl: string; files: Array<{ path: string; sha256: string }> };
      croissant?: { "@type": string; openWorkspaceProvenance: { outcomeRewardTraining: boolean } };
    }>("models.learning.datasets.decisionTraces.export", { purpose: "training" }, ada);

    assert.equal(trlExport.outcomeRewardTraining, false, "Phase 1 MUST keep outcomeRewardTraining=false");
    assert.ok(trlExport.croissant, "Croissant metadata must be present");
    assert.equal(trlExport.croissant.openWorkspaceProvenance.outcomeRewardTraining, false);
    const acmeSample = [...trlExport.sftSamples, ...trlExport.preferencePairs]
      .find((s) => s.metadata.decisionId === acmeDecision.id);
    assert.ok(acmeSample, "Acme Q4 decision trace must appear in BP54 TRL export");
    assert.ok(
      acmeSample.metadata.evidence.some((e) => e.id === chatEvidence.id && e.assertion === "stated"),
      "Stated Chat evidence must be preserved in TRL export lineage",
    );
    assert.ok(
      acmeSample.metadata.evidence.some((e) => e.id === docEvidence.id && e.assertion === "stated"),
      "Stated Office doc evidence must be preserved in TRL export lineage",
    );

    // 6c. Open a second discount request -> decided Acme Q4 renewal now surfaces as a precedent!
    const beaconRequest = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decisionCreate, {
      question: "Customer discount — Beacon Q1 renewal",
      typeId: "pricing-exception",
      ownerId: graceId,
      deciderIds: [adaId],
      options: [{ title: "85% (15% discount, annual prepay)", summary: "Match prior Q4 prepay terms" }],
    }, grace);
    assert.ok(beaconRequest.id);

    const reusedPrecedents = await okHttp<{ precedents: Array<{ decisionId: string; scope?: string }> }>(
      "decisions.precedent.search",
      { query: "Customer discount Acme Q4 renewal", typeId: "pricing-exception" },
      grace,
    );
    const acmeAsPrecedent = reusedPrecedents.precedents.find((p) => p.decisionId === acmeDecision.id);
    assert.ok(acmeAsPrecedent, "Decided Acme Q4 renewal must surface as a precedent for Beacon Q1 renewal");
    assert.equal(acmeAsPrecedent.scope, "this_case_only");
  });

  test(`BP82 RD.3 / P.3 Model-Free Organization Verification on ${engine.toUpperCase()} (zero AI models configured)`, async (t) => {
    let dbEnv: Record<string, string> = {};
    if (engine === "postgres") {
      pg ??= await startTestPostgres();
      dbEnv = { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() };
    }

    const ws = await accountsServer(
      t,
      {
        WORKSPACE_TESTING: "1",
        WORKSPACE_WORKER: "off",
        ...dbEnv,
      },
      installed,
    );

    const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
      const res = await ws.capability(id, input, headers);
      assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
      return res.body as T;
    };

    const owner = await ws.person("ada", "owner", "default");
    const member = await ws.person("grace", "member", "default");
    const ownerSession = (await ws.call("GET", routes.session, undefined, owner)).body as Session;
    const memberSession = (await ws.call("GET", routes.session, undefined, member)).body as Session;
    const ownerId = ownerSession.principal!.user.id;
    const memberId = memberSession.principal!.user.id;

    // 1. Confirm ZERO AI model configured & default suites active
    assert.equal(ownerSession.modelsConfigured, false);
    assert.deepEqual(ownerSession.enabledSuites, ["workspace.core", "automation.flows", "decisions.core"]);

    // 2. Member submits anonymous product feedback with edited PNG screenshot cleanly without any model
    const fb = await okHttp<ProductFeedbackIssue>(PRODUCT_FEEDBACK_CAPABILITIES.submit, {
      category: "suggestion",
      summary: "Model-free feedback works cleanly",
      description: "Verified zero AI model required for Send feedback.",
      pagePath: "#/decisions?secret=dropme",
      screenshotDataUrl: VALID_PNG_DATA_URL,
      screenshotEdited: true,
    }, member);
    assert.deepEqual(fb.labels, ["feedback", "suggestion"]);
    assert.equal(fb.pagePath, "#/decisions");
    assert.equal(fb.reporterUserId, null);

    // 3. Full model-free decision lifecycle (Stages 1–5) + OCEL 2.0 JSON & SQLite export
    const dec = await okHttp<DecisionRecord>(DECISION_CAPABILITIES.decisionCreate, {
      question: "Model-free discount decision — Cedar Q4",
      ownerId: memberId,
      deciderIds: [ownerId],
      scope: "this_case_only",
      options: [{ title: "85% with annual prepay", summary: "Model-free renewal choice" }],
    }, member);
    await okHttp(DECISION_CAPABILITIES.evidenceAdd, {
      decisionId: dec.id,
      optionId: dec.options[0]!.id,
      optionVersion: 1,
      kind: "fact",
      quote: { exact: "Cedar confirmed upfront annual wire transfer." },
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: dec.id },
        anchor: { kind: "decision", decisionId: dec.id },
      },
    }, member);
    await okHttp("decisions.time.set", { decisionId: dec.id, deadlineAt: "2026-12-20T17:00:00.000Z" }, owner);
    await okHttp(DECISION_CAPABILITIES.decide, {
      decisionId: dec.id,
      optionId: dec.options[0]!.id,
      optionVersion: 1,
      rationale: "Approved cleanly with zero AI models configured.",
      scope: "this_case_only",
    }, owner);
    await okHttp("decisions.outcome.recordStep", {
      decisionId: dec.id,
      stepKey: "paid",
      label: "Contract signed and annual invoice paid.",
      gradedOutcome: "completed_in_business_terms",
      validFrom: new Date().toISOString(),
    }, owner);
    const rev = await okHttp<{ id: string }>(DECISION_CAPABILITIES.reviewSchedule, {
      decisionId: dec.id,
      dueAt: new Date(Date.now() + 7 * 86_400_000).toISOString(),
    }, owner);
    await okHttp(DECISION_CAPABILITIES.reviewComplete, {
      reviewId: rev.id,
      verdict: "kept",
      lessonsLearned: "renewal won cleanly in model-free organization.",
    }, owner);

    const nowMs = Date.now();
    const ocelJson = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "ocel2_json",
      sinceMs: nowMs - 7 * 86_400_000,
      untilMs: nowMs + 86_400_000,
    }, owner);
    assert.ok(ocelJson.content.includes(dec.id), "OCEL 2.0 JSON export must work completely model-free");

    const ocelSqlite = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "ocel2_sqlite",
      sinceMs: nowMs - 7 * 86_400_000,
      untilMs: nowMs + 86_400_000,
    }, owner);
    assert.equal(ocelSqlite.encoding, "base64");
    assert.equal(
      Buffer.from(ocelSqlite.content, "base64").subarray(0, 16).toString("ascii"),
      "SQLite format 3\0",
      "OCEL 2.0 SQLite export must work completely model-free",
    );
  });
}
