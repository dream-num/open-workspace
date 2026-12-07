import assert from "node:assert/strict";
import { test } from "node:test";
import {
  aiopsCapabilities,
  aiopsEvents,
  type EmergencyStopState,
  type Incident,
  type IncidentRemediationResult,
  type PatrolRun,
  type RunbookEffectivenessStat,
} from "@open-workspace/core/aiops";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { Unrecorded, type AuditRepository } from "@open-workspace/server-core/audit";
import type { AiopsRepository } from "@open-workspace/server-core/aiops";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import type { MonitoringHealthSnapshot } from "@open-workspace/server-core/monitoring";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { aiopsService } from "./aiops.ts";

/*
 * Targeted unit regression tests for Part O AIOps (BP63) security invariants and Owner Decision A4
 * (real remediation execution, live post-verification probes, real patrol sources, and live events).
 */

function memoryAiopsRepo(): AiopsRepository {
  const incidents = new Map<string, Incident>();
  const stats = new Map<string, RunbookEffectivenessStat>();
  const patrols: PatrolRun[] = [];
  const estop = new Map<string, EmergencyStopState>();
  const store: AiopsRepository = {
    async atomically(work) { return work(store); },
    async getIncident(ws, id) { const v = incidents.get(`${ws}:${id}`); return v ? structuredClone(v) : undefined; },
    async listIncidents(ws) { return [...incidents.values()].filter((i) => i.workspaceId === ws).map((i) => structuredClone(i)); },
    async findCorrelatableIncident(ws, key, sinceMs) {
      return [...incidents.values()].find((i) => i.workspaceId === ws && i.correlationKey === key && i.state !== "resolved" && i.updatedAt >= sinceMs);
    },
    async saveIncident(inc) { incidents.set(`${inc.workspaceId}:${inc.id}`, structuredClone(inc)); return structuredClone(inc); },
    async getRunbookStat(ws, skill) { return stats.get(`${ws}:${skill}`); },
    async listRunbookStats(ws) { return [...stats.values()].filter((s) => s.workspaceId === ws); },
    async saveRunbookStat(stat) { stats.set(`${stat.workspaceId}:${stat.runbookSkill}`, structuredClone(stat)); return structuredClone(stat); },
    async savePatrolRun(run) { patrols.unshift(structuredClone(run)); return structuredClone(run); },
    async listPatrolRuns(ws, limit = 20) { return patrols.filter((p) => p.workspaceId === ws).slice(0, limit).map((p) => structuredClone(p)); },
    async getEmergencyStop(ws) { return estop.get(ws); },
    async saveEmergencyStop(state) { estop.set(state.workspaceId, structuredClone(state)); return structuredClone(state); },
  };
  return store;
}

function makeConfig() {
  const configRepo = memoryConfig();
  return createConfiguration({
    definitions: [],
    repository: configRepo,
    secrets: sealedSecrets(configRepo, Buffer.alloc(32)),
    deployment: { values: new Map(), unknown: [] },
  });
}

function ownerCtx(): ExecutionContext {
  return {
    workspace: "default",
    role: "owner",
    actor: { kind: "person", id: "ada", name: "Ada" },
    channel: "http",
    requestId: "req-ada-1",
    scopes: ["read", "write", "admin"],
  };
}

