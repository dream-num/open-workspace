import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { attentionEvents, type AttentionKindDeclaration } from "@open-workspace/core/attention";
import type { ExecutionContext } from "@open-workspace/core/context";
import { notificationEvents } from "@open-workspace/core/notification";
import { deriveContext } from "@open-workspace/intl/context";
import type { AwayDelegatePort, CalendarAvailabilitySnapshot, CalendarOooPort } from "@open-workspace/server-core/approvals";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { MinimumGroupSizeService } from "@open-workspace/server-core/privacy";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { createAttentionEngine } from "./attention.ts";
import { memoryNotifications } from "./memory.ts";
import english from "./messages.ts";
import chinese from "./messages.zh-CN.ts";
import { createRenderer, loadRenderer } from "./render.ts";
import { createNotifications } from "./service.ts";
import { notificationSettings } from "./settings.ts";

/*
 * Part K (K.1–K.9) Attention Engine deterministic tests:
 * - Meeting/focus/quiet hours pacing & strictly one card at a time
 * - 30-min P0 phone re-push escalation -> 2nd 30-min period escalation to Calendar OOO / away delegate ("on behalf of")
 * - P0 daily cap (5) -> 6th P0 stays in Bell, popupSuppressed, raises admin tuning alert
 * - Reaction-based priority lowering (3 ignores/snoozes or "Stop suggesting this kind")
 * - Outside-org provenance cap (never P0) and mandatory detail-review gate
 * - Digest assembly for P3 and collapsed-unseen items
 * - K.9 aggregate-only metrics enforcing S.1 MINIMUM_GROUP_SIZE and complementary suppression
 */

const as = (id: string, role: "owner" | "admin" | "member" = "member"): ExecutionContext => ({
  workspace: "default",
  role,
  actor: { id, name: id[0].toUpperCase() + id.slice(1), kind: "person" },
  scopes: role !== "member" ? ["read", "write", "admin"] : ["read", "write"],
  channel: "http",
  requestId: randomUUID(),
});

const KINDS: AttentionKindDeclaration[] = [
  { id: "approvals.request.pending", defaultLevel: "P1", decision: true, defaultActions: ["approvals.request.decide"], p0Criteria: "Urgent deadline", description: "Approval waiting" },
  { id: "copilot.pending_change", defaultLevel: "P1", decision: true, defaultActions: ["copilot.pendingchange.confirm"], p0Criteria: "Never from outside content", description: "Pending change" },
  { id: "todos.task.due", defaultLevel: "P1", decision: true, defaultActions: ["todos.item.complete"], p0Criteria: "Process deadline", description: "Task due" },
  { id: "admin.incident.open", defaultLevel: "P0", decision: true, defaultActions: ["notifications.attention.act"], p0Criteria: "Service outage", description: "Incident" },
  { id: "notifications.notice", defaultLevel: "P2", decision: false, p0Criteria: "Emergency only", description: "Notice" },
  { id: "notifications.digest", defaultLevel: "P3", decision: false, p0Criteria: "Never", description: "Digest" },
];

