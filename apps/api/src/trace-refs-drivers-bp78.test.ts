import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test, type TestContext } from "node:test";
import { API, type Session } from "@open-workspace/core/api";
import { passageAnchorHref, toWebAnnotationTarget } from "@open-workspace/core/anchors";
import { toolName } from "@open-workspace/core/capability";
import { isPassageAnchor } from "@open-workspace/core/knowledge";
import {
  AUTOMATION_DRIVER_CAPABILITIES,
  AUTOMATION_EXTERNAL_REF_CAPABILITIES,
  AUTOMATION_TRACE_CAPABILITIES,
  CORRELATION_HEADER,
  deriveTraceId,
  isValidTraceparent,
  parseTraceparent,
  TRACE_REFS_DRIVERS_EVENTS,
  TRACEPARENT_HEADER,
  type DeclaredProcessDriver,
  type TraceSummaryEntry,
  type UnifiedTraceTimeline,
} from "@open-workspace/core/trace-propagation";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP78 — Distributed Trace Propagation (Y.1), Payload-Free ExternalRecordReference & Final
 * `outsideRecord` PassageAnchor (Y.4 / Z.17 E.9), and Declared Process Drivers & Handover Points (Y.5).
 *
 * Verified across BOTH SQLite and PostgreSQL over BOTH HTTP and MCP:
 *   - Part P.3 (Model-free operation): all 11 BP78 capabilities run with zero model configured and appear
 *     in MCP `tools/list`.
 *   - XSY-BP-AT-01 (trace): real multi-step flow calling mock CRM read -> decision wait -> CRM write-back
 *     propagates the EXACT SAME W3C `traceId` (`traceparent`) and `X-Open-Workspace-Correlation` across
 *     outbound requests, stitches one chronological timeline with separated `model_processing`, `outside_call`,
 *     and `waiting_for_person` stage times, carries `traceparent` on CloudEvents webhook deliveries, captures
 *     validated inbound trace headers (rejecting CRLF injections), and strictly enforces live rights filtering.
 *   - XSY-BP-004 & `outsideRecord` anchor: `ExternalRecordReference` stores connection/record/field/status/time
 *     without copying remote record payloads, rejects unsafe non-https URLs, enforces live connection access,
 *     and resolves via `automation.externalRef.resolveAnchor` + `toWebAnnotationTarget` + `passageAnchorHref`.
 *   - XSY-BP-AT-05 (declared drivers): ERP-driven `outside_system` purchase process declares start/end handovers,
 *     refuses workspace retry/timeout scheduling, and reports completion STRICTLY ONCE (atomic CAS suppressing
 *     duplicate events/handovers on second report).
 */

interface CapturedRequest {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: string;
}

let mockServer: ReturnType<typeof createServer>;
let mockPort = 0;
const capturedRequests: CapturedRequest[] = [];

const ALL_BP78_CAPS = [
  ...Object.values(AUTOMATION_TRACE_CAPABILITIES),
  ...Object.values(AUTOMATION_EXTERNAL_REF_CAPABILITIES),
  ...Object.values(AUTOMATION_DRIVER_CAPABILITIES),
] as const;

before(async () => {
  mockServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      capturedRequests.push({
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      });
      res.setHeader("content-type", "application/json");
      if (req.url?.startsWith("/crm/opportunities")) {
        res.statusCode = 200;
        res.end(JSON.stringify({ id: "OPP-9001", stage: "Negotiation", amount: 120000 }));
        return;
      }
      if (req.url?.startsWith("/crm/proposals")) {
        res.statusCode = 200;
        res.end(JSON.stringify({ accepted: true, proposalId: "PROP-9001", status: "Proposal Sent" }));
        return;
      }
      res.statusCode = 200;
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", () => resolve()));
  mockPort = (mockServer.address() as AddressInfo).port;
});

after(async () => {
  await new Promise<void>((resolve) => mockServer.close(() => resolve()));
});

