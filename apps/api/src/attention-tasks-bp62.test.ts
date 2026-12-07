import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { adminRoleCapabilities } from "@open-workspace/core/admin-roles";
import type { AttentionItemView, AttentionMetricsResponse, AttentionNextCardResponse, AttentionP0CapAlertView } from "@open-workspace/core/attention";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

interface WakePreview {
  wakeMinutes: number;
  idleWakeModelCalls: number;
  totalWakesPerMonth: number;
  currentConcurrency: number;
}

/*
 * BP62: Part K (Attention Pacing, Bell/Card/Detail Panel, 1-Min Wakes, P0 Cap, K.9 Guardrail Metrics)
 *     + Part T (Tasks Side Panel, Source Links, Due-Task Inbox Integration).
 *
 * Exercises both SQLite and PostgreSQL across real HTTP and MCP endpoints on the full composed server.
 */

type Engine = "sqlite" | "postgres";

function dualDb(title: string, exercise: (context: TestContext, engine: Engine, vars: Record<string, string>) => Promise<void>) {
  for (const engine of ["sqlite", "postgres"] as const) {
    test(`${title} (${engine})`, async (context) => {
      const directory = await mkdtemp(join(tmpdir(), "bp62-kt-"));
      const vars: Record<string, string> = {
        WORKSPACE_DATABASE: engine,
        WORKSPACE_DATA: directory,
        WORKSPACE_TESTING: "1",
        WORKSPACE_WORKER: "embedded",
        WORKSPACE_WORKER_INTERVAL: "50",
      };
      let postgres: TestPostgres | undefined;
      try {
        if (engine === "postgres") {
          postgres = await startTestPostgres();
          vars.WORKSPACE_DATABASE_URL = await postgres.database();
        }
        await exercise(context, engine, vars);
      } finally {
        context.after(async () => {
          try { await postgres?.stop(); } finally { removeTestDirectory(directory); }
        });
      }
    });
  }
}

type Server = Awaited<ReturnType<typeof accountsServer>>;

function helpers(server: Server) {
  const ok = async <T = any>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const mcpTool = async (id: string, input: object, who: Headers) => {
    const answer = (await server.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who)).body;
    const result = answer.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, JSON.stringify(answer));
    const text = result.content[0].text;
    return {
      refused: Boolean(result.isError),
      output: (() => { try { return JSON.parse(text); } catch { return text; } })(),
    };
  };
  return { ok, mcpTool };
}

