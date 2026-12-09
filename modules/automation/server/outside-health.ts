import { randomUUID } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { administers } from "@open-workspace/core/organization";
import {
  BREAKER_STATES,
  computeAverageLatencyMs,
  computeErrorRate,
  CREDENTIAL_ISSUE_KINDS,
  OUTSIDE_HEALTH_CAPABILITIES,
  OUTSIDE_HEALTH_EVENTS,
  outsideConnectionHealthViewSchema,
  outsideContactSchema,
  type BreakerState,
  type CredentialIssueKind,
  type OutsideConnectionHealth,
  type OutsideConnectionHealthView,
  type OutsideContact,
} from "@open-workspace/core/outside-health-telemetry";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { AiopsSignalIngestionPort } from "@open-workspace/server-core/aiops";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import {
  defaultOutsideConnectionHealth,
  memoryOutsideHealthTelemetry,
  type OutsideHealthTelemetryRepository,
} from "@open-workspace/server-core/outside-health-telemetry";
import type { AutomationRepository } from "./repository.ts";
import type { EngineWait } from "./runner.ts";

/*
 * Part Y.6 (BP79; XSY-BP-006, XSY-BP-AT-04):
 * Health of Outside Paths, Per-Connection Circuit Breakers, Stewards & Display-Only Outside Contacts.
 *
 * - Tracks rolling error rate, average latency, consecutive failures, credential issues
 *   (`refused_signin`, `oauth_refresh_error`, `aging_key`), overdue callbacks, and sync lag per connection.
 * - Atomic per-connection circuit breaker state machine (`closed` -> `open` -> `half_open` -> `closed`):
 *   - Opening holds affected flow runs cleanly in `outside_breaker_held_runs` instead of hammering the
 *     failing endpoint or failing runs permanently.
 *   - Groups signals into EXACTLY ONE AIOps incident per connection (`ops-outside-connections` runbook)
 *     routed to declared steward(s) and `automation.connections.manage` holders, carrying optional
 *     display-only outside contact details — STRICTLY NEVER auto-emailing outside contacts!
 *   - On recovery probe success, atomically closes the breaker, appends a recovery note to the incident,
 *     and automatically resumes all held flow runs.
 * - Strict authorization: non-admins without `automation.connections.manage` / ops view / steward
 *   membership cannot inspect health or mutate stewards/breakers; `activeIncidentId` is stripped for
 *   callers lacking ops view privilege.
 */

const allChannels = ["http", "mcp", "cli", "automation"] as const;
const adminChannels = ["http", "cli"] as const;
const nonempty: JsonSchema = { type: "string", minLength: 1 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };

export const outsideHealthEvents: readonly EventDefinition[] = [
  {
    type: OUTSIDE_HEALTH_EVENTS.breakerOpened,
    version: 1,
    resource: "automation.connection",
    description: "A per-connection circuit breaker opened after reaching its consecutive failure threshold, holding affected flow runs and correlating into one ops-outside-connections AIOps incident.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["connectionId", "consecutiveFailures", "failureThreshold", "openDurationMs", "openedAt", "nextProbeAt", "credentialIssueKind", "stewardUserIds"],
      properties: {
        connectionId: nonempty,
        connectionName: { type: "string" },
        consecutiveFailures: nonNegInt,
        failureThreshold: { type: "integer", minimum: 1 },
        openDurationMs: { type: "integer", minimum: 100 },
        openedAt: nonNegInt,
        nextProbeAt: nonNegInt,
        credentialIssueKind: { type: "string", enum: [...CREDENTIAL_ISSUE_KINDS] },
        lastError: { type: "string" },
        stewardUserIds: { type: "array", items: nonempty },
        activeIncidentId: nonempty,
      },
    },
  },
  {
    type: OUTSIDE_HEALTH_EVENTS.breakerClosed,
    version: 1,
    resource: "automation.connection",
    description: "A per-connection circuit breaker closed after a successful recovery probe or administrative reset, resuming all held flow runs for that connection.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["connectionId", "closedAt", "resumedRunsCount", "reason"],
      properties: {
        connectionId: nonempty,
        connectionName: { type: "string" },
        closedAt: nonNegInt,
        resumedRunsCount: nonNegInt,
        reason: nonempty,
        previousIncidentId: nonempty,
      },
    },
  },
];

export interface ProbeConnectionResult {
  ok: boolean;
  status?: number;
  latencyMs?: number;
  error?: string;
  credentialIssueKind?: CredentialIssueKind;
}

export interface OutsideHealthServiceOptions {
  repository?: OutsideHealthTelemetryRepository;
  automationRepository?: AutomationRepository;
  events: Events;
  notifications?: Notifications;
  aiopsSignals?: () => AiopsSignalIngestionPort | undefined;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  memberships?: Pick<Memberships, "groupsOf" | "listMembersForReview">;
  runner?: () => { wake(workspace: string, run: string): Promise<unknown> } | undefined;
  canProbeConnection?: (
    workspaceId: string,
    connectionId: string,
  ) => Promise<{ probeable: true } | { probeable: false; code: "not_enabled" | "not_configured"; reason: string }>;
  probeConnection?: (
    workspaceId: string,
    connectionId: string,
    context: ExecutionContext,
  ) => Promise<ProbeConnectionResult | undefined>;
  testing?: boolean;
  now?: () => number;
}

export interface GetHealthInput {
  connectionId: string;
}

export interface ListHealthInput {
  breakerState?: BreakerState;
  credentialIssueKind?: CredentialIssueKind;
  includeUnrecorded?: boolean;
  limit?: number;
}