function makeSnapshot(overrides: {
  totalFailed?: number;
  totalQueued?: number;
  diskUsed?: number;
  diskTotal?: number;
} = {}): MonitoringHealthSnapshot {
  const totalBytes = overrides.diskTotal ?? 1_000_000_000;
  const usedBytes = overrides.diskUsed ?? 300_000_000;
  return {
    status: "ok",
    ready: true,
    version: "0.1.0",
    roles: ["api", "worker"],
    database: { engine: "sqlite", state: "up", pingSeconds: 0.001 },
    storage: {
      kind: "local",
      state: "up",
      disk: { totalBytes, usedBytes, availableBytes: Math.max(0, totalBytes - usedBytes), usageRatio: usedBytes / totalBytes },
    },
    bus: { kind: "memory", state: "up" },
    worker: { state: "running" },
    queues: {
      totalQueued: overrides.totalQueued ?? 0,
      totalRunning: 0,
      totalRetrying: 0,
      totalFailed: overrides.totalFailed ?? 0,
      byQueue: [],
    },
    outbox: { undispatched: 0, lagSeconds: 0 },
    tls: { certificates: [] },
    services: { covers: "not_configured", recording: "not_configured", media: "not_configured" },
    sessions: { collaborationRooms: 0, collaborationParticipants: 0, websockets: { live: 0, collaboration: 0, other: 0 } },
    process: { uptimeSeconds: 100, residentMemoryBytes: 0, heapUsedBytes: 0, heapTotalBytes: 0, eventLoopLagSeconds: { p50: 0, p90: 0, p99: 0 } },
    metricsEndpointEnabled: false,
  };
}

test("Finding #7: recordedFirst fails closed BEFORE mutating emergency stop state when audit is unavailable", async () => {
  let saveCalls = 0;
  const repo = {
    getEmergencyStop: async () => undefined,
    saveEmergencyStop: async (state: EmergencyStopState) => {
      saveCalls++;
      return state;
    },
  } as unknown as AiopsRepository;

  const configuration = makeConfig();

  // No `audit` repository bound: recordedFirst callers MUST fail before saveEmergencyStop runs.
  const service = aiopsService({
    repository: repo,
    configuration,
  });

  const delegatedAdminCtx: ExecutionContext = {
    workspace: "default",
    role: "owner",
    actor: { kind: "person", id: "ada", name: "Ada" },
    delegation: { client: "ops-cli", name: "Ops CLI", grant: "g-1", administer: true },
    channel: "http",
    requestId: "req-unrecorded-1",
    scopes: ["read", "write", "admin"],
  };

  const activateCap = service.capabilities.find((c) => c.definition.id === aiopsCapabilities.emergencyStopActivate.id)!;
  const liftCap = service.capabilities.find((c) => c.definition.id === aiopsCapabilities.emergencyStopLift.id)!;

  await assert.rejects(
    async () => activateCap.run({ reason: "Incident test" }, delegatedAdminCtx),
    (err: unknown) => err instanceof Unrecorded && err.changed === false,
  );
  assert.equal(saveCalls, 0, "emergencyStopActivate must not mutate DB before audit availability check");

  await assert.rejects(
    async () => liftCap.run({ note: "Cleared" }, delegatedAdminCtx),
    (err: unknown) => err instanceof Unrecorded && err.changed === false,
  );
  assert.equal(saveCalls, 0, "emergencyStopLift must not mutate DB before audit availability check");
});

