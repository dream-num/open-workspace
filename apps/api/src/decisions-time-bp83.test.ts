import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Session } from "@open-workspace/core/api";
import { toolName } from "@open-workspace/core/capability";
import type { DecisionRecord } from "@open-workspace/core/decisions";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import type { DecisionPrecedentMatch } from "@open-workspace/decisions-server/brief-repository";
import type {
  CheckDueResult,
  DecisionTimeView,
  LinkTaskResult,
} from "@open-workspace/decisions-server/time-service";
import { installed } from "./modules.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP83-Lite — Lightweight Time in Decisions (DEC-BP-060, DEC-BP-062, DEC-BP-AT-21, DEC-BP-AT-22).
 *
 * Verified on BOTH SQLite and PostgreSQL over HTTP, REST, and MCP with ZERO AI models configured (P.3):
 *   1. DEC-BP-AT-21: Quote option expiring Friday + decision deadline next Wednesday ->
 *      effective deadline resolves to Friday -> concurrent `decisions.time.checkDue` on Friday morning
 *      atomically elevates decider's Part K attention to P0 (`decisions.deadline.imminent`) ONCE with
 *      zero duplicate alerts or events.
 *   2. DEC-BP-AT-22: "Q1 discount for reseller X" effective Jan 1 – Mar 31 -> advance P2 renewal notice
 *      (`decisions.validity.lapsing`) delivered ONCE before expiry -> Q2 decision supersedes Q1 ->
 *      historical `decisions.precedent.search` for 15 March returns Q1 as `inForceAtQueryTime: true`
 *      and Q2 as `false`; for 15 April returns Q1 as `false` and Q2 as `true`!
 *   3. Linked `modules/todos` tasks via `decisions.time.linkTask`: surfaces title, due date, and live
 *      completion status, rejecting unreadable private tasks and read-only viewers.
 *   4. Security & validation: participant-only read/edit enforcement, `effectiveUntil > effectiveFrom`,
 *      self/multi-hop `supersedesDecisionId` cycle rejection, and unreadable/cross-workspace rejection.
 */