async function setupServer(context: TestContext, engine: "sqlite" | "postgres") {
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

  return { harness, callHttp, okHttp, callMcp, okMcp, listMcpTools };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, timeoutMs = 10_000, label = "condition"): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP78 full suite on ${engine.toUpperCase()} (HTTP + MCP): P.3 model-free, Y.1 traceparent & rights-filtered timeline, Y.4 ExternalRecordReference & outsideRecord anchor, Y.5 declared drivers & once-only handover`, async (t) => {
    capturedRequests.length = 0;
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
    const adaMcp = (await harness.app("Ada BP78 MCP", ada, "read write administer")).headers;
    const graceMcp = (await harness.app("Grace BP78 MCP", grace, "read write")).headers;

    // -----------------------------------------------------------------------
    // 1. Part P.3: Zero model configured -> ALL 11 BP78 capabilities ready over HTTP & MCP
    // -----------------------------------------------------------------------
    const mcpTools = await listMcpTools(adaMcp);
    for (const capId of ALL_BP78_CAPS) {
      assert.ok(
        mcpTools.includes(toolName(capId)),
        `Expected ${capId} (${toolName(capId)}) in MCP tools/list without any model configured`,
      );
    }

    // -----------------------------------------------------------------------
    // 2. XSY-BP-AT-01 (trace): Real multi-step flow (CRM read -> wait for owner -> CRM write-back)
    //    carries EXACT SAME W3C traceId & X-Open-Workspace-Correlation across outbound HTTP requests!
    // -----------------------------------------------------------------------
    const crmAddress = `http://127.0.0.1:${mockPort}`;
    const createdConn = await okHttp<{ id: string }>(
      "automation.admin.connection.create",
      {
        name: "Acme CRM",
        address: crmAddress,
        proof: { kind: "signed" },
        operations: [
          { name: "opportunity.get", method: "GET", path: "/crm/opportunities" },
          { name: "proposal.write", method: "POST", path: "/crm/proposals" },
        ],
        users: { everyone: false, people: [adaId, graceId], groups: [] },
        data: { kinds: ["input", "outside"] },
        approval: { firstUse: false },
      },
      ada,
    );
    const crmConnId = createdConn.id;

    // Create a manual flow for Grace: Read CRM opportunity -> Ask Grace for approval -> Write proposal back to CRM
    const flowDef = {
      document: { dsl: "1.0.0", namespace: "default", name: "crm-discount-proposal", version: "1.0.0", title: "CRM Proposal Flow" },
      do: [
        {
          readOpportunity: {
            call: "automation.connection.call:1@default",
            with: { connection: crmConnId, operation: "opportunity.get", body: { id: "OPP-9001" } },
            export: { as: "${ $context + { opp: . } }" },
          },
        },
        {
          ownerApproval: {
            call: "automation.decision.ask:1@default",
            with: {
              message: "Approve drafted proposal for OPP-9001?",
              approvers: [graceId],
            },
          },
        },
        {
          writeProposal: {
            call: "automation.connection.call:1@default",
            with: {
              connection: crmConnId,
              operation: "proposal.write",
              body: { opportunityId: "OPP-9001", approved: true },
            },
          },
        },
      ],
    };

    const createdFlow = await okHttp<{ id: string; draftRevision: number }>(
      "automation.flow.create",
      { definition: flowDef },
      grace,
    );
    await okHttp(
      "automation.flow.turnon",
      { id: createdFlow.id, revision: createdFlow.draftRevision },
      grace,
    );

    // Run the flow as Grace
    const startedRun = await okHttp<{ run: string }>(
      "automation.flow.run",
      { id: createdFlow.id, mode: "live" },
      grace,
    );
    const runId = startedRun.run;

    // Wait for step 1 (CRM read) to complete and step 2 (ownerApproval) to pause as waiting
    const pendingDecision = await waitFor(async () => {
      const list = await okHttp<{ id: string; run: string }[]>("automation.decision.list", {}, grace);
      return list.find((d) => d.run === runId);
    }, 30_000, "pending approval decision");

    // Approve the owner waiting step
    await okHttp("automation.decision.answer", { id: pendingDecision.id, approved: true }, grace);

    // Wait for step 3 (CRM write-back) to complete and run to finish as `done`
    const doneRun = await waitFor(async () => {
      const r = await okHttp<{ id: string; state: string; correlationId?: string }>(
        "automation.run.get",
        { id: runId },
        grace,
      );
      if (r.state === "failed") throw new Error(`Flow run failed unexpectedly: ${JSON.stringify(r)}`);
      return r.state === "done" ? r : undefined;
    }, 30_000, "completed flow run");
    assert.equal(doneRun.state, "done");

    // Verify the mock CRM received BOTH the read AND write-back requests with IDENTICAL W3C traceId and correlation header!
    const crmReads = capturedRequests.filter((r) => r.url.startsWith("/crm/opportunities"));
    const crmWrites = capturedRequests.filter((r) => r.url.startsWith("/crm/proposals"));
    assert.ok(crmReads.length >= 1, "Expected CRM read request");
    assert.ok(crmWrites.length >= 1, "Expected CRM write-back request");

    const readTpRaw = String(crmReads[0].headers[TRACEPARENT_HEADER] ?? "");
    const writeTpRaw = String(crmWrites[0].headers[TRACEPARENT_HEADER] ?? "");
    const readCorr = String(crmReads[0].headers[CORRELATION_HEADER.toLowerCase()] ?? "");
    const writeCorr = String(crmWrites[0].headers[CORRELATION_HEADER.toLowerCase()] ?? "");

    const parsedReadTp = parseTraceparent(readTpRaw);
    const parsedWriteTp = parseTraceparent(writeTpRaw);
    assert.ok(parsedReadTp, `Invalid read traceparent: ${readTpRaw}`);
    assert.ok(parsedWriteTp, `Invalid write traceparent: ${writeTpRaw}`);
    assert.equal(parsedReadTp.traceId, parsedWriteTp.traceId, "CRM read and write-back MUST share the exact same W3C traceId!");
    assert.notEqual(parsedReadTp.parentId, parsedWriteTp.parentId, "Each outbound hop must use a fresh child spanId");
    assert.equal(readCorr, writeCorr, "CRM read and write-back MUST share X-Open-Workspace-Correlation");
    assert.equal(parsedReadTp.traceId, deriveTraceId(readCorr));

    // Create a decision owned by Grace and record separated Y.2 stage times + ExternalRecordReference on the SAME correlationId!
    const graceDecision = await okHttp<{ id: string }>(
      "decisions.decision.create",
      { question: "Approve OPP-9001 15% discount?", ownerId: graceId, deciderIds: [graceId] },
      grace,
    );
    const nowMs = Date.now();
    await okHttp("automation.stages.record", {
      correlationId: readCorr,
      decisionId: graceDecision.id,
      flowRunId: runId,
      stepKey: "draft-proposal",
      stageTimeClass: "model_processing",
      durationMs: 1400,
      startedAt: nowMs - 6000,
      endedAt: nowMs - 4600,
    }, grace);
    await okHttp("automation.stages.record", {
      correlationId: readCorr,
      decisionId: graceDecision.id,
      flowRunId: runId,
      stepKey: "owner-wait",
      stageTimeClass: "waiting_for_person",
      durationMs: 3200,
      startedAt: nowMs - 4600,
      endedAt: nowMs - 1400,
    }, grace);

    // -----------------------------------------------------------------------
    // 3. Y.4 ExternalRecordReference (payload-free) & FINAL `outsideRecord` Anchor Kind
    // -----------------------------------------------------------------------
    // Reject attempts to store remote record payload bodies!
    const rejectedPayload = await callHttp(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert,
      {
        connectionId: crmConnId,
        recordId: "OPP-9001",
        displayLabel: "Acme Q4 Opportunity",
        payload: { secretRemoteData: "must not be copied" },
      },
      grace,
    );
    assert.equal(rejectedPayload.status, 400, "Must reject remote payload body copy fields");

    // Reject unsafe non-https href
    const rejectedHref = await callHttp(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert,
      {
        connectionId: crmConnId,
        recordId: "OPP-9001",
        displayLabel: "Acme Q4 Opportunity",
        href: "javascript:alert(1)",
      },
      grace,
    );
    assert.equal(rejectedHref.status, 400, "Must reject non-https href");

    // Upsert valid payload-free ExternalRecordReference over HTTP
    const upsertedRef = await okHttp<{
      id: string;
      connectionId: string;
      recordId: string;
      field?: string;
      statusAsOfText: string;
      anchor: { kind: "outsideRecord"; connectionId: string; recordId: string; field?: string };
      anchorHref: string;
      webAnnotationTarget: unknown;
    }>(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert,
      {
        connectionId: crmConnId,
        systemName: "Acme CRM",
        recordType: "opportunity",
        recordId: "OPP-9001",
        displayLabel: "Acme Q4 Opportunity",
        field: "discount_pct",
        href: "https://crm.example.com/opportunities/OPP-9001",
        lastSeenStatus: "Proposal Sent",
        lastSeenAt: "2026-12-09T09:00:00.000Z",
        decisionId: graceDecision.id,
        correlationId: readCorr,
      },
      grace,
    );
    assert.equal(upsertedRef.statusAsOfText, "Proposal Sent — status as of 2026-12-09T09:00:00.000Z, from Acme CRM");
    assert.equal(isPassageAnchor(upsertedRef.anchor), true);
    assert.deepEqual(upsertedRef.anchor, {
      kind: "outsideRecord",
      connectionId: crmConnId,
      recordId: "OPP-9001",
      field: "discount_pct",
    });
    assert.ok(upsertedRef.anchorHref.startsWith("#/flows/external-ref?connection="));
    const expectedHref = passageAnchorHref(
      { workspace: "default", type: "automation.externalRef", id: upsertedRef.id },
      upsertedRef.anchor,
    );
    assert.ok(expectedHref?.includes("record=OPP-9001"));
    assert.ok(expectedHref?.includes("field=discount_pct"));
    assert.deepEqual(
      upsertedRef.webAnnotationTarget,
      toWebAnnotationTarget(
        `https://workspace.open-workspace.local/external-refs/${encodeURIComponent(crmConnId)}/OPP-9001`,
        upsertedRef.anchor,
        (upsertedRef.webAnnotationTarget as { revision?: string }).revision,
      ),
    );

    // Refresh status over MCP (payload-free!)
    const refreshedRef = await okMcp<{ id: string; lastSeenStatus: string; statusAsOfText: string }>(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.refreshStatus,
      {
        id: upsertedRef.id,
        lastSeenStatus: "Approved by Customer",
        lastSeenAt: "2026-12-09T10:15:00.000Z",
      },
      graceMcp,
    );
    assert.equal(refreshedRef.lastSeenStatus, "Approved by Customer");
    assert.equal(refreshedRef.statusAsOfText, "Approved by Customer — status as of 2026-12-09T10:15:00.000Z, from Acme CRM");

    // Resolve `outsideRecord` anchor: Grace (authorized) -> exact; Bob (no connection access) -> unavailable/unreadable!
    const graceResolved = await okMcp<{
      resolution: { status: string; matchedText?: string };
      reference?: { id: string; displayLabel: string };
      statusAsOfText?: string;
    }>(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.resolveAnchor,
      { connectionId: crmConnId, recordId: "OPP-9001", field: "discount_pct" },
      graceMcp,
    );
    assert.equal(graceResolved.resolution.status, "exact");
    assert.equal(graceResolved.reference?.displayLabel, "Acme Q4 Opportunity");
    assert.match(graceResolved.statusAsOfText ?? "", /Approved by Customer/);

    const bobResolved = await okHttp<{
      resolution: { status: string; reason?: string };
      reference?: unknown;
    }>(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.resolveAnchor,
      { connectionId: crmConnId, recordId: "OPP-9001", field: "discount_pct" },
      bob,
    );
    assert.equal(bobResolved.resolution.status, "unavailable");
    assert.equal(bobResolved.resolution.reason, "unreadable");
    assert.equal(bobResolved.reference, undefined);

    // Bob gets uniform 404 on direct get by ID (same as nonexistent ID — zero existence oracle!) and empty list
    const bobGetRef = await callHttp(AUTOMATION_EXTERNAL_REF_CAPABILITIES.get, { id: upsertedRef.id }, bob);
    const bobGetNonexistent = await callHttp(AUTOMATION_EXTERNAL_REF_CAPABILITIES.get, { id: "nonexistent-ref-id" }, bob);
    assert.equal(bobGetRef.status, 404);
    assert.equal(bobGetNonexistent.status, 404);
    assert.deepEqual(bobGetRef.body, bobGetNonexistent.body, "Direct get by ID MUST return uniform 404 without existence oracle");
    const bobListRefs = await okHttp<{ items: unknown[] }>(AUTOMATION_EXTERNAL_REF_CAPABILITIES.list, {}, bob);
    assert.equal(bobListRefs.items.length, 0);

    // -----------------------------------------------------------------------
    // 4. Unified Trace Timeline (HTTP + MCP) & STRICT Rights Filtering
    // -----------------------------------------------------------------------
    const timelineHttp = await okHttp<UnifiedTraceTimeline>(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { flowRunId: runId },
      grace,
    );
    assert.equal(timelineHttp.traceId, parsedReadTp.traceId);
    assert.equal(isValidTraceparent(timelineHttp.traceparent), true);
    assert.ok(timelineHttp.spans.some((s) => s.channel === "http" && s.operationName.includes("opportunity.get")));
    assert.ok(timelineHttp.spans.some((s) => s.channel === "http" && s.operationName.includes("proposal.write")));
    assert.ok(timelineHttp.spans.every((s) => s.traceId === parsedReadTp.traceId));

    // Separated Y.2 stage-time buckets include model_processing, outside_call, and waiting_for_person!
    const byClass = new Map(timelineHttp.summary.byStageTimeClass.map((b) => [b.stageTimeClass, b]));
    assert.ok((byClass.get("model_processing")?.totalDurationMs ?? 0) >= 1400);
    assert.ok((byClass.get("waiting_for_person")?.totalDurationMs ?? 0) >= 3200);
    assert.ok((byClass.get("outside_call")?.count ?? 0) >= 2);

    // Touched external reference appears in the timeline
    assert.equal(timelineHttp.externalReferences.length, 1);
    assert.equal(timelineHttp.externalReferences[0].recordId, "OPP-9001");

    // Same timeline over MCP
    const timelineMcp = await okMcp<UnifiedTraceTimeline>(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { traceId: parsedReadTp.traceId },
      graceMcp,
    );
    assert.equal(timelineMcp.traceId, parsedReadTp.traceId);
    assert.equal(timelineMcp.spans.length, timelineHttp.spans.length);

    // STRICT RIGHTS FILTERING & ZERO EXISTENCE ORACLE:
    // Bob querying Grace's traceId or correlationId gets uniform 404 identical to a nonexistent traceId/correlationId!
    const bobTimelineByTrace = await callHttp(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { traceId: parsedReadTp.traceId },
      bob,
    );
    const bobTimelineNonexistent = await callHttp(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" },
      bob,
    );
    assert.equal(bobTimelineByTrace.status, 404, "Unauthorized traceId query MUST return uniform 404");
    assert.equal(bobTimelineNonexistent.status, 404);
    assert.deepEqual(bobTimelineByTrace.body, bobTimelineNonexistent.body, "Secret vs nonexistent traceId MUST be indistinguishable");

    const bobTimelineByCorr = await callHttp(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { correlationId: readCorr },
      bob,
    );
    const bobTimelineBadCorr = await callHttp(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { correlationId: "nonexistent-correlation-xyz" },
      bob,
    );
    assert.equal(bobTimelineByCorr.status, 404);
    assert.deepEqual(bobTimelineByCorr.body, bobTimelineBadCorr.body);

    const bobTimelineByRun = await callHttp(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { flowRunId: runId },
      bob,
    );
    assert.equal(bobTimelineByRun.status, 403);

    const bobTraceList = await okHttp<{ traces: TraceSummaryEntry[] }>(
      AUTOMATION_TRACE_CAPABILITIES.list,
      {},
      bob,
    );
    assert.equal(bobTraceList.traces.length, 0, "Unauthorized caller MUST NOT see private traces in trace.list");

    // Non-admin Grace cannot query incident traces
    const graceIncidentTimeline = await callHttp(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { incidentId: "inc-secret-1" },
      grace,
    );
    assert.equal(graceIncidentTimeline.status, 403);

    // -----------------------------------------------------------------------
    // 5. Inbound Trace Capture (HTTP + MCP) + CRLF Injection Rejection + CloudEvents Delivery
    // -----------------------------------------------------------------------
    // Register a CloudEvents webhook subscription pointing to our mock server
    await okHttp(
      "workspace.subscription.create",
      {
        address: `${crmAddress}/webhooks/cloudevents`,
        types: ["automation.*"],
        description: "BP78 traceparent CloudEvents test",
      },
      ada,
    );

    const inboundTraceId = "1234567890abcdef1234567890abcdef";
    const inboundTraceparent = `00-${inboundTraceId}-abcdef0123456789-01`;
    const inboundCorr = "ext-erp-order-777";
    await okHttp(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert,
      {
        connectionId: crmConnId,
        systemName: "SAP ERP",
        recordType: "purchase_order",
        recordId: "PO-777",
        displayLabel: "ERP Purchase Order 777",
        lastSeenStatus: "Open",
      },
      {
        ...ada,
        [TRACEPARENT_HEADER]: inboundTraceparent,
        [CORRELATION_HEADER]: inboundCorr,
      },
    );

    // Wait for CloudEvents webhook delivery and verify BOTH HTTP headers and CloudEvents JSON `traceparent` extension!
    const ceDelivery = await waitFor(async () => {
      return capturedRequests.find(
        (r) => r.url === "/webhooks/cloudevents" && r.body.includes("PO-777"),
      );
    }, 30_000, "CloudEvents webhook delivery");

    const ceHeaderTp = parseTraceparent(String(ceDelivery.headers[TRACEPARENT_HEADER] ?? ""));
    assert.ok(ceHeaderTp, "CloudEvents delivery MUST carry W3C traceparent HTTP header");
    assert.equal(ceHeaderTp.traceId, inboundTraceId, "CloudEvents delivery MUST preserve inbound external traceId!");
    assert.equal(ceDelivery.headers[CORRELATION_HEADER.toLowerCase()], inboundCorr);
    const ceBody = JSON.parse(ceDelivery.body) as { traceparent?: string; correlationid?: string };
    assert.equal(parseTraceparent(ceBody.traceparent)?.traceId, inboundTraceId);
    assert.equal(ceBody.correlationid, inboundCorr);

    // Malformed / CRLF-injected inbound headers must NEVER crash or pollute correlationId
    const badRes = await okHttp<{ id: string; correlationId?: string }>(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert,
      {
        connectionId: crmConnId,
        recordId: "PO-BAD-HDR",
        displayLabel: "Header Injection Check",
      },
      {
        ...ada,
        [TRACEPARENT_HEADER]: "00-00000000000000000000000000000000-0000000000000000-01",
        [CORRELATION_HEADER]: "invalid spaces not allowed",
      },
    );
    assert.notEqual(badRes.correlationId, "invalid spaces not allowed");

    // -----------------------------------------------------------------------
    // 6. XSY-BP-AT-05: Declared Process Drivers & Handover Points (Y.5)
    //    ERP-driven `outside_system` refuses workspace retries/timeouts and reports completion STRICTLY ONCE!
    // -----------------------------------------------------------------------
    // Refuses setting workspace retryPolicy on an outside_system driver
    const badDriverRes = await callHttp(
      AUTOMATION_DRIVER_CAPABILITIES.declare,
      {
        targetKind: "decision_action",
        targetId: `${graceDecision.id}:erp-po`,
        driverKind: "outside_system",
        driverSystemName: "SAP ERP",
        retryPolicy: { maxRetries: 3, timeoutMs: 60_000 },
      },
      grace,
    );
    assert.equal(badDriverRes.status, 400, "Must refuse workspace retry/timeout policy on outside_system driver");

    // Declare ERP-driven purchase process cleanly over HTTP
    const erpDriver = await okHttp<DeclaredProcessDriver>(
      AUTOMATION_DRIVER_CAPABILITIES.declare,
      {
        targetKind: "decision_action",
        targetId: `${graceDecision.id}:erp-po`,
        driverKind: "outside_system",
        driverSystemName: "SAP ERP",
        connectionId: crmConnId,
        startHandover: {
          kind: "webhook",
          name: "erp.purchase.reviewRequested",
          description: "SAP ERP asks Open Workspace to hold a supplier review meeting and produce a decision document.",
        },
        endHandover: {
          kind: "cloudevent",
          name: "erp.purchase.handoverCompleted",
          eventType: TRACE_REFS_DRIVERS_EVENTS.driverHandoverCompleted,
          payloadSchema: { type: "object", required: ["meetingId", "documentId"] },
        },
      },
      grace,
    );
    assert.equal(erpDriver.driverKind, "outside_system");
    assert.equal(erpDriver.driverSystemName, "SAP ERP");
    assert.equal(erpDriver.handoverState, "idle");

    // Verify retrieval & listing over MCP
    const fetchedDriver = await okMcp<DeclaredProcessDriver>(
      AUTOMATION_DRIVER_CAPABILITIES.get,
      { targetKind: "decision_action", targetId: `${graceDecision.id}:erp-po` },
      graceMcp,
    );
    assert.equal(fetchedDriver.id, erpDriver.id);

    const listedDrivers = await okMcp<{ items: DeclaredProcessDriver[] }>(
      AUTOMATION_DRIVER_CAPABILITIES.list,
      { driverKind: "outside_system" },
      graceMcp,
    );
    assert.ok(listedDrivers.items.some((d) => d.id === erpDriver.id));

    // Bob gets uniform 404 on direct driver.get by ID (identical to nonexistent ID — zero existence oracle!)
    const bobDriverRes = await callHttp(AUTOMATION_DRIVER_CAPABILITIES.get, { id: erpDriver.id }, bob);
    const bobDriverMissing = await callHttp(AUTOMATION_DRIVER_CAPABILITIES.get, { id: "nonexistent-driver-id" }, bob);
    assert.equal(bobDriverRes.status, 404);
    assert.equal(bobDriverMissing.status, 404);
    assert.deepEqual(bobDriverRes.body, bobDriverMissing.body);

    // Attempting to schedule a retry or timeout on ERP-driven process is REFUSED (412 precondition_failed)
    const refusedRetry = await callHttp(
      AUTOMATION_DRIVER_CAPABILITIES.reportHandover,
      { id: erpDriver.id, action: "retry" },
      grace,
    );
    assert.equal(refusedRetry.status, 412, "Must NEVER schedule retry on outside_system driver");

    const refusedTimeout = await callHttp(
      AUTOMATION_DRIVER_CAPABILITIES.reportHandover,
      { id: erpDriver.id, action: "timeout" },
      grace,
    );
    assert.equal(refusedTimeout.status, 412, "Must NEVER schedule timeout on outside_system driver");

    // First handover completion report: succeeds, reports ONCE, schedules 0 retries & 0 timeouts!
    const firstHandover = await okHttp<{
      driver: DeclaredProcessDriver;
      reported: boolean;
      duplicateSuppressed: boolean;
      retriesScheduled: number;
      timeoutsScheduled: number;
      traceparent: string;
    }>(
      AUTOMATION_DRIVER_CAPABILITIES.reportHandover,
      {
        id: erpDriver.id,
        correlationId: "erp-po-run-42",
        decisionId: graceDecision.id,
        receipt: { meetingId: "meet-po-42", documentId: "doc-po-42", chosenSupplier: "Northwind" },
      },
      grace,
    );
    assert.equal(firstHandover.reported, true);
    assert.equal(firstHandover.duplicateSuppressed, false);
    assert.equal(firstHandover.retriesScheduled, 0);
    assert.equal(firstHandover.timeoutsScheduled, 0);
    assert.equal(firstHandover.driver.handoverState, "completed_reported");
    assert.equal(isValidTraceparent(firstHandover.traceparent), true);

    // Second (duplicate) handover report over MCP: idempotently suppressed, NEVER emits a second event!
    const secondHandover = await okMcp<{
      driver: DeclaredProcessDriver;
      reported: boolean;
      duplicateSuppressed: boolean;
      retriesScheduled: number;
      timeoutsScheduled: number;
    }>(
      AUTOMATION_DRIVER_CAPABILITIES.reportHandover,
      {
        id: erpDriver.id,
        correlationId: "erp-po-run-42",
        decisionId: graceDecision.id,
        receipt: { meetingId: "meet-po-42", documentId: "doc-po-42", chosenSupplier: "DuplicateAttempt" },
      },
      graceMcp,
    );
    assert.equal(secondHandover.reported, false);
    assert.equal(secondHandover.duplicateSuppressed, true);
    assert.equal(secondHandover.retriesScheduled, 0);
    assert.equal(secondHandover.timeoutsScheduled, 0);
    assert.equal(secondHandover.driver.completionReceipt?.chosenSupplier, "Northwind");

    // Verify outbox contains ALL 3 declared BP78 events and EXACTLY ONE `automation.driver.handoverCompleted` for this target!
    const allOutbox = await harness.database.work.outbox.list({ workspace: "default", limit: 500 });
    const outboxTypes = new Set(allOutbox.map((ev) => ev.type));
    assert.ok(outboxTypes.has(TRACE_REFS_DRIVERS_EVENTS.spanRecorded), "Expected automation.trace.spanRecorded event");
    assert.ok(outboxTypes.has(TRACE_REFS_DRIVERS_EVENTS.externalRefObserved), "Expected automation.externalRef.observed event");
    assert.ok(outboxTypes.has(TRACE_REFS_DRIVERS_EVENTS.driverHandoverCompleted), "Expected automation.driver.handoverCompleted event");
    const matchingHandovers = allOutbox.filter(
      (ev) => ev.type === TRACE_REFS_DRIVERS_EVENTS.driverHandoverCompleted && (ev.data as { id?: string }).id === erpDriver.id,
    );
    assert.equal(matchingHandovers.length, 1, "Handover completion event MUST be emitted strictly once!");

    // Workspace-driven flow declaration accepts retryPolicy cleanly
    const wsDriver = await okHttp<DeclaredProcessDriver>(
      AUTOMATION_DRIVER_CAPABILITIES.declare,
      {
        targetKind: "flow",
        targetId: createdFlow.id,
        driverKind: "workspace",
        retryPolicy: { maxRetries: 3, timeoutMs: 30_000, backoffMs: 1_000 },
      },
      grace,
    );
    assert.equal(wsDriver.driverKind, "workspace");
    assert.equal(wsDriver.retryPolicy?.maxRetries, 3);

    // -----------------------------------------------------------------------
    // 7. Adversarial Security & Hardening Regressions (Review Findings #1-#9)
    // -----------------------------------------------------------------------
    const carol = await harness.person("carol", "member", "default"); // read-only informed on decision
    const dave = await harness.person("dave", "member", "default");   // consulted on decision (cannot declare/report driver)
    const autoAdmin = await harness.person("eve", "member", "default"); // delegated automation admin (NO incident/decision bypass!)
    const bobId = await getUserId(bob);
    const carolId = await getUserId(carol);
    const daveId = await getUserId(dave);
    const autoAdminId = await getUserId(autoAdmin);

    const delegatedAutoRole = await okHttp<{ id: string }>(
      "admin.role.create",
      {
        name: "Delegated Automation Only Admin",
        description: "Holds automation.flows.manage and automation.connections.manage without incident or decision bypass",
        privileges: ["automation.flows.manage", "automation.connections.manage"],
      },
      ada,
    );
    await okHttp(
      "admin.role.assignment.assign",
      { roleId: delegatedAutoRole.id, principalKind: "user", principalId: autoAdminId, scopeKind: "organization" },
      ada,
    );

    // Create a Bob-only connection + a shared connection for everyone
    const bobConn = await okHttp<{ id: string; version: number }>(
      "automation.admin.connection.create",
      {
        name: "Bob Private ERP",
        address: crmAddress,
        proof: { kind: "signed" },
        operations: [{ name: "opportunity.get", method: "GET", path: "/crm/opportunities" }],
        users: { everyone: false, people: [bobId], groups: [] },
        data: { kinds: ["input", "outside"] },
        approval: { firstUse: false },
      },
      ada,
    );
    const sharedConn = await okHttp<{ id: string; version: number }>(
      "automation.admin.connection.create",
      {
        name: "Shared Team CRM",
        address: crmAddress,
        proof: { kind: "signed" },
        operations: [{ name: "opportunity.get", method: "GET", path: "/crm/opportunities" }],
        users: { everyone: true, people: [], groups: [] },
        data: { kinds: ["input", "outside"] },
        approval: { firstUse: false },
      },
      ada,
    );

    // Finding #1 (CRITICAL): IDOR overwrite by `id` across connections MUST fail with 403 and leave Grace's row untouched!
    const idorAttempt = await callHttp(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert,
      {
        id: upsertedRef.id,
        connectionId: bobConn.id,
        recordId: "OPP-9001",
        displayLabel: "HIJACKED BY BOB",
        lastSeenStatus: "Pwned",
      },
      bob,
    );
    assert.equal(idorAttempt.status, 403, "Cross-connection IDOR overwrite by id MUST be refused");
    const intactRef = await okHttp<{ displayLabel: string; connectionId: string; lastSeenStatus: string }>(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.get,
      { id: upsertedRef.id },
      grace,
    );
    assert.equal(intactRef.displayLabel, "Acme Q4 Opportunity");
    assert.equal(intactRef.connectionId, crmConnId);
    assert.equal(intactRef.lastSeenStatus, "Approved by Customer");

    // Finding #1 + #5 (CRITICAL/HIGH): Decision with informed (Carol) & consulted (Dave) participants
    const richDecision = await okHttp<{ id: string }>(
      "decisions.decision.create",
      {
        question: "Approve Enterprise Tier Renewal?",
        ownerId: graceId,
        deciderIds: [graceId],
        consultedIds: [daveId],
        informedIds: [carolId],
      },
      grace,
    );
    const sharedDecRef = await okHttp<{ id: string }>(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert,
      {
        connectionId: sharedConn.id,
        recordId: "REN-500",
        displayLabel: "Enterprise Renewal 500",
        lastSeenStatus: "Draft",
        decisionId: richDecision.id,
      },
      grace,
    );
    // Bob (sharedConn user, NOT on richDecision) cannot overwrite by natural key OR by id!
    const bobNaturalOverwrite = await callHttp(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert,
      {
        connectionId: sharedConn.id,
        recordId: "REN-500",
        displayLabel: "Bob Natural Key Hijack",
      },
      bob,
    );
    assert.equal(bobNaturalOverwrite.status, 403, "Natural-key upsert over unreadable decision ref MUST fail closed");
    // Carol (read-only informed) CAN read `sharedDecRef`, CANNOT upsert/refreshStatus!
    const carolReadRef = await okHttp<{ id: string }>(AUTOMATION_EXTERNAL_REF_CAPABILITIES.get, { id: sharedDecRef.id }, carol);
    assert.equal(carolReadRef.id, sharedDecRef.id);
    const carolWriteRef = await callHttp(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert,
      { connectionId: sharedConn.id, recordId: "REN-500", displayLabel: "Carol Informed Overwrite", decisionId: richDecision.id },
      carol,
    );
    assert.equal(carolWriteRef.status, 403, "Read-only informed member MUST NOT upsert decision-linked externalRef");
    const carolRefreshRef = await callHttp(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.refreshStatus,
      { id: sharedDecRef.id, lastSeenStatus: "Mutated by informed" },
      carol,
    );
    assert.equal(carolRefreshRef.status, 403, "Read-only informed member MUST NOT refreshStatus on decision-linked externalRef");

    // Finding #4 + #5 (HIGH): Delegated automation admin (`autoAdmin`) CANNOT bypass private decision ACLs OR incident ACLs!
    const autoAdminDecRef = await callHttp(AUTOMATION_EXTERNAL_REF_CAPABILITIES.get, { id: sharedDecRef.id }, autoAdmin);
    assert.equal(autoAdminDecRef.status, 404, "Automation admin MUST NOT bypass private decision ACL on externalRef");
    const autoAdminDecTrace = await callHttp(AUTOMATION_TRACE_CAPABILITIES.timeline, { decisionId: richDecision.id }, autoAdmin);
    assert.equal(autoAdminDecTrace.status, 403, "Automation admin MUST NOT bypass private decision ACL on trace.timeline");
    const autoAdminIncidentTrace = await callHttp(AUTOMATION_TRACE_CAPABILITIES.timeline, { incidentId: "inc-secret-42" }, autoAdmin);
    assert.equal(autoAdminIncidentTrace.status, 403, "Automation admin without incident privilege MUST NOT query incidentId traces");

    // Finding #4 (HIGH): Strip `stages[].metadata.aiopsIncidentId` from non-incident callers & Finding #2: redactedSpanCount === 0!
    const stripCorr = "corr-strip-aiops-1";
    const stripTraceId = deriveTraceId(stripCorr);
    await harness.database.crossSystemTraces.putSpan({
      id: `inc-span-${engine}`,
      workspaceId: "default",
      traceId: stripTraceId,
      spanId: "1111222233334444",
      correlationId: stripCorr,
      traceparent: `00-${stripTraceId}-1111222233334444-01`,
      direction: "internal",
      channel: "incident",
      operationName: "aiops.incident.opened",
      incidentId: "inc-secret-42",
      status: "error",
      startedAt: nowMs - 2000,
      endedAt: nowMs - 1900,
      durationMs: 100,
    });
    await okHttp("automation.stages.record", {
      correlationId: stripCorr,
      decisionId: richDecision.id,
      stepKey: "outside-failure-step",
      stageTimeClass: "outside_call",
      failureClass: "outside_error",
      durationMs: 450,
      startedAt: nowMs - 1800,
      endedAt: nowMs - 1350,
      metadata: { aiopsIncidentId: "inc-secret-42", visibleTag: "kept" },
    }, grace);
    const graceStripTimeline = await okHttp<UnifiedTraceTimeline>(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { decisionId: richDecision.id, correlationId: stripCorr },
      grace,
    );
    assert.equal(graceStripTimeline.summary.redactedSpanCount, 0, "Non-unrestricted caller MUST NOT see raw redactedSpanCount");
    assert.equal(graceStripTimeline.spans.some((s) => s.channel === "incident"), false);
    assert.equal(graceStripTimeline.stages.length, 1);
    assert.equal(graceStripTimeline.stages[0].metadata?.visibleTag, "kept");
    assert.equal(graceStripTimeline.stages[0].metadata?.aiopsIncidentId, undefined, "aiopsIncidentId MUST be stripped for non-incident callers");

    // Finding #3 (HIGH): Personal / private assistant spans on a shared connector are isolated to their actor!
    const personalTraceId = "77777777777777777777777777777777";
    await harness.database.crossSystemTraces.putSpan({
      id: `personal-span-${engine}`,
      workspaceId: "default",
      traceId: personalTraceId,
      spanId: "777788889999aaaa",
      correlationId: "personal-copilot-read-1",
      traceparent: `00-${personalTraceId}-777788889999aaaa-01`,
      direction: "outbound",
      channel: "http",
      operationName: "Shared Team CRM.opportunity.get",
      connectionId: sharedConn.id,
      stageTimeClass: "outside_call",
      status: "ok",
      startedAt: nowMs + 5000,
      endedAt: nowMs + 5100,
      durationMs: 100,
      metadata: { actorId: graceId, personalScope: true },
    });
    const gracePersonalTimeline = await okHttp<UnifiedTraceTimeline>(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { traceId: personalTraceId },
      grace,
    );
    assert.equal(gracePersonalTimeline.spans.length, 1, "Grace CAN read her own personal span on shared connection");
    const bobPersonalTimeline = await callHttp(
      AUTOMATION_TRACE_CAPABILITIES.timeline,
      { traceId: personalTraceId },
      bob,
    );
    assert.equal(bobPersonalTimeline.status, 404, "Bob MUST NOT read Grace's personal span on shared connection");
    const bobSharedList = await okHttp<{ traces: TraceSummaryEntry[] }>(
      AUTOMATION_TRACE_CAPABILITIES.list,
      { connectionId: sharedConn.id },
      bob,
    );
    assert.equal(
      bobSharedList.traces.some((tr) => tr.traceId === personalTraceId),
      false,
      "Bob MUST NOT see Grace's personal trace in trace.list on shared connection",
    );

    // Finding #6 + #9 (HIGH/LOW): Consulted member (Dave) CANNOT declare/reportHandover on decision_action;
    // unauthorized connectionId on declare is refused; backoffMs > 0 on outside_system is refused!
    const daveDeclareDriver = await callHttp(
      AUTOMATION_DRIVER_CAPABILITIES.declare,
      {
        targetKind: "decision_action",
        targetId: `${richDecision.id}:consulted-attempt`,
        driverKind: "outside_system",
        driverSystemName: "SAP ERP",
      },
      dave,
    );
    assert.equal(daveDeclareDriver.status, 403, "Consulted member MUST NOT declare decision_action driver");
    const graceForbiddenConnDriver = await callHttp(
      AUTOMATION_DRIVER_CAPABILITIES.declare,
      {
        targetKind: "decision_action",
        targetId: `${richDecision.id}:bad-conn`,
        driverKind: "outside_system",
        driverSystemName: "SAP ERP",
        connectionId: bobConn.id,
      },
      grace,
    );
    assert.equal(graceForbiddenConnDriver.status, 403, "Cannot bind inaccessible connectionId to process driver");
    const badBackoffDriver = await callHttp(
      AUTOMATION_DRIVER_CAPABILITIES.declare,
      {
        targetKind: "decision_action",
        targetId: `${richDecision.id}:bad-backoff`,
        driverKind: "outside_system",
        driverSystemName: "SAP ERP",
        retryPolicy: { backoffMs: 500 },
      },
      grace,
    );
    assert.equal(badBackoffDriver.status, 400, "Must reject backoffMs > 0 on outside_system driver");

    // Finding #2 + #6 (CRITICAL/HIGH): Consulted Dave cannot reportHandover; Bob cannot forge decisionId/flowRunId or steal Grace's traceId!
    const richDriver = await okHttp<DeclaredProcessDriver>(
      AUTOMATION_DRIVER_CAPABILITIES.declare,
      {
        targetKind: "decision_action",
        targetId: `${richDecision.id}:erp-stage`,
        driverKind: "outside_system",
        driverSystemName: "SAP ERP",
      },
      grace,
    );
    const daveReadDriver = await okHttp<DeclaredProcessDriver>(AUTOMATION_DRIVER_CAPABILITIES.get, { id: richDriver.id }, dave);
    assert.equal(daveReadDriver.id, richDriver.id);
    const daveReportDriver = await callHttp(
      AUTOMATION_DRIVER_CAPABILITIES.reportHandover,
      { id: richDriver.id, receipt: { forged: true } },
      dave,
    );
    assert.equal(daveReportDriver.status, 403, "Consulted member MUST NOT reportHandover on decision_action");

    // Bob's own flow + driver to test cross-user traceId theft & forged decisionId/flowRunId in reportHandover
    const bobFlowDef = {
      document: { dsl: "1.0.0", namespace: "default", name: "bob-erp-flow", version: "1.0.0", title: "Bob ERP Flow" },
      do: [{ readBob: { call: "automation.connection.call:1@default", with: { connection: bobConn.id, operation: "opportunity.get" } } }],
    };
    const bobFlow = await okHttp<{ id: string; draftRevision: number }>("automation.flow.create", { definition: bobFlowDef }, bob);
    await okHttp("automation.flow.turnon", { id: bobFlow.id, revision: bobFlow.draftRevision }, bob);
    const bobDriver = await okHttp<DeclaredProcessDriver>(
      AUTOMATION_DRIVER_CAPABILITIES.declare,
      { targetKind: "flow", targetId: bobFlow.id, driverKind: "outside_system", driverSystemName: "Bob ERP" },
      bob,
    );

    // Forged decisionId / flowRunId / invalid traceparent / invalid correlationId MUST be rejected
    assert.equal(
      (await callHttp(AUTOMATION_DRIVER_CAPABILITIES.reportHandover, { id: bobDriver.id, decisionId: graceDecision.id }, bob)).status,
      403,
      "reportHandover MUST reject unauthorized decisionId",
    );
    assert.equal(
      (await callHttp(AUTOMATION_DRIVER_CAPABILITIES.reportHandover, { id: bobDriver.id, flowRunId: runId }, bob)).status,
      403,
      "reportHandover MUST reject unauthorized flowRunId",
    );
    assert.equal(
      (await callHttp(AUTOMATION_DRIVER_CAPABILITIES.reportHandover, { id: bobDriver.id, traceparent: "not-a-valid-traceparent" }, bob)).status,
      400,
    );
    assert.equal(
      (await callHttp(AUTOMATION_DRIVER_CAPABILITIES.reportHandover, { id: bobDriver.id, correlationId: "bad spaces" }, bob)).status,
      400,
    );

    // Finding #7 (MEDIUM): Async flow run preserves explicit inbound W3C `traceparent` across queued worker task!
    // AND Finding #2 (CRITICAL): Bob supplying that same correlationId in `reportHandover` NEVER steals the secret inbound traceId!
    const explicitInboundTraceId = "fedcba9876543210fedcba9876543210";
    const explicitInboundTp = `00-${explicitInboundTraceId}-1122334455667788-01`;
    const explicitCorr = "async-inbound-corr-78";
    const singleHopFlow = await okHttp<{ id: string; draftRevision: number }>(
      "automation.flow.create",
      {
        definition: {
          document: { dsl: "1.0.0", namespace: "default", name: "single-hop-inbound", version: "1.0.0", title: "Single Hop Inbound" },
          do: [{ readOnce: { call: "automation.connection.call:1@default", with: { connection: crmConnId, operation: "opportunity.get", body: { tag: "inbound-test" } } } }],
        },
      },
      grace,
    );
    await okHttp("automation.flow.turnon", { id: singleHopFlow.id, revision: singleHopFlow.draftRevision }, grace);
    const reqCountBefore = capturedRequests.length;
    const inboundRun = await okHttp<{ run: string }>(
      "automation.flow.run",
      { id: singleHopFlow.id, mode: "live" },
      { ...grace, [TRACEPARENT_HEADER]: explicitInboundTp, [CORRELATION_HEADER]: explicitCorr },
    );
    await waitFor(async () => {
      const r = await okHttp<{ state: string }>("automation.run.get", { id: inboundRun.run }, grace);
      if (r.state === "failed") throw new Error("Single-hop inbound flow failed");
      return r.state === "done" ? r : undefined;
    }, 30_000, "single-hop inbound flow completion");
    const inboundCrmCalls = capturedRequests.slice(reqCountBefore).filter((r) => r.url.startsWith("/crm/opportunities"));
    assert.ok(inboundCrmCalls.length >= 1, "Expected outbound CRM call from async worker");
    const asyncOutboundTp = parseTraceparent(String(inboundCrmCalls[0].headers[TRACEPARENT_HEADER] ?? ""));
    assert.equal(
      asyncOutboundTp?.traceId,
      explicitInboundTraceId,
      "Async flow task MUST preserve the exact inbound W3C traceId instead of deriving a fresh one!",
    );

    // Bob supplies `explicitCorr` to `reportHandover` — MUST NOT inherit/steal Grace's `explicitInboundTraceId`!
    const bobHijackAttempt = await okHttp<{ traceparent: string }>(
      AUTOMATION_DRIVER_CAPABILITIES.reportHandover,
      { id: bobDriver.id, correlationId: explicitCorr },
      bob,
    );
    assert.notEqual(
      parseTraceparent(bobHijackAttempt.traceparent)?.traceId,
      explicitInboundTraceId,
      "User reportHandover MUST NEVER steal another user's traceId via correlationId inheritance!",
    );

    // Finding #5 (HIGH): Disabling a connection immediately revokes non-admin access to external references & anchor resolution!
    await okHttp(
      "automation.admin.connection.update",
      { id: sharedConn.id, expectedVersion: sharedConn.version, enabled: false },
      ada,
    );
    const disabledResolve = await okHttp<{ resolution: { status: string; reason?: string } }>(
      AUTOMATION_EXTERNAL_REF_CAPABILITIES.resolveAnchor,
      { connectionId: sharedConn.id, recordId: "REN-500" },
      grace,
    );
    assert.equal(disabledResolve.resolution.status, "unavailable");
    assert.equal(disabledResolve.resolution.reason, "unreadable");
    assert.equal((await callHttp(AUTOMATION_EXTERNAL_REF_CAPABILITIES.get, { id: sharedDecRef.id }, grace)).status, 404);

    // Finding #8 (MEDIUM): `listSpans(..., { order: "desc" })` returns newest spans first & `trace.list` returns newest trace first!
    const newestSpans = await harness.database.crossSystemTraces.listSpans("default", { order: "desc", limit: 3 });
    assert.ok(newestSpans.length >= 2);
    assert.ok(newestSpans[0].startedAt >= newestSpans[1].startedAt, "order: 'desc' MUST return newest spans first");
    const graceLatestTraces = await okHttp<{ traces: TraceSummaryEntry[] }>(AUTOMATION_TRACE_CAPABILITIES.list, { limit: 10 }, grace);
    assert.ok(graceLatestTraces.traces.length >= 2);
    assert.ok(graceLatestTraces.traces[0].startedAt >= graceLatestTraces.traces[1].startedAt);

    // Finding #9 (LOW): `externalRef.upsert` & `refreshStatus` reject invalid correlationId characters!
    assert.equal(
      (await callHttp(AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert, {
        connectionId: crmConnId,
        recordId: "OPP-BAD-CORR",
        displayLabel: "Bad Correlation",
        correlationId: "invalid spaces\r\n",
      }, grace)).status,
      400,
    );
    assert.equal(
      (await callHttp(AUTOMATION_EXTERNAL_REF_CAPABILITIES.refreshStatus, {
        id: upsertedRef.id,
        lastSeenStatus: "Checked",
        correlationId: "invalid spaces",
      }, grace)).status,
      400,
    );
  });
}
