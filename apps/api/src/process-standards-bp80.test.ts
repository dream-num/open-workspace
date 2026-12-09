import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import {
  INCOMING_WEBHOOK_STARTER_KEY,
  flowDslVersion,
  type FlowDocument,
  type FlowView,
  type IncomingWebhookWithSecret,
} from "@open-workspace/automation-server/flows";
import { API, type Session } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type {
  Ocel2Log,
  ProcessContextResult,
  ProcessStandardsExportResult,
  ProcessStandardsImportRecord,
  ProcessStandardsImportResult,
} from "@open-workspace/core/process-standards";
import { SECRET_PREFIX } from "@open-workspace/core/subscription";
import { parseTraceparent } from "@open-workspace/core/trace-propagation";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP80 — Process Standards at the Edges & Secretary Process Context
 * (Part Y.8, Y.10, Z.17 E.13; XSY-BP-008, XSY-BP-010, XSY-BP-AT-06).
 *
 * Dual-DB (SQLite + PostgreSQL), HTTP + MCP acceptance suite verifying:
 *   1. Part P.3 (Model-free operation): export, import, listImports, CloudEvents intake,
 *      and `copilot.process.context` work 100% with ZERO AI model configured!
 *   2. XSY-BP-AT-06: quarter of workspace events + rights-filtered decisions + evidence items (Z.17 E.13)
 *      + ExternalRecordReferences export as:
 *        - valid OCEL 2.0 JSON (S.1 de-identified, excluding unreadable private restricted decisions!)
 *        - valid OCEL 2.0 SQLite (opened & verified with Node built-in `node:sqlite` DatabaseSync!)
 *        - valid XES (IEEE 1849-2023)
 *      Importing OCEL 2.0 (JSON & SQLite) and XES populates M.2 process catalog & `process_imported_cases`!
 *   3. Native CloudEvents 1.0 webhook intake (BOTH structured `application/cloudevents+json` AND binary
 *      `ce-*` headers) preserving exact `id`, `source`, `type`, `time`, and W3C `traceparent` onto the
 *      triggered flow run & cross-system trace span, while rejecting bad specversion & header injection (400)!
 *   4. BPMN 2.0 XML import into declared M.2 process + stated-partial BPMN 2.0 export of an Open Workflow
 *      DSL 1.0 flow listing `partial: true` & `omittedFeatures` + XXE `<!ENTITY` attack rejected (400)!
 *   5. XSY-BP-010 (`copilot.process.context` over HTTP + MCP): returns usual path, current step, typical
 *      next steps, typical roles, and rights-filtered `completed_in_business_terms` past cases while
 *      strictly excluding `unknown`/failed cases and unreadable private decisions!
 */

const engines = ["sqlite", "postgres"] as const;

function signStandard(secret: string, id: string, timestamp: number, body: string, extraHeaders: Record<string, string> = {}) {
  const key = Buffer.from(secret.startsWith(SECRET_PREFIX) ? secret.slice(SECRET_PREFIX.length) : secret, "base64");
  const signed = Buffer.concat([Buffer.from(`${id}.${timestamp}.`, "utf8"), Buffer.from(body, "utf8")]);
  return {
    "content-type": "application/json",
    "webhook-id": id,
    "webhook-timestamp": String(timestamp),
    "webhook-signature": `v1,${createHmac("sha256", key).update(signed).digest("base64")}`,
    ...extraHeaders,
  };
}

function buildSqlitePayloadB64(setup: (db: DatabaseSync) => void): string {
  const dir = mkdtempSync(join(tmpdir(), "bp80-http-sqlite-"));
  const file = join(dir, "payload.sqlite");
  try {
    const db = new DatabaseSync(file);
    try {
      setup(db);
    } finally {
      db.close();
    }
    return readFileSync(file).toString("base64");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function setupServer(context: TestContext, engine: (typeof engines)[number]) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());

  const harness = await accountsServer(
    context,
    {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    },
    installed,
  );

  const callHttp = (id: string, input: object = {}, headers: Headers = {}) => harness.capability(id, input, headers);
  const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
    const res = await harness.capability(id, input, headers);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };
  const okMcp = async <T,>(capId: string, args: object = {}, headers: Headers = {}): Promise<T> => {
    const res = await harness.mcp("tools/call", { name: toolName(capId), arguments: args }, headers);
    assert.equal(res.status, 200, `MCP ${capId} status ${res.status}: ${JSON.stringify(res.body)}`);
    const raw = res.body as { result?: { content?: { text: string }[]; isError?: boolean }; error?: unknown };
    assert.equal(raw.error, undefined, `MCP ${capId} protocol error: ${JSON.stringify(raw.error)}`);
    assert.notEqual(raw.result?.isError, true, `MCP ${capId} returned error: ${JSON.stringify(raw.result)}`);
    return JSON.parse(raw.result?.content?.[0]?.text ?? "{}") as T;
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

  return { harness, callHttp, okHttp, okMcp, listMcpTools };
}