async function setupServer(context: TestContext, engine: "sqlite" | "postgres") {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());

  const observedEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
  const probe: ServerModule = {
    manifest: {
      id: "bp83probe",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      requires: [EVENTS],
      provides: [],
    },
    start(_host, services) {
      const events: Events = services.get(EVENTS);
      const tracked = new Set([
        "decisions.time.updated",
        "decisions.deadline.elevated",
        "decisions.validity.lapsing",
        "decisions.action.linked",
      ]);
      events.listen((env) => {
        if (tracked.has(env.type)) {
          observedEvents.push({ type: env.type, data: env.data as Record<string, unknown> });
        }
      });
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
    [...installed, probe],
  );

  const okHttp = async <T,>(id: string, input: object = {}, headers: Headers = {}): Promise<T> => {
    const res = await harness.capability(id, input, headers);
    assert.equal(res.status, 200, `${id} failed (${res.status}): ${JSON.stringify(res.body)}`);
    return res.body as T;
  };

  const callMcp = async (capId: string, args: object = {}, headers: Headers = {}) => {
    const res = await harness.mcp("tools/call", { name: toolName(capId), arguments: args }, headers);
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

  return { harness, observedEvents, okHttp, callMcp };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP83-Lite (${engine}): DEC-BP-AT-21 option-close P0 bump, DEC-BP-AT-22 validity/supersession/precedents, todos link & ACLs`, async (context) => {
    const { harness, observedEvents, okHttp, callMcp } = await setupServer(context, engine);

    const signIn = async (slug: string, role: "owner" | "admin" | "member" = "member") => {
      const headers = await harness.person(slug, role, "default");
      const s = (await harness.call("GET", "/workspace-api/session", undefined, headers)).body as Session;
      return { id: s.principal!.user.id, headers };
    };

    const owner = await signIn("bp83_owner", "owner");
    const decider = await signIn("bp83_decider", "member");
    const consulted = await signIn("bp83_consulted", "member");
    const viewer = await signIn("bp83_viewer", "member");
    const outsider = await signIn("bp83_outsider", "member");
    const ownerMcp = await harness.app("bp83-owner-mcp", owner.headers, "read write");
    const outsiderMcp = await harness.app("bp83-outsider-mcp", outsider.headers, "read write");

    // -------------------------------------------------------------------------
    // 1. DEC-BP-AT-21: Quote option expiring Friday + deadline next Wednesday
    //    -> effective deadline resolves to Friday -> Friday morning checkDue
    //    atomically elevates decider's Part K attention to P0 ONCE (concurrent!)
    // -------------------------------------------------------------------------
    const wednesdayDeadline = "2026-03-18T17:00:00.000Z";
    const fridayQuoteClose = "2026-03-13T17:00:00.000Z";
    const thursdayMorning = "2026-03-12T09:00:00.000Z";
    const fridayMorning = "2026-03-13T09:00:00.000Z"; // 8h before Friday 17:00 (< default 12h)

    const quoteDecision = await okHttp<DecisionRecord>(
      "decisions.decision.create",
      {
        question: "Select cloud vendor quote before Q1 freeze?",
        ownerId: owner.id,
        deciderIds: [decider.id],
        consultedIds: [consulted.id],
        informedIds: [viewer.id],
        deadlineAt: wednesdayDeadline,
        options: [
          {
            title: "Vendor A quote",
            summary: "15% volume discount locked until Friday 17:00 UTC.",
            closesAt: fridayQuoteClose,
          },
          {
            title: "Vendor B standard",
            summary: "List price with no closing date.",
          },
        ],
      },
      owner.headers,
    );

    // Read resolved time over HTTP capability, REST endpoint, and MCP (zero model configured!).
    const timeView = await okHttp<DecisionTimeView>(
      "decisions.time.get",
      { decisionId: quoteDecision.id, asOf: fridayMorning },
      decider.headers,
    );
    assert.equal(timeView.deadlineAt, wednesdayDeadline);
    assert.equal(timeView.earliestOptionClosesAt, fridayQuoteClose);
    assert.equal(timeView.effectiveDeadlineAt, fridayQuoteClose);
    assert.equal(timeView.effectiveDeadlineSource, "option");
    assert.equal(timeView.earliestClosingOptionTitle, "Vendor A quote");
    assert.equal(timeView.elevateToP0Hours, 12);
    assert.equal(timeView.deadlineImminent, true);

    const restGet = await harness.call(
      "GET",
      `/workspace-api/decisions/${encodeURIComponent(quoteDecision.id)}/time?asOf=${encodeURIComponent(thursdayMorning)}`,
      undefined,
      owner.headers,
    );
    assert.equal(restGet.status, 200);
    assert.equal((restGet.body as DecisionTimeView).deadlineImminent, false);
    assert.equal((restGet.body as DecisionTimeView).effectiveDeadlineAt, fridayQuoteClose);

    const mcpGet = await callMcp("decisions.time.get", { decisionId: quoteDecision.id }, ownerMcp.headers);
    assert.equal(mcpGet.isError, false, mcpGet.text);
    assert.equal((mcpGet.body as DecisionTimeView).effectiveDeadlineSource, "option");

    // Thursday morning (> 12h before Friday close): checkDue does NOT elevate yet.
    const thursdayCheck = await okHttp<CheckDueResult>(
      "decisions.time.checkDue",
      { decisionId: quoteDecision.id, asOf: thursdayMorning },
      owner.headers,
    );
    assert.equal(thursdayCheck.deadlineElevated.length, 0);

    // Friday morning (8h before Friday close): concurrent checkDue calls MUST deduplicate atomically!
    const concurrentChecks = await Promise.all([
      okHttp<CheckDueResult>("decisions.time.checkDue", { decisionId: quoteDecision.id, asOf: fridayMorning }, owner.headers),
      okHttp<CheckDueResult>("decisions.time.checkDue", { decisionId: quoteDecision.id, asOf: fridayMorning }, decider.headers),
      okHttp<CheckDueResult>("decisions.time.checkDue", { decisionId: quoteDecision.id, asOf: fridayMorning }, owner.headers),
    ]);
    const totalElevated = concurrentChecks.flatMap((c) => c.deadlineElevated);
    assert.equal(totalElevated.length, 1, "concurrent checkDue must elevate exactly once");
    assert.equal(totalElevated[0]!.decisionId, quoteDecision.id);
    assert.equal(totalElevated[0]!.effectiveDeadlineAt, fridayQuoteClose);
    assert.equal(totalElevated[0]!.effectiveDeadlineSource, "option");
    assert.equal(totalElevated[0]!.earliestClosingOptionTitle, "Vendor A quote");
    assert.equal(totalElevated[0]!.attentionLevel, "P0");
    assert.deepEqual(totalElevated[0]!.recipientIds, [decider.id]);

    // Verify exactly ONE P0 Part K attention item delivered to decider!
    const deciderNotifs = await okHttp<{
      notifications: Array<{ id: string; kind?: string; level?: string; resource?: { type: string; id: string } }>;
    }>("notifications.notification.list", { limit: 50 }, decider.headers);
    const p0Items = deciderNotifs.notifications.filter(
      (n) => n.kind === "decisions.deadline.imminent" && n.resource?.id === quoteDecision.id,
    );
    assert.equal(p0Items.length, 1, "decider must receive exactly one P0 imminent-deadline attention item");
    assert.equal(p0Items[0]!.level, "P0");

    // Verify exactly ONE `decisions.deadline.elevated` event published.
    const elevatedEvents = observedEvents.filter(
      (e) => e.type === "decisions.deadline.elevated" && e.data.decisionId === quoteDecision.id,
    );
    assert.equal(elevatedEvents.length, 1);

    // Subsequent checkDue via REST stays idempotent.
    const restCheckAgain = await harness.call(
      "POST",
      "/workspace-api/decisions/time/check-due",
      { decisionId: quoteDecision.id, asOf: "2026-03-13T12:00:00.000Z" },
      owner.headers,
    );
    assert.equal(restCheckAgain.status, 200);
    assert.equal((restCheckAgain.body as CheckDueResult).deadlineElevated.length, 0);

    // -------------------------------------------------------------------------
    // 2. DEC-BP-AT-22: Validity Windows (`effectiveFrom`, `effectiveUntil`),
    //    P2 Advance Renewal Notice, Supersession Chain & Historical Precedents
    // -------------------------------------------------------------------------
    const q1 = await okHttp<DecisionRecord>(
      "decisions.decision.create",
      {
        question: "Q1 discount for reseller X",
        ownerId: owner.id,
        deciderIds: [decider.id],
        consultedIds: [consulted.id],
        informedIds: [viewer.id],
        scope: "until_date",
        options: [{ title: "12% Q1 reseller X tier", summary: "Applies Jan 1 through Mar 31." }],
      },
      owner.headers,
    );
    await okHttp(
      "decisions.decide",
      {
        decisionId: q1.id,
        optionId: q1.options[0]!.id,
        optionVersion: 1,
        rationale: "Approved 12% Q1 discount for reseller X through 31 March.",
        scope: "until_date",
      },
      decider.headers,
    );

    // Set Q1 validity window via REST `PUT /workspace-api/decisions/:id/time`.
    const q1TimeSet = await harness.call(
      "PUT",
      `/workspace-api/decisions/${encodeURIComponent(q1.id)}/time`,
      {
        effectiveFrom: "2026-01-01T00:00:00.000Z",
        effectiveUntil: "2026-03-31T23:59:59.000Z",
        renewalLeadDays: 14,
      },
      owner.headers,
    );
    assert.equal(q1TimeSet.status, 200, JSON.stringify(q1TimeSet.body));
    assert.equal((q1TimeSet.body as DecisionTimeView).effectiveFrom, "2026-01-01T00:00:00.000Z");
    assert.equal((q1TimeSet.body as DecisionTimeView).effectiveUntil, "2026-03-31T23:59:59.000Z");

    // 10 March (> 14 days before 31 March): no renewal notice yet.
    const mar10Check = await okHttp<CheckDueResult>(
      "decisions.time.checkDue",
      { decisionId: q1.id, asOf: "2026-03-10T09:00:00.000Z" },
      owner.headers,
    );
    assert.equal(mar10Check.validityLapsing.length, 0);

    // 20 March (11 days before 31 March, within 14-day lead): concurrent checkDue sends ONE P2 notice!
    const mar20Checks = await Promise.all([
      okHttp<CheckDueResult>("decisions.time.checkDue", { decisionId: q1.id, asOf: "2026-03-20T09:00:00.000Z" }, owner.headers),
      okHttp<CheckDueResult>("decisions.time.checkDue", { decisionId: q1.id, asOf: "2026-03-20T09:00:00.000Z" }, owner.headers),
    ]);
    const totalLapsing = mar20Checks.flatMap((c) => c.validityLapsing);
    assert.equal(totalLapsing.length, 1, "advance renewal notice must fire exactly once");
    assert.equal(totalLapsing[0]!.decisionId, q1.id);
    assert.equal(totalLapsing[0]!.ownerId, owner.id);
    assert.equal(totalLapsing[0]!.attentionLevel, "P2");

    const ownerNotifs = await okHttp<{
      notifications: Array<{ id: string; kind?: string; level?: string; resource?: { type: string; id: string } }>;
    }>("notifications.notification.list", { limit: 50 }, owner.headers);
    const lapsingNotifs = ownerNotifs.notifications.filter(
      (n) => n.kind === "decisions.validity.lapsing" && n.resource?.id === q1.id,
    );
    assert.equal(lapsingNotifs.length, 1);
    assert.equal(lapsingNotifs[0]!.level, "P2");

    const lapsingEvents = observedEvents.filter(
      (e) => e.type === "decisions.validity.lapsing" && e.data.decisionId === q1.id,
    );
    assert.equal(lapsingEvents.length, 1);

    // Create Q2 decision that supersedes Q1, starting 1 April.
    const q2 = await okHttp<DecisionRecord>(
      "decisions.decision.create",
      {
        question: "Q2 discount for reseller X",
        ownerId: owner.id,
        deciderIds: [decider.id],
        informedIds: [viewer.id],
        scope: "until_date",
        options: [{ title: "10% Q2 reseller X tier", summary: "Applies Apr 1 through Jun 30." }],
      },
      owner.headers,
    );
    await okHttp<DecisionTimeView>(
      "decisions.time.set",
      {
        decisionId: q2.id,
        effectiveFrom: "2026-04-01T00:00:00.000Z",
        effectiveUntil: "2026-06-30T23:59:59.000Z",
        supersedesDecisionId: q1.id,
      },
      owner.headers,
    );

    // Before Q2 is decided, Q1 is NOT marked superseded yet!
    const q1BeforeQ2Decided = await okHttp<DecisionTimeView>(
      "decisions.time.get",
      { decisionId: q1.id, asOf: "2026-03-22T09:00:00.000Z" },
      owner.headers,
    );
    assert.equal(q1BeforeQ2Decided.supersededByDecisionId, undefined);

    // Decide Q2 -> atomically records `superseded_by_decision_id = q2.id` on Q1!
    await okHttp(
      "decisions.decide",
      {
        decisionId: q2.id,
        optionId: q2.options[0]!.id,
        optionVersion: 1,
        rationale: "Approved 10% Q2 discount for reseller X starting 1 April.",
        scope: "until_date",
      },
      decider.headers,
    );

    const q1AfterQ2Decided = await okHttp<DecisionTimeView>(
      "decisions.time.get",
      { decisionId: q1.id, asOf: "2026-04-15T12:00:00.000Z" },
      viewer.headers,
    );
    assert.equal(q1AfterQ2Decided.supersededByDecisionId, q2.id);
    assert.equal(q1AfterQ2Decided.supersededByDecisionQuestion, "Q2 discount for reseller X");
    assert.equal(q1AfterQ2Decided.validityStatus, "superseded");
    assert.equal(q1AfterQ2Decided.inForce, false);

    // Historical precedent search for 15 March (HTTP + MCP + REST):
    // Q1 MUST have `inForceAtQueryTime: true`; Q2 MUST have `inForceAtQueryTime: false`!
    const mar15Precedents = await okHttp<{ precedents: DecisionPrecedentMatch[] }>(
      "decisions.precedent.search",
      { query: "discount reseller X", inForceAsOf: "2026-03-15T12:00:00.000Z" },
      viewer.headers,
    );
    const mar15Q1 = mar15Precedents.precedents.find((p) => p.decisionId === q1.id);
    const mar15Q2 = mar15Precedents.precedents.find((p) => p.decisionId === q2.id);
    assert.ok(mar15Q1, "Q1 must appear in 15 March precedent search");
    assert.ok(mar15Q2, "Q2 must appear in 15 March precedent search");
    assert.equal(mar15Q1.inForceAtQueryTime, true);
    assert.equal(mar15Q1.effectiveFrom, "2026-01-01T00:00:00.000Z");
    assert.equal(mar15Q1.effectiveUntil, "2026-03-31T23:59:59.000Z");
    assert.equal(mar15Q1.supersededByDecisionId, q2.id);
    assert.equal(mar15Q2.inForceAtQueryTime, false);
    assert.equal(mar15Q2.supersedesDecisionId, q1.id);

    // Verify over MCP for 15 April: Q1 is now `false`, Q2 is `true`!
    const apr15Mcp = await callMcp(
      "decisions.precedent.search",
      { query: "discount reseller X", inForceAsOf: "2026-04-15T12:00:00.000Z" },
      ownerMcp.headers,
    );
    assert.equal(apr15Mcp.isError, false, apr15Mcp.text);
    const apr15Body = apr15Mcp.body as { precedents: DecisionPrecedentMatch[] };
    const apr15Q1 = apr15Body.precedents.find((p) => p.decisionId === q1.id);
    const apr15Q2 = apr15Body.precedents.find((p) => p.decisionId === q2.id);
    assert.equal(apr15Q1?.inForceAtQueryTime, false);
    assert.equal(apr15Q2?.inForceAtQueryTime, true);

    // Verify REST GET /decisions/precedents?inForceAsOf=...
    const restPrecedents = await harness.call(
      "GET",
      `/workspace-api/decisions/precedents?query=${encodeURIComponent("discount reseller X")}&inForceAsOf=${encodeURIComponent("2026-03-15T12:00:00.000Z")}`,
      undefined,
      viewer.headers,
    );
    assert.equal(restPrecedents.status, 200);
    const restQ1 = (restPrecedents.body as { precedents: DecisionPrecedentMatch[] }).precedents.find(
      (p) => p.decisionId === q1.id,
    );
    assert.equal(restQ1?.inForceAtQueryTime, true);

    // -------------------------------------------------------------------------
    // 3. Linked `modules/todos` Task (`decisions.time.linkTask`) + Live ACLs
    // -------------------------------------------------------------------------
    const ownerTodo = await okHttp<{ id: string; version: number; title: string; state: string }>(
      "todos.item.create",
      {
        title: "Update reseller X discount tier in ERP",
        due: "2026-03-25",
      },
      owner.headers,
    );

    const linked = await okHttp<LinkTaskResult>(
      "decisions.time.linkTask",
      { decisionId: q2.id, taskId: ownerTodo.id },
      owner.headers,
    );
    assert.equal(linked.decisionId, q2.id);
    assert.equal(linked.alreadyLinked, false);
    assert.equal(linked.action.kind, "task");
    assert.equal(linked.action.resource?.type, "todos.todo");
    assert.equal(linked.action.resource?.id, ownerTodo.id);
    assert.equal(linked.task.title, "Update reseller X discount tier in ERP");
    assert.equal(linked.task.dueDate, "2026-03-25");
    assert.equal(linked.task.completed, false);
    assert.equal(linked.task.state, "open");

    // Re-linking same task via REST is idempotent (`alreadyLinked: true`).
    const restRelink = await harness.call(
      "POST",
      `/workspace-api/decisions/${encodeURIComponent(q2.id)}/time/tasks`,
      { taskId: ownerTodo.id },
      owner.headers,
    );
    assert.equal(restRelink.status, 200);
    assert.equal((restRelink.body as LinkTaskResult).alreadyLinked, true);

    // Completing the todo immediately reflects in `decisions.time.get`.
    await okHttp(
      "todos.item.complete",
      { item: ownerTodo.id },
      owner.headers,
    );
    const q2TimeAfterComplete = await okHttp<DecisionTimeView>(
      "decisions.time.get",
      { decisionId: q2.id },
      owner.headers,
    );
    const linkedSummary = q2TimeAfterComplete.linkedTasks.find((t) => t.taskId === ownerTodo.id);
    assert.ok(linkedSummary);
    assert.equal(linkedSummary.completed, true);
    assert.equal(linkedSummary.state, "done");
    assert.equal(linkedSummary.dueDate, "2026-03-25");

    // ACL check: owner CANNOT link outsider's private todo!
    const outsiderTodo = await okHttp<{ id: string }>(
      "todos.item.create",
      { title: "Outsider secret personal task" },
      outsider.headers,
    );
    const linkForbiddenTodo = await harness.capability(
      "decisions.time.linkTask",
      { decisionId: q2.id, taskId: outsiderTodo.id },
      owner.headers,
    );
    assert.ok(
      linkForbiddenTodo.status === 403 || linkForbiddenTodo.status === 404,
      `expected 403 or 404 for unreadable todo, got ${linkForbiddenTodo.status}`,
    );

    // ACL check: read-only viewer CANNOT link a task to a decision they only have read access to!
    const viewerTodo = await okHttp<{ id: string }>(
      "todos.item.create",
      { title: "Viewer own task" },
      viewer.headers,
    );
    const viewerLinkDenied = await harness.capability(
      "decisions.time.linkTask",
      { decisionId: q2.id, taskId: viewerTodo.id },
      viewer.headers,
    );
    assert.equal(viewerLinkDenied.status, 403);

    // -------------------------------------------------------------------------
    // 4. Security & Validation: Participant-Only Access, Cycles, Invalid Dates
    // -------------------------------------------------------------------------
    // Outsider cannot read time metadata or run checkDue against an unreadable decision.
    const outsiderGet = await harness.capability(
      "decisions.time.get",
      { decisionId: q1.id },
      outsider.headers,
    );
    assert.equal(outsiderGet.status, 404);

    const outsiderMcpGet = await callMcp("decisions.time.get", { decisionId: q1.id }, outsiderMcp.headers);
    assert.equal(outsiderMcpGet.isError, true);

    const outsiderCheck = await harness.capability(
      "decisions.time.checkDue",
      { decisionId: q1.id },
      outsider.headers,
    );
    assert.equal(outsiderCheck.status, 404);

    // Read-only viewer cannot edit time metadata.
    const viewerSet = await harness.capability(
      "decisions.time.set",
      { decisionId: q1.id, deadlineAt: "2026-04-01T00:00:00.000Z" },
      viewer.headers,
    );
    assert.equal(viewerSet.status, 403);

    // Invalid validity range (`effectiveUntil <= effectiveFrom`) rejected with 400.
    const badWindow = await harness.capability(
      "decisions.time.set",
      {
        decisionId: q2.id,
        effectiveFrom: "2026-06-30T00:00:00.000Z",
        effectiveUntil: "2026-04-01T00:00:00.000Z",
      },
      owner.headers,
    );
    assert.equal(badWindow.status, 400);

    // Self-supersession rejected with 400.
    const selfSupersede = await harness.capability(
      "decisions.time.set",
      { decisionId: q2.id, supersedesDecisionId: q2.id },
      owner.headers,
    );
    assert.equal(selfSupersede.status, 400);

    // Multi-hop cycle (`q1 supersedes q2` when `q2 supersedes q1`) rejected with 400!
    const cycleSupersede = await harness.capability(
      "decisions.time.set",
      { decisionId: q1.id, supersedesDecisionId: q2.id },
      owner.headers,
    );
    assert.equal(cycleSupersede.status, 400);

    // Unreadable private decision supersession is rejected (404).
    const outsiderPrivateDec = await okHttp<DecisionRecord>(
      "decisions.decision.create",
      { question: "Outsider confidential strategy", ownerId: outsider.id, deciderIds: [outsider.id] },
      outsider.headers,
    );
    const unreadableSupersede = await harness.capability(
      "decisions.time.set",
      { decisionId: q2.id, supersedesDecisionId: outsiderPrivateDec.id },
      owner.headers,
    );
    assert.equal(unreadableSupersede.status, 404);

    // -------------------------------------------------------------------------
    // 5. Adversarial Review Regression Suite (Fixes 1–6)
    // -------------------------------------------------------------------------

    // Fix 1: Private linked task title & status MUST be redacted in BOTH `decisions.time.get`
    // AND `decisions.decision.get` for another participant (`viewer`) who cannot read `owner`'s todo!
    const viewerTimeOnQ2 = await okHttp<DecisionTimeView>(
      "decisions.time.get",
      { decisionId: q2.id },
      viewer.headers,
    );
    const viewerLinkedTask = viewerTimeOnQ2.linkedTasks.find((t) => t.taskId === ownerTodo.id);
    assert.ok(viewerLinkedTask, "viewer should see redacted linked task entry");
    assert.equal(viewerLinkedTask.readable, false);
    assert.equal(viewerLinkedTask.title, "Restricted task");
    assert.equal(viewerLinkedTask.state, "unknown");
    assert.equal(viewerLinkedTask.completed, false);
    assert.equal(viewerLinkedTask.actionStatus, "unknown");
    assert.equal(viewerLinkedTask.dueDate, undefined);
    assert.equal(viewerLinkedTask.dueAt, undefined);
    assert.equal(viewerLinkedTask.title.includes("ERP"), false);

    const viewerDecisionQ2 = await okHttp<DecisionRecord>(
      "decisions.decision.get",
      { id: q2.id },
      viewer.headers,
    );
    const viewerTaskAction = viewerDecisionQ2.actions.find((a) => a.kind === "task");
    assert.ok(viewerTaskAction);
    assert.equal(viewerTaskAction.title, "Restricted task");
    assert.equal(viewerTaskAction.status, "unknown");
    assert.equal(viewerTaskAction.gradedOutcome, "unknown");
    assert.equal(viewerTaskAction.resource, undefined);

    // Fix 2: `decisions.time.checkDue` blocks read-only `viewer` (403) AND blocks future `asOf`
    // for non-owner/decider (`consulted` -> 403), and stores real server `now()` (not future `asOf`)!
    const viewerCheckDue = await harness.capability(
      "decisions.time.checkDue",
      { decisionId: quoteDecision.id },
      viewer.headers,
    );
    assert.equal(viewerCheckDue.status, 403, "read-only viewer must not execute checkDue");

    const futureIso = new Date(Date.now() + 365 * 86_400_000).toISOString();
    const consultedFutureCheck = await harness.capability(
      "decisions.time.checkDue",
      { decisionId: quoteDecision.id, asOf: futureIso },
      consulted.headers,
    );
    assert.equal(consultedFutureCheck.status, 403, "consulted participant must not spoof future asOf");

    // Workspace-wide checkDue by viewer/consulted with future asOf must not elevate any decision!
    const viewerScan = await okHttp<CheckDueResult>(
      "decisions.time.checkDue",
      { asOf: futureIso },
      viewer.headers,
    );
    assert.equal(viewerScan.evaluatedCount, 0);
    assert.equal(viewerScan.deadlineElevated.length, 0);
    assert.equal(viewerScan.validityLapsing.length, 0);

    // Real server clock was recorded for `deadlineAlertSentAt` (not caller's historical/future `asOf`).
    const quoteTimeAfterAlert = await okHttp<DecisionTimeView>(
      "decisions.time.get",
      { decisionId: quoteDecision.id },
      owner.headers,
    );
    assert.ok(quoteTimeAfterAlert.deadlineAlertSentAt);
    assert.notEqual(quoteTimeAfterAlert.deadlineAlertSentAt, fridayMorning);

    // Fix 3: Cross-user supersession ACL bypasses blocked on `time.set`, `decision.create`, `decision.update`!
    // `consulted` can read Q1 (is in consultedIds) and owns their own draft, but is NOT owner/decider on Q1 -> 403!
    const consultedCreateBypass = await harness.capability(
      "decisions.decision.create",
      {
        question: "Consulted tries to hijack Q1 supersession on create",
        ownerId: consulted.id,
        deciderIds: [consulted.id],
        time: { supersedesDecisionId: q1.id },
      },
      consulted.headers,
    );
    assert.equal(consultedCreateBypass.status, 403);

    const consultedDraft = await okHttp<DecisionRecord>(
      "decisions.decision.create",
      {
        question: "Consulted own draft decision",
        ownerId: consulted.id,
        deciderIds: [consulted.id],
        options: [{ title: "Draft opt", summary: "Summary" }],
      },
      consulted.headers,
    );
    const consultedSetBypass = await harness.capability(
      "decisions.time.set",
      { decisionId: consultedDraft.id, supersedesDecisionId: q1.id },
      consulted.headers,
    );
    assert.equal(consultedSetBypass.status, 403);

    const consultedUpdateBypass = await harness.capability(
      "decisions.decision.update",
      { id: consultedDraft.id, time: { supersedesDecisionId: q1.id } },
      consulted.headers,
    );
    assert.equal(consultedUpdateBypass.status, 403);

    // Nonexistent supersedesDecisionId on create returns 404 (never 500 FK crash on decide!).
    const nonexistentSupersede = await harness.capability(
      "decisions.decision.create",
      {
        question: "Nonexistent supersession target",
        ownerId: owner.id,
        deciderIds: [owner.id],
        time: { supersedesDecisionId: "nonexistent-dec-id" },
      },
      owner.headers,
    );
    assert.equal(nonexistentSupersede.status, 404);

    // Fix 4: Deleting the earlier-closing option immediately clears `earliestOptionClosesAt`
    // and resets `deadlineAlertSentAt` so Wednesday deadline resolves cleanly and can alert again!
    const fridayOptId = quoteDecision.options[0]!.id;
    await okHttp(
      "decisions.option.remove",
      { decisionId: quoteDecision.id, optionId: fridayOptId },
      owner.headers,
    );
    const quoteAfterOptRemove = await okHttp<DecisionTimeView>(
      "decisions.time.get",
      { decisionId: quoteDecision.id, asOf: fridayMorning },
      owner.headers,
    );
    assert.equal(quoteAfterOptRemove.earliestOptionClosesAt, undefined);
    assert.equal(quoteAfterOptRemove.effectiveDeadlineAt, wednesdayDeadline);
    assert.equal(quoteAfterOptRemove.effectiveDeadlineSource, "decision");
    assert.equal(quoteAfterOptRemove.deadlineAlertSentAt, undefined, "removing closing option must reset deadlineAlertSentAt");

    // Re-running checkDue on Wednesday morning (within 12h of Wednesday 17:00) elevates again!
    const wednesdayCheck = await okHttp<CheckDueResult>(
      "decisions.time.checkDue",
      { decisionId: quoteDecision.id, asOf: "2026-03-18T09:00:00.000Z" },
      owner.headers,
    );
    assert.equal(wednesdayCheck.deadlineElevated.length, 1);
    assert.equal(wednesdayCheck.deadlineElevated[0]!.effectiveDeadlineSource, "decision");

    // Fix 5: Post-decision consulted restriction (403), competing supersession (409),
    // withdrawn decision rejection (409), legal hold rejection, and reopen/withdraw clearing `supersededByDecisionId`!
    const consultedPostDecisionSet = await harness.capability(
      "decisions.time.set",
      { decisionId: q1.id, effectiveUntil: "2026-05-01T00:00:00.000Z" },
      consulted.headers,
    );
    assert.equal(consultedPostDecisionSet.status, 403, "consulted must not edit post-decision validity/supersession");

    // Competing supersession: Q3 trying to supersede Q1 while Q2 is already decided superseder -> 409!
    const q3 = await okHttp<DecisionRecord>(
      "decisions.decision.create",
      {
        question: "Q3 competing reseller X discount",
        ownerId: owner.id,
        deciderIds: [decider.id],
        options: [{ title: "9% Q3 tier", summary: "Competing tier" }],
      },
      owner.headers,
    );
    const competingRes = await harness.capability(
      "decisions.time.set",
      { decisionId: q3.id, supersedesDecisionId: q1.id },
      owner.headers,
    );
    assert.equal(competingRes.status, 409, "competing supersession must return 409 conflict");

    // Withdrawing Q3 blocks `decisions.time.set` with 409 conflict.
    await okHttp("decisions.decision.withdraw", { id: q3.id, reason: "Not needed" }, decider.headers);
    const withdrawnSet = await harness.capability(
      "decisions.time.set",
      { decisionId: q3.id, deadlineAt: "2026-06-01T00:00:00.000Z" },
      owner.headers,
    );
    assert.equal(withdrawnSet.status, 409, "withdrawn decision must reject decisions.time.set");

    // Legal hold blocks `decisions.time.set`! (BP93: enable `decisions.governance` for legal-hold check.)
    await okHttp("admin.featureSuites.set", { suiteId: "decisions.governance", enabled: true }, owner.headers);
    const heldDec = await okHttp<DecisionRecord>(
      "decisions.decision.create",
      {
        question: "Decision placed under legal hold",
        ownerId: owner.id,
        deciderIds: [owner.id],
      },
      owner.headers,
    );
    const placedHold = await okHttp<{ id: string }>(
      "decisions.governance.hold.place",
      { decisionId: heldDec.id, reason: "Litigation preservation" },
      owner.headers,
    );
    const heldTimeEdit = await harness.capability(
      "decisions.time.set",
      { decisionId: heldDec.id, deadlineAt: "2026-07-01T00:00:00.000Z" },
      owner.headers,
    );
    assert.ok(
      heldTimeEdit.status === 403 || heldTimeEdit.status === 409 || heldTimeEdit.status === 412,
      `expected legal hold refusal on decisions.time.set, got ${heldTimeEdit.status}`,
    );
    await okHttp(
      "decisions.governance.hold.release",
      { holdRecordId: placedHold.id, releaseReason: "Test cleanup" },
      owner.headers,
    );

    // Fix 6: Half-open boundary (`atMs >= effectiveUntilMs`), filtered-out superseder lookup,
    // and bitemporal `knownAt` non-leakage of post-knownAt supersession!
    const exactExpiryPrecedents = await okHttp<{ precedents: DecisionPrecedentMatch[] }>(
      "decisions.precedent.search",
      { query: "discount reseller X", inForceAsOf: "2026-03-31T23:59:59.000Z", excludeDecisionId: q2.id },
      viewer.headers,
    );
    const q1AtExactExpiry = exactExpiryPrecedents.precedents.find((p) => p.decisionId === q1.id);
    assert.ok(q1AtExactExpiry);
    assert.equal(q1AtExactExpiry.inForceAtQueryTime, false, "half-open [effectiveFrom, effectiveUntil) expires at exact effectiveUntil");

    // Filtered-out superseder (`excludeDecisionId: q2.id`): Q1 still resolves Q2's Apr 1 effectiveFrom!
    const mar15ExcludedQ2 = await okHttp<{ precedents: DecisionPrecedentMatch[] }>(
      "decisions.precedent.search",
      { query: "discount reseller X", inForceAsOf: "2026-03-15T12:00:00.000Z", excludeDecisionId: q2.id },
      viewer.headers,
    );
    assert.equal(
      mar15ExcludedQ2.precedents.find((p) => p.decisionId === q1.id)?.inForceAtQueryTime,
      true,
    );

    // Bitemporal `knownAt`: set `knownAt` strictly between Q1 decided and Q2 created (use Q1's decidedAt!).
    const q1Rec = await okHttp<DecisionRecord>("decisions.decision.get", { id: q1.id }, owner.headers);
    const q2Rec = await okHttp<DecisionRecord>("decisions.decision.get", { id: q2.id }, owner.headers);
    const q1DecidedMs = Date.parse(q1Rec.choice!.decidedAt);
    const q2CreatedMs = Date.parse(q2Rec.createdAt);
    assert.ok(q2CreatedMs > q1DecidedMs, "Q2 must be created after Q1 was decided");
    const beforeQ2Iso = new Date(q1DecidedMs).toISOString();
    const bitemporalSearch = await okHttp<{ precedents: DecisionPrecedentMatch[] }>(
      "decisions.precedent.search",
      { query: "discount reseller X", knownAt: beforeQ2Iso },
      viewer.headers,
    );
    const q1AtKnown = bitemporalSearch.precedents.find((p) => p.decisionId === q1.id);
    assert.ok(q1AtKnown);
    assert.equal(
      q1AtKnown.supersededByDecisionId,
      undefined,
      "knownAt before Q2 creation must NEVER leak post-knownAt supersededByDecisionId",
    );

    // Reopening Q2 clears `supersededByDecisionId` on Q1 in BOTH `decisions.time.get` and `decisions.decision.get`!
    await okHttp("decisions.decision.reopen", { id: q2.id, reason: "Re-evaluating Q2" }, decider.headers);
    const q1TimeAfterQ2Reopen = await okHttp<DecisionTimeView>(
      "decisions.time.get",
      { decisionId: q1.id },
      owner.headers,
    );
    assert.equal(q1TimeAfterQ2Reopen.supersededByDecisionId, undefined);
    const q1RecAfterQ2Reopen = await okHttp<DecisionRecord>(
      "decisions.decision.get",
      { id: q1.id },
      owner.headers,
    );
    assert.equal(q1RecAfterQ2Reopen.time.supersededByDecisionId, undefined);
  });
}