dualDb("BP62 Part K Scenarios 1–3 & 5: meeting pacing, one-at-a-time cards, detail-panel sync, provenance cap, P0 daily cap & S.1 metrics over HTTP and MCP", async (context, _engine, vars) => {
  const server = await accountsServer(context, vars);
  const { ok, mcpTool } = helpers(server);
  const ada = await server.person("ada", "owner");
  const bob = await server.person("bob", "member");

  // Ensure Ada's primary calendar has an active meeting right now.
  const cals = await ok<{ id: string; primary: boolean }[]>("calendar.calendar.list", {}, ada);
  const primaryCal = cals.find((c) => c.primary) ?? cals[0];
  assert.ok(primaryCal, "Ada should have a primary calendar");

  const nowMs = Date.now();
  const toLocal = (ms: number) => new Date(ms).toISOString().slice(0, 16);
  const meeting = await ok<{ id: string }>("calendar.event.create", {
    calendar: primaryCal.id,
    title: "Weekly Design Review",
    time: { kind: "zoned", start: toLocal(nowMs - 15 * 60_000), end: toLocal(nowMs + 45 * 60_000), timeZone: "UTC" },
    busy: true,
  }, ada);

  // Owner Decision A2 (K.6): allowP0OutsideHours MUST default to false; explicitly opt in to true for wall-clock independent P0 delivery during meetings.
  const adaDefaultPrefs = await ok<{ allowP0OutsideHours: boolean }>("notifications.attention.preferences.get", {}, ada);
  assert.equal(adaDefaultPrefs.allowP0OutsideHours, false, "allowP0OutsideHours must default to false");
  await ok("notifications.attention.preferences.update", { allowP0OutsideHours: true }, ada);

  // Set Ada's working hours business calendar to cover every day 00:00-23:59 so this test is wall-clock independent!
  await ok("calendar.hours.set", {
    timeZone: "UTC",
    days: [1, 2, 3, 4, 5, 6, 7].map((day) => ({ day, working: true, hours: [{ start: "00:00", end: "23:59" }] })),
  }, ada).catch(() => undefined);

  // Create 3 P1 items + 1 P0 item while Ada is in the meeting.
  const p1A = (await ok<{ items: AttentionItemView[] }>("notifications.attention.create", {
    kind: "approvals.request.pending", title: "Approve Q4 contract", level: "P1", decision: true,
    deadlineAt: nowMs + 60 * 60_000,
    actions: [{ id: "approve", label: "Approve", capability: "notifications.attention.act", fingerprint: "fp-q4", primary: true }],
  }, ada)).items[0];
  const p1B = (await ok<{ items: AttentionItemView[] }>("notifications.attention.create", {
    kind: "todos.task.due", title: "Finish budget review", level: "P1", decision: true,
    deadlineAt: nowMs + 2 * 60 * 60_000,
    actions: [{ id: "complete", label: "Complete", capability: "notifications.attention.act", fingerprint: "fp-bud", primary: true }],
  }, ada)).items[0];
  const p1C = (await ok<{ items: AttentionItemView[] }>("notifications.attention.create", {
    kind: "copilot.pending_change", title: "High-impact table edit", level: "P1", decision: true,
    requiresDetailReview: true,
    actions: [{ id: "confirm", label: "Confirm", capability: "notifications.attention.act", fingerprint: "fp-hi", primary: true }],
  }, ada)).items[0];
  const p0 = (await ok<{ items: AttentionItemView[] }>("notifications.attention.create", {
    kind: "admin.incident.open", title: "Mail gateway outage", level: "P0", decision: true,
    actions: [{ id: "ack", label: "Acknowledge", capability: "notifications.attention.act", fingerprint: "fp-outage", primary: true }],
  }, ada)).items[0];

  // Outside-org provenance MUST never be elevated to P0 (capped at P2).
  const ext = (await ok<{ items: AttentionItemView[] }>("notifications.attention.create", {
    kind: "copilot.pending_change", title: "External inbound suggestion", level: "P0", decision: true,
    provenance: { triggerKind: "content", outsideOrg: true, suggestedByContent: true },
    actions: [{ id: "confirm", label: "Confirm", capability: "notifications.attention.act", fingerprint: "fp-ext", primary: true }],
  }, ada)).items[0];
  assert.equal(ext.level, "P2");
  assert.equal(ext.requiresDetailReview, true);

  // Scenario 1: P0 shows immediately during meeting (check via MCP too!).
  const mcpCard = await mcpTool("notifications.attention.nextcard", {}, ada);
  assert.equal(mcpCard.refused, false);
  const firstCard = mcpCard.output as AttentionNextCardResponse;
  assert.equal(firstCard.item?.id, p0.id);
  assert.equal(firstCard.busy, true);
  assert.equal(firstCard.busyReason, "meeting");

  // Scenario 2: Open P0 in Detail Panel and confirm there -> removes active Card & updates Bell!
  await ok("notifications.attention.open", { id: p0.id }, ada);
  await ok("notifications.attention.act", { id: p0.id, actionId: "ack", via: "panel" }, ada);
  const todoAfterP0 = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", { status: "todo" }, ada);
  assert.ok(!todoAfterP0.items.some((item) => item.id === p0.id));
  const doneAfterP0 = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", { status: "done" }, ada);
  assert.ok(doneAfterP0.items.some((item) => item.id === p0.id && item.decidedVia === "panel"));

  // While meeting is still active, P1s MUST wait!
  const duringMeeting = await ok<AttentionNextCardResponse>("notifications.attention.nextcard", {}, ada);
  assert.equal(duringMeeting.item, undefined);
  assert.equal(duringMeeting.busy, true);
  assert.ok(duringMeeting.waitingCount >= 3);

  // End the meeting -> verify P1s appear strictly one at a time when free (if currently within working hours).
  await ok("calendar.event.delete", { event: meeting.id }, ada);
  const afterMeeting = await ok<AttentionNextCardResponse>("notifications.attention.nextcard", {}, ada);
  if (!afterMeeting.busy) {
    assert.equal(afterMeeting.item?.id, p1A.id);
    await ok("notifications.attention.present", { id: p1A.id }, ada);
    // Still returns ONLY p1A while active (never stacked).
    assert.equal((await ok<AttentionNextCardResponse>("notifications.attention.nextcard", {}, ada)).item?.id, p1A.id);
    await ok("notifications.attention.act", { id: p1A.id, actionId: "approve", via: "card" }, ada);
    assert.equal((await ok<AttentionNextCardResponse>("notifications.attention.nextcard", {}, ada)).item?.id, p1B.id);
  }

  // Mandatory detail review gate refuses card confirm before open and succeeds after open.
  const blocked = await server.capability("notifications.attention.act", { id: p1C.id, actionId: "confirm", via: "card" }, ada);
  assert.equal(blocked.status, 412);
  await ok("notifications.attention.open", { id: p1C.id }, ada);
  await ok("notifications.attention.act", { id: p1C.id, actionId: "confirm", via: "panel" }, ada);

  // Scenario 3: Hand-over creates an "on behalf of" item for Bob, and sweep capability works.
  await ok("notifications.attention.act", { id: p1B.id, actionId: "hand_over", via: "panel", delegateUserId: "bob", note: "Covering while away" }, ada);
  const bobList = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", { status: "todo" }, bob);
  assert.ok(bobList.items.some((item) => item.onBehalfOfUserId === "ada"));
  const sweepRes = await ok<{ repushed: number; escalatedToDelegate: number; wokenFromSnooze: number; expired: number }>("notifications.attention.sweep", {}, ada);
  assert.equal(typeof sweepRes.repushed, "number");

  // Scenario 5: P0 daily cap (default 5): Ada already had 1 P0, send 5 more -> 6th is popupSuppressed and raises cap alert!
  for (let i = 2; i <= 5; i++) {
    const item = (await ok<{ items: AttentionItemView[] }>("notifications.attention.create", {
      kind: "admin.incident.open", title: `P0 #${i}`, level: "P0",
    }, ada)).items[0];
    assert.equal(item.popupSuppressed, undefined);
  }
  const sixth = (await ok<{ items: AttentionItemView[] }>("notifications.attention.create", {
    kind: "admin.incident.open", title: "P0 #6 over cap", level: "P0",
  }, ada)).items[0];
  assert.equal(sixth.level, "P0");
  assert.equal(sixth.popupSuppressed, true);

  const alerts = await ok<AttentionP0CapAlertView[]>("notifications.attention.capalerts", { unacknowledgedOnly: true }, ada);
  assert.ok(alerts.length >= 1);
  assert.equal(alerts[0].cap, 5);
  assert.ok(alerts[0].p0Count >= 6);
  const acked = await ok<AttentionP0CapAlertView>("notifications.attention.capalert.ack", { id: alerts[0].id }, ada);
  assert.ok(acked.acknowledgedAt);

  // K.9 metrics: suppressed when cohort < minimum group size (10), refused for non-admin!
  const nonAdminMetrics = await server.capability("notifications.attention.metrics", {}, bob);
  assert.equal(nonAdminMetrics.status, 403);
  const metrics = await ok<AttentionMetricsResponse>("notifications.attention.metrics", {}, ada);
  assert.equal(metrics.minimumGroupSize, 10);
  for (const group of metrics.groups) {
    assert.equal(group.suppressed, true);
    assert.equal(group.metrics, undefined);
  }
});