async function setup() {
  await loadRenderer();
  // Tuesday 10:00 UTC (within default Mon–Fri 09:00–17:00 working hours).
  const clock = { now: Date.UTC(2026, 10, 24, 10, 0, 0) };
  const now = () => clock.now;
  const repository = memoryNotifications();
  const taskRepo = memoryTasks();
  const tasks = createTasks({ repository: taskRepo, now });
  const outbox = memoryOutbox();
  const events = createEvents({ outbox, tasks, now });
  events.declare("notifications", [...notificationEvents, ...attentionEvents]);
  const configuration = await memoryConfiguration(notificationSettings);
  const renderer = createRenderer();

  const availabilityByUser = new Map<string, CalendarAvailabilitySnapshot>();
  const delegateByUser = new Map<string, string>();
  const deptByUser = new Map<string, string>();
  let minGroupSize = 10;

  const calendarOoo: CalendarOooPort = {
    async isOutOfOffice(_w, userId) {
      const snap = availabilityByUser.get(userId);
      return { outOfOffice: Boolean(snap?.outOfOffice) };
    },
    async availability(_w, userId) {
      return availabilityByUser.get(userId) ?? {
        free: true, inMeeting: false, inFocusTime: false, outOfOffice: false, withinWorkingHours: true, timeZone: "UTC",
      };
    },
  };

  const awayDelegate: AwayDelegatePort = {
    async getActiveDelegate(_w, userId) {
      const delegateUserId = delegateByUser.get(userId);
      return delegateUserId ? { delegateUserId, source: "approvals_rule" } : undefined;
    },
  };

  const memberships = {
    people: async (_w: string, ids: string[]) => ids.map((id) => ({ id, name: id.toUpperCase() })),
    roles: async (_w: string, ids: string[]) => new Map(ids.map((id) => [id, "member" as const])),
    administrators: async () => ["admin"],
    memberProfiles: async (_w: string, ids?: string[]) => new Map((ids ?? []).map((id) => [id, { userId: id, name: id.toUpperCase(), primaryDepartmentId: deptByUser.get(id) ?? null }])),
    listDepartments: async () => [
      { id: "dept-small", parentId: null, name: "Small Team", displayPath: "Small Team" },
      { id: "dept-large", parentId: null, name: "Large Org", displayPath: "Large Org" },
    ],
  } as unknown as Memberships;

  const minimumGroupSize: MinimumGroupSizeService = {
    async getMinimumGroupSize() { return minGroupSize; },
  };

  const service = createNotifications({
    repository,
    tasks,
    renderer,
    configuration,
    providers: [],
    events,
    memberships,
    localization: {
      resolve: async () => deriveContext({ uiLocale: "en-US", formatLocale: "en-US", timeZone: "UTC" }).context,
      defaultLanguage: async () => ({ key: "localization.uiLocale", source: "default" }),
    },
    now,
  });
  service.catalog("notifications", { "en-US": english, "zh-CN": chinese });

  const engine = createAttentionEngine({
    repository,
    configuration,
    tasks,
    events,
    memberships,
    minimumGroupSize: () => minimumGroupSize,
    calendarOoo: () => calendarOoo,
    awayDelegate: () => awayDelegate,
    renderNotifications: (w, stored, user) => service.renderNotifications!(w, stored, user),
    notifySystem: async (ctx, req, opts) => {
      const ids: string[] = [];
      const res = await service.notify(ctx, req, { stored: (id) => ids.push(id), ...(opts?.push === false ? { push: false } : {}) });
      return { told: res.told, ids };
    },
    now,
  });
  engine.registerKinds(KINDS);
  service.attachAttention!(engine);

  return { clock, engine, service, repository, taskRepo, tasks, configuration, availabilityByUser, delegateByUser, deptByUser, setMinGroupSize: (n: number) => { minGroupSize = n; } };
}

