import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  AlertEvaluationResult, AppAdoptionReport, MemberActivityReport, OrganizationTrendReport, SecurityAlert,
} from "@open-workspace/core/admin-reports";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventEnvelope } from "@open-workspace/core/event";
import { SAML_SIGN_IN_FAILED_AUDIT } from "@open-workspace/core/sso";
import { memoryAudit, type AuditRecord } from "@open-workspace/server-core/audit";
import type { Events, Subscriber } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { memorySecurityAlerts } from "@open-workspace/server-core/security-alerts";
import { securityAlertService } from "./alerts.ts";
import { reportCapabilities } from "./reports.ts";
import { workCapabilities } from "./work.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const BASE_NOW = Date.UTC(2026, 11, 5, 12, 0, 0);

const adminCtx = (workspace = "org-a", overrides: Partial<ExecutionContext> = {}): ExecutionContext => ({
  workspace,
  actor: { id: "u-ada", name: "Ada Lovelace", kind: "person" },
  role: "owner",
  scopes: ["read", "write"],
  channel: "http",
  requestId: "req-1",
  ...overrides,
});

const memberCtx = (workspace = "org-a"): ExecutionContext => ({
  workspace,
  actor: { id: "u-grace", name: "Grace Hopper", kind: "person" },
  role: "member",
  scopes: ["read", "write"],
  channel: "http",
  requestId: "req-2",
});

function rec(id: string, change: Partial<AuditRecord> = {}): AuditRecord {
  return {
    id,
    workspace: "org-a",
    at: BASE_NOW - 10_000,
    actor: { id: "u-ada", name: "Ada Lovelace", kind: "person" },
    channel: "http",
    capability: "drive.file.create",
    outcome: "done",
    requestId: `req-${id}`,
    ...change,
  };
}

function fakeEvents(): { events: Events; published: { type: string; data: unknown }[]; subscribers: Subscriber[] } {
  const published: { type: string; data: unknown }[] = [];
  const subscribers: Subscriber[] = [];
  const events = {
    async publish(_ctx: ExecutionContext, type: string, data: unknown) {
      published.push({ type, data });
      return { id: `ev-${published.length}`, type, workspace: _ctx.workspace, actorid: _ctx.actor.id, time: new Date(BASE_NOW).toISOString(), correlationid: "c", data } as EventEnvelope;
    },
    subscribe(sub: Subscriber) { subscribers.push(sub); },
  } as unknown as Events;
  return { events, published, subscribers };
}