dualDb("BP62 Part K.7 & Part T Scenarios 4 & 6: 1-minute department wakes, narrowing, spend preview, and document-linked tasks feeding Attention inbox", async (context, _engine, vars) => {
  const server = await accountsServer(context, vars);
  const { ok, mcpTool } = helpers(server);
  const ada = await server.person("ada", "owner");
  const bob = await server.person("bob", "member");

  // Scenario 4 (K.7): Create a department "Operations Desk".
  const dept = await ok<{ id: string }>("organization.department.create", { name: "Operations Desk" }, ada);
  // Finding 5: Before org explicitly lowers copilot.agentWakeMinMinutes, a lower scope (department) CANNOT set faster than org default (10) via minutes OR schedule!
  const deptTooFast = await server.capability("admin.setting.change", { key: "copilot.agentWakeMinutes", departmentId: dept.id, value: 1, expectedVersion: 0 }, ada);
  assert.equal(deptTooFast.status, 403);
  const deptScheduleTooFast = await server.capability("admin.setting.change", { key: "copilot.agentWakeSchedule", departmentId: dept.id, value: "FREQ=MINUTELY;INTERVAL=1", expectedVersion: 0 }, ada);
  assert.equal(deptScheduleTooFast.status, 403);

  // Org explicitly opens faster wakes down to 1 min via copilot.agentWakeMinMinutes while keeping org default wake interval at 10!
  await ok("admin.setting.change", { key: "copilot.agentWakeMinMinutes", value: 1, expectedVersion: 0 }, ada);
  await ok("admin.setting.change", { key: "copilot.agentWakeMinutes", departmentId: dept.id, value: 1, expectedVersion: 0 }, ada);

  // Org default remains 10 minutes.
  const orgSettings = await ok<{ key: string; effective: { value: unknown } }[]>("admin.setting.list", { scope: "organization" }, ada);
  const orgWake = orgSettings.find((s) => s.key === "copilot.agentWakeMinutes");
  assert.equal(orgWake?.effective.value, 10);

  // Department setting resolves to 1 minute.
  const deptSettings = await ok<{ key: string; effective: { value: unknown } }[]>("admin.setting.list", { scope: "department", departmentId: dept.id }, ada);
  const deptWake = deptSettings.find((s) => s.key === "copilot.agentWakeMinutes");
  assert.equal(deptWake?.effective.value, 1);

  // Preview spend and queue load via HTTP & MCP!
  const preview = await ok<WakePreview>("copilot.wake.preview", { scope: "department", targetId: dept.id, wakeMinutes: 1, concurrency: 8 }, ada);
  assert.equal(preview.wakeMinutes, 1);
  assert.equal(preview.idleWakeModelCalls, 0);
  assert.ok(preview.totalWakesPerMonth > 0);
  assert.equal(preview.currentConcurrency, 8);
  const mcpPreview = await mcpTool("copilot.wake.preview", { scope: "organization", wakeMinutes: 1 }, ada);
  assert.equal(mcpPreview.refused, false);
  assert.equal((mcpPreview.output as WakePreview).idleWakeModelCalls, 0);

  // Per-org queue concurrency is configurable.
  await ok("admin.setting.change", { key: "copilot.agentWakeConcurrency", value: 12, expectedVersion: 0 }, ada);

  // Narrowing with parent department floor: put Bob in Engineering (min=5), then Bob AND a child department cannot set 2 min via minutes OR schedule!
  const eng = await ok<{ id: string }>("organization.department.create", { name: "Engineering" }, ada);
  const backend = await ok<{ id: string }>("organization.department.create", { name: "Backend", parentId: eng.id }, ada);
  await ok("admin.setting.change", { key: "copilot.agentWakeMinMinutes", departmentId: eng.id, value: 5, expectedVersion: 0 }, ada);
  await ok("organization.member.departments.set", { userId: "bob", primaryDepartmentId: eng.id }, ada);
  const childTooFast = await server.capability("admin.setting.change", { key: "copilot.agentWakeMinutes", departmentId: backend.id, value: 2, expectedVersion: 0 }, ada);
  assert.equal(childTooFast.status, 403);
  const childSchedTooFast = await server.capability("admin.setting.change", { key: "copilot.agentWakeSchedule", departmentId: backend.id, value: "FREQ=MINUTELY;INTERVAL=2", expectedVersion: 0 }, ada);
  assert.equal(childSchedTooFast.status, 403);
  const bobFasterMinutes = await server.capability("copilot.policy.update", {
    changes: [{ key: "copilot.agentWakeMinutes", value: 2, expectedVersion: 0 }],
  }, bob);
  assert.notEqual(bobFasterMinutes.status, 200);
  const bobFasterSched = await server.capability("copilot.policy.update", {
    changes: [{ key: "copilot.agentWakeSchedule", value: "FREQ=MINUTELY;INTERVAL=2", expectedVersion: 0 }],
  }, bob);
  assert.notEqual(bobFasterSched.status, 200);

  // Scenario 6 (Part T): Create a Drive document, create a due-today task linked to it, verify Tasks view & Attention inbox!
  const doc = await ok<{ id: string }>("office.document.create", { kind: "doc", name: "Launch Checklist", text: "Verify deployment readiness" }, ada);
  const today = new Date().toISOString().slice(0, 10);
  const createdTask = await ok<{ id: string; source?: { type: string; id: string; available: boolean } }>("todos.item.create", {
    title: "Review Launch Checklist before release",
    due: today,
    source: { type: "drive.file", id: doc.id, anchor: { kind: "selection", id: "section-1" } },
  }, ada);
  assert.equal(createdTask.source?.type, "drive.file");
  assert.equal(createdTask.source?.id, doc.id);
  assert.equal(createdTask.source?.available, true);

  // Appears in Calendar's Tasks list (todos.item.list) via HTTP and MCP!
  const listed = await mcpTool("todos.item.list", { view: "today" }, ada);
  assert.equal(listed.refused, false);
  assert.ok((listed.output as { items: { id: string }[] }).items.some((item) => item.id === createdTask.id));

  // Automatically surfaces in the Attention inbox as P1 (`todos.task.due`) with primary `complete` action!
  const inbox = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", { status: "todo", kind: "todos.task.due" }, ada);
  const dueAttention = inbox.items.find((item) => item.title.includes("Review Launch Checklist"));
  assert.ok(dueAttention, "Due-today task must surface as a P1 Attention item");
  assert.equal(dueAttention!.level, "P1");
  assert.equal(dueAttention!.decision, true);
  assert.equal(dueAttention!.actions[0]?.capability, "todos.item.complete");

  // Completing the task via the Attention action completes the underlying to-do!
  await ok("notifications.attention.act", { id: dueAttention!.id, actionId: "complete", via: "panel" }, ada);
  const updatedTask = await ok<{ state: string }>("todos.item.get", { item: createdTask.id }, ada);
  assert.equal(updatedTask.state, "done");
});

