import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { attentionEvents, type AttentionKindDeclaration } from "@open-workspace/core/attention";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { notificationEvents } from "@open-workspace/core/notification";
import { deriveContext } from "@open-workspace/intl/context";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { EmergencyStopPort } from "@open-workspace/server-core/aiops";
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

async function setup(authorization?: Authorization) {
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
  const delegatedAttentionAdmins = new Set<string>();
  const whoCanByPrivilege = new Map<string, string[]>();
  let emergencyStopped = false;
  let minGroupSize = 10;

  const emergencyStop: EmergencyStopPort = {
    async isActive() { return emergencyStopped; },
    async get(workspaceId: string) { return { workspaceId, active: emergencyStopped, updatedAt: clock.now }; },
  };
  const adminPrivileges = {
    async scopeForPrivileges(ctx: ExecutionContext, privs: readonly string[]) {
      if (privs.includes("notifications.attention.admin") && delegatedAttentionAdmins.has(ctx.actor.id)) {
        return { mode: "organization" as const };
      }
      return undefined;
    },
    async whoCan(workspace: string, privilege: string) {
      const ids = whoCanByPrivilege.get(privilege) ?? [];
      return {
        workspace,
        privilege,
        holders: ids.map((userId) => ({ userId, name: userId.toUpperCase(), via: "direct" as const, roleId: "custom", roleName: "Ops", scopeKind: "organization" as const })),
      };
    },
  } as unknown as AdminPrivilegeService;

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
    authorization: () => authorization,
    requiresRead: (app, type) => app === "todos" && type === "todos.item",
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
    emergencyStop: () => emergencyStop,
    adminPrivileges: () => adminPrivileges,
    assertCanHandOver: service.assertCanHandOver,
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

  return {
    clock, engine, service, repository, taskRepo, tasks, configuration,
    availabilityByUser, delegateByUser, deptByUser, delegatedAttentionAdmins, whoCanByPrivilege,
    setEmergencyStop: (v: boolean) => { emergencyStopped = v; },
    setMinGroupSize: (n: number) => { minGroupSize = n; },
  };
}

test("Revoking a task hides its decision data on every attention surface and prevents action by id", async () => {
  const readers = new Set(["ada"]);
  const { service, engine } = await setup({
    async check(context: ExecutionContext) {
      if (!readers.has(context.actor.id)) throw new WorkspaceError("not_found", "No such task.");
    },
  } as unknown as Authorization);
  const ada = as("ada");
  await service.notify(as("bob"), {
    app: "todos", category: "reminder", recipients: ["ada"], key: "due",
    resource: { type: "todos.item", id: "private-task" }, link: "/#/calendar/tasks/item/private-task",
    title: { id: "notifications.attention.custom", params: { text: "Private title" } },
    attention: {
      kind: "todos.task.due", decision: true, account: "Private notes",
      actions: [{ id: "complete", label: "Complete", capability: "todos.item.complete", input: { item: "private-task" }, fingerprint: "private" }],
      secondLevelLinks: [{ kind: "task", label: "Open", href: "/#/calendar/tasks/item/private-task" }],
      evidence: [{ label: "Private details", status: "ok" }],
    },
  });
  const [visible] = (await engine.list(ada, { status: "all" })).items;
  assert.equal(visible.account, "Private notes");
  const id = visible.id;
  assert.equal((await engine.get(ada, id)).item.actions.length, 1);
  readers.delete("ada");
  const [hidden] = (await engine.list(ada, { status: "all" })).items;
  assert.equal(hidden.title, "Notification details are unavailable.");
  assert.doesNotMatch(JSON.stringify(hidden), /private/i);
  assert.equal(hidden.decision, false);
  assert.deepEqual(hidden.actions, []);
  assert.deepEqual((await engine.list(ada, { status: "todo" })).items, []);
  assert.equal((await engine.nextCard(ada)).item, undefined);
  await assert.rejects(engine.get(ada, id), { code: "not_found" });
  await assert.rejects(engine.act(ada, { id, actionId: "hand_over", via: "panel" }), { code: "not_found" });
  readers.add("ada");
  assert.equal((await engine.get(ada, id)).item.account, "Private notes");
  const handover = { id, actionId: "hand_over", delegateUserId: "grace", via: "panel" } as const;
  await assert.rejects(engine.act(ada, handover), { code: "forbidden", message: /has permission to handle/ });
  const localization = deriveContext({ uiLocale: "zh-CN", formatLocale: "zh-CN", timeZone: "Asia/Shanghai" }).context;
  await assert.rejects(engine.act({ ...ada, localization }, handover), { code: "forbidden", message: "无法转交。请选择有权处理此事项的同事。" });
  assert.equal((await engine.list(ada, { status: "todo" })).items[0].id, id);
  readers.add("grace");
  await engine.act(ada, handover);
  readers.delete("grace");
  const [delegated] = (await engine.list(as("grace"), { status: "all" })).items;
  assert.equal(delegated.title, hidden.title);
  assert.doesNotMatch(JSON.stringify(delegated), /private/i);
  await assert.rejects(engine.get(as("grace"), delegated.id), { code: "not_found" });
});