test("Owner Decision A4: admin.incident.remediate executes real capability, runs live post-verification probe, and cannot be spoofed in production", async () => {
  const repo = memoryAiopsRepo();
  const configuration = makeConfig();
  let failedCount = 2;
  const executed: { cap: string; input: Record<string, unknown> }[] = [];

  const registry = {
    async execute(cap: string, input: Record<string, unknown>) {
      executed.push({ cap, input });
      if (cap === "admin.task.retry") {
        failedCount = Math.max(0, failedCount - 1);
        return { id: input.id, state: "queued" };
      }
      if (cap === "outbound.message.test") {
        throw new WorkspaceError("not_configured", "No outbound mail route is configured.");
      }
      return {};
    },
  } as unknown as CapabilityRegistry;

  const tasks = {
    async list() {
      return failedCount > 0
        ? Array.from({ length: failedCount }, (_, idx) => ({ id: `task-fail-${idx + 1}`, state: "failed" }))
        : [];
    },
  } as unknown as Tasks;

  const audit = { add: async () => undefined } as unknown as AuditRepository;
  const service = aiopsService({
    repository: repo,
    configuration,
    audit,
    capabilities: () => registry,
    tasks,
    monitoring: { snapshot: async () => makeSnapshot({ totalFailed: failedCount }) },
    testing: false, // Production mode: verificationOutcome cannot fake recovery!
  });

  const correlate = service.capabilities.find((c) => c.definition.id === aiopsCapabilities.incidentCorrelate.id)!;
  const remediate = service.capabilities.find((c) => c.definition.id === aiopsCapabilities.incidentRemediate.id)!;
  const ctx = ownerCtx();

  // 1. Queue incident: real `admin.task.retry` dispatches for both failed tasks, live probe verifies 2 -> 0!
  const qInc = await correlate.run({
    signals: [{ kind: "queue.depth_high", title: "2 dead-letter tasks", severity: "p1" }],
  }, ctx) as { incident: Incident };
  const qRes = await remediate.run({
    id: qInc.incident.id,
    stepId: "queues.retry-stalled",
    confirmed: true,
  }, ctx) as IncidentRemediationResult;

  assert.equal(executed.filter((e) => e.cap === "admin.task.retry").length, 2, "must dispatch admin.task.retry for each failed task");
  assert.equal(qRes.verified, true, "live queue probe must verify recovery after failed count drops to 0");
  assert.equal(qRes.incident.state, "mitigated");
  assert.match(qRes.verificationSummary, /0 failed \(was 2\)/);

  // 2. Mail incident in production mode: even if caller passes verificationOutcome: "pass",
  // real `outbound.message.test` executes, fails (`not_configured`), and proposes next runbook step!
  const mInc = await correlate.run({
    signals: [{ kind: "mail.bounce_spike", title: "Outbound mail bounces", severity: "p0" }],
  }, ctx) as { incident: Incident };
  const mRes = await remediate.run({
    id: mInc.incident.id,
    stepId: "mail.restore-dns-dkim",
    confirmed: true,
    verificationOutcome: "pass",
  }, ctx) as IncidentRemediationResult;

  assert.ok(executed.some((e) => e.cap === "outbound.message.test"), "must dispatch outbound.message.test");
  assert.equal(mRes.verified, false, "production mode must NEVER fake verified=true when capability fails");
  assert.equal(mRes.incident.state, "investigating");
  assert.match(mRes.action.error ?? "", /no outbound mail route|not configured/i);
  assert.match(mRes.fallbackNextStep ?? "", /mail\.renew-tls-cert/, "must propose next runbook step on failure");
});