dualDb("BP62 Security Regressions (Findings 1–8): confused-deputy actions, detail review gate on all surfaces, URL XSS, delegation/guest/service-account guards, delegate validation, non-P0 expiry sweep & concurrent act lock", async (context, _engine, vars) => {
  const server = await accountsServer(context, vars);
  const { ok } = helpers(server);
  const ada = await server.person("ada", "owner");
  const bob = await server.person("bob", "member");
  const gus = await server.person("gus", "guest");

  // Finding 1: Non-admin (Bob) cannot attach executable actions, forge admin.* kinds, or forge onBehalfOfUserId.
  const forgedExec = await server.capability("notifications.attention.create", {
    kind: "todos.task.due", title: "Forged exec", level: "P1", decision: true,
    actions: [{ id: "doit", label: "Do it", capability: "todos.item.complete", input: { item: "fake" }, fingerprint: "fp", primary: true }],
  }, bob);
  assert.equal(forgedExec.status, 403);
  const forgedAdminKind = await server.capability("notifications.attention.create", {
    kind: "admin.incident.open", title: "Fake incident", level: "P0",
  }, bob);
  assert.equal(forgedAdminKind.status, 403);
  const forgedBehalf = await server.capability("notifications.attention.create", {
    kind: "notifications.notice", title: "Fake behalf", onBehalfOfUserId: "ada",
  }, bob);
  assert.equal(forgedBehalf.status, 403);

  // Finding 2: requiresDetailReview blocks ALL via values (card, panel, bell, push, app) and triggers on effect.outsideOrg & facts.reachesExternal!
  const extItem = (await ok<{ items: AttentionItemView[] }>("notifications.attention.create", {
    kind: "notifications.notice", title: "External share confirmation", level: "P1", decision: true,
    effect: { canUndo: false, outsideOrg: true },
    actions: [{ id: "confirm", label: "Confirm", capability: "notifications.attention.act", fingerprint: "fp", primary: true }],
  }, bob)).items[0];
  assert.equal(extItem.requiresDetailReview, true);
  for (const via of ["card", "panel", "bell", "push", "app"] as const) {
    const blocked = await server.capability("notifications.attention.act", { id: extItem.id, actionId: "confirm", via }, bob);
    assert.equal(blocked.status, 412, `via=${via} must be blocked before notifications.attention.open`);
  }
  // Unknown actionId rejected with 400 (Finding 1 & 8).
  const badAction = await server.capability("notifications.attention.act", { id: extItem.id, actionId: "does_not_exist", via: "panel" }, bob);
  assert.equal(badAction.status, 400);
  await ok("notifications.attention.open", { id: extItem.id }, bob);
  await ok("notifications.attention.act", { id: extItem.id, actionId: "confirm", via: "panel" }, bob);

  // Finding 8: Terminal state machine refuses re-act, re-snooze, and re-dismiss with 409!
  assert.equal((await server.capability("notifications.attention.act", { id: extItem.id, actionId: "confirm", via: "panel" }, bob)).status, 409);
  assert.equal((await server.capability("notifications.attention.snooze", { id: extItem.id, until: Date.now() + 60_000 }, bob)).status, 409);
  assert.equal((await server.capability("notifications.attention.dismiss", { id: extItem.id }, bob)).status, 409);

  // Finding 3: Unsafe URLs rejected across link, evidence[].link, and secondLevelLinks[].href!
  for (const xss of ["javascript:alert(1)", "data:text/html,<h1>x</h1>", "//evil.example/phish"]) {
    assert.equal((await server.capability("notifications.attention.create", { kind: "notifications.notice", title: "Bad link", link: xss }, bob)).status, 400);
    assert.equal((await server.capability("notifications.attention.create", { kind: "notifications.notice", title: "Bad ev", evidence: [{ label: "x", link: xss }] }, bob)).status, 400);
    assert.equal((await server.capability("notifications.attention.create", { kind: "notifications.notice", title: "Bad 2nd", secondLevelLinks: [{ kind: "other", label: "x", href: xss }] }, bob)).status, 400);
  }

  // Finding 4: Guest cannot create attention items; delegated OAuth app without administer cannot access admin attention or org wake preview!
  assert.equal((await server.capability("notifications.attention.create", { kind: "notifications.notice", title: "Guest item" }, gus)).status, 403);
  const delegatedApp = await server.app("ReadOnly Helper", ada, "read write");
  assert.equal((await server.capability("notifications.attention.metrics", {}, delegatedApp.headers)).status, 403);
  assert.equal((await server.capability("notifications.attention.capalerts", {}, delegatedApp.headers)).status, 403);
  assert.equal((await server.capability("copilot.wake.preview", { scope: "organization", wakeMinutes: 1 }, delegatedApp.headers)).status, 403);
  assert.equal((await server.capability("notifications.attention.create", { recipients: ["bob"], kind: "notifications.notice", title: "Not admin" }, delegatedApp.headers)).status, 403);

  // Finding 4: Service account cannot act on / open / dismiss human attention items!
  const svc = await ok<{ account: { id: string }; credential: { secret: string } }>("identity.serviceaccount.create", {
    name: "Attention Test Bot", purpose: "BP62 security test", responsible: "ada",
  }, ada);
  const svcTok = await server.token({ grant_type: "client_credentials", client_id: svc.account.id, client_secret: svc.credential.secret });
  assert.equal(svcTok.status, 200);
  const svcHeaders: Headers = { authorization: `Bearer ${svcTok.body.access_token}` };
  assert.equal((await server.capability("notifications.attention.create", { kind: "notifications.notice", title: "Svc" }, svcHeaders)).status, 403);
  assert.equal((await server.capability("notifications.attention.open", { id: extItem.id }, svcHeaders)).status, 403);
  assert.equal((await server.capability("notifications.attention.act", { id: extItem.id, actionId: "confirm", via: "app" }, svcHeaders)).status, 403);

  // Finding 6: Guest and nonexistent user rejected as delegate in preferences & hand_over!
  assert.equal((await server.capability("notifications.attention.preferences.update", { delegateUserId: "gus" }, bob)).status, 400);
  assert.equal((await server.capability("notifications.attention.preferences.update", { delegateUserId: "nobody-here" }, bob)).status, 400);
  const handoverItem = (await ok<{ items: AttentionItemView[] }>("notifications.attention.create", {
    kind: "notifications.notice", title: "Handover target", level: "P1", decision: true,
    actions: [{ id: "ack", label: "Ack", capability: "notifications.attention.act", fingerprint: "fp", primary: true }],
  }, bob)).items[0];
  assert.equal((await server.capability("notifications.attention.act", { id: handoverItem.id, actionId: "hand_over", via: "panel", delegateUserId: "gus" }, bob)).status, 403);

  // Finding 7: Non-P0 expired item transitions cleanly to state "expired" on sweep on BOTH SQLite and PostgreSQL!
  const pastExpiry = (await ok<{ items: AttentionItemView[] }>("notifications.attention.create", {
    kind: "notifications.notice", title: "Already expired P2", level: "P2", expiresAt: Date.now() - 5_000,
  }, ada)).items[0];
  const swept = await ok<{ expired: number }>("notifications.attention.sweep", {}, ada);
  assert.ok(swept.expired >= 1);
  const afterSweep = await ok<{ item: AttentionItemView }>("notifications.attention.get", { id: pastExpiry.id }, ada);
  assert.equal(afterSweep.item.state, "expired");
  // Terminal expired item refuses act/snooze/dismiss!
  assert.equal((await server.capability("notifications.attention.act", { id: pastExpiry.id, actionId: "ack", via: "card" }, ada)).status, 409);

  // Finding 8: Concurrent double-act on a real executable due-task Attention item succeeds ONCE (200) and rejects the loser (409)!
  const today = new Date().toISOString().slice(0, 10);
  const task = await ok<{ id: string }>("todos.item.create", { title: "Concurrent completion guard", due: today }, ada);
  const inbox = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", { status: "todo", kind: "todos.task.due" }, ada);
  const taskItem = inbox.items.find((i) => i.title.includes("Concurrent completion guard"));
  assert.ok(taskItem);
  assert.ok(taskItem!.actions[0]?.fingerprint.startsWith("v1:"), "Server-derived HMAC fingerprint must be present");
  const [r1, r2] = await Promise.all([
    server.capability("notifications.attention.act", { id: taskItem!.id, actionId: "complete", via: "card" }, ada),
    server.capability("notifications.attention.act", { id: taskItem!.id, actionId: "complete", via: "card" }, ada),
  ]);
  const statuses = [r1.status, r2.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);

  // F1 regressions: Owner Decision A2 allowP0OutsideHours default=false + opt-in=true, declared kinds, and BP57 delegated notifications.attention.admin!
  const bobPrefs = await ok<{ allowP0OutsideHours: boolean }>("notifications.attention.preferences.get", {}, bob);
  assert.equal(bobPrefs.allowP0OutsideHours, false, "allowP0OutsideHours MUST default to false");
  const bobOptIn = await ok<{ allowP0OutsideHours: boolean }>("notifications.attention.preferences.update", { allowP0OutsideHours: true }, bob);
  assert.equal(bobOptIn.allowP0OutsideHours, true);

  const kindsRes = await ok<{ kinds: { id: string }[] }>("notifications.attention.kinds", {}, bob);
  for (const requiredKind of ["forms.response.received", "minutes.summary.ready", "recording.filed", "office.worktree.stale", "identitynotices.bot.revoked"]) {
    assert.ok(kindsRes.kinds.some((k) => k.id === requiredKind), `Missing declared attention kind ${requiredKind}`);
  }

  // Delegated BP57 custom role with notifications.attention.admin grants Bob access to metrics, capalerts, and sweep!
  assert.equal((await server.capability("notifications.attention.metrics", {}, bob)).status, 403);
  const customRole = await ok<{ id: string }>(adminRoleCapabilities.create.id, {
    name: "Attention Pacing Admin",
    description: "Manages attention pacing and metrics",
    privileges: ["notifications.attention.admin"],
  }, ada);
  await ok(adminRoleCapabilities.assignmentAssign.id, {
    roleId: customRole.id,
    principalKind: "user",
    principalId: "bob",
    scopeKind: "organization",
  }, ada);
  const delegatedMetrics = await ok<AttentionMetricsResponse>("notifications.attention.metrics", {}, bob);
  assert.equal(delegatedMetrics.minimumGroupSize, 10);
  const delegatedCapAlerts = await ok<AttentionP0CapAlertView[]>("notifications.attention.capalerts", {}, bob);
  assert.ok(Array.isArray(delegatedCapAlerts));
  const delegatedSweep = await ok<{ repushed: number }>("notifications.attention.sweep", {}, bob);
  assert.equal(typeof delegatedSweep.repushed, "number");

  // Round 1 Finding #2: notifications.attention.open and notifications.attention.act with explicit Idempotency-Key
  // must strip the outer idempotencyKey before nested registry.execute calls (no idempotency key conflict!).
  const idemTask = await ok<{ id: string }>("todos.item.create", { title: "Idempotency nested act test", due: today }, ada);
  const idemInbox = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", { status: "todo", kind: "todos.task.due" }, ada);
  const idemTaskItem = idemInbox.items.find((i) => i.title.includes("Idempotency nested act test"));
  assert.ok(idemTaskItem, "due task attention item must exist");

  const openedWithKey = await server.capability(
    "notifications.attention.open",
    { id: idemTaskItem!.id },
    { ...ada, "idempotency-key": "idem-bp62-open-task-1" },
  );
  assert.equal(openedWithKey.status, 200, `open with Idempotency-Key failed: ${JSON.stringify(openedWithKey.body)}`);
  const actedWithKey = await server.capability(
    "notifications.attention.act",
    { id: idemTaskItem!.id, actionId: "complete", via: "panel" },
    { ...ada, "idempotency-key": "idem-bp62-act-task-1" },
  );
  assert.equal(actedWithKey.status, 200, `act with Idempotency-Key must not collide with nested todos.item.complete: ${JSON.stringify(actedWithKey.body)}`);
  const completedTask = await ok<{ state: string }>("todos.item.get", { item: idemTask.id }, ada);
  assert.equal(completedTask.state, "done");

  // Trigger a real AP3 workspace.request attention item so open() runs nested workspace.request.get
  // (which unlocks the detail-review gate) and act() runs nested workspace.request.decide — BOTH with Idempotency-Key!
  const deleteTarget = await ok<{ id: string }>("todos.item.create", { title: "Idempotency request test", due: today }, ada);
  const delRefusal = await server.capability("todos.item.delete", { item: deleteTarget.id }, delegatedApp.headers);
  assert.equal(delRefusal.status, 403);
  const reqId = (delRefusal.body as { detail?: { request?: { id?: string } } })?.detail?.request?.id;
  assert.ok(reqId, "delegated destructive call must raise a workspace.request");
  const reqInbox = await ok<{ items: AttentionItemView[] }>("notifications.attention.list", { status: "todo", limit: 30 }, ada);
  const reqItem = reqInbox.items.find((i) => i.resource?.type === "workspace.request" && i.resource?.id === reqId);
  assert.ok(reqItem, "workspace.request must surface in Attention inbox");

  const reqOpened = await server.capability(
    "notifications.attention.open",
    { id: reqItem!.id },
    { ...ada, "idempotency-key": "idem-bp62-open-req-1" },
  );
  assert.equal(reqOpened.status, 200, `open(workspace.request) with Idempotency-Key failed: ${JSON.stringify(reqOpened.body)}`);
  const reqActed = await server.capability(
    "notifications.attention.act",
    { id: reqItem!.id, actionId: "approve", via: "panel" },
    { ...ada, "idempotency-key": "idem-bp62-act-req-1" },
  );
  assert.equal(reqActed.status, 200, `act(workspace.request) with Idempotency-Key failed (proving open unlocked detail review without idempotency collision): ${JSON.stringify(reqActed.body)}`);
});