test("All and Done page by notification time while To do keeps priority within a kind", async () => {
  const { engine, clock } = await setup();
  const ada = as("ada");
  const kind = "todos.task.due";
  const [older] = (await engine.createItem(ada, { kind, title: "Older", level: "P1" })).items;
  clock.now += 1000;
  const [latest] = (await engine.createItem(ada, { kind, title: "Latest", level: "P2" })).items;
  const first = await engine.list(ada, { status: "all", limit: 1 });
  assert.deepEqual(first.items.map(item => item.id), [latest.id]);
  assert.equal(first.next, latest.id);
  const second = await engine.list(ada, { status: "all", limit: 1, before: first.next });
  assert.deepEqual(second.items.map(item => item.id), [older.id]);
  assert.equal(second.next, undefined);
  assert.deepEqual((await engine.list(ada, { kind, status: "todo" })).items.map(item => item.id), [older.id, latest.id]);
  await engine.act(ada, { id: latest.id, actionId: "ack", via: "bell" });
  await engine.act(ada, { id: older.id, actionId: "ack", via: "bell" });
  assert.deepEqual((await engine.list(ada, { kind, status: "done" })).items.map(item => item.id), [latest.id, older.id]);
});

test("dismissal is private, reversible and separate from completion and the card queue", async () => {
  const { engine, clock } = await setup();
  const ada = as("ada");
  const [notice] = (await engine.createItem(ada, { kind: "notifications.notice", title: "Review", level: "P2" })).items;
  const input = { id: notice.id };
  assert.deepEqual((await engine.list(ada, { status: "todo" })).items, []);
  assert.equal((await engine.list(ada, { status: "unread" })).items[0].id, notice.id);
  await engine.dismiss(ada, input);
  for (const status of ["todo", "done", "all", "unread"] as const) {
    const page = await engine.list(ada, { status });
    assert.deepEqual(page.items, []);
    assert.equal(page.unread, 0);
  }
  assert.deepEqual((await engine.list(ada, { status: "dismissed" })).items.map(item => item.id), [notice.id]);
  await assert.rejects(engine.restore(as("bob"), input), /No such attention item/);
  const restored = await engine.restore(ada, input);
  assert.equal(restored.state, "seen");
  assert.equal(restored.at, notice.at);
  assert.deepEqual((await engine.list(ada, { status: "todo" })).items, []);
  assert.ok(restored.readAt);
  assert.equal((await engine.nextCard(ada)).item, undefined);
  assert.equal((await engine.list(ada, { status: "dismissed" })).items.length, 0);
  await assert.rejects(engine.restore(ada, input), /Only dismissed/);
  const [temporary] = (await engine.createItem(ada, { kind: "notifications.notice", title: "Temporary", expiresAt: clock.now + 100 })).items;
  await engine.dismiss(ada, { id: temporary.id });
  clock.now += 101;
  assert.equal((await engine.restore(ada, { id: temporary.id })).state, "expired");
});