export interface ConfigureStewardCapInput {
  connectionId: string;
  stewardUserIds?: string[];
  stewardGroupIds?: string[];
  outsideContact?: OutsideContact | null;
  failureThreshold?: number;
  openDurationMs?: number;
}

export interface RecordObservationCapInput {
  connectionId: string;
  ok: boolean;
  latencyMs?: number;
  error?: string;
  credentialIssueKind?: CredentialIssueKind;
  overdueCallbackCount?: number;
  overdueCallbackDelta?: number;
  syncLagMs?: number;
}

export interface ProbeHealthCapInput {
  connectionId: string;
  force?: boolean;
  /** Test-only override honored strictly when server runs with WORKSPACE_TESTING=1 and no live probe endpoint overrides it. */
  simulatedOutcome?: "ok" | "error";
  simulatedError?: string;
  simulatedLatencyMs?: number;
}

export interface ResetBreakerCapInput {
  connectionId: string;
  reason?: string;
}

interface ConnectionMeta {
  id: string;
  name: string;
  kind: "flow_connection" | "connector" | "data_connection" | "unknown";
}

function assertNonGuest(context: ExecutionContext): void {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot access outside connection health.");
  }
}

export function createOutsideHealthService(options: OutsideHealthServiceOptions) {
  const repository = options.repository ?? memoryOutsideHealthTelemetry();
  const { automationRepository, events, notifications, aiopsSignals, adminPrivileges, memberships, testing = false } = options;
  const now = options.now ?? Date.now;

  async function hasPrivilege(context: ExecutionContext, privileges: readonly string[]): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "guest") return false;
    if (context.delegation && !context.delegation.administer) return false;
    if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
    const svc = adminPrivileges?.();
    if (svc) {
      if (await svc.isUnrestrictedAdmin(context)) return true;
      const scope = await svc.scopeForPrivileges(context, [...privileges]);
      return scope?.mode === "organization";
    }
    return administers(context.role) || context.scopes.includes("admin");
  }

  const canManageConnections = (context: ExecutionContext) =>
    hasPrivilege(context, ["automation.connections.manage"]);

  const canViewOpsIncidents = (context: ExecutionContext) =>
    hasPrivilege(context, ["ops.aiops.view", "admin.incidents.manage"]);

  async function isStewardOf(context: ExecutionContext, health: OutsideConnectionHealth | undefined): Promise<boolean> {
    if (!health) return false;
    if (context.role === "guest" || context.actor.kind === "service") return false;
    if (context.delegation && !context.delegation.administer) return false;
    if (health.stewardUserIds.includes(context.actor.id)) return true;
    if (health.stewardGroupIds.length > 0 && memberships?.groupsOf) {
      const userGroups = await memberships.groupsOf(context.workspace, context.actor.id).catch((): string[] => []);
      if (health.stewardGroupIds.some((gid) => userGroups.includes(gid))) return true;
    }
    return false;
  }

  async function resolveStewardUsers(
    workspaceId: string,
    health: OutsideConnectionHealth,
  ): Promise<{ userIds: string[]; stewards: { userId: string; name?: string }[] }> {
    const idSet = new Set<string>();
    const nameById = new Map<string, string>();
    const members = memberships?.listMembersForReview
      ? await memberships.listMembersForReview(workspaceId).catch(() => undefined)
      : undefined;
    if (members !== undefined) {
      const activeIds = new Set<string>();
      for (const m of members) {
        if (m.state === "active") {
          activeIds.add(m.userId);
          nameById.set(m.userId, m.name);
        }
      }
      for (const uid of health.stewardUserIds) {
        const trimmed = uid.trim();
        if (trimmed && activeIds.has(trimmed)) idSet.add(trimmed);
      }
      if (health.stewardGroupIds.length > 0 && memberships?.groupsOf) {
        const groupSet = new Set(health.stewardGroupIds);
        for (const m of members) {
          if (m.state !== "active" || idSet.has(m.userId)) continue;
          const groups = await memberships.groupsOf(workspaceId, m.userId).catch((): string[] => []);
          if (groups.some((gid) => groupSet.has(gid))) idSet.add(m.userId);
        }
      }
    } else {
      for (const uid of health.stewardUserIds) {
        const trimmed = uid.trim();
        if (trimmed) idSet.add(trimmed);
      }
    }
    const userIds = [...idSet];
    return {
      userIds,
      stewards: userIds.map((userId) => ({
        userId,
        ...(nameById.get(userId) ? { name: nameById.get(userId)! } : {}),
      })),
    };
  }

  async function resolveConnectionMeta(workspaceId: string, connectionId: string): Promise<ConnectionMeta> {
    if (!automationRepository) return { id: connectionId, name: connectionId, kind: "unknown" };
    const conn = await automationRepository.connection(workspaceId, connectionId).catch(() => undefined);
    if (conn) return { id: conn.id, name: conn.name, kind: "flow_connection" };
    const connector = await automationRepository.connector(workspaceId, connectionId).catch(() => undefined);
    if (connector) return { id: connector.id, name: connector.name, kind: "connector" };
    const dataConn = await automationRepository.dataConnection(workspaceId, connectionId).catch(() => undefined);
    if (dataConn) return { id: dataConn.id, name: dataConn.name, kind: "data_connection" };
    return { id: connectionId, name: connectionId, kind: "unknown" };
  }

  async function allWorkspaceConnections(workspaceId: string): Promise<Map<string, ConnectionMeta>> {
    const map = new Map<string, ConnectionMeta>();
    if (!automationRepository) return map;
    const [conns, connectors, dataConns] = await Promise.all([
      automationRepository.connections(workspaceId).catch(() => []),
      automationRepository.connectors(workspaceId).catch(() => []),
      automationRepository.dataConnections(workspaceId).catch(() => []),
    ]);
    for (const c of conns) map.set(c.id, { id: c.id, name: c.name, kind: "flow_connection" });
    for (const c of connectors) if (!map.has(c.id)) map.set(c.id, { id: c.id, name: c.name, kind: "connector" });
    for (const c of dataConns) if (!map.has(c.id)) map.set(c.id, { id: c.id, name: c.name, kind: "data_connection" });
    return map;
  }

  async function toView(
    health: OutsideConnectionHealth,
    includeIncidentId: boolean,
    metaMap?: Map<string, ConnectionMeta>,
    heldMap?: Map<string, number>,
  ): Promise<OutsideConnectionHealthView> {
    const meta = metaMap?.get(health.connectionId) ?? await resolveConnectionMeta(health.workspaceId, health.connectionId);
    const heldCount = heldMap
      ? (heldMap.get(health.connectionId) ?? 0)
      : ((await repository.countActiveHeldRuns(health.workspaceId, health.connectionId)).get(health.connectionId) ?? 0);
    const { stewards } = await resolveStewardUsers(health.workspaceId, health);
    const view: OutsideConnectionHealthView = {
      ...health,
      connectionName: meta.name,
      connectionKind: meta.kind,
      errorRate: computeErrorRate(health.rollingSuccessCount, health.rollingErrorCount),
      averageLatencyMs: computeAverageLatencyMs(health.rollingLatencySumMs, health.rollingLatencyCount),
      heldRunsCount: heldCount,
      stewards,
      outsideContactAutoEmailDisabled: true,
    };
    if (!includeIncidentId) {
      delete view.activeIncidentId;
    }
    return view;
  }

  /** Resumes every held run for a recovered connection via `runner.wake` (deduplicated by `flowRunId`). */
  async function resumeHeldRuns(workspaceId: string, connectionId: string, at: number): Promise<number> {
    const claimed = await repository.claimResumableHeldRuns(workspaceId, connectionId, at);
    if (!claimed.length) return 0;
    const uniqueRunIds = [...new Set(claimed.map((held) => held.flowRunId))];
    const runner = options.runner?.();
    if (runner) {
      for (const flowRunId of uniqueRunIds) {
        await runner.wake(workspaceId, flowRunId).catch(() => undefined);
      }
    }
    return uniqueRunIds.length;
  }

  /**
   * Opens/correlates EXACTLY ONE AIOps incident (`ops-outside-connections`) per connection,
   * notifies stewards & `automation.connections.manage` holders, and STRICTLY NEVER emails
   * the optional outside contact.
   */
  async function handleBreakerOpened(
    context: ExecutionContext,
    health: OutsideConnectionHealth,
    at: number,
  ): Promise<string | undefined> {
    const meta = await resolveConnectionMeta(context.workspace, health.connectionId);
    const { userIds: stewardUserIds } = await resolveStewardUsers(context.workspace, health);
    const heldCount = (await repository.countActiveHeldRuns(context.workspace, health.connectionId)).get(health.connectionId) ?? 0;

    let incidentId = health.activeIncidentId;
    const contactLine = health.outsideContact?.name || health.outsideContact?.email
      ? ` Display-only outside contact (manual outreach only — never auto-emailed): ${[health.outsideContact.name, health.outsideContact.email, health.outsideContact.note].filter(Boolean).join(" · ")}.`
      : "";
    const credLine = health.credentialIssueKind !== "none"
      ? ` Credential issue: ${health.credentialIssueKind}.`
      : "";

    const aiops = aiopsSignals?.();
    if (aiops) {
      try {
        const correlated = await aiops.correlateSystemSignal(context.workspace, {
          kind: "outside_connection.breaker_opened",
          component: "outside.connection",
          correlationKey: `outside.connection:${health.connectionId}`,
          requiredPrivilege: "automation.connections.manage",
          severity: "p1",
          source: "automation.outside_health",
          occurredAt: at,
          title: `Outside connection circuit breaker opened: ${meta.name}`,
          summary: `Circuit breaker for ${meta.name} (${health.connectionId}) opened after ${health.consecutiveFailures}/${health.failureThreshold} consecutive failures.${credLine}${health.lastError ? ` Last error: ${health.lastError}.` : ""} Affected flow runs are held until recovery.${contactLine}`,
          metrics: {
            consecutiveFailures: health.consecutiveFailures,
            failureThreshold: health.failureThreshold,
            errorRate: computeErrorRate(health.rollingSuccessCount, health.rollingErrorCount),
            averageLatencyMs: computeAverageLatencyMs(health.rollingLatencySumMs, health.rollingLatencyCount),
            heldRunsCount: heldCount,
            overdueCallbackCount: health.overdueCallbackCount,
            ...(health.syncLagMs !== undefined ? { syncLagMs: health.syncLagMs } : {}),
          },
          details: {
            connectionId: health.connectionId,
            connectionName: meta.name,
            breakerState: "open",
            runbookSkill: "ops-outside-connections",
            credentialIssueKind: health.credentialIssueKind,
            stewardUserIds,
            stewardGroupIds: health.stewardGroupIds,
            heldRunsCount: heldCount,
            ...(health.outsideContact ? { outsideContact: health.outsideContact, outsideContactAutoEmailDisabled: true } : {}),
          },
        });
        incidentId = correlated.incidentId;
        await repository.setActiveIncident(context.workspace, health.connectionId, incidentId, at);
      } catch {
        // Incident ingestion failure must never prevent breaker isolation or event emission.
      }
    }

    // Notify declared internal stewards directly in-app if AIOps was unavailable; NEVER email outside contacts!
    if (!aiops && notifications && stewardUserIds.length > 0) {
      await notifications.notify(context, {
        recipients: stewardUserIds,
        includeActor: true,
        app: "automation",
        category: "alert",
        key: `automation.breaker.opened:${health.connectionId}:${health.openedAt ?? at}`,
        title: {
          id: "automation.breaker.openedTitle",
          params: { connection: meta.name },
        },
        body: {
          id: "automation.breaker.openedBody",
          params: {
            connection: meta.name,
            failures: String(health.consecutiveFailures),
            contact: [health.outsideContact?.name, health.outsideContact?.email].filter(Boolean).join(" · ") || "none",
          },
        },
        link: "/#/admin/p/automation.connections",
        resource: { type: "automation.connection", id: health.connectionId },
        urgency: "high",
      }).catch(() => undefined);
    }

    await events.publish(context, OUTSIDE_HEALTH_EVENTS.breakerOpened, {
      connectionId: health.connectionId,
      connectionName: meta.name,
      consecutiveFailures: health.consecutiveFailures,
      failureThreshold: health.failureThreshold,
      openDurationMs: health.openDurationMs,
      openedAt: health.openedAt ?? at,
      nextProbeAt: health.nextProbeAt ?? (at + health.openDurationMs),
      credentialIssueKind: health.credentialIssueKind,
      ...(health.lastError ? { lastError: health.lastError } : {}),
      stewardUserIds,
      ...(incidentId ? { activeIncidentId: incidentId } : {}),
    }, { subject: health.connectionId });

    return incidentId;
  }

  async function handleBreakerClosed(
    context: ExecutionContext,
    connectionId: string,
    previousIncidentId: string | undefined,
    reason: string,
    at: number,
  ): Promise<number> {
    const meta = await resolveConnectionMeta(context.workspace, connectionId);
    const resumedRunsCount = await resumeHeldRuns(context.workspace, connectionId, at);

    if (previousIncidentId) {
      await aiopsSignals?.()?.appendSystemNote?.(
        context.workspace,
        previousIncidentId,
        `Circuit breaker closed for ${meta.name} (${reason}); resumed ${resumedRunsCount} held flow run(s).`,
        { resolve: true },
      ).catch(() => undefined);
    }

    await events.publish(context, OUTSIDE_HEALTH_EVENTS.breakerClosed, {
      connectionId,
      connectionName: meta.name,
      closedAt: at,
      resumedRunsCount,
      reason,
      ...(previousIncidentId ? { previousIncidentId } : {}),
    }, { subject: connectionId });

    return resumedRunsCount;
  }

  /**
   * Internal observation hook used by `connections.ts`, `connectors.ts`, and `automation.health.recordObservation`.
   */
  async function recordInternalObservation(
    context: ExecutionContext,
    input: {
      connectionId: string;
      ok: boolean;
      latencyMs?: number;
      error?: string;
      credentialIssueKind?: CredentialIssueKind;
      overdueCallbackCount?: number;
      overdueCallbackDelta?: number;
      syncLagMs?: number;
      isProbe?: boolean;
    },
  ): Promise<{
    health: OutsideConnectionHealth;
    openedNow: boolean;
    closedNow: boolean;
    resumedRunsCount: number;
    incidentId?: string;
  }> {
    const at = now();
    const res = await repository.recordObservationAtomic({
      workspaceId: context.workspace,
      connectionId: input.connectionId,
      ok: input.ok,
      ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.credentialIssueKind !== undefined ? { credentialIssueKind: input.credentialIssueKind } : {}),
      ...(input.overdueCallbackCount !== undefined ? { overdueCallbackCount: input.overdueCallbackCount } : {}),
      ...(input.overdueCallbackDelta !== undefined ? { overdueCallbackDelta: input.overdueCallbackDelta } : {}),
      ...(input.syncLagMs !== undefined ? { syncLagMs: input.syncLagMs } : {}),
      ...(input.isProbe ? { isProbe: true } : {}),
      at,
    });

    let incidentId = res.health.activeIncidentId;
    let resumedRunsCount = 0;

    if (res.openedNow) {
      incidentId = await handleBreakerOpened(context, res.health, at);
    } else if (res.closedNow) {
      resumedRunsCount = await handleBreakerClosed(
        context,
        input.connectionId,
        res.previousIncidentId,
        input.isProbe ? "recovery probe succeeded" : "connection recovered",
        at,
      );
    }

    const latest = (await repository.getHealth(context.workspace, input.connectionId)) ?? res.health;
    return {
      health: latest,
      openedNow: res.openedNow,
      closedNow: res.closedNow,
      resumedRunsCount,
      ...(incidentId ? { incidentId } : {}),
    };
  }

  /**
   * Pre-call gate for flow steps (`connections.ts` & `connectors.ts`).
   * Returns `{ allow: true, isProbe }` when the call may proceed, or `{ allow: false, wait }` when
   * the circuit breaker is `open` (or a probe is already in flight) and the run has been held cleanly
   * in `outside_breaker_held_runs`.
   */
  async function checkBeforeFlowCall(
    workspaceId: string,
    connectionId: string,
    connectionName: string,
    runId: string,
    taskId?: string,
  ): Promise<{ allow: true; isProbe: boolean } | { allow: false; wait: EngineWait }> {
    const at = now();
    const reason = `Circuit breaker is open for ${connectionName}; flow run is held until the connection recovers.`;
    const gate = await repository.evaluateFlowGateAtomic({
      workspaceId,
      connectionId,
      heldRunId: randomUUID(),
      flowRunId: runId,
      ...(taskId ? { taskId } : {}),
      reason,
      at,
    });
    if (gate.allow) {
      return { allow: true, isProbe: gate.isProbe };
    }
    const wait: EngineWait = {
      for: "breaker",
      connection: connectionId,
      reason,
      ...(gate.nextProbeAt !== undefined ? { until: gate.nextProbeAt } : {}),
      came: async () => {
        const current = await repository.getHealth(workspaceId, connectionId);
        return !current || current.breakerState === "closed";
      },
    };
    return { allow: false, wait };
  }

  // ---------------------------------------------------------------------------
  // Capability Handlers
  // ---------------------------------------------------------------------------

  async function getHealth(context: ExecutionContext, input: GetHealthInput): Promise<OutsideConnectionHealthView> {
    assertNonGuest(context);
    const connectionId = input.connectionId?.trim();
    if (!connectionId) throw new WorkspaceError("invalid_input", "connectionId is required.");

    const existing = await repository.getHealth(context.workspace, connectionId);
    const canManage = await canManageConnections(context);
    const canViewOps = await canViewOpsIncidents(context);
    const steward = await isStewardOf(context, existing);
    if (!canManage && !canViewOps && !steward) {
      throw new WorkspaceError(
        "forbidden",
        "Reading outside connection health requires automation.connections.manage, ops incident view privilege, or steward assignment on this connection.",
      );
    }

    const record = existing ?? defaultOutsideConnectionHealth(context.workspace, connectionId, now());
    return toView(record, canViewOps);
  }

  async function listHealth(
    context: ExecutionContext,
    input: ListHealthInput = {},
  ): Promise<{ connections: OutsideConnectionHealthView[] }> {
    assertNonGuest(context);
    const canManage = await canManageConnections(context);
    const canViewOps = await canViewOpsIncidents(context);
    const canViewAll = canManage || canViewOps;

    const limit = Math.max(1, Math.min(500, input.limit ?? 200));
    const stored = await repository.listHealth(context.workspace, {
      ...(input.breakerState ? { breakerState: input.breakerState } : {}),
      ...(input.credentialIssueKind ? { credentialIssueKind: input.credentialIssueKind } : {}),
      limit,
    });

    let records: OutsideConnectionHealth[];
    if (canViewAll) {
      records = [...stored];
      if (input.includeUnrecorded !== false && !input.breakerState && !input.credentialIssueKind) {
        const seen = new Set(stored.map((r) => r.connectionId));
        const metaMap = await allWorkspaceConnections(context.workspace);
        const at = now();
        for (const id of metaMap.keys()) {
          if (!seen.has(id)) {
            records.push(defaultOutsideConnectionHealth(context.workspace, id, at));
          }
        }
      }
      records = records.slice(0, limit);
    } else {
      const mine: OutsideConnectionHealth[] = [];
      for (const h of stored) {
        if (await isStewardOf(context, h)) mine.push(h);
      }
      if (mine.length === 0) {
        throw new WorkspaceError(
          "forbidden",
          "Listing outside connection health requires automation.connections.manage, ops incident view privilege, or steward assignment.",
        );
      }
      records = mine.slice(0, limit);
    }

    const [metaMap, heldMap] = await Promise.all([
      allWorkspaceConnections(context.workspace),
      repository.countActiveHeldRuns(context.workspace),
    ]);
    const views = await Promise.all(records.map((r) => toView(r, canViewOps, metaMap, heldMap)));
    return { connections: views };
  }

  async function configureSteward(
    context: ExecutionContext,
    input: ConfigureStewardCapInput,
  ): Promise<OutsideConnectionHealthView> {
    assertNonGuest(context);
    if (!(await canManageConnections(context))) {
      throw new WorkspaceError(
        "forbidden",
        "Configuring connection stewards and circuit-breaker thresholds requires automation.connections.manage privilege.",
      );
    }
    const connectionId = input.connectionId?.trim();
    if (!connectionId) throw new WorkspaceError("invalid_input", "connectionId is required.");
    if (input.failureThreshold !== undefined && (!Number.isInteger(input.failureThreshold) || input.failureThreshold < 1 || input.failureThreshold > 100)) {
      throw new WorkspaceError("invalid_input", "failureThreshold must be an integer between 1 and 100.");
    }
    if (input.openDurationMs !== undefined && (!Number.isInteger(input.openDurationMs) || input.openDurationMs < 100 || input.openDurationMs > 86_400_000)) {
      throw new WorkspaceError("invalid_input", "openDurationMs must be an integer between 100 and 86400000.");
    }
    if (input.outsideContact && typeof input.outsideContact === "object") {
      const email = input.outsideContact.email?.trim();
      if (email && (/[\r\n\0]/.test(email) || !email.includes("@") || email.length > 240)) {
        throw new WorkspaceError("invalid_input", "outsideContact.email must be a valid email address.");
      }
    }

    const saved = await repository.configureSteward({
      workspaceId: context.workspace,
      connectionId,
      ...(input.stewardUserIds !== undefined ? { stewardUserIds: input.stewardUserIds.map((s) => s.trim()).filter(Boolean) } : {}),
      ...(input.stewardGroupIds !== undefined ? { stewardGroupIds: input.stewardGroupIds.map((s) => s.trim()).filter(Boolean) } : {}),
      ...(input.outsideContact !== undefined ? { outsideContact: input.outsideContact } : {}),
      ...(input.failureThreshold !== undefined ? { failureThreshold: input.failureThreshold } : {}),
      ...(input.openDurationMs !== undefined ? { openDurationMs: input.openDurationMs } : {}),
      at: now(),
    });
    const canViewOps = await canViewOpsIncidents(context);
    return toView(saved, canViewOps);
  }

  async function recordObservation(
    context: ExecutionContext,
    input: RecordObservationCapInput,
  ): Promise<{
    health: OutsideConnectionHealthView;
    openedNow: boolean;
    closedNow: boolean;
    resumedRunsCount: number;
  }> {
    assertNonGuest(context);
    if (!(await canManageConnections(context))) {
      throw new WorkspaceError(
        "forbidden",
        "Recording outside connection health observations requires automation.connections.manage privilege.",
      );
    }
    const connectionId = input.connectionId?.trim();
    if (!connectionId) throw new WorkspaceError("invalid_input", "connectionId is required.");

    const res = await recordInternalObservation(context, {
      connectionId,
      ok: input.ok,
      ...(input.latencyMs !== undefined ? { latencyMs: input.latencyMs } : {}),
      ...(input.error !== undefined ? { error: input.error } : {}),
      ...(input.credentialIssueKind !== undefined ? { credentialIssueKind: input.credentialIssueKind } : {}),
      ...(input.overdueCallbackCount !== undefined ? { overdueCallbackCount: input.overdueCallbackCount } : {}),
      ...(input.overdueCallbackDelta !== undefined ? { overdueCallbackDelta: input.overdueCallbackDelta } : {}),
      ...(input.syncLagMs !== undefined ? { syncLagMs: input.syncLagMs } : {}),
    });
    const canViewOps = await canViewOpsIncidents(context);
    return {
      health: await toView(res.health, canViewOps),
      openedNow: res.openedNow,
      closedNow: res.closedNow,
      resumedRunsCount: res.resumedRunsCount,
    };
  }

  async function probe(
    context: ExecutionContext,
    input: ProbeHealthCapInput,
  ): Promise<{
    ok: boolean;
    status?: number;
    latencyMs?: number;
    error?: string;
    resumedRunsCount: number;
    health: OutsideConnectionHealthView;
  }> {
    assertNonGuest(context);
    const connectionId = input.connectionId?.trim();
    if (!connectionId) throw new WorkspaceError("invalid_input", "connectionId is required.");

    const existing = await repository.getHealth(context.workspace, connectionId);
    const canManage = await canManageConnections(context);
    const steward = await isStewardOf(context, existing);
    if (!canManage && !steward) {
      throw new WorkspaceError(
        "forbidden",
        "Probing an outside connection requires automation.connections.manage privilege or steward assignment on this connection.",
      );
    }

    const useSimulated = Boolean(testing && input.simulatedOutcome);
    if (!useSimulated) {
      if (!options.probeConnection) {
        throw new WorkspaceError(
          "not_configured",
          `Connection ${connectionId} has no live probeable endpoint configured.`,
        );
      }
      if (options.canProbeConnection) {
        const probeability = await options.canProbeConnection(context.workspace, connectionId);
        if (!probeability.probeable) {
          throw new WorkspaceError(probeability.code, probeability.reason);
        }
      }
    }

    const canViewOps = await canViewOpsIncidents(context);
    const force = input.force !== false;
    const at = now();
    let transitionedToHalfOpen = false;
    if (existing?.breakerState === "open") {
      // Manual admin/steward probe or scheduled probe once openDurationMs elapsed transitions atomically to half_open.
      const transition = await repository.transitionToHalfOpenAtomic(context.workspace, connectionId, at, force);
      if (!transition.transitioned) {
        const current = transition.health ?? existing;
        if (current.breakerState === "closed") {
          return {
            ok: true,
            resumedRunsCount: 0,
            health: await toView(current, canViewOps),
          };
        }
        return {
          ok: false,
          error: current.breakerState === "half_open"
            ? "A recovery probe is already in flight for this connection."
            : "Circuit breaker cooldown has not elapsed yet; pass force: true to probe early.",
          resumedRunsCount: 0,
          health: await toView(current, canViewOps),
        };
      }
      transitionedToHalfOpen = true;
    } else if (existing?.breakerState === "half_open" && !force) {
      return {
        ok: false,
        error: "A recovery probe is already in flight for this connection.",
        resumedRunsCount: 0,
        health: await toView(existing, canViewOps),
      };
    }

    const probeStartedAt = now();
    let probeResult: ProbeConnectionResult | undefined;
    if (useSimulated) {
      probeResult = {
        ok: input.simulatedOutcome === "ok",
        latencyMs: input.simulatedLatencyMs ?? 25,
        ...(input.simulatedOutcome === "error" ? { error: input.simulatedError ?? "Simulated probe failure." } : { status: 200 }),
      };
    } else if (options.probeConnection) {
      try {
        probeResult = await options.probeConnection(context.workspace, connectionId, context);
      } catch (err) {
        // Ensure half_open NEVER strands if the probe transport throws unexpectedly.
        if (err instanceof WorkspaceError) {
          if (transitionedToHalfOpen) {
            await recordInternalObservation(context, {
              connectionId,
              ok: false,
              latencyMs: Math.max(0, now() - probeStartedAt),
              error: err.message,
              isProbe: true,
            }).catch(() => undefined);
          }
          throw err;
        }
        probeResult = {
          ok: false,
          latencyMs: Math.max(0, now() - probeStartedAt),
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (!probeResult) {
      if (transitionedToHalfOpen) {
        await recordInternalObservation(context, {
          connectionId,
          ok: false,
          latencyMs: Math.max(0, now() - probeStartedAt),
          error: `Connection ${connectionId} has no live probeable endpoint configured.`,
          isProbe: true,
        }).catch(() => undefined);
      }
      // When probing a connection id with no live HTTP/MCP transport (e.g. external webhook/sync connection),
      // default to refusing unless a live probe target exists (or testing simulatedOutcome was provided).
      throw new WorkspaceError(
        "not_configured",
        `Connection ${connectionId} has no live probeable endpoint configured.`,
      );
    }

    const obs = await recordInternalObservation(context, {
      connectionId,
      ok: probeResult.ok,
      ...(probeResult.latencyMs !== undefined ? { latencyMs: probeResult.latencyMs } : {}),
      ...(probeResult.error ? { error: probeResult.error } : {}),
      ...(probeResult.credentialIssueKind ? { credentialIssueKind: probeResult.credentialIssueKind } : {}),
      isProbe: true,
    });
    return {
      ok: probeResult.ok,
      ...(probeResult.status !== undefined ? { status: probeResult.status } : {}),
      ...(probeResult.latencyMs !== undefined ? { latencyMs: probeResult.latencyMs } : {}),
      ...(probeResult.error ? { error: probeResult.error } : {}),
      resumedRunsCount: obs.resumedRunsCount,
      health: await toView(obs.health, canViewOps),
    };
  }

  async function resetBreaker(
    context: ExecutionContext,
    input: ResetBreakerCapInput,
  ): Promise<{
    transitioned: boolean;
    resumedRunsCount: number;
    health: OutsideConnectionHealthView;
  }> {
    assertNonGuest(context);
    if (!(await canManageConnections(context))) {
      throw new WorkspaceError(
        "forbidden",
        "Resetting a connection circuit breaker requires automation.connections.manage privilege.",
      );
    }
    const connectionId = input.connectionId?.trim();
    if (!connectionId) throw new WorkspaceError("invalid_input", "connectionId is required.");

    const at = now();
    const closed = await repository.closeBreakerAtomic(context.workspace, connectionId, at, true);
    const reason = input.reason?.trim() || `manual breaker reset by ${context.actor.name}`;
    let resumedRunsCount = 0;
    if (closed.transitioned) {
      resumedRunsCount = await handleBreakerClosed(
        context,
        connectionId,
        closed.previousIncidentId,
        reason,
        at,
      );
    } else {
      resumedRunsCount = await resumeHeldRuns(context.workspace, connectionId, at);
    }
    const latest = closed.health ?? defaultOutsideConnectionHealth(context.workspace, connectionId, at);
    const canViewOps = await canViewOpsIncidents(context);
    return {
      transitioned: closed.transitioned,
      resumedRunsCount,
      health: await toView(latest, canViewOps),
    };
  }

  const define = <Input,>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => unknown,
  ): Capability => ({
    definition,
    availability: (context) =>
      context.role === "guest"
        ? { state: "unsupported", reason: "Guests cannot access outside connection health." }
        : { state: "ready" },
    run: run as Capability["run"],
  });

  const capabilities: Capability[] = [
    define<GetHealthInput>({
      id: OUTSIDE_HEALTH_CAPABILITIES.get,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.connection", target: "connectionId" }],
      description: "Reads Y.6 health telemetry for one outside connection including circuit breaker state, rolling error rate, average latency, credential issues, overdue callbacks, sync lag, held runs count, stewards, and display-only outside contact.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["connectionId"],
        properties: {
          connectionId: { type: "string", minLength: 1, maxLength: 200, description: "Outside connection or connector identifier." },
        },
      },
      output: outsideConnectionHealthViewSchema,
    }, (input, context) => getHealth(context, input)),

    define<ListHealthInput>({
      id: OUTSIDE_HEALTH_CAPABILITIES.list,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.connection" }],
      description: "Lists Y.6 outside connection health and per-connection circuit breaker states visible to the caller (org-wide for connection/ops administrators, or scoped strictly to connections stewarded by the caller).",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          breakerState: { type: "string", enum: [...BREAKER_STATES], description: "Optional filter by circuit breaker state (closed, open, half_open)." },
          credentialIssueKind: { type: "string", enum: [...CREDENTIAL_ISSUE_KINDS], description: "Optional filter by active credential issue kind." },
          includeUnrecorded: { type: "boolean", description: "When true (default), includes registered workspace connections with default healthy state." },
          limit: { type: "integer", minimum: 1, maximum: 500 },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["connections"],
        properties: {
          connections: { type: "array", items: outsideConnectionHealthViewSchema },
        },
      },
    }, (input, context) => listHealth(context, input)),

    define<ConfigureStewardCapInput>({
      id: OUTSIDE_HEALTH_CAPABILITIES.configureSteward,
      version: 1,
      module: "automation",
      kind: "command",
      effect: "write",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      administrative: true,
      channels: [...adminChannels],
      leftOut: administrationLeftOut,
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "automation.connection", target: "connectionId" }],
      description: "Configures internal stewards (users and groups), optional display-only outside contact (never emailed automatically), and per-connection circuit breaker failure threshold and open duration.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["connectionId"],
        properties: {
          connectionId: { type: "string", minLength: 1, maxLength: 200, description: "Outside connection or connector identifier." },
          stewardUserIds: { type: "array", items: { type: "string", minLength: 1, maxLength: 120 }, description: "Internal steward user IDs notified on breaker trips." },
          stewardGroupIds: { type: "array", items: { type: "string", minLength: 1, maxLength: 120 }, description: "Internal steward group IDs notified on breaker trips." },
          outsideContact: { anyOf: [outsideContactSchema, { type: "null" }], description: "Optional display-only outside contact (manual steward outreach only; null clears)." },
          failureThreshold: { type: "integer", minimum: 1, maximum: 100, description: "Consecutive failures required to open the per-connection circuit breaker (default 5)." },
          openDurationMs: { type: "integer", minimum: 100, maximum: 86_400_000, description: "Milliseconds before an open breaker allows a half-open recovery probe (default 60000)." },
        },
      },
      output: outsideConnectionHealthViewSchema,
    }, (input, context) => configureSteward(context, input)),

    define<RecordObservationCapInput>({
      id: OUTSIDE_HEALTH_CAPABILITIES.recordObservation,
      version: 1,
      module: "automation",
      kind: "command",
      effect: "write",
      execution: "inline",
      idempotent: false,
      openWorld: false,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "automation.connection", target: "connectionId" }],
      description: "Records an outside connection health observation (success/failure, latency, credential issue, overdue callback count, or sync lag), atomically advancing the per-connection circuit breaker state machine and correlating into one ops-outside-connections AIOps incident when opened.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["connectionId", "ok"],
        properties: {
          connectionId: { type: "string", minLength: 1, maxLength: 200 },
          ok: { type: "boolean", description: "Whether the observed interaction succeeded." },
          latencyMs: nonNegInt,
          error: { type: "string", maxLength: 1000 },
          credentialIssueKind: { type: "string", enum: [...CREDENTIAL_ISSUE_KINDS] },
          overdueCallbackCount: nonNegInt,
          overdueCallbackDelta: { type: "integer", minimum: -1000, maximum: 1000 },
          syncLagMs: nonNegInt,
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["health", "openedNow", "closedNow", "resumedRunsCount"],
        properties: {
          health: outsideConnectionHealthViewSchema,
          openedNow: { type: "boolean" },
          closedNow: { type: "boolean" },
          resumedRunsCount: nonNegInt,
        },
      },
    }, (input, context) => recordObservation(context, input)),

    define<ProbeHealthCapInput>({
      id: OUTSIDE_HEALTH_CAPABILITIES.probe,
      version: 1,
      module: "automation",
      kind: "command",
      effect: "external",
      execution: "inline",
      idempotent: false,
      openWorld: true,
      channels: [...allChannels],
      requires: { scopes: ["write"] },
      acts: [{ act: "test_connection", resource: "automation.connection", target: "connectionId", reaches: ["outside"] }],
      description: "Transitions an open outside-connection circuit breaker to half-open, sends a single read-only recovery probe, and on success atomically closes the breaker, records an incident recovery note, and automatically resumes all held flow runs.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["connectionId"],
        properties: {
          connectionId: { type: "string", minLength: 1, maxLength: 200 },
          force: { type: "boolean", description: "When true (default), probes immediately even before openDurationMs has elapsed." },
          simulatedOutcome: { type: "string", enum: ["ok", "error"], description: "Testing-only probe outcome override (ignored unless WORKSPACE_TESTING=1)." },
          simulatedError: { type: "string", maxLength: 500 },
          simulatedLatencyMs: nonNegInt,
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["ok", "resumedRunsCount", "health"],
        properties: {
          ok: { type: "boolean" },
          status: { type: "integer" },
          latencyMs: nonNegInt,
          error: { type: "string" },
          resumedRunsCount: nonNegInt,
          health: outsideConnectionHealthViewSchema,
        },
      },
    }, (input, context) => probe(context, input)),

    define<ResetBreakerCapInput>({
      id: OUTSIDE_HEALTH_CAPABILITIES.resetBreaker,
      version: 1,
      module: "automation",
      kind: "command",
      effect: "write",
      execution: "inline",
      idempotent: true,
      openWorld: false,
      administrative: true,
      channels: [...adminChannels],
      leftOut: administrationLeftOut,
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "automation.connection", target: "connectionId" }],
      description: "Administratively closes an open or half-open outside-connection circuit breaker, resets consecutive failures to zero, updates the correlated incident, and resumes all held flow runs.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["connectionId"],
        properties: {
          connectionId: { type: "string", minLength: 1, maxLength: 200 },
          reason: { type: "string", maxLength: 500, description: "Optional operator reason recorded on the incident and event." },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["transitioned", "resumedRunsCount", "health"],
        properties: {
          transitioned: { type: "boolean" },
          resumedRunsCount: nonNegInt,
          health: outsideConnectionHealthViewSchema,
        },
      },
    }, (input, context) => resetBreaker(context, input)),
  ];

  return {
    getHealth,
    listHealth,
    configureSteward,
    recordObservation,
    probe,
    resetBreaker,
    recordInternalObservation,
    checkBeforeFlowCall,
    capabilities,
  };
}

export type OutsideHealthService = ReturnType<typeof createOutsideHealthService>;

export function systemHealthContext(workspace: string): ExecutionContext {
  return {
    workspace,
    actor: SYSTEM_ACTOR,
    scopes: ["read", "write"],
    channel: "automation",
    requestId: randomUUID(),
  };
}