for (const engine of engines) {
  test(`BP80 full suite on ${engine.toUpperCase()} (HTTP + MCP): P.3 model-free, XSY-BP-AT-06 OCEL 2.0 JSON & SQLite + XES, CloudEvents 1.0 structured & binary intake, BPMN 2.0 import & stated-partial export + XXE guard, XSY-BP-010 Secretary process context`, async (t) => {
    if (engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL) {
      t.skip("requires WORKSPACE_TEST_DATABASE_URL");
      return;
    }

    const { harness, callHttp, okHttp, okMcp, listMcpTools } = await setupServer(t, engine);

    const ada = await harness.person("ada", "owner", "default");
    await harness.database.accounts.addAdministrator("ada@example.com", Date.now());
    await harness.database.accounts.claimAdministrator("ada@example.com", "ada");
    const grace = await harness.person("grace", "member", "default");
    const bob = await harness.person("bob", "member", "default");

    const getUserId = async (headers: Headers) =>
      ((await harness.call("GET", `${API}/session`, undefined, headers)).body as Session).principal!.user.id;
    const adaId = await getUserId(ada);
    const graceId = await getUserId(grace);
    const bobId = await getUserId(bob);

    const graceMcp = (await harness.app("Grace BP80 MCP", grace, "read write")).headers;
    const bobMcp = (await harness.app("Bob BP80 MCP", bob, "read write")).headers;

    // -------------------------------------------------------------------------
    // 1. P.3 Model-free verification: zero model connections configured
    // -------------------------------------------------------------------------
    const session = (await harness.call("GET", `${API}/session`, undefined, ada)).body as { modelsConfigured?: boolean };
    assert.equal(session.modelsConfigured, false, "Expected zero models configured for P.3 model-free test");
    const mcpTools = await listMcpTools(graceMcp);
    assert.ok(
      mcpTools.includes(toolName("copilot.process.context")),
      "copilot.process.context must appear in MCP tools/list without any model configured",
    );

    // -------------------------------------------------------------------------
    // 2. XSY-BP-AT-06: Seed a quarter (90 days) of workspace events, readable &
    //    private restricted decisions, bitemporal evidence items (Z.17 E.13),
    //    and payload-free ExternalRecordReferences, then export OCEL 2.0 JSON,
    //    OCEL 2.0 SQLite, and XES!
    // -------------------------------------------------------------------------
    const nowMs = Date.now();
    const dayMs = 24 * 60 * 60 * 1000;
    const quarterStartMs = nowMs - 90 * dayMs;

    // Public decision visible to Ada, Grace, and Bob + evidence item + confirmed outcome
    const publicDec = await okHttp<{ id: string }>("decisions.decision.create", {
      question: "Approve Q4 renewal standard discount tier for Acme Corp?",
      deciderIds: [adaId],
      informedIds: [graceId, bobId],
      options: [{ title: "Approve 10% standard tier", summary: "Standard multi-year tier" }],
    }, ada);
    const publicDecFull = await okHttp<{ id: string; options: Array<{ id: string }> }>("decisions.decision.get", { id: publicDec.id }, ada);
    await okHttp("decisions.evidence.add", {
      decisionId: publicDec.id,
      kind: "fact",
      assertion: "stated",
      summary: "Acme Corp has 3-year on-time payment history.",
      anchor: {
        resource: { workspace: "default", type: "decisions.decision", id: publicDec.id },
        anchor: { kind: "decision", decisionId: publicDec.id },
        revision: "1",
      },
      provenance: {
        wasGeneratedBy: { kind: "person_act", actorId: adaId },
      },
    }, ada);
    await okHttp("decisions.decide", {
      decisionId: publicDec.id,
      optionId: publicDecFull.options[0]!.id,
      rationale: "Confirmed 3-year renewal discount under policy.",
    }, ada);
    await okHttp("decisions.outcome.recordStep", {
      decisionId: publicDec.id,
      stepKey: "paid",
      label: "Paid in ERP",
      gradedOutcome: "completed_in_business_terms",
      validFrom: new Date(nowMs - 5 * dayMs).toISOString(),
    }, ada);

    // Private decision owned solely by Grace (Ada & Bob are NOT participants so they CANNOT read it!)
    const privateGraceDec = await okHttp<{ id: string }>("decisions.decision.create", {
      question: "CONFIDENTIAL_EXECUTIVE_BONUS_SECRET_9991",
      deciderIds: [graceId],
      options: [{ title: "Approve private executive bonus", summary: "Restricted compensation" }],
    }, grace);
    const privateGraceFull = await okHttp<{ id: string; options: Array<{ id: string }> }>("decisions.decision.get", { id: privateGraceDec.id }, grace);
    await okHttp("decisions.decide", {
      decisionId: privateGraceDec.id,
      optionId: privateGraceFull.options[0]!.id,
      rationale: "Private restricted approval.",
    }, grace);
    await okHttp("decisions.outcome.recordStep", {
      decisionId: privateGraceDec.id,
      stepKey: "paid",
      label: "Settled privately",
      gradedOutcome: "completed_in_business_terms",
      validFrom: new Date(nowMs - 2 * dayMs).toISOString(),
    }, grace);

    // Seed quarter-spanning trace spans + ExternalRecordReferences directly in DB (covering 90 days)
    for (let i = 0; i < 6; i++) {
      const ts = quarterStartMs + i * 15 * dayMs;
      const corr = `corr-q4-deal-${i + 1}`;
      await harness.database.crossSystemTraces.putSpan({
        id: `span-bp80-${i + 1}`,
        workspaceId: "default",
        traceId: `1111111111111111111111111111110${i + 1}`,
        spanId: `222222222222220${i + 1}`,
        correlationId: corr,
        traceparent: `00-1111111111111111111111111111110${i + 1}-222222222222220${i + 1}-01`,
        direction: "outbound",
        channel: "http",
        operationName: i % 2 === 0 ? "crm.quote.prepare" : "erp.invoice.settle",
        connectionId: "conn-erp-bp80",
        ...(i === 0 ? { decisionId: publicDec.id } : {}),
        stageTimeClass: "outside_call",
        status: "ok",
        startedAt: ts,
        endedAt: ts + 450,
        durationMs: 450,
      });
    }
    await harness.database.crossSystemTraces.upsertExternalReference({
      id: "extref-bp80-pub-1",
      workspaceId: "default",
      connectionId: "conn-erp-bp80",
      systemName: "SAP ERP",
      recordType: "SalesOrder",
      recordId: "SO-2026-8801",
      displayLabel: "Acme Renewal Order SO-2026-8801",
      lastSeenStatus: "Settled",
      decisionId: publicDec.id,
      correlationId: "corr-q4-deal-1",
      createdAt: nowMs - 10 * dayMs,
      updatedAt: nowMs - 5 * dayMs,
      createdBy: adaId,
    });
    // Also attach an ExternalRecordReference to Grace's private decision — must NOT leak to Ada!
    await harness.database.crossSystemTraces.upsertExternalReference({
      id: "extref-bp80-priv-1",
      workspaceId: "default",
      connectionId: "conn-hr-secret",
      systemName: "HRIS",
      recordType: "BonusRecord",
      recordId: "HR-SECRET-9991",
      displayLabel: "SECRET_BONUS_REF",
      decisionId: privateGraceDec.id,
      correlationId: "corr-private-grace",
      createdAt: nowMs - 3 * dayMs,
      updatedAt: nowMs - 2 * dayMs,
      createdBy: graceId,
    });

    // 2a. Export OCEL 2.0 JSON (quarter window) as Ada
    const ocelJsonExport = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "ocel2_json",
      sinceMs: quarterStartMs - dayMs,
      untilMs: nowMs + dayMs,
    }, ada);
    assert.equal(ocelJsonExport.format, "ocel2_json");
    assert.equal(ocelJsonExport.encoding, "utf8");
    assert.equal(ocelJsonExport.deidentified, true);
    assert.equal(ocelJsonExport.partial, false);
    assert.ok(ocelJsonExport.decisionCount >= 1, "Expected readable public decision in OCEL 2.0 export");
    assert.ok(ocelJsonExport.evidenceCount >= 1, "Expected Z.17 E.13 evidence items in OCEL 2.0 export");
    assert.ok(ocelJsonExport.externalReferenceCount >= 1, "Expected ExternalRecordReference in OCEL 2.0 export");
    assert.ok(!ocelJsonExport.content.includes("CONFIDENTIAL_EXECUTIVE_BONUS_SECRET_9991"), "Unreadable private decision MUST NOT leak into OCEL 2.0 export");
    assert.ok(!ocelJsonExport.content.includes("SECRET_BONUS_REF"), "ExternalRecordReference for unreadable private decision MUST NOT leak");

    const parsedOcel = JSON.parse(ocelJsonExport.content) as Ocel2Log;
    assert.ok(Array.isArray(parsedOcel.objectTypes) && parsedOcel.objectTypes.length > 0);
    assert.ok(Array.isArray(parsedOcel.eventTypes) && parsedOcel.eventTypes.length > 0);
    assert.ok(parsedOcel.objects.some((o) => o.type === "Decision" && o.id === `decision:${publicDec.id}`));
    assert.ok(parsedOcel.objects.some((o) => o.type === "EvidenceItem" && o.relationships?.some((r) => r.objectId === `decision:${publicDec.id}` && r.qualifier === "evidence_for")));
    assert.ok(parsedOcel.objects.some((o) => o.type === "ExternalRecordReference" && o.id === "extref:extref-bp80-pub-1"));
    assert.ok(parsedOcel.events.some((e) => e.type === "evidence.recorded"));
    assert.ok(parsedOcel.events.some((e) => e.type === "decision.decided"));
    assert.ok(!parsedOcel.objects.some((o) => o.id === `decision:${privateGraceDec.id}`), "Private decision object must be absent");

    // 2b. Export OCEL 2.0 SQLite and open the real binary with Node built-in `node:sqlite`!
    const ocelSqliteExport = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "ocel2_sqlite",
      sinceMs: quarterStartMs - dayMs,
      untilMs: nowMs + dayMs,
    }, ada);
    assert.equal(ocelSqliteExport.format, "ocel2_sqlite");
    assert.equal(ocelSqliteExport.encoding, "base64");
    const sqliteBytes = Buffer.from(ocelSqliteExport.content, "base64");
    assert.equal(sqliteBytes.subarray(0, 16).toString("ascii"), "SQLite format 3\0");

    const verifyDir = mkdtempSync(join(tmpdir(), "bp80-ocel-verify-"));
    try {
      const dbPath = join(verifyDir, "exported.ocel.sqlite");
      writeFileSync(dbPath, sqliteBytes);
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name);
        for (const req of ["event", "object", "event_map_type", "object_map_type", "event_object", "object_object"]) {
          assert.ok(tables.includes(req), `OCEL 2.0 SQLite export missing table "${req}"`);
        }
        assert.ok(tables.some((name) => name.startsWith("event_")), "Expected typed event_<map> tables");
        assert.ok(tables.some((name) => name.startsWith("object_")), "Expected typed object_<map> tables");
        const evCnt = Number((db.prepare("SELECT COUNT(*) AS cnt FROM event").get() as { cnt: number }).cnt);
        const objCnt = Number((db.prepare("SELECT COUNT(*) AS cnt FROM object").get() as { cnt: number }).cnt);
        const eoCnt = Number((db.prepare("SELECT COUNT(*) AS cnt FROM event_object").get() as { cnt: number }).cnt);
        const ooCnt = Number((db.prepare("SELECT COUNT(*) AS cnt FROM object_object").get() as { cnt: number }).cnt);
        assert.equal(evCnt, ocelSqliteExport.eventCount);
        assert.ok(evCnt >= parsedOcel.events.length, "SQLite export should contain at least all events from prior JSON export plus its own exported event");
        assert.equal(objCnt, ocelSqliteExport.objectCount);
        assert.ok(eoCnt > 0, "Expected event_object relations in OCEL 2.0 SQLite");
        assert.ok(ooCnt > 0, "Expected object_object relations (EvidenceItem -> Decision) in OCEL 2.0 SQLite");
      } finally {
        db.close();
      }
    } finally {
      rmSync(verifyDir, { recursive: true, force: true });
    }

    // Re-import the exported OCEL 2.0 SQLite binary -> populates M.2 process catalog & cases!
    const sqliteImport = await okHttp<ProcessStandardsImportResult>("models.process.standards.import", {
      format: "ocel2_sqlite",
      sourceName: "quarter-workspace-export.ocel.sqlite",
      processName: "Quarterly Deal Settlement",
      payload: ocelSqliteExport.content,
    }, ada);
    assert.equal(sqliteImport.importRecord.format, "ocel2_sqlite");
    assert.ok(sqliteImport.importRecord.caseCount >= 1);
    assert.ok(sqliteImport.importRecord.eventCount >= 1);

    // Reject malformed SQLite binary cleanly with 400
    const badSqlite = await callHttp("models.process.standards.import", {
      format: "ocel2_sqlite",
      sourceName: "not-a-db.sqlite",
      payload: Buffer.from("not a real sqlite file at all, just plain text padding.....................................................").toString("base64"),
    }, ada);
    assert.equal(badSqlite.status, 400);

    // 2c. Export XES (IEEE 1849-2023)
    const xesExport = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "xes",
      sinceMs: quarterStartMs - dayMs,
      untilMs: nowMs + dayMs,
    }, ada);
    assert.equal(xesExport.format, "xes");
    assert.ok(xesExport.content.includes(`xes.version="1849-2023"`));
    assert.ok(xesExport.content.includes("<trace>"));
    assert.ok(xesExport.content.includes("<event>"));
    assert.ok(xesExport.content.includes(`key="concept:name"`));
    assert.ok(xesExport.content.includes(`key="time:timestamp"`));
    assert.ok(xesExport.content.includes(`key="lifecycle:transition"`));
    assert.ok(!xesExport.content.includes("CONFIDENTIAL_EXECUTIVE_BONUS_SECRET_9991"));

    // Import an external XES file
    const externalXes = `<?xml version="1.0" encoding="UTF-8"?>
<log xes.version="1849-2023" xmlns="http://www.xes-standard.org/">
  <string key="concept:name" value="Vendor Onboarding XES"/>
  <trace>
    <string key="concept:name" value="vendor-case-101"/>
    <string key="ow:outcome_status" value="completed_in_business_terms"/>
    <event>
      <string key="concept:name" value="Submit Vendor Application"/>
      <date key="time:timestamp" value="2026-10-01T09:00:00.000Z"/>
      <string key="org:resource" value="Procurement Specialist"/>
      <string key="lifecycle:transition" value="complete"/>
    </event>
    <event>
      <string key="concept:name" value="Compliance Check"/>
      <date key="time:timestamp" value="2026-10-02T11:30:00.000Z"/>
      <string key="org:resource" value="Compliance Reviewer"/>
      <string key="lifecycle:transition" value="complete"/>
    </event>
    <event>
      <string key="concept:name" value="Activate Vendor in ERP"/>
      <date key="time:timestamp" value="2026-10-03T15:00:00.000Z"/>
      <string key="org:resource" value="Finance Ops"/>
      <string key="lifecycle:transition" value="complete"/>
    </event>
  </trace>
</log>`;
    const xesImport = await okHttp<ProcessStandardsImportResult>("models.process.standards.import", {
      format: "xes",
      sourceName: "vendor-onboarding.xes",
      payload: externalXes,
    }, ada);
    assert.equal(xesImport.importRecord.caseCount, 1);
    assert.equal(xesImport.importRecord.eventCount, 3);
    assert.equal(xesImport.process.stepCount, 3);

    // -------------------------------------------------------------------------
    // 3. Native CloudEvents 1.0 Webhook Intake (Structured JSON & Binary ce-*)
    // -------------------------------------------------------------------------
    const ceFlowDef: FlowDocument = {
      document: {
        dsl: flowDslVersion,
        namespace: "default",
        name: "ce-intake-flow",
        version: "1.0.0",
        title: "ERP CloudEvents Order Handler",
        metadata: { [INCOMING_WEBHOOK_STARTER_KEY]: { enabled: true } },
      },
      do: [
        { validateOrder: { set: { checked: true, orderId: "${ $workflow.input.orderId }" } } },
        { reviewOrder: { call: "decisions.decision.list:1@default", with: {} } },
      ],
    } as FlowDocument;
    const createdFlow = await okHttp<FlowView>("automation.flow.create", { definition: ceFlowDef }, ada);
    const createdHook = await okHttp<IncomingWebhookWithSecret>("automation.webhook.create", {
      flowId: createdFlow.id,
      hmacMode: "standard_webhooks",
      runAsKind: "owner",
    }, ada);
    await okHttp("automation.flow.turnon", { id: createdFlow.id, revision: createdFlow.draftRevision }, ada);
    const webhookPath = new URL(createdHook.url).pathname;

    // 3a. Structured content mode (`application/cloudevents+json`)
    const structuredTraceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const structuredParentSpan = "00f067aa0ba902b7";
    const structuredTraceparent = `00-${structuredTraceId}-${structuredParentSpan}-01`;
    const structuredBody = JSON.stringify({
      specversion: "1.0",
      id: "ce-erp-order-9001",
      source: "https://erp.example.com/orders",
      type: "com.erp.order.submitted",
      time: "2026-12-09T10:15:30.000Z",
      subject: "order/9001",
      datacontenttype: "application/json",
      traceparent: structuredTraceparent,
      data: { orderId: "ORD-9001", amount: 4500 },
    });
    const tsSec = Math.floor(Date.now() / 1000);
    const structuredRes = await harness.server.app.inject({
      method: "POST",
      url: webhookPath,
      headers: signStandard(createdHook.secret, "msg-ce-structured-1", tsSec, structuredBody, {
        "content-type": "application/cloudevents+json; charset=utf-8",
      }),
      payload: structuredBody,
    });
    assert.equal(structuredRes.statusCode, 202, `Structured CloudEvents failed: ${structuredRes.body}`);
    const structuredJson = structuredRes.json() as {
      accepted: boolean;
      runId: string;
      correlationId: string;
      traceparent: string;
      cloudevents: { mode: string; specversion: string; id: string; source: string; type: string; time: string; traceparent: string };
    };
    assert.equal(structuredJson.accepted, true);
    assert.equal(structuredJson.cloudevents.mode, "structured");
    assert.equal(structuredJson.cloudevents.id, "ce-erp-order-9001");
    assert.equal(structuredJson.cloudevents.source, "https://erp.example.com/orders");
    assert.equal(structuredJson.cloudevents.type, "com.erp.order.submitted");
    assert.equal(structuredJson.cloudevents.time, "2026-12-09T10:15:30.000Z");
    assert.equal(structuredJson.cloudevents.traceparent, structuredTraceparent);
    assert.equal(parseTraceparent(structuredJson.traceparent)?.traceId, structuredTraceId, "Structured CloudEvents traceId must be preserved");
    assert.equal(structuredJson.correlationId, "ce-erp-order-9001");

    const structuredRunRecord = await harness.database.automation.documentRun("default", structuredJson.runId);
    assert.ok(structuredRunRecord, "Expected persisted flow run for structured CloudEvent");
    const structuredRunInput = structuredRunRecord.input as Record<string, unknown>;
    assert.equal(structuredRunInput.orderId, "ORD-9001");
    assert.equal((structuredRunInput.cloudevents as Record<string, unknown>).id, "ce-erp-order-9001");
    assert.equal((structuredRunInput.cloudevents as Record<string, unknown>).traceparent, structuredTraceparent);

    const structuredSpans = await harness.database.crossSystemTraces.listSpans("default", { flowRunId: structuredJson.runId });
    assert.ok(structuredSpans.some((s) => s.channel === "cloudevents" && s.traceId === structuredTraceId && s.parentSpanId === structuredParentSpan));

    // 3b. Binary content mode (`ce-*` headers + raw JSON body)
    const binaryTraceId = "77777777777777777777777777777777";
    const binaryParentSpan = "8888888888888888";
    const binaryTraceparent = `00-${binaryTraceId}-${binaryParentSpan}-01`;
    const binaryBody = JSON.stringify({ orderId: "ORD-9002", currency: "USD" });
    const binaryRes = await harness.server.app.inject({
      method: "POST",
      url: webhookPath,
      headers: signStandard(createdHook.secret, "msg-ce-binary-1", tsSec, binaryBody, {
        "content-type": "application/json",
        "ce-specversion": "1.0",
        "ce-id": "ce-erp-order-9002",
        "ce-source": "https://erp.example.com/orders",
        "ce-type": "com.erp.order.settled",
        "ce-time": "2026-12-09T11:20:00.000Z",
        "ce-subject": "order/9002",
        "ce-traceparent": binaryTraceparent,
      }),
      payload: binaryBody,
    });
    assert.equal(binaryRes.statusCode, 202, `Binary CloudEvents failed: ${binaryRes.body}`);
    const binaryJson = binaryRes.json() as typeof structuredJson;
    assert.equal(binaryJson.cloudevents.mode, "binary");
    assert.equal(binaryJson.cloudevents.id, "ce-erp-order-9002");
    assert.equal(binaryJson.cloudevents.source, "https://erp.example.com/orders");
    assert.equal(binaryJson.cloudevents.type, "com.erp.order.settled");
    assert.equal(binaryJson.cloudevents.time, "2026-12-09T11:20:00.000Z");
    assert.equal(parseTraceparent(binaryJson.traceparent)?.traceId, binaryTraceId, "Binary CloudEvents traceId must be preserved");
    const binarySpans = await harness.database.crossSystemTraces.listSpans("default", { flowRunId: binaryJson.runId });
    assert.ok(binarySpans.some((s) => s.channel === "cloudevents" && s.traceId === binaryTraceId && s.parentSpanId === binaryParentSpan));

    // 3c. Reject malformed specversion & header injection cleanly with 400
    const badSpecBody = JSON.stringify({ specversion: "0.3", id: "bad-1", source: "/bad", type: "bad.event", data: {} });
    const badSpecRes = await harness.server.app.inject({
      method: "POST",
      url: webhookPath,
      headers: signStandard(createdHook.secret, "msg-ce-bad-spec", tsSec, badSpecBody, {
        "content-type": "application/cloudevents+json",
      }),
      payload: badSpecBody,
    });
    assert.equal(badSpecRes.statusCode, 400);

    const injBody = JSON.stringify({ orderId: "ORD-BAD" });
    const injRes = await harness.server.app.inject({
      method: "POST",
      url: webhookPath,
      headers: signStandard(createdHook.secret, "msg-ce-inj", tsSec, injBody, {
        "ce-specversion": "1.0",
        "ce-id": "ce-inj-1",
        "ce-source": "https://erp.example.com/%0d%0aX-Injected:bad",
        "ce-type": "com.erp.bad",
      }),
      payload: injBody,
    });
    assert.equal(injRes.statusCode, 400);

    // -------------------------------------------------------------------------
    // 4. BPMN 2.0 Import, Stated-Partial Flow Export, and XXE Rejection (400)
    // -------------------------------------------------------------------------
    const bpmnXml = `<?xml version="1.0" encoding="UTF-8"?>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL" id="Defs_Purchase">
  <bpmn:process id="proc_purchase_approval" name="Purchase Order Approval">
    <bpmn:laneSet id="LaneSet_1">
      <bpmn:lane id="Lane_Buyer" name="Procurement Buyer">
        <bpmn:flowNodeRef>Task_DraftPO</bpmn:flowNodeRef>
      </bpmn:lane>
      <bpmn:lane id="Lane_Finance" name="Finance Controller">
        <bpmn:flowNodeRef>Task_ApprovePO</bpmn:flowNodeRef>
      </bpmn:lane>
    </bpmn:laneSet>
    <bpmn:startEvent id="Start_1" name="PO Requested"/>
    <bpmn:userTask id="Task_DraftPO" name="Draft Purchase Order"/>
    <bpmn:exclusiveGateway id="Gate_Threshold" name="Above 10k?"/>
    <bpmn:userTask id="Task_ApprovePO" name="Controller Approval"/>
    <bpmn:serviceTask id="Task_SendERP" name="Dispatch PO to ERP"/>
    <bpmn:parallelGateway id="Gate_Notify" name="Notify Stakeholders"/>
    <bpmn:endEvent id="End_1" name="PO Settled"/>
    <bpmn:sequenceFlow id="SF_1" sourceRef="Start_1" targetRef="Task_DraftPO"/>
    <bpmn:sequenceFlow id="SF_2" sourceRef="Task_DraftPO" targetRef="Gate_Threshold"/>
    <bpmn:sequenceFlow id="SF_3" sourceRef="Gate_Threshold" targetRef="Task_ApprovePO"/>
    <bpmn:sequenceFlow id="SF_4" sourceRef="Task_ApprovePO" targetRef="Task_SendERP"/>
    <bpmn:sequenceFlow id="SF_5" sourceRef="Task_SendERP" targetRef="Gate_Notify"/>
    <bpmn:sequenceFlow id="SF_6" sourceRef="Gate_Notify" targetRef="End_1"/>
  </bpmn:process>
</bpmn:definitions>`;
    const bpmnImport = await okHttp<ProcessStandardsImportResult>("models.process.standards.import", {
      format: "bpmn2",
      sourceName: "purchase-order-approval.bpmn",
      payload: bpmnXml,
    }, ada);
    assert.equal(bpmnImport.process.sourceKind, "declared");
    assert.equal(bpmnImport.process.name, "Purchase Order Approval");
    assert.equal(bpmnImport.process.stepCount, 7);

    // Stated-partial BPMN 2.0 export of our Open Workflow DSL 1.0 flow!
    const bpmnExport = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "bpmn2",
      flowId: createdFlow.id,
    }, ada);
    assert.equal(bpmnExport.format, "bpmn2");
    assert.equal(bpmnExport.partial, true, "BPMN 2.0 export MUST state partial: true");
    assert.ok(bpmnExport.omittedFeatures.length >= 3, "BPMN 2.0 export MUST list omitted Open Workflow features");
    assert.ok(bpmnExport.omittedFeatures.some((f) => f.includes("expression_evaluation")), "Expected expression_evaluation in omittedFeatures");
    assert.ok(bpmnExport.content.includes("<bpmn:process"));
    assert.ok(bpmnExport.content.includes("<bpmn:startEvent"));
    assert.ok(bpmnExport.content.includes("<bpmn:endEvent"));
    assert.ok(bpmnExport.content.includes("<bpmn:sequenceFlow"));

    // XXE <!DOCTYPE / <!ENTITY attack rejected cleanly with 400 on BOTH BPMN 2.0 and XES!
    const xxeBpmn = `<?xml version="1.0"?>
<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>
<bpmn:definitions xmlns:bpmn="http://www.omg.org/spec/BPMN/20100524/MODEL">
  <bpmn:process id="p1" name="&xxe;"><bpmn:startEvent id="s1" name="Start"/></bpmn:process>
</bpmn:definitions>`;
    const xxeBpmnRes = await callHttp("models.process.standards.import", {
      format: "bpmn2",
      sourceName: "evil.bpmn",
      payload: xxeBpmn,
    }, ada);
    assert.equal(xxeBpmnRes.status, 400, "XXE BPMN payload MUST be rejected with 400");

    const xxeXes = `<?xml version="1.0"?>
<!DOCTYPE log [ <!ENTITY lol "lololol"> ]>
<log xes.version="1849-2023"><trace><string key="concept:name" value="&lol;"/></trace></log>`;
    const xxeXesRes = await callHttp("models.process.standards.import", {
      format: "xes",
      sourceName: "evil.xes",
      payload: xxeXes,
    }, ada);
    assert.equal(xxeXesRes.status, 400, "XXE XES payload MUST be rejected with 400");

    // -------------------------------------------------------------------------
    // 5. XSY-BP-010: `copilot.process.context` (HTTP + MCP, model-free)
    //    Returns usual path, next steps, typical roles, and ONLY rights-filtered
    //    `completed_in_business_terms` cases — strictly excluding `unknown`,
    //    `failed`, and unreadable private decisions!
    // -------------------------------------------------------------------------
    const mixedOcel: Ocel2Log = {
      objectTypes: [
        { name: "Case", attributes: [{ name: "outcome_status", type: "string" }] },
        { name: "Decision", attributes: [{ name: "decisionId", type: "string" }] },
        { name: "CustomWidget", attributes: [] },
      ],
      eventTypes: [
        { name: "Receive Discount Request", attributes: [] },
        { name: "Review Margin Impact", attributes: [] },
        { name: "Confirm Customer Contract", attributes: [] },
      ],
      objects: [
        { id: "case:disc-confirmed-1", type: "Case", attributes: [{ name: "outcome_status", time: "2026-11-01T00:00:00Z", value: "completed_in_business_terms" }] },
        { id: "case:disc-unknown-1", type: "Case", attributes: [{ name: "outcome_status", time: "2026-11-02T00:00:00Z", value: "unknown" }] },
        { id: "case:disc-failed-1", type: "Case", attributes: [{ name: "outcome_status", time: "2026-11-03T00:00:00Z", value: "failed" }] },
        { id: "case:disc-private-grace", type: "Case", attributes: [{ name: "outcome_status", time: "2026-11-04T00:00:00Z", value: "completed_in_business_terms" }] },
        { id: `decision:${privateGraceDec.id}`, type: "Decision", attributes: [{ name: "decisionId", time: "2026-11-04T00:00:00Z", value: privateGraceDec.id }] },
        { id: "widget:1", type: "CustomWidget" },
      ],
      events: [
        {
          id: "e1", type: "Receive Discount Request", time: "2026-11-01T09:00:00.000Z",
          attributes: [{ name: "role", value: "Account Executive" }],
          relationships: [{ objectId: "case:disc-confirmed-1", qualifier: "belongs_to_case" }, { objectId: "widget:1", qualifier: "item" }],
        },
        {
          id: "e2", type: "Review Margin Impact", time: "2026-11-01T11:00:00.000Z",
          attributes: [{ name: "role", value: "Deal Desk" }],
          relationships: [{ objectId: "case:disc-confirmed-1", qualifier: "belongs_to_case" }],
        },
        {
          id: "e3", type: "Confirm Customer Contract", time: "2026-11-01T16:00:00.000Z",
          attributes: [{ name: "role", value: "Finance Director" }, { name: "outcome_status", value: "completed_in_business_terms" }],
          relationships: [{ objectId: "case:disc-confirmed-1", qualifier: "belongs_to_case" }],
        },
        {
          id: "e4", type: "Receive Discount Request", time: "2026-11-02T09:00:00.000Z",
          attributes: [{ name: "outcome_status", value: "unknown" }],
          relationships: [{ objectId: "case:disc-unknown-1", qualifier: "belongs_to_case" }],
        },
        {
          id: "e5", type: "Receive Discount Request", time: "2026-11-03T09:00:00.000Z",
          attributes: [{ name: "outcome_status", value: "failed" }],
          relationships: [{ objectId: "case:disc-failed-1", qualifier: "belongs_to_case" }],
        },
        {
          id: "e6", type: "Confirm Customer Contract", time: "2026-11-04T10:00:00.000Z",
          attributes: [{ name: "outcome_status", value: "completed_in_business_terms" }, { name: "decision_id", value: privateGraceDec.id }],
          relationships: [
            { objectId: "case:disc-private-grace", qualifier: "belongs_to_case" },
            { objectId: `decision:${privateGraceDec.id}`, qualifier: "subject_decision" },
          ],
        },
      ],
    };

    const ocelJsonImport = await okHttp<ProcessStandardsImportResult>("models.process.standards.import", {
      format: "ocel2_json",
      sourceName: "enterprise-discount-log.ocel.json",
      processName: "Enterprise Discount Approval",
      payload: JSON.stringify(mixedOcel),
    }, ada);
    assert.equal(ocelJsonImport.importRecord.caseCount, 4);
    assert.ok(ocelJsonImport.ontologyMappings.some((m) => m.sourceType === "CustomWidget" && m.ontologyType === "custom:CustomWidget"));
    assert.ok(ocelJsonImport.warnings.length >= 1, "Unrecognized custom object type should emit ontology mapping warning");

    // Verify listImports returns all imports recorded on this engine
    const listedImports = await okHttp<{ imports: ProcessStandardsImportRecord[] }>("models.process.standards.listImports", {}, ada);
    assert.ok(listedImports.imports.length >= 4, "Expected sqlite, xes, bpmn2, and ocel2_json imports listed");

    // Query `copilot.process.context` as Bob over BOTH HTTP and MCP (Bob CANNOT read Grace's private decision!)
    const bobCtxHttp = await okHttp<ProcessContextResult>("copilot.process.context", {
      processId: ocelJsonImport.process.id,
      currentStep: "Receive Discount Request",
    }, bob);
    assert.equal(bobCtxHttp.matched, true);
    assert.equal(bobCtxHttp.modelRequired, false);
    assert.equal(bobCtxHttp.process?.slug, ocelJsonImport.process.slug);
    assert.equal(bobCtxHttp.usualPath.length, 3);
    assert.equal(bobCtxHttp.currentStep?.name, "Receive Discount Request");
    assert.ok(bobCtxHttp.typicalNextSteps.some((s) => s.name === "Review Margin Impact"));
    assert.ok(bobCtxHttp.typicalRoles.includes("Account Executive"));
    assert.ok(bobCtxHttp.typicalRoles.includes("Deal Desk"));

    // Bob MUST receive `disc-confirmed-1` and MUST NOT receive `unknown`, `failed`, or Grace's private decision!
    assert.ok(bobCtxHttp.similarSuccessfulCases.every((c) => c.outcomeStatus === "completed_in_business_terms"));
    assert.ok(bobCtxHttp.similarSuccessfulCases.some((c) => c.caseKey === "case:disc-confirmed-1"));
    assert.ok(!bobCtxHttp.similarSuccessfulCases.some((c) => c.caseKey === "case:disc-unknown-1"), "unknown case MUST be excluded");
    assert.ok(!bobCtxHttp.similarSuccessfulCases.some((c) => c.caseKey === "case:disc-failed-1"), "failed case MUST be excluded");
    assert.ok(!bobCtxHttp.similarSuccessfulCases.some((c) => c.caseKey === "case:disc-private-grace"), "Unreadable private decision case MUST be excluded for Bob");
    assert.ok(!bobCtxHttp.similarSuccessfulCases.some((c) => c.decisionId === privateGraceDec.id), "Private decision MUST NOT leak to Bob");
    assert.ok(bobCtxHttp.excludedNonConfirmedCount >= 2, "Expected >=2 non-confirmed cases counted");
    assert.ok(bobCtxHttp.excludedUnauthorizedCount >= 1, "Expected >=1 unauthorized case counted");

    // MCP parity check for Bob
    const bobCtxMcp = await okMcp<ProcessContextResult>("copilot.process.context", {
      processId: ocelJsonImport.process.id,
      currentStep: "Receive Discount Request",
    }, bobMcp);
    assert.deepEqual(
      bobCtxMcp.similarSuccessfulCases.map((c) => c.caseKey),
      bobCtxHttp.similarSuccessfulCases.map((c) => c.caseKey),
    );
    assert.ok(!bobCtxMcp.similarSuccessfulCases.some((c) => c.caseKey === "case:disc-private-grace"));

    // Grace (owner of the private decision) CAN see her own confirmed-success case over MCP, while STILL excluding unknown/failed!
    const graceCtxMcp = await okMcp<ProcessContextResult>("copilot.process.context", {
      processId: ocelJsonImport.process.id,
      currentStep: "Receive Discount Request",
    }, graceMcp);
    assert.ok(graceCtxMcp.similarSuccessfulCases.some((c) => c.caseKey === "case:disc-private-grace"), "Authorized owner Grace should see her own confirmed-success case");
    assert.ok(!graceCtxMcp.similarSuccessfulCases.some((c) => c.caseKey === "case:disc-unknown-1"));
    assert.ok(!graceCtxMcp.similarSuccessfulCases.some((c) => c.caseKey === "case:disc-failed-1"));

    // -------------------------------------------------------------------------
    // 6. Adversarial Regression: Malicious OCEL 2.0 SQLite imports (HTTP 400, never 500)
    // -------------------------------------------------------------------------
    const dupMapSqlite = buildSqlitePayloadB64((db) => {
      db.exec(`
        CREATE TABLE event (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
        CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
        CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
        CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
        CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
        CREATE TABLE object_object (ocel_source_id TEXT, ocel_target_id TEXT, ocel_qualifier TEXT);
        CREATE TABLE event_submit (ocel_id TEXT PRIMARY KEY, ocel_time TEXT);
        INSERT INTO event VALUES ('e-dup-1', 'SubmitA');
        INSERT INTO event_map_type VALUES ('SubmitA', 'submit'), ('SubmitB', 'submit'), ('SubmitC', 'submit');
        INSERT INTO event_submit VALUES ('e-dup-1', '2026-11-05T09:00:00.000Z');
      `);
    });
    const dupMapImport = await okHttp<ProcessStandardsImportResult>("models.process.standards.import", {
      format: "ocel2_sqlite",
      sourceName: "dup-map.ocel.sqlite",
      processName: "Dedup Map Process",
      payload: dupMapSqlite,
    }, ada);
    assert.equal(dupMapImport.importRecord.eventCount, 1, "Duplicate map_type entries MUST NOT amplify event count");
    assert.ok(dupMapImport.warnings.some((w) => /duplicate event_map_type/i.test(w)));

    const missingColSqlite = buildSqlitePayloadB64((db) => {
      db.exec(`
        CREATE TABLE event (ocel_id TEXT PRIMARY KEY);
        CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
        CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
        CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
        CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
      `);
    });
    const missingColRes = await callHttp("models.process.standards.import", {
      format: "ocel2_sqlite",
      sourceName: "missing-col.sqlite",
      payload: missingColSqlite,
    }, ada);
    assert.equal(missingColRes.status, 400, "Missing SQLite column MUST return HTTP 400 (never 500)");

    const viewSqlite = buildSqlitePayloadB64((db) => {
      db.exec(`
        CREATE TABLE event (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
        CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
        CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
        CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
        CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
        CREATE VIEW evil_view AS SELECT 1 AS x;
      `);
    });
    const viewRes = await callHttp("models.process.standards.import", {
      format: "ocel2_sqlite",
      sourceName: "evil-view.sqlite",
      payload: viewSqlite,
    }, ada);
    assert.equal(viewRes.status, 400, "SQLite containing VIEW MUST be rejected with 400");

    const vtabSqlite = buildSqlitePayloadB64((db) => {
      db.exec(`
        CREATE TABLE event (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
        CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
        CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
        CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
        CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
        CREATE VIRTUAL TABLE evil_fts USING fts5(body);
      `);
    });
    const vtabRes = await callHttp("models.process.standards.import", {
      format: "ocel2_sqlite",
      sourceName: "evil-vtab.sqlite",
      payload: vtabSqlite,
    }, ada);
    assert.equal(vtabRes.status, 400, "SQLite containing VIRTUAL TABLE MUST be rejected with 400");

    const overflowSqlite = buildSqlitePayloadB64((db) => {
      db.exec(`
        CREATE TABLE event (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
        CREATE TABLE object (ocel_id TEXT PRIMARY KEY, ocel_type TEXT);
        CREATE TABLE event_map_type (ocel_type TEXT, ocel_type_map TEXT);
        CREATE TABLE object_map_type (ocel_type TEXT, ocel_type_map TEXT);
        CREATE TABLE event_object (ocel_event_id TEXT, ocel_object_id TEXT, ocel_qualifier TEXT);
        CREATE TABLE event_a (ocel_id TEXT, ocel_time TEXT);
        CREATE TABLE event_b (ocel_id TEXT, ocel_time TEXT);
        INSERT INTO event_map_type VALUES ('A', 'a'), ('B', 'b');
      `);
      const insA = db.prepare("INSERT INTO event_a VALUES (?, '2026-11-05T00:00:00Z')");
      const insB = db.prepare("INSERT INTO event_b VALUES (?, '2026-11-05T00:00:00Z')");
      db.exec("BEGIN");
      for (let i = 0; i < 26_000; i++) insA.run(`oa-${i}`);
      for (let i = 0; i < 26_000; i++) insB.run(`ob-${i}`);
      db.exec("COMMIT");
    });
    const overflowRes = await callHttp("models.process.standards.import", {
      format: "ocel2_sqlite",
      sourceName: "overflow.sqlite",
      payload: overflowSqlite,
    }, ada);
    assert.equal(overflowRes.status, 400, "Cumulative SQLite row overflow MUST be rejected with 400");

    // -------------------------------------------------------------------------
    // 7. Adversarial Regression: Malicious XML (ReDoS, deep nesting, __proto__)
    // -------------------------------------------------------------------------
    const evilLanesBpmn = `<?xml version="1.0"?><bpmn:definitions><bpmn:process id="p_evil" name="Evil">`
      + `<bpmn:lane id="l" name="L">`.repeat(30_000)
      + `</bpmn:process></bpmn:definitions>`;
    const evilLanesRes = await callHttp("models.process.standards.import", {
      format: "bpmn2",
      sourceName: "evil-lanes.bpmn",
      payload: evilLanesBpmn,
    }, ada);
    assert.equal(evilLanesRes.status, 400);

    const evilCommentsXes = `<?xml version="1.0"?><log>` + `<!-- `.repeat(30_000) + `</log>`;
    const evilCommentsRes = await callHttp("models.process.standards.import", {
      format: "xes",
      sourceName: "evil-comments.xes",
      payload: evilCommentsXes,
    }, ada);
    assert.equal(evilCommentsRes.status, 400);

    const nestedTraceRes = await callHttp("models.process.standards.import", {
      format: "xes",
      sourceName: "nested-trace.xes",
      payload: `<log><trace><trace><string key="concept:name" value="x"/></trace></trace></log>`,
    }, ada);
    assert.equal(nestedTraceRes.status, 400);

    const protoXesRes = await callHttp("models.process.standards.import", {
      format: "xes",
      sourceName: "proto.xes",
      payload: `<log><trace><string key="__proto__" value="polluted"/></trace></log>`,
    }, ada);
    assert.equal(protoXesRes.status, 400);

    // -------------------------------------------------------------------------
    // 8. Y.9 Round-Trip: `decision.decided` WITHOUT confirmed business outcome
    //    re-imports as `"unknown"` (NOT `completed_in_business_terms`) and is
    //    excluded from `copilot.process.context`!
    // -------------------------------------------------------------------------
    const unconfirmedDec = await okHttp<{ id: string }>("decisions.decision.create", {
      question: "Unconfirmed Trial Vendor Extension Without Outcome?",
      deciderIds: [adaId],
      informedIds: [bobId],
      options: [{ title: "Approve trial extension", summary: "No business settlement yet" }],
    }, ada);
    const unconfirmedFull = await okHttp<{ id: string; options: Array<{ id: string }> }>("decisions.decision.get", { id: unconfirmedDec.id }, ada);
    await okHttp("decisions.decide", {
      decisionId: unconfirmedDec.id,
      optionId: unconfirmedFull.options[0]!.id,
      rationale: "Decided internally, business outcome not yet confirmed.",
    }, ada);

    const rtExport = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "ocel2_json",
      sinceMs: nowMs - dayMs,
      untilMs: nowMs + dayMs,
    }, ada);
    const rtImport = await okHttp<ProcessStandardsImportResult>("models.process.standards.import", {
      format: "ocel2_json",
      sourceName: "y9-roundtrip.ocel.json",
      processName: "Y9 Roundtrip Check",
      payload: rtExport.content,
    }, ada);
    const rtCases = await harness.database.processStandards.listImportedCases("default", { processId: rtImport.process.id, limit: 200 });
    const unconfirmedCase = rtCases.find((c) => c.caseKey.includes(unconfirmedDec.id) || c.objects.some((o) => o.id === `decision:${unconfirmedDec.id}`));
    assert.ok(unconfirmedCase, "Expected round-tripped case for decided-only decision");
    assert.equal(unconfirmedCase.outcomeStatus, "unknown", "Y.9: decision.decided without confirmed business outcome MUST re-import as unknown");

    const rtCtx = await okHttp<ProcessContextResult>("copilot.process.context", {
      processId: rtImport.process.id,
    }, bob);
    assert.ok(
      !rtCtx.similarSuccessfulCases.some((c) => c.caseKey === unconfirmedCase.caseKey || c.decisionId === unconfirmedDec.id),
      "Y.9: unconfirmed decided-only case MUST NOT appear in copilot.process.context",
    );

    // -------------------------------------------------------------------------
    // 9. Multi-Decision Read-Rights Bypass Regression:
    //    Case referencing BOTH a public decision AND Grace's private decision
    //    MUST be excluded for Bob and included for Grace!
    // -------------------------------------------------------------------------
    const multiDecOcel: Ocel2Log = {
      objectTypes: [
        { name: "Case", attributes: [] },
        { name: "Decision", attributes: [] },
      ],
      eventTypes: [{ name: "Finalize Multi-Decision Deal", attributes: [] }],
      objects: [
        { id: "case:multi-dec-1", type: "Case", attributes: [{ name: "outcome_status", time: "2026-11-06T00:00:00Z", value: "completed_in_business_terms" }] },
        { id: `decision:${publicDec.id}`, type: "Decision" },
        { id: `decision:${privateGraceDec.id}`, type: "Decision" },
      ],
      events: [
        {
          id: "e-multi-1",
          type: "Finalize Multi-Decision Deal",
          time: "2026-11-06T12:00:00.000Z",
          attributes: [
            { name: "outcome_status", value: "completed_in_business_terms" },
            { name: "role", value: "Deal Desk" },
          ],
          relationships: [
            { objectId: "case:multi-dec-1", qualifier: "belongs_to_case" },
            { objectId: `decision:${publicDec.id}`, qualifier: "public_decision" },
            { objectId: `decision:${privateGraceDec.id}`, qualifier: "private_decision" },
          ],
        },
      ],
    };
    const multiDecImport = await okHttp<ProcessStandardsImportResult>("models.process.standards.import", {
      format: "ocel2_json",
      sourceName: "multi-dec.ocel.json",
      processName: "Multi Decision Rights Check",
      payload: JSON.stringify(multiDecOcel),
    }, ada);
    const bobMultiCtx = await okHttp<ProcessContextResult>("copilot.process.context", {
      processId: multiDecImport.process.id,
    }, bob);
    assert.ok(!bobMultiCtx.similarSuccessfulCases.some((c) => c.caseKey === "case:multi-dec-1"), "Multi-decision case MUST be excluded for Bob when ANY referenced decision is unreadable");
    assert.ok(bobMultiCtx.excludedUnauthorizedCount >= 1);

    const graceMultiCtx = await okHttp<ProcessContextResult>("copilot.process.context", {
      processId: multiDecImport.process.id,
    }, grace);
    assert.ok(graceMultiCtx.similarSuccessfulCases.some((c) => c.caseKey === "case:multi-dec-1"), "Grace (who can read BOTH decisions) should see the multi-decision case");

    // -------------------------------------------------------------------------
    // 10. Department-Scoped Case Regression (`memberships.departmentChain`):
    //     Grace in FP&A (child of Finance) CAN see a Finance-restricted case;
    //     Bob (not in Finance) CANNOT!
    // -------------------------------------------------------------------------
    const finDept = await okHttp<{ id: string }>("organization.department.create", { name: "Finance BP80", code: "FIN80" }, ada);
    const fpaDept = await okHttp<{ id: string }>("organization.department.create", { name: "FP&A BP80", parentId: finDept.id, code: "FPA80" }, ada);
    await okHttp("organization.member.departments.set", {
      userId: graceId,
      primaryDepartmentId: fpaDept.id,
      secondaryDepartmentIds: [],
    }, ada);

    await harness.database.processStandards.putImportedCases([{
      id: "case-dept-restricted-bp80",
      workspaceId: "default",
      importId: multiDecImport.importRecord.id,
      processId: multiDecImport.process.id,
      caseKey: "case:finance-dept-only",
      events: [{ id: "ev-fin-1", activity: "Finalize Multi-Decision Deal", time: "2026-11-07T10:00:00.000Z" }],
      objects: [],
      outcomeStatus: "completed_in_business_terms",
      startedAt: Date.parse("2026-11-07T10:00:00.000Z"),
      endedAt: Date.parse("2026-11-07T11:00:00.000Z"),
      actors: ["Finance Controller"],
      departmentId: finDept.id,
      metadata: { departmentRestricted: true },
    }]);

    const graceDeptCtx = await okHttp<ProcessContextResult>("copilot.process.context", {
      processId: multiDecImport.process.id,
    }, grace);
    assert.ok(
      graceDeptCtx.similarSuccessfulCases.some((c) => c.caseKey === "case:finance-dept-only"),
      "Grace (member of child dept FP&A under Finance) MUST see Finance-restricted case via departmentChain",
    );

    const bobDeptCtx = await okHttp<ProcessContextResult>("copilot.process.context", {
      processId: multiDecImport.process.id,
    }, bob);
    assert.ok(
      !bobDeptCtx.similarSuccessfulCases.some((c) => c.caseKey === "case:finance-dept-only"),
      "Bob (outside Finance department) MUST NOT see Finance-restricted case",
    );

    // -------------------------------------------------------------------------
    // 11. `processId`-Filtered Export Regression:
    //     Exporting with `processId: xesImport.process.id` includes ONLY that
    //     process's events/cases and excludes unrelated workspace activity!
    // -------------------------------------------------------------------------
    const scopedExport = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "ocel2_json",
      processId: xesImport.process.id,
    }, ada);
    const scopedLog = JSON.parse(scopedExport.content) as Ocel2Log;
    assert.ok(scopedLog.events.some((e) => e.type === "Submit Vendor Application"), "Scoped export must contain target process events");
    assert.ok(scopedLog.objects.some((o) => o.id === "case:vendor-case-101"), "Scoped export must contain target process case");
    assert.ok(!scopedExport.content.includes("corr-q4-deal-2"), "Scoped export MUST exclude unrelated workspace trace spans");
    assert.ok(!scopedExport.content.includes("erp.invoice.settle"), "Scoped export MUST exclude unrelated ERP spans");
    assert.ok(!scopedLog.objects.some((o) => o.id === `decision:${publicDec.id}`), "Scoped export MUST exclude unrelated workspace decisions");

    // -------------------------------------------------------------------------
    // 12. XES `org:role` vs `org:resource` Regression:
    //     Person full names in `org:resource` MUST NEVER leak into `typicalRoles`
    //     or `usualPath[].role`!
    // -------------------------------------------------------------------------
    const roleVsResourceXes = `<?xml version="1.0" encoding="UTF-8"?>
<log xes.version="1849-2023" xmlns="http://www.xes-standard.org/">
  <string key="concept:name" value="Privacy Role Check XES"/>
  <trace>
    <string key="concept:name" value="privacy-case-1"/>
    <string key="ow:outcome_status" value="completed_in_business_terms"/>
    <event>
      <string key="concept:name" value="Audit Controls"/>
      <date key="time:timestamp" value="2026-11-08T09:00:00.000Z"/>
      <string key="org:resource" value="Jane Secretname"/>
      <string key="org:role" value="Compliance Auditor"/>
    </event>
    <event>
      <string key="concept:name" value="Archive Report"/>
      <date key="time:timestamp" value="2026-11-08T10:00:00.000Z"/>
      <string key="org:resource" value="John Privateperson"/>
    </event>
  </trace>
</log>`;
    const roleXesImport = await okHttp<ProcessStandardsImportResult>("models.process.standards.import", {
      format: "xes",
      sourceName: "privacy-role-check.xes",
      payload: roleVsResourceXes,
    }, ada);
    const roleXesCtx = await okHttp<ProcessContextResult>("copilot.process.context", {
      processId: roleXesImport.process.id,
    }, bob);
    assert.deepEqual(roleXesCtx.typicalRoles, ["Compliance Auditor"]);
    assert.ok(!JSON.stringify(roleXesCtx).includes("Jane Secretname"), "org:resource full name MUST NOT leak into process context");
    assert.ok(!JSON.stringify(roleXesCtx).includes("John Privateperson"), "org:resource full name MUST NOT leak into process context");

    // -------------------------------------------------------------------------
    // 13. Defense-in-Depth (#9):
    //     a) Per-export random nonce pseudonymization (different actor_* across exports)
    //     b) CloudEvents structured payloadSchema check (no fallback to envelope id/type)
    // -------------------------------------------------------------------------
    const exportA = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "ocel2_json",
      sinceMs: nowMs - dayMs,
      untilMs: nowMs + dayMs,
    }, ada);
    const exportB = await okHttp<ProcessStandardsExportResult>("models.process.standards.export", {
      format: "ocel2_json",
      sinceMs: nowMs - dayMs,
      untilMs: nowMs + dayMs,
    }, ada);
    const actorsA = new Set(
      (JSON.parse(exportA.content) as Ocel2Log).events
        .flatMap((e) => e.attributes ?? [])
        .filter((a) => a.name === "org:resource" && a.value.startsWith("actor_"))
        .map((a) => a.value),
    );
    const actorsB = new Set(
      (JSON.parse(exportB.content) as Ocel2Log).events
        .flatMap((e) => e.attributes ?? [])
        .filter((a) => a.name === "org:resource" && a.value.startsWith("actor_"))
        .map((a) => a.value),
    );
    assert.ok(actorsA.size >= 1 && actorsB.size >= 1, "Expected pseudonymized actor_* attributes in both exports");
    for (const pseudo of actorsA) {
      assert.ok(!actorsB.has(pseudo), `Pseudonym ${pseudo} MUST NOT repeat across independent exports (per-export random nonce)`);
    }

    const schemaHook = await okHttp<IncomingWebhookWithSecret>("automation.webhook.create", {
      flowId: createdFlow.id,
      hmacMode: "standard_webhooks",
      runAsKind: "owner",
      payloadSchema: {
        type: "object",
        required: ["id", "type"],
        properties: { id: { type: "string" }, type: { type: "string" } },
      },
    }, ada);
    const schemaHookPath = new URL(schemaHook.url).pathname;
    const emptyDataCe = JSON.stringify({
      specversion: "1.0",
      id: "ce-schema-bypass-attempt",
      source: "https://erp.example.com/orders",
      type: "com.erp.order.submitted",
      data: {},
    });
    const schemaBypassRes = await harness.server.app.inject({
      method: "POST",
      url: schemaHookPath,
      headers: signStandard(schemaHook.secret, "msg-ce-schema-1", tsSec, emptyDataCe, {
        "content-type": "application/cloudevents+json",
      }),
      payload: emptyDataCe,
    });
    assert.equal(
      schemaBypassRes.statusCode,
      400,
      "Structured CloudEvent with empty data MUST fail a data payloadSchema requiring id/type (no envelope fallback unless schema declares specversion)",
    );
  });
}