test("Scenario 1 & 2: P0 shows immediately in a meeting, P1s wait and appear one at a time, detail review gate & outside-org cap hold", async () => {
  const { engine, availabilityByUser } = await setup();
  const admin = as("admin", "admin");
  const ada = as("ada");

  // Ada is in a meeting right now.
  availabilityByUser.set("ada", {
    free: false, busyReason: "meeting", inMeeting: true, inFocusTime: false, outOfOffice: false, withinWorkingHours: true, timeZone: "UTC",
  });

  // 3 P1s and 1 P0 arrive during the meeting (dispatched by admin/services for Ada).
  const p1a = (await engine.createItem(admin, { recipients: ["ada"], kind: "approvals.request.pending", title: "Approve vendor invoice A", level: "P1", decision: true, actions: [{ id: "approve", label: "Approve", capability: "approvals.request.decide", fingerprint: "fp-a", primary: true }], deadlineAt: Date.UTC(2026, 10, 24, 15, 0) })).items[0];
  const p1b = (await engine.createItem(admin, { recipients: ["ada"], kind: "todos.task.due", title: "Submit quarterly numbers", level: "P1", decision: true, actions: [{ id: "complete", label: "Complete", capability: "todos.item.complete", fingerprint: "fp-b", primary: true }], deadlineAt: Date.UTC(2026, 10, 24, 12, 0) })).items[0];
  const p1c = (await engine.createItem(admin, { recipients: ["ada"], kind: "copilot.pending_change", title: "Review deck edits", level: "P1", decision: true, requiresDetailReview: true, actions: [{ id: "confirm", label: "Confirm", capability: "copilot.pendingchange.confirm", fingerprint: "fp-c", primary: true }] })).items[0];
  const p0 = (await engine.createItem(admin, { recipients: ["ada"], kind: "admin.incident.open", title: "Production mail relay down", level: "P0", decision: true, actions: [{ id: "ack", label: "Acknowledge", capability: "notifications.attention.act", fingerprint: "fp-p0", primary: true }] })).items[0];

  // Outside-org content requesting P0 MUST be capped at P2 (never P0) and require detail review.
  const external = (await engine.createItem(admin, {
    recipients: ["ada"],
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

test("the organization's switch for cards: off, nothing is shown as a card and everything stays in the bell (MN1)", async () => {
  const { engine, service, configuration } = await setup();
  const admin = as("admin", "admin");
  const ada = as("ada");
  const made = (await engine.createItem(admin, { recipients: ["ada"], kind: "notifications.mention", title: "Bob mentioned you", level: "P1" })).items[0];
  assert.equal((await engine.nextCard(ada)).item?.id, made.id);
  await configuration.change("notifications.attention.cardsEnabled", "organization", { organization: "default" }, { value: false, expectedVersion: 0, actor: "test" });
  const off = await engine.nextCard(ada);
  assert.deepEqual([off.item, off.cardsOff, off.busy, off.waitingCount], [undefined, true, false, 0]);
  // The bell still counts and lists it.
  assert.deepEqual(await service.count(ada), { unread: 1 });
  assert.equal((await service.list(ada, {})).notifications.length, 1);
  await configuration.change("notifications.attention.cardsEnabled", "organization", { organization: "default" }, { value: true, expectedVersion: 1, actor: "test" });
  assert.equal((await engine.nextCard(ada)).item?.id, made.id);
});

test("Scenario 3: unhandled P0 escalates to phone re-push at 30 min, then to away delegate marked on behalf of at 60 min", async () => {
  const { clock, engine, taskRepo, tasks, delegateByUser } = await setup();
  const admin = as("admin", "admin");
  const ada = as("ada");
  const bob = as("bob");
  delegateByUser.set("ada", "bob");

  const p0 = (await engine.createItem(admin, {
    recipients: ["ada"],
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
    const created = (await engine.createItem(admin, { recipients: ["ada"], kind: "admin.incident.open", title: `P0 alert #${i}`, level: "P0" })).items[0];
    assert.equal(created.popupSuppressed, undefined);
  }
  const sixth = (await engine.createItem(admin, { recipients: ["ada"], kind: "admin.incident.open", title: "P0 alert #6", level: "P0" })).items[0];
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

test("Security regressions (Findings 1–4, 6–8, 10): action HMAC verification, detail review gate on all surfaces, URL XSS, actor/delegation guards, delegate SoD & no ping-pong, terminal state machine & concurrency", async () => {
  const { clock, engine, repository, service, delegateByUser } = await setup();
  const admin = as("admin", "admin");
  const ada = as("ada");
  const bob = as("bob");

  // Finding 1: Non-admin cannot attach executable capabilities, forge admin.* kinds, or forge onBehalfOfUserId.
  await assert.rejects(
    engine.createItem(ada, {
      kind: "todos.task.due", title: "Confused deputy", level: "P1", decision: true,
      actions: [{ id: "exec", label: "Run", capability: "todos.item.complete", input: { item: "x" }, fingerprint: "forged", primary: true }],
    }),
    /Only organization administrators or workspace services/,
  );
  await assert.rejects(
    engine.createItem(ada, { kind: "admin.incident.open", title: "Fake incident", level: "P0" }),
    /administrative attention items/,
  );
  await assert.rejects(
    engine.createItem(ada, { kind: "notifications.notice", title: "Fake on behalf", onBehalfOfUserId: "bob" }),
    /onBehalfOfUserId/,
  );
  // Even admin cannot attach an undeclared capability for a kind.
  await assert.rejects(
    engine.createItem(admin, {
      recipients: ["ada"], kind: "todos.task.due", title: "Wrong cap", level: "P1", decision: true,
      actions: [{ id: "bad", label: "Bad", capability: "admin.setting.change", fingerprint: "fp", primary: true }],
    }),
    /not declared for this attention kind/,
  );

  // Finding 1: Tampering with stored action fingerprint or input fails timingSafeEqual HMAC check before execution!
  const signedItem = (await engine.createItem(admin, {
    recipients: ["ada"], kind: "todos.task.due", title: "Legit task", level: "P1", decision: true,
    actions: [{ id: "complete", label: "Complete", capability: "todos.item.complete", input: { item: "t1" }, fingerprint: "ignored-client-fp", primary: true }],
  })).items[0];
  assert.ok(signedItem.actions[0].fingerprint.startsWith("v1:"), "Server must overwrite fingerprint with HMAC digest");
  // Unknown actionId rejected when actions exist (Finding 1 & 8).
  await assert.rejects(engine.act(ada, { id: signedItem.id, actionId: "unknown_action", via: "panel" }), /Unknown attention action/);
  const rawStored = (await repository.getAttentionItem("default", signedItem.id))!;
  const tamperedActions = JSON.parse(rawStored.actionsJson) as { id: string; capability: string; input?: Record<string, unknown>; fingerprint: string }[];
  tamperedActions[0].input = { item: "t2-hijacked" };
  await repository.putAttentionItem({ ...rawStored, actionsJson: JSON.stringify(tamperedActions) });
  await assert.rejects(engine.act(ada, { id: signedItem.id, actionId: "complete", via: "panel" }), /integrity verification failed/);

  // Finding 2: requiresDetailReview enforced across ALL via surfaces AND auto-triggered by effect.outsideOrg & facts.reachesExternal!
  const extEffect = (await engine.createItem(ada, {
    kind: "notifications.notice", title: "External send", level: "P1", decision: true,
    effect: { canUndo: false, outsideOrg: true },
    actions: [{ id: "confirm", label: "Confirm", capability: "notifications.attention.act", fingerprint: "fp", primary: true }],
  })).items[0];
  assert.equal(extEffect.requiresDetailReview, true);
  for (const via of ["card", "panel", "bell", "push", "app"] as const) {
    await assert.rejects(engine.act(ada, { id: extEffect.id, actionId: "confirm", via }), /Open the details panel/);
  }
  const extFacts = (await engine.createItem(ada, {
    kind: "notifications.notice", title: "External recipients", level: "P1", decision: true,
    facts: { kind: "request", summaryLines: ["Shares externally"], reachesExternal: true, outsideRecipients: ["outsider@example.com"] },
    actions: [{ id: "confirm", label: "Confirm", capability: "notifications.attention.act", fingerprint: "fp", primary: true }],
  })).items[0];
  assert.equal(extFacts.requiresDetailReview, true);
  // Safe actions (decline/discard) are NOT blocked before open; confirming IS allowed once open() is called!
  await engine.open(ada, extEffect.id);
  const decided = await engine.act(ada, { id: extEffect.id, actionId: "confirm", via: "panel" });
  assert.equal(decided.item.state, "decided");

  // Finding 8: Terminal state machine refuses re-act, re-snooze, and re-dismiss with 409 conflict!
  await assert.rejects(engine.act(ada, { id: extEffect.id, actionId: "confirm", via: "panel" }), /already decided/);
  await assert.rejects(engine.snooze(ada, { id: extEffect.id, until: clock.now + 60_000 }), /already decided/);
  await assert.rejects(engine.dismiss(ada, { id: extEffect.id }), /already decided/);

  // Finding 3: Unsafe URLs rejected on createItem & stripped on hydration!
  for (const bad of ["javascript:alert(1)", "  JaVaScRiPt:alert(1)", "java\tscript:alert(1)", "data:text/html,<script>1</script>", "vbscript:x", "//evil.example/x"]) {
    await assert.rejects(engine.createItem(ada, { kind: "notifications.notice", title: "XSS link", link: bad }), /relative path, hash route, or http/);
    await assert.rejects(engine.createItem(ada, { kind: "notifications.notice", title: "XSS ev", evidence: [{ label: "Click", link: bad }] }), /relative path, hash route, or http/);
    await assert.rejects(engine.createItem(ada, { kind: "notifications.notice", title: "XSS 2nd", secondLevelLinks: [{ kind: "other", label: "Go", href: bad }] }), /relative path, hash route, or http/);
  }

  // Finding 4: Agents, service accounts, guests, and delegated apps without administer are blocked!
  const adaAgent: ExecutionContext = { ...ada, actor: { ...ada.actor, agent: { id: "agent-ada", name: "Ada's agent" } } };
  const svcActor: ExecutionContext = { ...ada, actor: { id: "svc-1", name: "Import bot", kind: "service" } };
  const guestActor: ExecutionContext = { ...ada, role: "guest" };
  const delegatedAdminNoPriv: ExecutionContext = { ...admin, delegation: { grant: "g1", client: "c1", name: "App" } };
  await assert.rejects(engine.open(adaAgent, extFacts.id), /not an agent or service account/);
  await assert.rejects(engine.act(adaAgent, { id: extFacts.id, actionId: "confirm", via: "app" }), /not an agent or service account/);
  await assert.rejects(engine.snooze(svcActor, { id: extFacts.id, until: clock.now + 60_000 }), /not an agent or service account/);
  await assert.rejects(engine.dismiss(svcActor, { id: extFacts.id }), /not an agent or service account/);
  await assert.rejects(engine.muteKind(adaAgent, { kind: "notifications.notice" }), /not an agent or service account/);
  await assert.rejects(engine.createItem(guestActor, { kind: "notifications.notice", title: "Guest spam" }), /Guests may not create/);
  await assert.rejects(engine.metrics(delegatedAdminNoPriv, {}), /not granted permission to administer/);
  await assert.rejects(engine.capAlerts(delegatedAdminNoPriv, {}), /not granted permission to administer/);
  await assert.rejects(engine.createItem(delegatedAdminNoPriv, { recipients: ["ada"], kind: "notifications.notice", title: "No admin" }), /Only organization administrators/);

  // Finding 6 & 7: Ping-pong prevention (onBehalfOfUserId P0 never re-escalates) + non-P0 expiry sweep!
  delegateByUser.set("ada", "bob");
  delegateByUser.set("bob", "ada");
  const pingPongP0 = (await engine.createItem(admin, {
    recipients: ["ada"], kind: "admin.incident.open", title: "Ping-pong guard", level: "P0", decision: true,
    actions: [{ id: "ack", label: "Ack", capability: "notifications.attention.act", fingerprint: "fp", primary: true }],
  })).items[0];
  // Also create a P2 item with a short expiry to verify Finding 7 non-P0 expiry sweep!
  const expiringP2 = (await engine.createItem(ada, {
    kind: "notifications.notice", title: "Short-lived P2", level: "P2", expiresAt: clock.now + 10 * 60_000,
  })).items[0];
  clock.now += 31 * 60_000;
  const s1 = await engine.sweepEscalations("default");
  assert.equal(s1.expired, 1);
  assert.equal(s1.repushed, 1);
  assert.equal((await engine.get(ada, expiringP2.id)).item.state, "expired");
  clock.now += 31 * 60_000;
  const s2 = await engine.sweepEscalations("default");
  assert.equal(s2.escalatedToDelegate, 1);
  // Advance another 90 minutes: Bob's onBehalfOf P0 MUST NOT re-escalate back to Ada!
  clock.now += 90 * 60_000;
  const s3 = await engine.sweepEscalations("default");
  assert.equal(s3.repushed, 0);
  assert.equal(s3.escalatedToDelegate, 0);
  // Verify original item is not left starving candidates either.
  assert.equal((await repository.listEscalationCandidates("default", clock.now, 500)).some((c) => c.id === pingPongP0.id), false);

  // Finding 10 #3: Muted kind does NOT hide a P0 item from nextCard!
  await engine.muteKind(bob, { kind: "admin.incident.open" });
  const urgentForBob = (await engine.createItem(admin, {
    recipients: ["bob"], kind: "admin.incident.open", title: "Critical P0 despite mute", level: "P0",
  })).items[0];
  const bobCard = await engine.nextCard(bob);
  assert.equal(bobCard.item?.level, "P0");
  assert.ok(bobCard.item?.id === urgentForBob.id || bobCard.item?.onBehalfOfUserId === "ada");
  void service;
});

test("F1 regressions: Owner Decision A2 (allowP0OutsideHours default false + opt-in true), P3 push suppression, scheduled digest sweep, delegated attention admin, whoCan incident escalation, and per-kind overrides", async () => {
  const {
    clock, engine, service, repository, tasks, taskRepo, configuration,
    availabilityByUser, delegatedAttentionAdmins, whoCanByPrivilege, setEmergencyStop,
  } = await setup();
  const admin = as("admin", "admin");
  const ada = as("ada");
  const bob = as("bob");
  const carol = as("carol");

  // 1. Owner Decision A2: allowP0OutsideHours MUST default to false!
  const defaultPrefs = await engine.preferences(ada);
  assert.equal(defaultPrefs.allowP0OutsideHours, false, "allowP0OutsideHours must default to false per Owner Decision A2 / K.6");

  // Outside working hours: P0 does NOT interrupt card or escalate when allowP0OutsideHours is false.
  availabilityByUser.set("ada", {
    free: false, busyReason: "quiet_hours", inMeeting: false, inFocusTime: false, outOfOffice: false, withinWorkingHours: false, timeZone: "UTC",
  });
  const afterHoursP0 = (await engine.createItem(admin, {
    recipients: ["ada"], kind: "admin.incident.open", title: "Midnight outage", level: "P0", decision: true,
    actions: [{ id: "ack", label: "Ack", capability: "notifications.attention.act", fingerprint: "fp-mid", primary: true }],
  })).items[0];
  assert.equal((await engine.nextCard(ada)).item, undefined, "P0 must wait outside working hours when allowP0OutsideHours is false");
  clock.now += 40 * 60_000;
  assert.equal((await engine.sweepEscalations("default")).repushed, 0, "P0 must not escalate outside working hours when allowP0OutsideHours is false");

  // Opt-in to allowP0OutsideHours = true -> P0 immediately surfaces outside working hours!
  const optedIn = await engine.updatePreferences(ada, { allowP0OutsideHours: true });
  assert.equal(optedIn.allowP0OutsideHours, true);
  assert.equal((await engine.nextCard(ada)).item?.id, afterHoursP0.id, "P0 must surface outside hours after explicit opt-in");
  await engine.dismiss(ada, { id: afterHoursP0.id });
  availabilityByUser.delete("ada");

  // 2. P3 items suppress phone push (suppressPush === true).
  await repository.putDevice({
    id: "dev-ada", workspace: "default", user: "ada", service: "apns", token: "tok-1", appId: "app.ow", name: "Ada Phone",
    createdAt: clock.now, seenAt: clock.now,
  });
  await service.notify(admin, {
    recipients: ["ada"], includeActor: true, app: "notifications", category: "notice", key: "f1-p3-silent",
    title: { id: "notifications.attention.custom", params: { text: "Quiet P3 update" } },
    attention: { kind: "notifications.notice", level: "P3", decision: false },
  });
  const pushTasksAfterP3 = await tasks.list({ workspace: "default", queue: "notifications.push", limit: 50 });
  const pushDetailsAfterP3 = await Promise.all(pushTasksAfterP3.map((t) => taskRepo.get(t.id)));
  const p3Item = (await engine.list(ada, { level: "P3" })).items.find((i) => i.title === "Quiet P3 update");
  assert.ok(p3Item);
  assert.equal(pushDetailsAfterP3.some((t) => (t?.input as { notification?: string } | undefined)?.notification === p3Item.id), false, "P3 item MUST suppress push");

  // 3. Scheduled automatic digest sweep: skipped under Emergency Stop, fires once per local HH:MM slot (idempotent)!
  await engine.updatePreferences(ada, { digestTimes: ["17:00"] });
  clock.now = Date.UTC(2026, 10, 24, 17, 1, 0); // 17:01 UTC matches 17:00 slot
  setEmergencyStop(true);
  assert.deepEqual(await engine.sweepDigests("default"), { created: 0, itemsDigested: 0, mailed: 0 });
  setEmergencyStop(false);
  const dig1 = await engine.sweepDigests("default");
  assert.equal(dig1.created, 1);
  assert.ok(dig1.itemsDigested >= 1);
  // Repeating inside the same slot is strictly idempotent (zero duplicate digests)!
  const dig2 = await engine.sweepDigests("default");
  assert.equal(dig2.created, 0);

  // 4. Delegated BP57 privilege `notifications.attention.admin` authorizes non-admin Bob on metrics, capAlerts, and sweep!
  await assert.rejects(engine.metrics(bob, {}), /Only organization administrators/);
  delegatedAttentionAdmins.add("bob");
  const bobMetrics = await engine.metrics(bob, {});
  assert.equal(bobMetrics.minimumGroupSize, 10);
  const bobAlerts = await engine.capAlerts(bob, {});
  assert.ok(Array.isArray(bobAlerts));
  const bobSweep = await engine.sweepEscalationsForCaller(bob);
  assert.equal(typeof bobSweep.repushed, "number");

  // 5. K.6 2nd-step escalation for system-originated admin.incident routes via ADMIN_PRIVILEGES.whoCan(workspace, requiredPrivilege)!
  clock.now = Date.UTC(2026, 10, 24, 10, 0, 0);
  whoCanByPrivilege.set("mail.policy.manage", ["ada", "carol"]);
  const sysCtx: ExecutionContext = { workspace: "default", actor: { id: "system", name: "System", kind: "system" }, scopes: [], channel: "automation", requestId: randomUUID() };
  await service.notify(sysCtx, {
    recipients: ["ada"], includeActor: true, app: "admin", category: "alert", key: "sys-inc-mail-1",
    title: { id: "notifications.digest.title", params: { count: 1 } },
    body: { id: "notifications.digest.body", params: { summary: "Mail outage", privilege: "mail.policy.manage" } },
    attention: { kind: "admin.incident.open", level: "P0", decision: true },
  });
  clock.now += 31 * 60_000;
  assert.equal((await engine.sweepEscalations("default")).repushed, 1);
  clock.now += 31 * 60_000;
  assert.equal((await engine.sweepEscalations("default")).escalatedToDelegate, 1);
  const carolItems = await engine.list(carol, { status: "todo" });
  assert.ok(carolItems.items.some((item) => item.onBehalfOfUserId === "ada" && item.level === "P0"), "2nd-step escalation must route to whoCan holder Carol");

  // 6. Per-kind priority override (`notifications.attention.kindOverrides`) applies live!
  await configuration.change("notifications.attention.kindOverrides", "organization", { organization: "default" }, {
    actor: "admin", expectedVersion: 0, value: ["notifications.notice:P3"],
  });
  const overridden = (await engine.createItem(ada, { kind: "notifications.notice", title: "Org-downgraded notice" })).items[0];
  assert.equal(overridden.baseLevel, "P3");
  assert.equal(overridden.level, "P3");
});
