import assert from "node:assert/strict";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import { flowDslVersion, type FlowDocument, type FlowRunView, type FlowView } from "@open-workspace/automation-server/flows";
import type {
  OutsideAgentTelemetryRecord,
  OutsideAgentTelemetrySummary,
  OutsideConnectionHealthView,
} from "@open-workspace/core/outside-health-telemetry";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP79 (Part Y.6 & Y.7; XSY-BP-006, XSY-BP-007, XSY-BP-AT-04):
 * Dual-DB (SQLite + PostgreSQL) HTTP + MCP end-to-end verification of:
 *   1. Per-connection circuit breakers (atomic closed -> open -> half_open -> closed),
 *      clean holding of affected flow runs in `outside_breaker_held_runs` without hammering
 *      failing endpoints, single correlated AIOps incident per connection (`ops-outside-connections`),
 *      steward routing + display-only outside contact (ZERO outbound emails to outside contact!),
 *      and automatic resumption of held flow runs when `automation.health.probe` succeeds.
 *   2. Credential issues (`refused_signin`, `oauth_refresh_error`, `aging_key`), overdue callbacks,
 *      and sync lag tracking.
 *   3. Optional OpenTelemetry GenAI telemetry extraction (MCP `_meta`, HTTP `x-otel-genai-*` headers,
 *      malformed/oversized rejection), explicit `"no internal telemetry"` label when absent,
 *      outcome (Y.3, isolating `unknown`) & feedback (X) evaluation with ZERO workspace models (P.3).
 *   4. Strict authorization: non-admin/non-steward denied; stewards see only their connections with
 *      `activeIncidentId` redacted; stewards cannot mutate steward config or reset breakers.
 */

interface OutsideCall {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: string;
}