test("reports aggregate trends, app adoption, member/admin activity with injectable clock and OWASP CSV escaping", async () => {
  let clock = BASE_NOW;
  const audit = memoryAudit();
  const memberships = {
    memberIds: async (workspace: string) => workspace === "org-a"
      ? ["u-ada", "u-grace", "u-evil", "u-m4", "u-m5", "u-m6", "u-m7", "u-m8", "u-m9", "u-m10"]
      : ["u-bob"],
    roles: async (_workspace: string, ids: string[]) => {
      const map = new Map<string, "owner" | "admin" | "member">();
      for (const id of ids) {
        if (id === "u-ada") map.set(id, "owner");
        else map.set(id, "member");
      }
      return map;
    },
    administrators: async () => ["u-ada"],
  } as unknown as Memberships;

  // Seed multi-day org-a records and one org-b record that must never leak.
  await audit.add(rec("r1", { at: BASE_NOW - 2 * DAY_MS, capability: "drive.folder.create" }));
  await audit.add(rec("r2", { at: BASE_NOW - DAY_MS, actor: { id: "u-grace", name: "Grace Hopper", kind: "person" }, capability: "drive.file.download" }));
  await audit.add(rec("r2-picture", { at: BASE_NOW - DAY_MS, actor: { id: "u-grace", name: "Grace Hopper", kind: "person" }, capability: "media.image.export", operation: { queued: "task-picture" } }));
  await audit.add(rec("r2-picture-made", { at: BASE_NOW - DAY_MS, actor: { id: "u-grace", name: "Grace Hopper", kind: "person" }, capability: "media.image.export", taskId: "task-picture" }));
  await audit.add(rec("r3", { at: BASE_NOW - 5000, actor: { id: "u-grace", name: "Grace Hopper", kind: "person" }, capability: "chat.message.send" }));
  await audit.add(rec("r4", { at: BASE_NOW - 4000, actor: { id: "u-grace", name: "Grace Hopper", kind: "person" }, capability: "copilot.run.create" }));
  await audit.add(rec("r5", { at: BASE_NOW - 3000, actor: { id: "u-evil", name: "=CMD|' /C calc'!A0", kind: "person" }, capability: "drive.access.grant", outcome: "forbidden" }));
  await audit.add(rec("r6", { at: BASE_NOW - 2000, capability: "admin.setting.change" }));
  await audit.add(rec("r7", { at: BASE_NOW - 1000, capability: SAML_SIGN_IN_FAILED_AUDIT, outcome: "forbidden" }));
  await audit.add(rec("r-other-org", { workspace: "org-b", at: BASE_NOW - 1000, actor: { id: "u-bob", name: "Bob", kind: "person" }, capability: "drive.file.download" }));

  const caps = new Map([
    ...reportCapabilities({ audit, memberships, now: () => clock }),
    ...workCapabilities({ audit }),
  ].map((cap) => [cap.definition.id, cap]));

  // Non-admin is refused.
  await assert.rejects(async () => caps.get("admin.report.trends")!.run({ days: 7 } as never, memberCtx()), /Only the organization's administrators/);
  await assert.rejects(async () => caps.get("admin.report.apps")!.run({ days: 7 } as never, memberCtx()), /Only the organization's administrators/);
  await assert.rejects(async () => caps.get("admin.report.activity")!.run({ days: 7 } as never, memberCtx()), /Only the organization's administrators/);

  // Invalid date ranges rejected.
  await assert.rejects(async () => caps.get("admin.report.trends")!.run({ from: BASE_NOW, to: BASE_NOW - 1000 } as never, adminCtx()), /from < to/);

  // Trends report.
  const trends = await caps.get("admin.report.trends")!.run({ days: 3 }, adminCtx()) as OrganizationTrendReport;
  assert.equal(trends.workspace, "org-a");
  assert.equal(trends.days, 3);
  assert.ok(trends.series && trends.totals);
  assert.equal(trends.series.length, 3);
  assert.equal(trends.totals.totalEvents, 9);
  assert.equal(trends.totals.activeUsers, 3);
  assert.equal(trends.totals.filesCreated, 1);
  assert.equal(trends.totals.filesDownloaded, 2);
  assert.equal(trends.totals.messagesSent, 1);
  assert.equal(trends.totals.aiRuns, 1);
  assert.equal(trends.totals.failedSignIns, 1);
  assert.equal(trends.totals.adminActions, 1);

  // App adoption report.
  const apps = await caps.get("admin.report.apps")!.run({ days: 7 }, adminCtx()) as AppAdoptionReport;
  assert.equal(apps.totalMembers, 10);
  assert.equal(apps.activeMembers, 3);
  assert.ok(apps.apps);
  const drive = apps.apps.find((a) => a.app === "drive")!;
  assert.equal(drive.activeUsers, 3);
  assert.equal(drive.adoptionRate, 0.3);
  assert.equal(drive.totalActions, 3);
  assert.equal(drive.succeededActions, 2);
  assert.equal(drive.refusedActions, 1);
  const chat = apps.apps.find((a) => a.app === "chat")!;
  assert.equal(chat.activeUsers, 1);
  assert.equal(chat.adoptionRate, 0.1);

  // Small workspace (< minimum group size 10) is suppressed at the top level (Part S.1).
  const smallTrends = await caps.get("admin.report.trends")!.run({ days: 7 }, adminCtx("org-b")) as OrganizationTrendReport;
  assert.equal(smallTrends.suppressed, true);
  assert.equal(smallTrends.totals, undefined);
  assert.equal(smallTrends.series, undefined);
  const smallApps = await caps.get("admin.report.apps")!.run({ days: 7 }, adminCtx("org-b")) as AppAdoptionReport;
  assert.equal(smallApps.suppressed, true);
  assert.equal(smallApps.apps, undefined);

  // Activity report filtered by role and OWASP CSV escaping.
  const adminsOnly = await caps.get("admin.report.activity")!.run({ days: 7, role: "admins" }, adminCtx()) as MemberActivityReport;
  assert.deepEqual(adminsOnly.rows.map((r) => r.actorId), ["u-ada"]);
  const membersOnly = await caps.get("admin.report.activity")!.run({ days: 7, role: "members", format: "csv" }, adminCtx()) as MemberActivityReport;
  assert.deepEqual(membersOnly.rows.map((r) => r.actorId).sort(), ["u-evil", "u-grace"]);
  assert.ok(membersOnly.csv);
  assert.equal(membersOnly.mediaType, "text/csv");
  assert.ok(membersOnly.csv.includes("'=CMD|' /C calc'!A0"), "OWASP formula prefix must be escaped with leading apostrophe");
  assert.ok(!membersOnly.csv.includes("u-bob"), "cross-org actor must never appear");

  // Free-text query search on admin.audit.list.
  const found = await caps.get("admin.audit.list")!.run({ query: "copilot.run" }, adminCtx()) as AuditRecord[];
  assert.deepEqual(found.map((r) => r.id), ["r4"]);

  // Advance clock by 30 days so old events fall outside 7-day window.
  clock += 30 * DAY_MS;
  const emptyTrends = await caps.get("admin.report.trends")!.run({ days: 7 }, adminCtx()) as OrganizationTrendReport;
  assert.ok(emptyTrends.totals);
  assert.equal(emptyTrends.totals.totalEvents, 0);
});

test("security alerts evaluate audit rules, filter durable events via wants(), and enforce personInPerson triage", async () => {
  const audit = memoryAudit();
  const repo = memorySecurityAlerts();
  const { events, published, subscribers } = fakeEvents();
  const memberships = {
    memberIds: async (workspace: string) => workspace === "org-a" ? ["u-ada", "u-grace"] : ["u-bob"],
    roles: async () => new Map([["u-grace", "admin"]]),
  } as unknown as Memberships;

  const service = securityAlertService({ repository: repo, audit, events, memberships, now: () => BASE_NOW });
  const caps = new Map(service.capabilities.map((cap) => [cap.definition.id, cap]));

  // Verify wants() filter on durable event subscriber avoids enqueueing non-security events.
  assert.equal(subscribers.length, 1);
  const sub = subscribers[0];
  assert.equal(await sub.wants!({ type: "organization.member.changed", data: { userId: "u-x", role: "member" } } as EventEnvelope), false);
  assert.equal(await sub.wants!({ type: "organization.member.changed", data: { userId: "u-x", role: "admin", removed: true } } as EventEnvelope), false);
  assert.equal(await sub.wants!({ type: "organization.member.changed", data: { userId: "u-x", role: "admin" } } as EventEnvelope), true);
  assert.equal(await sub.wants!({ type: SAML_SIGN_IN_FAILED_AUDIT, data: { provider: "idp-1", reason: "bad_sig" } } as EventEnvelope), true);
  assert.equal(await sub.wants!({ type: "admin.export.requested", data: { id: "exp-1", apps: ["drive"], requestedBy: "u-ada" } } as EventEnvelope), true);

  // Subscriber handles SAML failure event directly.
  await sub.handle({
    id: "ev-saml-1", workspace: "org-a", type: SAML_SIGN_IN_FAILED_AUDIT, actorid: "system",
    time: new Date(BASE_NOW - 1000).toISOString(), correlationid: "corr-1",
    data: { provider: "idp-1", reason: "invalid_signature" },
  } as EventEnvelope);
  assert.ok(published.some((e) => e.type === "admin.alert.raised"));

  // Seed audit log for brute force (5 failed sign-ins), untrusted domain refusal, mass download (10 files), export, and admin escalation.
  for (let i = 0; i < 5; i++) {
    await audit.add(rec(`bf-${i}`, { at: BASE_NOW - 60_000 + i * 1000, actor: { id: "u-eve", name: "Eve", kind: "person" }, capability: "identity.password.verify", outcome: "forbidden" }));
  }
  await audit.add(rec("share-ref", { at: BASE_NOW - 30_000, actor: { id: "u-grace", name: "Grace", kind: "person" }, capability: "drive.access.grant", outcome: "forbidden" }));
  // Every way a copy of a file leaves counts towards the ten: none of the three reaches them alone.
  // Neither does asking for an export, which is recorded besides the copy its task makes.
  for (let i = 0; i < 9; i++) {
    const capability = ["office.document.export", "media.image.export"][i % 2];
    await audit.add(rec(`asked-${i}`, { at: BASE_NOW - 25_000 + i * 100, actor: { id: "u-linus", name: "Linus", kind: "person" }, capability, operation: { queued: `task-${i}` } }));
    await audit.add(rec(`made-${i}`, { at: BASE_NOW - 25_000 + i * 100, actor: { id: "u-linus", name: "Linus", kind: "person" }, capability, taskId: `task-${i}` }));
  }
  for (let i = 0; i < 10; i++) {
    const capability = ["drive.file.download", "office.document.export", "media.image.export"][i % 3];
    await audit.add(rec(`dl-${i}`, { at: BASE_NOW - 20_000 + i * 100, actor: { id: "u-grace", name: "Grace", kind: "person" }, capability, outcome: "done" }));
  }
  await audit.add(rec("exp-audit", { at: BASE_NOW - 15_000, capability: "admin.export.create", outcome: "done", operation: { resource: { workspace: "org-a", type: "admin.export", id: "exp-42" } } }));
  await audit.add(rec("priv-audit", { at: BASE_NOW - 10_000, capability: "organization.member.update", outcome: "done", operation: { resource: { workspace: "org-a", type: "organization.member", id: "u-grace" } } }));

  const eval1 = await caps.get("admin.alert.evaluate")!.run({ windowMinutes: 60 }, adminCtx()) as AlertEvaluationResult;
  const kinds = new Set(eval1.raised.map((a) => a.kind));
  assert.ok(kinds.has("brute_force_signin"));
  assert.ok(kinds.has("untrusted_domain_sharing_refused"));
  assert.deepEqual(eval1.raised.filter((a) => a.kind === "mass_download").map((a) => a.actorId), ["u-grace"], "nine copies asked for and made are nine");
  assert.ok(kinds.has("data_export_requested"));
  assert.ok(kinds.has("admin_privilege_granted"));

  // Re-evaluating deduplicates without increasing totalOpen.
  const eval2 = await caps.get("admin.alert.evaluate")!.run({ windowMinutes: 60 }, adminCtx()) as AlertEvaluationResult;
  assert.equal(eval2.totalOpen, eval1.totalOpen);

  const listed = await caps.get("admin.alert.list")!.run({}, adminCtx()) as SecurityAlert[];
  assert.equal(listed.length, 6); // 5 from evaluate + 1 saml_sso_failure from subscriber

  const targetAlert = listed.find((a) => a.kind === "brute_force_signin")!;
  // Delegated app / agent CANNOT triage alerts (personInPerson required).
  const delegatedAdmin = adminCtx("org-a", { delegation: { client: "app-1", name: "Admin CLI", grant: "grant-1" } });
  await assert.rejects(
    async () => caps.get("admin.alert.update")!.run({ id: targetAlert.id, status: "dismissed" }, delegatedAdmin),
    /in person/,
  );

  // Assigning a cross-org or unknown user id is refused with invalid_input.
  await assert.rejects(
    async () => caps.get("admin.alert.update")!.run({ id: targetAlert.id, status: "acknowledged", assignee: "u-bob" }, adminCtx()),
    /member of this organization/,
  );

  // Signed-in admin in person CAN triage alerts.
  const updated = await caps.get("admin.alert.update")!.run({
    id: targetAlert.id, status: "resolved", assignee: "u-ada", resolutionNote: "Account locked and verified.",
  }, adminCtx()) as SecurityAlert;
  assert.equal(updated.status, "resolved");
  assert.equal(updated.assignee, "u-ada");
  assert.equal(updated.resolutionNote, "Account locked and verified.");
  // Empty string clears assignee.
  const cleared = await caps.get("admin.alert.update")!.run({
    id: targetAlert.id, status: "resolved", assignee: "",
  }, adminCtx()) as SecurityAlert;
  assert.equal(cleared.assignee, undefined);
  assert.ok(published.some((e) => e.type === "admin.alert.updated"));
});