test("Scenario 1 & 2: P0 shows immediately in a meeting, P1s wait and appear one at a time, detail review gate & outside-org cap hold", async () => {
  const { engine, availabilityByUser } = await setup();
  const ada = as("ada");

  // Ada is in a meeting right now.
  availabilityByUser.set("ada", {
    free: false, busyReason: "meeting", inMeeting: true, inFocusTime: false, outOfOffice: false, withinWorkingHours: true, timeZone: "UTC",
  });

  // 3 P1s and 1 P0 arrive during the meeting.
  const p1a = (await engine.createItem(ada, { kind: "approvals.request.pending", title: "Approve vendor invoice A", level: "P1", decision: true, actions: [{ id: "approve", label: "Approve", capability: "approvals.request.decide", fingerprint: "fp-a", primary: true }], deadlineAt: Date.UTC(2026, 10, 24, 15, 0) })).items[0];
  const p1b = (await engine.createItem(ada, { kind: "todos.task.due", title: "Submit quarterly numbers", level: "P1", decision: true, actions: [{ id: "complete", label: "Complete", capability: "todos.item.complete", fingerprint: "fp-b", primary: true }], deadlineAt: Date.UTC(2026, 10, 24, 12, 0) })).items[0];
  const p1c = (await engine.createItem(ada, { kind: "copilot.pending_change", title: "Review deck edits", level: "P1", decision: true, requiresDetailReview: true, actions: [{ id: "confirm", label: "Confirm", capability: "copilot.pendingchange.confirm", fingerprint: "fp-c", primary: true }] })).items[0];
  const p0 = (await engine.createItem(ada, { kind: "admin.incident.open", title: "Production mail relay down", level: "P0", decision: true, actions: [{ id: "ack", label: "Acknowledge", capability: "notifications.attention.act", fingerprint: "fp-p0", primary: true }] })).items[0];

  // Outside-org content requesting P0 MUST be capped at P2 (never P0) and require detail review.
  const external = (await engine.createItem(ada, {
    kind: "copilot.pending_change", title: "External email proposal", level: "P0", decision: true,
    provenance: { triggerKind: "content", outsideOrg: true, suggestedByContent: true },
    actions: [{ id: "confirm", label: "Confirm", capability: "copilot.pendingchange.confirm", fingerprint: "fp-ext", primary: true }],
  })).items[0];
  assert.equal(external.level, "P2");
  assert.equal(external.requiresDetailReview, true);

  // During meeting: P0 surfaces immediately!
  const card1 = await engine.nextCard(ada);
  assert.equal(card1.item?.id, p0.id);
  assert.equal(card1.busy, true);
  assert.equal(card1.busyReason, "meeting");

  // Confirming P0 via Detail Panel removes it from Card & Bell to-do!
  await engine.open(ada, p0.id);
  await engine.act(ada, { id: p0.id, actionId: "ack", via: "panel" });

  // Still in meeting: P1s MUST wait!
  const cardWhileBusy = await engine.nextCard(ada);
  assert.equal(cardWhileBusy.item, undefined);
  assert.equal(cardWhileBusy.busy, true);
  assert.ok(cardWhileBusy.waitingCount >= 3);

  // Meeting ends: P1s surface strictly ONE at a time (earliest deadline first: p1b before p1a).
  availabilityByUser.set("ada", {
    free: true, inMeeting: false, inFocusTime: false, outOfOffice: false, withinWorkingHours: true, timeZone: "UTC",
  });
  const free1 = await engine.nextCard(ada);
  assert.equal(free1.item?.id, p1b.id);
  await engine.present(ada, p1b.id);
  // While p1b is presented, nextCard keeps returning ONLY p1b (never stacks another!).
  assert.equal((await engine.nextCard(ada)).item?.id, p1b.id);
  await engine.act(ada, { id: p1b.id, actionId: "complete", via: "card" });

  const free2 = await engine.nextCard(ada);
  assert.equal(free2.item?.id, p1a.id);
  await engine.dismiss(ada, { id: p1a.id });

  const free3 = await engine.nextCard(ada);
  assert.equal(free3.item?.id, p1c.id);
  // Mandatory detail review refuses card confirm before opening!
  await assert.rejects(engine.act(ada, { id: p1c.id, actionId: "confirm", via: "card" }), /Open the details panel/);
  await engine.open(ada, p1c.id);
  await engine.act(ada, { id: p1c.id, actionId: "confirm", via: "panel" });
  assert.notEqual((await engine.nextCard(ada)).item?.id, p1c.id);
});

test("Scenario 3: unhandled P0 escalates to phone re-push at 30 min, then to away delegate marked on behalf of at 60 min", async () => {
  const { clock, engine, taskRepo, tasks, delegateByUser } = await setup();
  const ada = as("ada");
  const bob = as("bob");
  delegateByUser.set("ada", "bob");

  const p0 = (await engine.createItem(ada, {
    kind: "admin.incident.open", title: "Critical SSL cert expiring", level: "P0", decision: true,
    actions: [{ id: "ack", label: "Acknowledge", capability: "notifications.attention.act", fingerprint: "fp-ssl", primary: true }],
  })).items[0];

  // Before 30 min: nothing escalates.
  clock.now += 20 * 60_000;
  assert.deepEqual(await engine.sweepEscalations("default"), { repushed: 0, escalatedToDelegate: 0, wokenFromSnooze: 0, expired: 0 });

  // At 30 min: phone re-push queued (`escalatedCount === 1`).
  clock.now += 15 * 60_000; // total 35 min
  const firstSweep = await engine.sweepEscalations("default");
  assert.equal(firstSweep.repushed, 1);
  assert.equal(firstSweep.escalatedToDelegate, 0);
  const afterFirst = await engine.get(ada, p0.id);
  assert.equal(afterFirst.item.escalatedCount, 1);
  const pushTasks = await tasks.list({ workspace: "default", queue: "notifications.push", limit: 20 });
  const pushRecords = await Promise.all(pushTasks.map((t) => taskRepo.get(t.id)));
  assert.ok(pushRecords.some((t) => (t?.input as { notification?: string; escalation?: number } | undefined)?.notification === p0.id && (t?.input as { escalation?: number } | undefined)?.escalation === 1));

  // After second 30-min period: escalates to delegate Bob marked `onBehalfOfUserId: "ada"`!
  clock.now += 31 * 60_000;
  const secondSweep = await engine.sweepEscalations("default");
  assert.equal(secondSweep.escalatedToDelegate, 1);
  const bobsItems = await engine.list(bob, { status: "todo" });
  const delegated = bobsItems.items.find((item) => item.onBehalfOfUserId === "ada");
  assert.ok(delegated, "Delegate Bob must receive an escalated P0 marked on behalf of Ada");
  assert.equal(delegated!.level, "P0");
});