async function startMockOutsideService(context: TestContext) {
  const calls: OutsideCall[] = [];
  let responder: (call: OutsideCall) => { status: number; body?: unknown } = () => ({ status: 200, body: { ok: true } });
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const call: OutsideCall = { method: req.method ?? "GET", path: req.url ?? "/", headers: req.headers, body };
      calls.push(call);
      const reply = responder(call);
      res.writeHead(reply.status, { "content-type": "application/json" }).end(
        reply.body === undefined ? "" : JSON.stringify(reply.body),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => { server.closeAllConnections(); server.close(); });
  return {
    calls,
    address: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`,
    setResponder(fn: typeof responder) { responder = fn; },
  };
}

async function until<T>(what: () => T | Promise<T>, done: (value: T) => boolean, timeout = 20_000): Promise<T> {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await what();
    if (done(value)) return value;
    if (Date.now() > end) throw new Error(`Timed out after ${timeout} ms; last=${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

async function setupWorkspace(context: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const server = await accountsServer(context, {
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_TESTING: "1",
    WORKSPACE_DATABASE: engine,
    ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  });
  if (pg) context.after(() => pg.stop());

  const ok = async <T>(id: string, input: object, headers: Headers): Promise<T> => {
    const answer = await server.capability(id, input, headers);
    assert.equal(answer.status, 200, `${id} failed (${answer.status}): ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const tool = async <T>(
    name: string,
    input: object,
    headers: Headers,
    meta?: Record<string, unknown>,
  ): Promise<{ isError?: boolean; text: string; value: T }> => {
    const params: Record<string, unknown> = { name, arguments: input, ...(meta ? { _meta: meta } : {}) };
    const answer = await server.mcp("tools/call", params, headers);
    const result = answer.body.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, `${name}: ${JSON.stringify(answer.body)}`);
    const text = result.content[0].text;
    return { ...(result.isError ? { isError: true } : {}), text, value: (result.isError ? undefined : JSON.parse(text)) as T };
  };

  const hedy = await server.person("hedy", "admin");
  const bob = await server.person("bob", "member");
  const charlie = await server.person("charlie", "member");
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, hedy);
  const adminApp = await server.app("Ops MCP Console", hedy, "read write administer");
  const memberApp = await server.app("Member MCP App", bob, "read write");

  return { server, ok, tool, hedy, bob, charlie, adminApp, memberApp };
}

const head = (name: string, title: string): FlowDocument["document"] => ({
  dsl: flowDslVersion,
  namespace: "default",
  name,
  version: "1.0.0",
  title,
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: XSY-BP-AT-04 circuit breaker opens, holds runs, opens ONE ops-outside-connections incident without auto-emailing outside contact, and probe recovery resumes held runs`, async (context) => {
    const { server, ok, tool, hedy, bob, charlie, adminApp, memberApp } = await setupWorkspace(context, engine);
    const service = await startMockOutsideService(context);

    // 1. Register two outside connections (ERP + Secondary) and configure Bob as steward of ERP with an outside contact.
    const erp = await ok<{ id: string; name: string }>("automation.admin.connection.create", {
      name: "ERP Gateway",
      address: service.address,
      proof: { kind: "signed" },
      operations: [
        { name: "orders.sync", method: "POST", path: "/orders" },
        { name: "health.ping", method: "GET", path: "/ping" },
      ],
      users: { everyone: true },
      data: { kinds: ["input"] },
      approval: { firstUse: false },
    }, hedy);
    const secondary = await ok<{ id: string; name: string }>("automation.admin.connection.create", {
      name: "Secondary CRM",
      address: service.address,
      proof: { kind: "signed" },
      operations: [{ name: "ping", method: "GET", path: "/ping" }],
      users: { everyone: true },
      data: { kinds: ["input"] },
      approval: { firstUse: false },
    }, hedy);

    const configured = await ok<OutsideConnectionHealthView>("automation.health.configureSteward", {
      connectionId: erp.id,
      stewardUserIds: ["bob"],
      outsideContact: {
        name: "Vendor ERP NOC",
        email: "noc@vendor.example",
        note: "Call P1 desk manually — never auto-email",
      },
      failureThreshold: 3,
      openDurationMs: 60_000,
    }, hedy);
    assert.equal(configured.breakerState, "closed");
    assert.equal(configured.failureThreshold, 3);
    assert.deepEqual(configured.stewardUserIds, ["bob"]);
    assert.equal(configured.outsideContact?.email, "noc@vendor.example");
    assert.equal(configured.outsideContactAutoEmailDisabled, true);

    // 2. Security: non-admin / non-steward Charlie is strictly denied read and mutations.
    assert.equal((await server.capability("automation.health.list", {}, charlie)).status, 403);
    assert.equal((await server.capability("automation.health.get", { connectionId: erp.id }, charlie)).status, 403);
    assert.equal((await server.capability("automation.health.configureSteward", { connectionId: erp.id, failureThreshold: 2 }, charlie)).status, 403);
    assert.equal((await server.capability("automation.health.recordObservation", { connectionId: erp.id, ok: false }, charlie)).status, 403);
    assert.equal((await server.capability("automation.health.probe", { connectionId: erp.id }, charlie)).status, 403);
    assert.equal((await server.capability("automation.health.resetBreaker", { connectionId: erp.id }, charlie)).status, 403);

    // Steward Bob CANNOT mutate steward config or reset breaker, and only sees ERP in list (not Secondary!).
    assert.equal((await server.capability("automation.health.configureSteward", { connectionId: erp.id, failureThreshold: 10 }, bob)).status, 403);
    assert.equal((await server.capability("automation.health.resetBreaker", { connectionId: erp.id }, bob)).status, 403);
    const bobList = await ok<{ connections: OutsideConnectionHealthView[] }>("automation.health.list", {}, bob);
    assert.deepEqual(bobList.connections.map((c) => c.connectionId), [erp.id]);

    // Finding 5 regression: steward Bob's non-`administer` delegated token MUST be denied 403 on health endpoints!
    assert.equal((await server.capability("automation.health.get", { connectionId: erp.id }, memberApp.headers)).status, 403);
    assert.equal((await server.capability("automation.health.list", {}, memberApp.headers)).status, 403);
    assert.equal((await server.capability("automation.health.probe", { connectionId: erp.id }, memberApp.headers)).status, 403);

    // Finding 8 regression: listHealth honors `limit` even when unrecorded connections are appended!
    const limitedList = await ok<{ connections: OutsideConnectionHealthView[] }>("automation.health.list", { limit: 1 }, hedy);
    assert.equal(limitedList.connections.length, 1);

    // 3. Create and enable a flow calling ERP.
    const flow = await ok<FlowView>("automation.flow.create", {
      definition: {
        document: head("erp-sync", "ERP Sync Flow"),
        do: [{
          sync: {
            call: "automation.connection.call:1@default",
            with: { connection: erp.id, operation: "orders.sync", body: { order: "ORD-100" } },
          },
        }],
      },
    }, hedy);
    await ok("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision }, hedy);

    // 4. Simulate outside endpoint outage (503) and trip the circuit breaker after failureThreshold (3) failures.
    service.setResponder(() => ({ status: 503, body: { error: "upstream down" } }));
    const obs1 = await ok<{ health: OutsideConnectionHealthView; openedNow: boolean }>("automation.health.recordObservation", {
      connectionId: erp.id, ok: false, latencyMs: 420, error: "HTTP 503 upstream down",
    }, hedy);
    assert.equal(obs1.openedNow, false);
    assert.equal(obs1.health.breakerState, "closed");

    const obs2 = await ok<{ health: OutsideConnectionHealthView; openedNow: boolean }>("automation.health.recordObservation", {
      connectionId: erp.id, ok: false, latencyMs: 510, error: "HTTP 503 upstream down",
    }, hedy);
    assert.equal(obs2.openedNow, false);
    assert.equal(obs2.health.breakerState, "closed");

    const obs3 = await ok<{ health: OutsideConnectionHealthView; openedNow: boolean }>("automation.health.recordObservation", {
      connectionId: erp.id, ok: false, latencyMs: 600, error: "HTTP 503 upstream down",
    }, hedy);
    assert.equal(obs3.openedNow, true);
    assert.equal(obs3.health.breakerState, "open");
    assert.equal(obs3.health.consecutiveFailures, 3);
    assert.ok(obs3.health.activeIncidentId, "admin sees activeIncidentId on open breaker");
    const incidentId = obs3.health.activeIncidentId!;

    // Additional failures while already open MUST NOT create a second incident!
    await ok("automation.health.recordObservation", {
      connectionId: erp.id, ok: false, latencyMs: 450, error: "HTTP 503 still down",
    }, hedy);

    // Verify EXACTLY ONE AIOps incident referencing `ops-outside-connections`, steward routed, outside contact displayed.
    const incidents = await ok<{
      id: string;
      runbookSkill: string;
      correlationKey: string;
      routedUserIds?: string[];
      evidence: { details?: Record<string, unknown> }[];
    }[]>("admin.incident.list", { component: "outside.connection" }, hedy);
    assert.equal(incidents.length, 1, "must correlate into EXACTLY ONE incident per connection");
    assert.equal(incidents[0].id, incidentId);
    assert.equal(incidents[0].runbookSkill, "ops-outside-connections");
    assert.equal(incidents[0].correlationKey, `outside.connection:${erp.id}`);
    assert.ok(incidents[0].routedUserIds?.includes("bob"), "steward bob must be routed on the incident");
    const details = incidents[0].evidence[0]?.details as {
      outsideContact?: { email?: string };
      outsideContactAutoEmailDisabled?: boolean;
    } | undefined;
    assert.equal(details?.outsideContact?.email, "noc@vendor.example");
    assert.equal(details?.outsideContactAutoEmailDisabled, true);

    // Verify ZERO outbound emails were sent to outside contact!
    const mailAudit = await ok<{ operation?: Record<string, unknown> }[]>("admin.audit.list", { capability: "mail.message.send" }, hedy);
    assert.equal(mailAudit.length, 0, "must NEVER auto-email outside contact");
    const allEvents = await ok<{ type: string; data: Record<string, unknown> }[]>("admin.event.list", {}, hedy);
    assert.equal(
      allEvents.some((e) => e.type.startsWith("mail.") && JSON.stringify(e.data).includes("noc@vendor.example")),
      false,
      "no mail event may ever target outsideContact.email",
    );
    assert.ok(allEvents.some((e) => e.type === "automation.breaker.opened" && e.data.connectionId === erp.id));

    // Verify steward Bob reads ERP health with `activeIncidentId` REDACTED (no ops view privilege)!
    const bobView = await ok<OutsideConnectionHealthView>("automation.health.get", { connectionId: erp.id }, bob);
    assert.equal(bobView.breakerState, "open");
    assert.equal(bobView.activeIncidentId, undefined, "activeIncidentId must be stripped without ops view privilege");
    assert.equal(bobView.outsideContact?.email, "noc@vendor.example");

    // 5. Trigger a live flow run while the breaker is OPEN:
    //    - ZERO requests hit the failing external HTTP server!
    //    - Run enters waiting state with `wait.for === "breaker"` and appears in `heldRunsCount`.
    const callsBeforeOpenRun = service.calls.length;
    const started = await ok<{ run: string }>("automation.flow.run", { id: flow.id, mode: "live" }, hedy);
    const heldRun = await until(
      () => ok<FlowRunView>("automation.run.get", { id: started.run }, hedy),
      (view) => view.state === "waiting" || view.state === "failed" || view.state === "done",
    );
    assert.equal(heldRun.state, "waiting", `Expected held run to wait, got: ${JSON.stringify(heldRun)}`);
    assert.equal(heldRun.steps[0]?.waiting?.for, "breaker");
    assert.equal(service.calls.length, callsBeforeOpenRun, "open circuit breaker must NOT hammer failing external endpoint");

    const healthWhileHeld = await ok<OutsideConnectionHealthView>("automation.health.get", { connectionId: erp.id }, hedy);
    assert.equal(healthWhileHeld.heldRunsCount, 1);

    // Finding 3 regression: `probe({ force: false })` before `nextProbeAt` MUST NOT probe external endpoint or strand half_open!
    const callsBeforeSkippedProbe = service.calls.length;
    const skippedProbe = await ok<{ ok: boolean; error?: string; health: OutsideConnectionHealthView }>(
      "automation.health.probe",
      { connectionId: erp.id, force: false },
      bob,
    );
    assert.equal(skippedProbe.ok, false);
    assert.match(skippedProbe.error ?? "", /cooldown/i);
    assert.equal(skippedProbe.health.breakerState, "open");
    assert.equal(service.calls.length, callsBeforeSkippedProbe, "force: false before nextProbeAt must not hit external endpoint");

    // 6. Outside service recovers -> steward Bob probes over HTTP -> breaker closes -> held run resumes & completes!
    service.setResponder((call) => {
      if (call.path.includes("/orders")) return { status: 200, body: { orderId: "ORD-100", status: "confirmed" } };
      return { status: 200, body: { pong: true } };
    });

    // Verify MCP read (`automation_health_get`) sees open breaker and heldRunsCount === 1 before probe.
    const beforeProbeMcp = await tool<OutsideConnectionHealthView>(
      "automation_health_get",
      { connectionId: erp.id },
      adminApp.headers,
    );
    assert.equal(beforeProbeMcp.isError, undefined, beforeProbeMcp.text);
    assert.equal(beforeProbeMcp.value.breakerState, "open");
    assert.equal(beforeProbeMcp.value.heldRunsCount, 1);

    const probeRes = await ok<{
      ok: boolean;
      status?: number;
      resumedRunsCount: number;
      health: OutsideConnectionHealthView;
    }>("automation.health.probe", { connectionId: erp.id, force: true }, bob);
    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.status, 200);
    assert.equal(probeRes.health.breakerState, "closed");
    assert.equal(probeRes.health.consecutiveFailures, 0);
    assert.equal(probeRes.health.activeIncidentId, undefined, "steward probe response keeps activeIncidentId redacted");
    assert.equal(probeRes.resumedRunsCount, 1);

    // Held run automatically wakes and finishes with state === "done"!
    const resumedRun = await until(
      () => ok<FlowRunView>("automation.run.get", { id: started.run }, hedy),
      (view) => view.state === "done" || view.state === "failed",
    );
    assert.equal(resumedRun.state, "done", `Expected resumed run to complete: ${JSON.stringify(resumedRun)}`);
    assert.deepEqual(resumedRun.steps[0]?.outputValue, { status: 200, body: { orderId: "ORD-100", status: "confirmed" } });

    // Verify breaker.closed event & incident resolved note!
    const closedEvents = await ok<{ type: string; data: Record<string, unknown> }[]>("admin.event.list", {
      type: "automation.breaker.closed",
    }, hedy);
    assert.ok(closedEvents.some((e) => e.data.connectionId === erp.id && e.data.resumedRunsCount === 1));
    const incidentAfter = await ok<{ incident: { state: string; timeline: { summary: string }[] } }>("admin.incident.get", {
      id: incidentId,
    }, hedy);
    assert.equal(incidentAfter.incident.state, "resolved");
    assert.ok(incidentAfter.incident.timeline.some((entry) => /Circuit breaker closed/i.test(entry.summary)));

    // 7. Track credential issues (`oauth_refresh_error`, `aging_key`), overdue callbacks, sync lag, and MCP resetBreaker.
    const credObs = await ok<{ health: OutsideConnectionHealthView }>("automation.health.recordObservation", {
      connectionId: secondary.id,
      ok: false,
      latencyMs: 880,
      credentialIssueKind: "oauth_refresh_error",
      overdueCallbackDelta: 2,
      syncLagMs: 4500,
      error: "OAuth refresh token rejected",
    }, hedy);
    assert.equal(credObs.health.credentialIssueKind, "oauth_refresh_error");
    assert.ok(credObs.health.credentialIssueAt !== undefined);
    assert.equal(credObs.health.overdueCallbackCount, 2);
    assert.equal(credObs.health.syncLagMs, 4500);
    assert.equal(credObs.health.averageLatencyMs, 880);

    const agingObs = await ok<{ health: OutsideConnectionHealthView }>("automation.health.recordObservation", {
      connectionId: secondary.id,
      ok: true,
      latencyMs: 120,
      credentialIssueKind: "aging_key",
      syncLagMs: 1200,
    }, hedy);
    assert.equal(agingObs.health.credentialIssueKind, "aging_key");
    assert.equal(agingObs.health.syncLagMs, 1200);
    assert.equal(agingObs.health.errorRate, 0.5);
    assert.equal(agingObs.health.averageLatencyMs, 500);

    // MCP resetBreaker works when workspace.mcpAdministration is enabled.
    const resetRes = await tool<{ transitioned: boolean; health: OutsideConnectionHealthView }>(
      "automation_health_resetBreaker",
      { connectionId: secondary.id, reason: "Verified credentials rotated" },
      adminApp.headers,
    );
    assert.equal(resetRes.isError, undefined, resetRes.text);
    assert.equal(resetRes.value.health.breakerState, "closed");

    // 8. Finding 2 + Finding 3 regressions:
    //    - Disabled connection probe refused (403 not_enabled) WITHOUT stranding half_open.
    //    - `admin.incident.remediate` on `ops-outside-connections` rejects mismatched connectionId,
    //      and with empty `stepInput` runs `automation.health.probe`, closes the breaker, and resolves the incident!
    await ok("automation.health.configureSteward", {
      connectionId: secondary.id,
      failureThreshold: 1,
      openDurationMs: 60_000,
    }, hedy);
    const secTrip = await ok<{ health: OutsideConnectionHealthView; openedNow: boolean }>("automation.health.recordObservation", {
      connectionId: secondary.id,
      ok: false,
      latencyMs: 500,
      error: "HTTP 503 secondary outage",
    }, hedy);
    assert.equal(secTrip.openedNow, true);
    assert.equal(secTrip.health.breakerState, "open");
    const secIncidentId = secTrip.health.activeIncidentId!;
    assert.ok(secIncidentId);

    // Disable secondary connection -> probe must be refused with 403 and breaker MUST remain "open" (never "half_open")!
    const secList1 = await ok<{ id: string; version: number }[]>("automation.admin.connection.list", {}, hedy);
    const secFetched = secList1.find((c) => c.id === secondary.id)!;
    await ok("automation.admin.connection.update", {
      id: secondary.id,
      expectedVersion: secFetched.version,
      enabled: false,
    }, hedy);
    const disabledProbe = await server.capability("automation.health.probe", { connectionId: secondary.id, force: true }, hedy);
    assert.equal(disabledProbe.status, 403, `Expected 403 for disabled connection probe, got ${disabledProbe.status}`);
    const afterDisabledProbe = await ok<OutsideConnectionHealthView>("automation.health.get", { connectionId: secondary.id }, hedy);
    assert.equal(afterDisabledProbe.breakerState, "open", "disabled probe refusal must never strand breaker in half_open");

    // Re-enable secondary connection and test AIOps `admin.incident.remediate`!
    const secList2 = await ok<{ id: string; version: number }[]>("automation.admin.connection.list", {}, hedy);
    const secFetched2 = secList2.find((c) => c.id === secondary.id)!;
    await ok("automation.admin.connection.update", {
      id: secondary.id,
      expectedVersion: secFetched2.version,
      enabled: true,
    }, hedy);
    await ok("admin.incident.diagnose", { id: secIncidentId }, hedy);

    // Mismatched connectionId in stepInput MUST be refused 403!
    const mismatchRemediate = await server.capability("admin.incident.remediate", {
      id: secIncidentId,
      stepId: "outside-connections.probe-and-recover",
      confirmed: true,
      stepInput: { connectionId: erp.id },
    }, hedy);
    assert.equal(mismatchRemediate.status, 403, "mismatched connectionId on AIOps remediation must be refused");

    // Empty stepInput MUST extract connectionId from incident evidence, run `automation.health.probe`, close breaker & resolve incident!
    const remediated = await ok<{
      incident: { id: string; state: string };
      action: { stepId: string; verified: boolean; status: string };
    }>("admin.incident.remediate", {
      id: secIncidentId,
      stepId: "outside-connections.probe-and-recover",
      confirmed: true,
    }, hedy);
    assert.equal(remediated.action.stepId, "outside-connections.probe-and-recover");
    assert.equal(remediated.action.verified, true);
    assert.equal(remediated.incident.state, "resolved");
    const secAfterRemediate = await ok<OutsideConnectionHealthView>("automation.health.get", { connectionId: secondary.id }, hedy);
    assert.equal(secAfterRemediate.breakerState, "closed");

    // 9. Finding 3 regression: transport error during `automation.connection.wait` half-open probe MUST return breaker to `open` (never stuck in `half_open`)!
    const deadConn = await ok<{ id: string }>("automation.admin.connection.create", {
      name: "Unreachable Wait Endpoint",
      address: "http://127.0.0.1:1/api",
      proof: { kind: "signed" },
      operations: [{ name: "submit", method: "POST", path: "/submit" }],
      users: { everyone: true },
      data: { kinds: ["input"] },
      approval: { firstUse: false },
    }, hedy);
    await ok("automation.health.configureSteward", {
      connectionId: deadConn.id,
      failureThreshold: 1,
      openDurationMs: 100,
    }, hedy);
    const deadTrip = await ok<{ openedNow: boolean }>("automation.health.recordObservation", {
      connectionId: deadConn.id,
      ok: false,
      error: "initial failure",
    }, hedy);
    assert.equal(deadTrip.openedNow, true);
    // Wait for cooldown (100ms) so the flow step claims the half-open probe slot and hits transport error!
    await new Promise((resolve) => setTimeout(resolve, 130));
    const waitFlow = await ok<FlowView>("automation.flow.create", {
      definition: {
        document: head("dead-wait", "Dead Wait Flow"),
        do: [{
          ask: {
            call: "automation.connection.wait:1@default",
            with: { connection: deadConn.id, operation: "submit", body: { job: 1 } },
          },
        }],
      },
    }, hedy);
    await ok("automation.flow.turnon", { id: waitFlow.id, revision: waitFlow.draftRevision }, hedy);
    const deadRun = await ok<{ run: string }>("automation.flow.run", { id: waitFlow.id, mode: "live" }, hedy);
    await until(
      () => ok<FlowRunView>("automation.run.get", { id: deadRun.run }, hedy),
      (view) => view.steps[0]?.state === "retrying" || view.state === "failed" || view.state === "waiting" || view.state === "done",
    );
    const deadHealth = await ok<OutsideConnectionHealthView>("automation.health.get", { connectionId: deadConn.id }, hedy);
    assert.equal(deadHealth.breakerState, "open", "transport failure during wait half-open probe must return breaker to open, never half_open");
  });

  test(`${engine}: XSY-BP-007 outside agent telemetry with OTel GenAI _meta/headers vs "no internal telemetry", strict outcome/feedback evaluation, and P.3 model-free`, async (context) => {
    const { server, ok, tool, hedy, bob, charlie, adminApp, memberApp } = await setupWorkspace(context, engine);

    // P.3 verification: ZERO workspace models configured!
    const modelConnections = await ok<unknown[]>("models.connection.list", {}, hedy);
    assert.equal(modelConnections.length, 0, "must operate with zero workspace models configured (P.3)");

    // 0. Finding 6 regression: Unrelated MCP tool call with > 8 KB non-GenAI `_meta` MUST succeed cleanly,
    //    while malformed `gen_ai: [...]` array `_meta` MUST be rejected!
    const largeNonGenAiMcp = await tool<unknown>(
      "automation_flow_list",
      {},
      adminApp.headers,
      { progressToken: "unrelated-1", customLargePayload: "z".repeat(10_000) },
    );
    assert.equal(largeNonGenAiMcp.isError, undefined, `Large non-GenAI _meta must not break unrelated MCP calls: ${largeNonGenAiMcp.text}`);

    const malformedGenAiArrayMcp = await tool<unknown>(
      "automation_flow_list",
      {},
      adminApp.headers,
      { gen_ai: ["bad-array"] },
    );
    assert.equal(malformedGenAiArrayMcp.isError, true, "Malformed gen_ai array in _meta must be rejected");

    // 1. Outside agent WITH OpenTelemetry GenAI semantic conventions via MCP `_meta`
    //    Finding 1: delegated app (`memberApp`) MUST match its authenticated `memberApp.client` as `agentId`
    //    and has `actorUserId` & `grantId` strictly server-bound!
    const spoofAgentMcp = await tool<OutsideAgentTelemetryRecord>(
      "automation_outsideAgents_telemetry_record",
      { agentId: "spoofed-agent", operationName: "drive.file.list" },
      memberApp.headers,
    );
    assert.equal(spoofAgentMcp.isError, true, "delegated app must not spoof another agentId");

    const spoofGrantMcp = await tool<OutsideAgentTelemetryRecord>(
      "automation_outsideAgents_telemetry_record",
      { agentId: memberApp.client, grantId: "forged-grant", operationName: "drive.file.list" },
      memberApp.headers,
    );
    assert.equal(spoofGrantMcp.isError, true, "delegated app must not spoof grantId");

    const spoofActorMcp = await tool<OutsideAgentTelemetryRecord>(
      "automation_outsideAgents_telemetry_record",
      { agentId: memberApp.client, actorUserId: "hedy", operationName: "drive.file.list" },
      memberApp.headers,
    );
    assert.equal(spoofActorMcp.isError, true, "delegated app must not spoof actorUserId");

    const mcpOtel = await tool<OutsideAgentTelemetryRecord>(
      "automation_outsideAgents_telemetry_record",
      {
        agentId: memberApp.client,
        operationName: "drive.file.list",
        channel: "mcp",
        status: "ok",
        gradedOutcome: "completed_in_business_terms",
        feedbackVerdict: "positive",
        durationMs: 380,
      },
      memberApp.headers,
      {
        "gen_ai.system": "anthropic",
        "gen_ai.request.model": "claude-sonnet-4",
        "gen_ai.usage.input_tokens": 640,
        "gen_ai.usage.output_tokens": 220,
        "gen_ai.usage.cost": 0.0112,
      },
    );
    assert.equal(mcpOtel.isError, undefined, mcpOtel.text);
    assert.equal(mcpOtel.value.agentId, memberApp.client);
    assert.equal(mcpOtel.value.actorUserId, "bob");
    assert.ok(mcpOtel.value.grantId, "server binds real grantId for delegated caller");
    assert.equal(mcpOtel.value.telemetryPresent, true);
    assert.equal(mcpOtel.value.telemetryLabel, "otel_genai");
    assert.equal(mcpOtel.value.genAiSystem, "anthropic");
    assert.equal(mcpOtel.value.genAiRequestModel, "claude-sonnet-4");
    assert.equal(mcpOtel.value.genAiInputTokens, 640);
    assert.equal(mcpOtel.value.genAiOutputTokens, 220);
    assert.equal(mcpOtel.value.genAiCostUsd, 0.0112);

    // 2. Outside agent WITH OpenTelemetry GenAI via inbound HTTP `x-otel-genai-*` headers (admin writes for same agent)
    const httpOtelRes = await server.capability(
      "automation.outsideAgents.telemetry.record",
      {
        agentId: memberApp.client,
        actorUserId: "hedy",
        operationName: "crm.quote.create",
        channel: "http",
        status: "ok",
        gradedOutcome: "stored",
        feedbackVerdict: "positive",
        durationMs: 220,
      },
      {
        ...hedy,
        "x-otel-genai-system": "anthropic",
        "x-otel-genai-request-model": "claude-sonnet-4",
        "x-otel-genai-input-tokens": "360",
        "x-otel-genai-output-tokens": "180",
        "x-otel-genai-cost": "0.0068",
      },
    );
    assert.equal(httpOtelRes.status, 200, JSON.stringify(httpOtelRes.body));
    const httpOtel = httpOtelRes.body as OutsideAgentTelemetryRecord;
    assert.equal(httpOtel.telemetryPresent, true);
    assert.equal(httpOtel.telemetryLabel, "otel_genai");
    assert.equal(httpOtel.genAiInputTokens, 360);

    // 3. Outside agent WITHOUT any internal telemetry (neither `_meta` nor headers)
    const noTel1 = await ok<OutsideAgentTelemetryRecord>("automation.outsideAgents.telemetry.record", {
      agentId: "agent-opaque-vendor",
      actorUserId: "hedy",
      operationName: "erp.po.approve",
      channel: "a2a",
      status: "ok",
      gradedOutcome: "completed_in_business_terms",
      feedbackVerdict: "positive",
      durationMs: 500,
    }, hedy);
    assert.equal(noTel1.telemetryPresent, false);
    assert.equal(noTel1.telemetryLabel, "no internal telemetry");
    assert.equal(noTel1.genAiRequestModel, undefined);

    // Record an `unknown` graded outcome on the opaque agent -> must be strictly isolated from success rate!
    const noTelUnknown = await ok<OutsideAgentTelemetryRecord>("automation.outsideAgents.telemetry.record", {
      agentId: "agent-opaque-vendor",
      actorUserId: "charlie",
      operationName: "erp.po.approve",
      channel: "a2a",
      status: "ok",
      gradedOutcome: "unknown",
      durationMs: 700,
    }, hedy);
    assert.equal(noTelUnknown.telemetryPresent, false);
    assert.equal(noTelUnknown.telemetryLabel, "no internal telemetry");

    // 4. Reject malformed and oversized OTel GenAI payloads & oversized metadata cleanly (400 invalid_input)!
    const badTokens = await server.capability(
      "automation.outsideAgents.telemetry.record",
      {
        agentId: "agent-bad",
        operationName: "test",
        meta: { "gen_ai.usage.input_tokens": -42 },
      },
      hedy,
    );
    assert.equal(badTokens.status, 400);

    const badJsonHeader = await server.capability(
      "automation.outsideAgents.telemetry.record",
      { agentId: "agent-bad", operationName: "test" },
      { ...hedy, "x-otel-genai": "{not-json" },
    );
    assert.equal(badJsonHeader.status, 400);

    const hugeMeta = await server.capability(
      "automation.outsideAgents.telemetry.record",
      {
        agentId: "agent-bad",
        operationName: "test",
        meta: { "gen_ai.system": "x", blob: "a".repeat(10_000) },
      },
      hedy,
    );
    assert.equal(hugeMeta.status, 400);

    const hugeMetadata = await server.capability(
      "automation.outsideAgents.telemetry.record",
      {
        agentId: "agent-bad",
        operationName: "test",
        metadata: { blob: "b".repeat(10_000) },
      },
      hedy,
    );
    assert.equal(hugeMetadata.status, 400, "oversized metadata must be rejected");

    // 5. Finding 1 security regressions:
    //    - Non-admin regular member Charlie CANNOT forge org-wide telemetry or read org-wide summary!
    //    - Read-only `admin.reports.read` / `models.trace.read` holder CAN read summary, CANNOT write org-wide telemetry!
    assert.equal(
      (await server.capability("automation.outsideAgents.telemetry.record", { agentId: "forged", operationName: "op" }, charlie)).status,
      403,
    );
    assert.equal((await server.capability("automation.outsideAgents.telemetry.summary", {}, charlie)).status, 403);

    const opsViewer = await server.person("opsviewer", "member");
    const opsViewRole = await ok<{ id: string }>("admin.role.create", {
      name: "Read-Only Telemetry Viewer",
      description: "Holds only read-only report/trace privileges",
      privileges: ["admin.reports.read", "models.trace.read"],
    }, hedy);
    await ok("admin.role.assignment.assign", {
      roleId: opsViewRole.id,
      principalKind: "user",
      principalId: "opsviewer",
      scopeKind: "organization",
    }, hedy);
    assert.equal(
      (await server.capability("automation.outsideAgents.telemetry.record", { agentId: "forged-by-viewer", operationName: "op" }, opsViewer)).status,
      403,
      "read-only viewer role must NOT write org-wide telemetry",
    );
    assert.equal(
      (await server.capability("automation.outsideAgents.telemetry.summary", {}, opsViewer)).status,
      200,
      "read-only viewer role can read org-wide summary",
    );

    // 6. Summary over HTTP & MCP: evaluates strictly on outcomes (isolating `unknown`) & feedback, NEVER penalizing missing telemetry!
    const summaryHttp = await ok<OutsideAgentTelemetrySummary>("automation.outsideAgents.telemetry.summary", {}, hedy);
    assert.equal(summaryHttp.modelFreeEvaluation, true);
    assert.equal(summaryHttp.totalCalls, 4);

    const otelEntry = summaryHttp.agents.find((a) => a.agentId === memberApp.client)!;
    assert.ok(otelEntry);
    assert.equal(otelEntry.telemetryLabel, "otel_genai");
    assert.equal(otelEntry.totalInputTokens, 1000);
    assert.equal(otelEntry.totalOutputTokens, 400);
    assert.equal(otelEntry.totalCostUsd, 0.018);
    assert.deepEqual(otelEntry.modelsSeen, ["claude-sonnet-4"]);
    assert.deepEqual(otelEntry.systemsSeen, ["anthropic"]);
    assert.equal(otelEntry.outcomeSuccessRate, 1);
    assert.equal(otelEntry.positiveFeedbackRate, 1);
    assert.equal(otelEntry.telemetryPenalized, false);

    const opaqueEntry = summaryHttp.agents.find((a) => a.agentId === "agent-opaque-vendor")!;
    assert.ok(opaqueEntry);
    assert.equal(opaqueEntry.telemetryLabel, "no internal telemetry");
    assert.equal(opaqueEntry.telemetryPresentCount, 0);
    assert.equal(opaqueEntry.noTelemetryCount, 2);
    assert.equal(opaqueEntry.knownOutcomesCount, 1);
    assert.equal(opaqueEntry.succeededOutcomesCount, 1);
    assert.equal(opaqueEntry.unknownOutcomesCount, 1);
    assert.equal(opaqueEntry.unknownOutcomeRate, 0.5);
    assert.equal(opaqueEntry.outcomeSuccessRate, 1, "unknown MUST be isolated — opaque agent achieves 100% on known outcomes");
    assert.equal(opaqueEntry.positiveFeedbackRate, 1);
    assert.equal(opaqueEntry.telemetryPenalized, false, "outside agent MUST NEVER be penalized for lacking internal telemetry");

    // Same summary over MCP!
    const summaryMcp = await tool<OutsideAgentTelemetrySummary>(
      "automation_outsideAgents_telemetry_summary",
      {},
      adminApp.headers,
    );
    assert.equal(summaryMcp.isError, undefined, summaryMcp.text);
    assert.equal(summaryMcp.value.totalCalls, 4);
    assert.equal(summaryMcp.value.agents.length, 2);

    // 7. Finding 4 regression: `departmentId` filter returns ONLY that department's rows when >= S.1 minimum group size,
    //    and suppresses undersized departments cleanly!
    await ok("admin.setting.change", { key: "organization.privacy.minimumGroupSize", value: 5, expectedVersion: 0 }, hedy);
    const engDept = await ok<{ id: string }>("organization.department.create", { name: "Platform Engineering" }, hedy);
    const finDept = await ok<{ id: string }>("organization.department.create", { name: "Finance Operations" }, hedy);
    const legalDept = await ok<{ id: string }>("organization.department.create", { name: "Small Legal" }, hedy);

    // Assign 5 members to Platform Engineering (including hedy) -> >= 5 (visible)
    await ok("organization.member.departments.set", { userId: "hedy", primaryDepartmentId: engDept.id }, hedy);
    for (let i = 1; i <= 4; i++) {
      await server.person(`eng_member_${i}`, "member");
      await ok("organization.member.departments.set", { userId: `eng_member_${i}`, primaryDepartmentId: engDept.id }, hedy);
    }
    // Assign 5 members to Finance Operations (including bob) -> >= 5 (visible, avoids complementary suppression of engDept)
    await ok("organization.member.departments.set", { userId: "bob", primaryDepartmentId: finDept.id }, hedy);
    for (let i = 1; i <= 4; i++) {
      await server.person(`fin_member_${i}`, "member");
      await ok("organization.member.departments.set", { userId: `fin_member_${i}`, primaryDepartmentId: finDept.id }, hedy);
    }
    // Assign 1 member (charlie) to Small Legal -> < 5 (suppressed!), plus 4 unassigned members so org remainder >= 5
    // (avoiding S.1 complementary suppression of engDept/finDept while keeping legalDept suppressed).
    await ok("organization.member.departments.set", { userId: "charlie", primaryDepartmentId: legalDept.id }, hedy);
    for (let i = 1; i <= 4; i++) {
      await server.person(`general_member_${i}`, "member");
    }

    // Platform Engineering summary must ONLY include hedy's 2 calls (1 on memberApp.client + 1 on agent-opaque-vendor),
    // NOT bob's call (finDept) and NOT charlie's call (legalDept)!
    const engSummary = await ok<OutsideAgentTelemetrySummary>(
      "automation.outsideAgents.telemetry.summary",
      { departmentId: engDept.id },
      hedy,
    );
    assert.equal(engSummary.totalCalls, 2, `Expected only engDept rows (2), got ${engSummary.totalCalls}`);
    assert.equal(engSummary.agents.find((a) => a.agentId === memberApp.client)?.totalCalls, 1);
    assert.equal(engSummary.agents.find((a) => a.agentId === "agent-opaque-vendor")?.totalCalls, 1);

    // Finance Operations summary must ONLY include bob's 1 call (memberApp.client)!
    const finSummary = await ok<OutsideAgentTelemetrySummary>(
      "automation.outsideAgents.telemetry.summary",
      { departmentId: finDept.id },
      hedy,
    );
    assert.equal(finSummary.totalCalls, 1, `Expected only finDept rows (1), got ${finSummary.totalCalls}`);
    assert.deepEqual(finSummary.agents.map((a) => a.agentId), [memberApp.client]);

    // Undersized Small Legal (< 5) MUST be suppressed by S.1 privacy!
    const legalSummary = await ok<OutsideAgentTelemetrySummary>(
      "automation.outsideAgents.telemetry.summary",
      { departmentId: legalDept.id },
      hedy,
    );
    assert.equal(legalSummary.totalCalls, 0);
    assert.deepEqual(legalSummary.agents, []);
  });
}