test("Owner Decision A4: daily patrol reads real ports, computes disk projection from persisted runs, notifies predictions, and Emergency Stop emits live event + P0 notice", async () => {
  const repo = memoryAiopsRepo();
  const configuration = makeConfig();
  const publishedEvents: { type: string; data: unknown }[] = [];
  const notified: { kind?: string; level?: string; recipients: string[]; key: string }[] = [];
  let clockMs = Date.UTC(2026, 11, 1, 8, 0, 0);
  let diskUsed = 500_000_000;

  const events = {
    subscribe() {},
    async publish(_ctx: ExecutionContext, type: string, data: unknown) {
      publishedEvents.push({ type, data });
    },
  } as unknown as Events;

  const notifications = {
    catalog() {},
    async notify(_ctx: ExecutionContext, req: { key: string; recipients: string[]; attention?: { kind?: string; level?: string } }) {
      notified.push({ kind: req.attention?.kind, level: req.attention?.level, recipients: req.recipients, key: req.key });
      return { told: req.recipients };
    },
    async withdraw() {},
  } as unknown as Notifications;

  const adminPrivileges = {
    privilege: (id: string) => ({ id }),
    isUnrestrictedAdmin: async () => true,
    myStanding: async () => ({ isUnrestrictedAdmin: true, hasAnyAdminAccess: true, orgWidePrivileges: [], departmentPrivileges: [] }),
    scopeForPrivileges: async () => ({ mode: "organization" }),
    whoCan: async () => ({ holders: [{ userId: "ada", scopeKind: "organization", via: [{ source: "direct" }] }] }),
  };

  const service = aiopsService({
    repository: repo,
    configuration,
    adminPrivileges: adminPrivileges as never,
    events,
    notifications,
    audit: { add: async () => undefined } as unknown as AuditRepository,
    monitoring: { snapshot: async () => makeSnapshot({ diskUsed, diskTotal: 1_000_000_000 }) },
    backupStatus: {
      latestBackup: async () => ({ ageHours: 12, lastBackupAt: clockMs - 12 * 3_600_000, held: false, source: "backup_manifest" }),
      listWorkspaces: async () => ["default"],
    },
    automationHealth: () => ({
      summary: async () => ({ failedFlows: 2, syncErrors: 1, failingFlowIds: ["flow-1"] }),
    }),
    modelsHealth: () => ({
      health: async () => ({ spentMicros: 90_000_000, limitMicros: 100_000_000, usageRatio: 0.9, degradedProviders: 0, totalConnections: 1, unhealthyConnectionIds: [] }),
    }),
    now: () => clockMs,
  });

  // Run 1 via scheduled patrol: persists disk sample (500 MB / 1 GB) and reads real ports (no hardcoded 6h / 0 / 0.25!).
  const firstRun = await service.runScheduledPatrol();
  assert.equal(firstRun.ran, 1);
  assert.equal(firstRun.skipped, 0);

  // Advance clock by 2 days & grow disk by 100 MB (50 MB/day -> 400 MB remaining = ~8 days!)
  clockMs += 2 * 24 * 60 * 60_000;
  diskUsed = 600_000_000;

  const secondRun = await service.runScheduledPatrol();
  assert.equal(secondRun.ran, 1);

  const runs = await repo.listPatrolRuns("default", 5);
  const latest = runs[0];
  assert.equal(latest.checks.find((c) => c.id === "patrol.backups")?.detail?.backupAgeHours, 12);
  assert.equal(latest.checks.find((c) => c.id === "patrol.flows")?.detail?.failedFlows, 2);
  assert.equal(latest.checks.find((c) => c.id === "patrol.data_sync")?.detail?.syncErrors, 1);
  assert.equal(latest.checks.find((c) => c.id === "patrol.models_budget")?.detail?.budgetUsageRatio, 0.9);
  const diskPred = latest.predictions.find((p) => p.kind === "disk_full");
  assert.ok(diskPred, "must project disk_full date from persisted historical patrol runs without synthetic diskSamples");
  assert.equal(diskPred.daysRemaining, 8);
  assert.ok(
    notified.some((n) => n.kind === "admin.patrol.prediction" && n.recipients.includes("ada")),
    "must emit admin.patrol.prediction notification to privilege holders",
  );

  // Emergency Stop activate -> live event + P0 admin.emergencystop notification + scheduled patrol skips workspace!
  const activateCap = service.capabilities.find((c) => c.definition.id === aiopsCapabilities.emergencyStopActivate.id)!;
  const liftCap = service.capabilities.find((c) => c.definition.id === aiopsCapabilities.emergencyStopLift.id)!;
  await activateCap.run({ reason: "Unit test stop" }, ownerCtx());

  assert.ok(
    publishedEvents.some((e) => e.type === aiopsEvents.emergencyStopChanged.type && (e.data as { active?: boolean }).active === true),
    "activate must publish admin.emergencystop.changed event",
  );
  assert.ok(
    notified.some((n) => n.kind === "admin.emergencystop" && n.level === "P0"),
    "activate must emit P0 admin.emergencystop notification",
  );

  const skippedRun = await service.runScheduledPatrol();
  assert.equal(skippedRun.ran, 0);
  assert.equal(skippedRun.skipped, 1, "scheduled patrol must skip workspace while Emergency Stop is active");

  await liftCap.run({ note: "Cleared" }, ownerCtx());
  assert.ok(
    publishedEvents.some((e) => e.type === aiopsEvents.emergencyStopChanged.type && (e.data as { active?: boolean }).active === false),
    "lift must publish admin.emergencystop.changed event",
  );
});