test("Scenario 5: P0 daily cap suppresses popups after 5 & alerts admin; K.9 metrics strictly enforce S.1 minimum group size", async () => {
  const { engine, deptByUser, setMinGroupSize } = await setup();
  const admin = as("admin", "admin");
  const ada = as("ada");

  // Send 6 P0s in one day (cap = 5).
  for (let i = 1; i <= 5; i++) {
    const created = (await engine.createItem(ada, { kind: "admin.incident.open", title: `P0 alert #${i}`, level: "P0" })).items[0];
    assert.equal(created.popupSuppressed, undefined);
  }
  const sixth = (await engine.createItem(ada, { kind: "admin.incident.open", title: "P0 alert #6", level: "P0" })).items[0];
  assert.equal(sixth.level, "P0");
  assert.equal(sixth.popupSuppressed, true);

  // Admin sees the P0 cap tuning alert and can acknowledge it.
  const alerts = await engine.capAlerts(admin, { unacknowledgedOnly: true });
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].p0Count, 6);
  assert.equal(alerts[0].cap, 5);
  assert.ok(alerts[0].topKinds.includes("admin.incident.open"));
  const acked = await engine.acknowledgeCapAlert(admin, alerts[0].id);
  assert.ok(acked.acknowledgedAt);

  // K.9 aggregate-only metrics with S.1 MINIMUM_GROUP_SIZE = 10:
  // Seed 4 distinct users in dept-small (< 10 -> suppressed) and 10 distinct users in dept-large (>= 10 -> visible).
  setMinGroupSize(10);
  for (let i = 0; i < 4; i++) {
    const uid = `small-${i}`;
    deptByUser.set(uid, "dept-small");
    const item = (await engine.createItem(as(uid), { kind: "todos.task.due", title: `Small task ${i}`, level: "P1", decision: true })).items[0];
    await engine.act(as(uid), { id: item.id, actionId: "complete", via: "card" });
  }
  for (let i = 0; i < 10; i++) {
    const uid = `large-${i}`;
    deptByUser.set(uid, "dept-large");
    const item = (await engine.createItem(as(uid), { kind: "todos.task.due", title: `Large task ${i}`, level: "P1", decision: true })).items[0];
    await engine.act(as(uid), { id: item.id, actionId: "complete", via: "card" });
  }

  // Non-admin refused.
  await assert.rejects(engine.metrics(ada, {}), /Only organization administrators/);

  const reportSmall = await engine.metrics(admin, { departmentId: "dept-small", kind: "todos.task.due" });
  assert.equal(reportSmall.groups.length, 1);
  assert.equal(reportSmall.groups[0].suppressed, true);
  assert.equal(reportSmall.groups[0].metrics, undefined);
  assert.match(reportSmall.groups[0].suppressedReason ?? "", /Fewer than 10/);

  const reportLarge = await engine.metrics(admin, { departmentId: "dept-large", kind: "todos.task.due" });
  assert.equal(reportLarge.groups.length, 1);
  assert.equal(reportLarge.groups[0].suppressed, false);
  assert.ok(reportLarge.groups[0].metrics);
  assert.equal(reportLarge.groups[0].metrics!.decidedFromCardShare, 1);
});

test("Reaction tuning (Stop suggesting this kind) lowers priority and Digest collects P3 and collapsed-unseen items", async () => {
  const { engine } = await setup();
  const ada = as("ada");

  // Collapse a P2 item back into Bell (remains state "new" with collapsedAt set, not marked seen).
  const collapsed = (await engine.createItem(ada, { kind: "notifications.notice", title: "Weekly newsletter", level: "P2" })).items[0];
  await engine.present(ada, collapsed.id);
  const afterCollapse = await engine.collapse(ada, collapsed.id);
  assert.equal(afterCollapse.state, "new");
  assert.ok(afterCollapse.collapsedAt);

  // Mute a kind ("Stop suggesting this kind"): next item of that kind drops to P3!
  const prefs = await engine.muteKind(ada, { kind: "notifications.notice" });
  assert.ok(prefs.mutedKinds.includes("notifications.notice"));
  const lowered = (await engine.createItem(ada, { kind: "notifications.notice", title: "Another notice", level: "P2" })).items[0];
  assert.equal(lowered.level, "P3");

  // Build digest collects both the collapsed-unseen item and the P3 item.
  const digest = await engine.buildDigest(ada);
  assert.ok(digest.digestId);
  assert.equal(digest.itemCount, 2);
});
