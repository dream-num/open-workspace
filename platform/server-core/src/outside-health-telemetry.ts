import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DEFAULT_FAILURE_THRESHOLD,
  DEFAULT_OPEN_DURATION_MS,
  extractOtelGenAiTelemetry,
  type BreakerState,
  type CredentialIssueKind,
  type OutsideAgentChannel,
  type OutsideAgentTelemetryRecord,
  type OutsideBreakerHeldRun,
  type OutsideConnectionHealth,
  type OutsideContact,
} from "@open-workspace/core/outside-health-telemetry";
import { token } from "./module.ts";

/*
 * Part Y.6 & Y.7 (BP79): Persistence repository & inbound OTel GenAI helper for
 * outside connection health, per-connection circuit breakers, held runs, and
 * optional OpenTelemetry GenAI telemetry for outside agents.
 */

export interface RecordObservationAtomicInput {
  workspaceId: string;
  connectionId: string;
  ok: boolean;
  latencyMs?: number;
  error?: string;
  credentialIssueKind?: CredentialIssueKind;
  overdueCallbackCount?: number;
  overdueCallbackDelta?: number;
  syncLagMs?: number;
  at: number;
  /** When true, marks that this observation came from a half-open / manual probe. */
  isProbe?: boolean;
}

export interface RecordObservationAtomicResult {
  health: OutsideConnectionHealth;
  previousState: BreakerState;
  openedNow: boolean;
  closedNow: boolean;
  previousIncidentId?: string;
}

export interface ConfigureStewardInput {
  workspaceId: string;
  connectionId: string;
  stewardUserIds?: string[];
  stewardGroupIds?: string[];
  outsideContact?: OutsideContact | null;
  failureThreshold?: number;
  openDurationMs?: number;
  at: number;
}

export interface OutsideHealthListFilter {
  breakerState?: BreakerState;
  credentialIssueKind?: CredentialIssueKind;
  limit?: number;
}

export interface OutsideHeldRunsFilter {
  connectionId?: string;
  flowRunId?: string;
  onlyActive?: boolean;
  limit?: number;
}

export interface OutsideAgentTelemetryFilter {
  agentId?: string;
  decisionId?: string;
  correlationId?: string;
  channel?: OutsideAgentChannel;
  telemetryPresent?: boolean;
  sinceMs?: number;
  untilMs?: number;
  limit?: number;
}

export interface EvaluateFlowGateInput {
  workspaceId: string;
  connectionId: string;
  heldRunId: string;
  flowRunId: string;
  taskId?: string;
  reason: string;
  at: number;
}

export type EvaluateFlowGateResult =
  | { allow: true; isProbe: boolean }
  | { allow: false; heldRun: OutsideBreakerHeldRun; nextProbeAt?: number };

export interface OutsideHealthTelemetryRepository {
  atomically<T>(work: (store: OutsideHealthTelemetryRepository) => Promise<T>): Promise<T>;
  getHealth(workspaceId: string, connectionId: string): Promise<OutsideConnectionHealth | undefined>;
  listHealth(workspaceId: string, filter?: OutsideHealthListFilter): Promise<OutsideConnectionHealth[]>;
  upsertHealth(record: OutsideConnectionHealth): Promise<OutsideConnectionHealth>;
  configureSteward(input: ConfigureStewardInput): Promise<OutsideConnectionHealth>;
  recordObservationAtomic(input: RecordObservationAtomicInput): Promise<RecordObservationAtomicResult>;
  evaluateFlowGateAtomic(input: EvaluateFlowGateInput): Promise<EvaluateFlowGateResult>;
  transitionToHalfOpenAtomic(
    workspaceId: string,
    connectionId: string,
    at: number,
    force?: boolean,
  ): Promise<{ transitioned: boolean; health?: OutsideConnectionHealth }>;
  closeBreakerAtomic(
    workspaceId: string,
    connectionId: string,
    at: number,
    clearIncident?: boolean,
  ): Promise<{ transitioned: boolean; health?: OutsideConnectionHealth; previousIncidentId?: string }>;
  setActiveIncident(workspaceId: string, connectionId: string, incidentId: string | null, at: number): Promise<void>;

  addHeldRun(record: OutsideBreakerHeldRun): Promise<OutsideBreakerHeldRun>;
  listHeldRuns(workspaceId: string, filter?: OutsideHeldRunsFilter): Promise<OutsideBreakerHeldRun[]>;
  countActiveHeldRuns(workspaceId: string, connectionId?: string): Promise<Map<string, number>>;
  claimResumableHeldRuns(workspaceId: string, connectionId: string, resumedAt: number): Promise<OutsideBreakerHeldRun[]>;

  putAgentTelemetry(record: OutsideAgentTelemetryRecord): Promise<OutsideAgentTelemetryRecord>;
  listAgentTelemetry(workspaceId: string, filter?: OutsideAgentTelemetryFilter): Promise<OutsideAgentTelemetryRecord[]>;
}

export const OUTSIDE_HEALTH_TELEMETRY_REPOSITORY = token<OutsideHealthTelemetryRepository>(
  "workspace.outside-health-telemetry-repository",
  "persistent storage for Y.6 outside connection health, circuit breakers, held runs, and Y.7 outside-agent OpenTelemetry GenAI telemetry",
);

/**
 * Extracts validated optional OTel GenAI telemetry from inbound HTTP headers and/or MCP `_meta`,
 * attaching it onto `ExecutionContext` when present. Throws `WorkspaceError("invalid_input")`
 * if the caller supplied malformed or oversized `x-otel-genai*` headers or `_meta`.
 */
export function withInboundOtelGenAi(
  context: ExecutionContext,
  source: { headers?: Record<string, unknown>; meta?: unknown },
): ExecutionContext {
  const extracted = extractOtelGenAiTelemetry({ ...source, onlyIfGenAiPresent: true });
  if (!extracted.telemetryPresent) return context;
  return { ...context, otelGenAi: extracted };
}

export function defaultOutsideConnectionHealth(
  workspaceId: string,
  connectionId: string,
  at: number,
): OutsideConnectionHealth {
  return {
    workspaceId,
    connectionId,
    breakerState: "closed",
    failureThreshold: DEFAULT_FAILURE_THRESHOLD,
    openDurationMs: DEFAULT_OPEN_DURATION_MS,
    consecutiveFailures: 0,
    rollingSuccessCount: 0,
    rollingErrorCount: 0,
    rollingLatencySumMs: 0,
    rollingLatencyCount: 0,
    credentialIssueKind: "none",
    overdueCallbackCount: 0,
    stewardUserIds: [],
    stewardGroupIds: [],
    updatedAt: at,
  };
}

function cloneHealth(h: OutsideConnectionHealth): OutsideConnectionHealth {
  return {
    ...h,
    stewardUserIds: [...h.stewardUserIds],
    stewardGroupIds: [...h.stewardGroupIds],
    ...(h.outsideContact ? { outsideContact: { ...h.outsideContact } } : {}),
  };
}

/** In-memory implementation for unit tests and host-less runs; mirrors SQLite/PostgreSQL semantics. */
export function memoryOutsideHealthTelemetry(): OutsideHealthTelemetryRepository {
  const healthMap = new Map<string, OutsideConnectionHealth>();
  const heldRuns = new Map<string, OutsideBreakerHeldRun>();
  const telemetry = new Map<string, OutsideAgentTelemetryRecord>();
  const hKey = (ws: string, connId: string) => `${ws}\0${connId}`;
  const rKey = (ws: string, id: string) => `${ws}\0${id}`;

  const repo: OutsideHealthTelemetryRepository = {
    async atomically(work) {
      return work(repo);
    },
    async getHealth(workspaceId, connectionId) {
      const found = healthMap.get(hKey(workspaceId, connectionId));
      return found ? cloneHealth(found) : undefined;
    },
    async listHealth(workspaceId, filter = {}) {
      let rows = [...healthMap.values()].filter((h) => h.workspaceId === workspaceId);
      if (filter.breakerState) rows = rows.filter((h) => h.breakerState === filter.breakerState);
      if (filter.credentialIssueKind) rows = rows.filter((h) => h.credentialIssueKind === filter.credentialIssueKind);
      rows.sort((a, b) => b.updatedAt - a.updatedAt || a.connectionId.localeCompare(b.connectionId));
      return rows.slice(0, Math.max(1, Math.min(500, filter.limit ?? 200))).map(cloneHealth);
    },
    async upsertHealth(record) {
      const saved = cloneHealth(record);
      healthMap.set(hKey(record.workspaceId, record.connectionId), saved);
      return cloneHealth(saved);
    },
    async configureSteward(input) {
      const existing = healthMap.get(hKey(input.workspaceId, input.connectionId))
        ?? defaultOutsideConnectionHealth(input.workspaceId, input.connectionId, input.at);
      const next: OutsideConnectionHealth = {
        ...cloneHealth(existing),
        ...(input.stewardUserIds !== undefined ? { stewardUserIds: [...new Set(input.stewardUserIds)] } : {}),
        ...(input.stewardGroupIds !== undefined ? { stewardGroupIds: [...new Set(input.stewardGroupIds)] } : {}),
        ...(input.failureThreshold !== undefined ? { failureThreshold: input.failureThreshold } : {}),
        ...(input.openDurationMs !== undefined ? { openDurationMs: input.openDurationMs } : {}),
        updatedAt: input.at,
      };
      if (input.outsideContact === null) {
        delete next.outsideContact;
      } else if (input.outsideContact !== undefined) {
        const cleaned: OutsideContact = {
          ...(input.outsideContact.name?.trim() ? { name: input.outsideContact.name.trim() } : {}),
          ...(input.outsideContact.email?.trim() ? { email: input.outsideContact.email.trim() } : {}),
          ...(input.outsideContact.note?.trim() ? { note: input.outsideContact.note.trim() } : {}),
        };
        if (cleaned.name || cleaned.email || cleaned.note) next.outsideContact = cleaned;
        else delete next.outsideContact;
      }
      healthMap.set(hKey(input.workspaceId, input.connectionId), next);
      return cloneHealth(next);
    },
    async recordObservationAtomic(input) {
      const existing = healthMap.get(hKey(input.workspaceId, input.connectionId))
        ?? defaultOutsideConnectionHealth(input.workspaceId, input.connectionId, input.at);
      const prev = existing.breakerState;
      const previousIncidentId = existing.activeIncidentId;
      const next = cloneHealth(existing);
      if (input.latencyMs !== undefined && Number.isFinite(input.latencyMs) && input.latencyMs >= 0) {
        next.rollingLatencySumMs += Math.round(input.latencyMs);
        next.rollingLatencyCount += 1;
      }
      if (input.overdueCallbackCount !== undefined) {
        next.overdueCallbackCount = Math.max(0, Math.round(input.overdueCallbackCount));
      } else if (input.overdueCallbackDelta !== undefined) {
        next.overdueCallbackCount = Math.max(0, next.overdueCallbackCount + Math.round(input.overdueCallbackDelta));
      }
      if (input.syncLagMs !== undefined) {
        next.syncLagMs = Math.max(0, Math.round(input.syncLagMs));
      }
      if (input.credentialIssueKind !== undefined) {
        next.credentialIssueKind = input.credentialIssueKind;
        if (input.credentialIssueKind === "none") delete next.credentialIssueAt;
        else next.credentialIssueAt = input.at;
      }
      next.lastCheckedAt = input.at;
      next.updatedAt = input.at;

      let openedNow = false;
      let closedNow = false;

      if (input.ok) {
        next.rollingSuccessCount += 1;
        next.consecutiveFailures = 0;
        delete next.lastError;
        if (input.credentialIssueKind === undefined && next.credentialIssueKind === "refused_signin") {
          next.credentialIssueKind = "none";
          delete next.credentialIssueAt;
        }
        if (prev === "half_open" || (prev === "open" && input.isProbe)) {
          next.breakerState = "closed";
          delete next.openedAt;
          delete next.nextProbeAt;
          delete next.activeIncidentId;
          closedNow = true;
        }
      } else {
        next.rollingErrorCount += 1;
        next.consecutiveFailures += 1;
        if (input.error?.trim()) next.lastError = input.error.trim().slice(0, 1000);
        if (prev === "closed" && next.consecutiveFailures >= next.failureThreshold) {
          next.breakerState = "open";
          next.openedAt = input.at;
          next.nextProbeAt = input.at + next.openDurationMs;
          openedNow = true;
        } else if (prev === "half_open") {
          next.breakerState = "open";
          next.openedAt = input.at;
          next.nextProbeAt = input.at + next.openDurationMs;
          openedNow = true;
        }
      }

      healthMap.set(hKey(input.workspaceId, input.connectionId), next);
      return {
        health: cloneHealth(next),
        previousState: prev,
        openedNow,
        closedNow,
        ...(previousIncidentId ? { previousIncidentId } : {}),
      };
    },
    async evaluateFlowGateAtomic(input) {
      const existing = healthMap.get(hKey(input.workspaceId, input.connectionId));
      if (!existing || existing.breakerState === "closed") {
        return { allow: true, isProbe: false };
      }
      if (existing.breakerState === "open" && (existing.nextProbeAt === undefined || input.at >= existing.nextProbeAt)) {
        const next: OutsideConnectionHealth = {
          ...cloneHealth(existing),
          breakerState: "half_open",
          lastCheckedAt: input.at,
          updatedAt: input.at,
        };
        healthMap.set(hKey(input.workspaceId, input.connectionId), next);
        return { allow: true, isProbe: true };
      }
      for (const active of heldRuns.values()) {
        if (
          active.workspaceId === input.workspaceId
          && active.connectionId === input.connectionId
          && active.flowRunId === input.flowRunId
          && active.resumedAt === undefined
        ) {
          return {
            allow: false,
            heldRun: { ...active },
            ...(existing.nextProbeAt !== undefined ? { nextProbeAt: existing.nextProbeAt } : {}),
          };
        }
      }
      const heldRun: OutsideBreakerHeldRun = {
        id: input.heldRunId,
        workspaceId: input.workspaceId,
        connectionId: input.connectionId,
        flowRunId: input.flowRunId,
        ...(input.taskId ? { taskId: input.taskId } : {}),
        reason: input.reason,
        heldAt: input.at,
      };
      heldRuns.set(rKey(input.workspaceId, heldRun.id), heldRun);
      return {
        allow: false,
        heldRun: { ...heldRun },
        ...(existing.nextProbeAt !== undefined ? { nextProbeAt: existing.nextProbeAt } : {}),
      };
    },
    async transitionToHalfOpenAtomic(workspaceId, connectionId, at, force = false) {
      const existing = healthMap.get(hKey(workspaceId, connectionId));
      if (!existing || existing.breakerState !== "open") {
        return { transitioned: false, ...(existing ? { health: cloneHealth(existing) } : {}) };
      }
      if (!force && existing.nextProbeAt !== undefined && at < existing.nextProbeAt) {
        return { transitioned: false, health: cloneHealth(existing) };
      }
      const next: OutsideConnectionHealth = {
        ...cloneHealth(existing),
        breakerState: "half_open",
        lastCheckedAt: at,
        updatedAt: at,
      };
      healthMap.set(hKey(workspaceId, connectionId), next);
      return { transitioned: true, health: cloneHealth(next) };
    },
    async closeBreakerAtomic(workspaceId, connectionId, at, clearIncident = true) {
      const existing = healthMap.get(hKey(workspaceId, connectionId));
      if (!existing) return { transitioned: false };
      const wasNotClosed = existing.breakerState !== "closed";
      const previousIncidentId = existing.activeIncidentId;
      const next = cloneHealth(existing);
      next.breakerState = "closed";
      next.consecutiveFailures = 0;
      delete next.openedAt;
      delete next.nextProbeAt;
      delete next.lastError;
      if (clearIncident) delete next.activeIncidentId;
      next.lastCheckedAt = at;
      next.updatedAt = at;
      healthMap.set(hKey(workspaceId, connectionId), next);
      return {
        transitioned: wasNotClosed,
        health: cloneHealth(next),
        ...(previousIncidentId ? { previousIncidentId } : {}),
      };
    },
    async setActiveIncident(workspaceId, connectionId, incidentId, at) {
      const existing = healthMap.get(hKey(workspaceId, connectionId));
      if (!existing) return;
      const next = cloneHealth(existing);
      if (incidentId) next.activeIncidentId = incidentId;
      else delete next.activeIncidentId;
      next.updatedAt = at;
      healthMap.set(hKey(workspaceId, connectionId), next);
    },
    async addHeldRun(record) {
      for (const existing of heldRuns.values()) {
        if (
          existing.workspaceId === record.workspaceId
          && existing.connectionId === record.connectionId
          && existing.flowRunId === record.flowRunId
          && existing.resumedAt === undefined
        ) {
          return { ...existing };
        }
      }
      const saved = { ...record };
      heldRuns.set(rKey(record.workspaceId, record.id), saved);
      return { ...saved };
    },
    async listHeldRuns(workspaceId, filter = {}) {
      let rows = [...heldRuns.values()].filter((r) => r.workspaceId === workspaceId);
      if (filter.connectionId) rows = rows.filter((r) => r.connectionId === filter.connectionId);
      if (filter.flowRunId) rows = rows.filter((r) => r.flowRunId === filter.flowRunId);
      if (filter.onlyActive) rows = rows.filter((r) => r.resumedAt === undefined);
      rows.sort((a, b) => a.heldAt - b.heldAt || a.id.localeCompare(b.id));
      return rows.slice(0, Math.max(1, Math.min(1000, filter.limit ?? 500))).map((r) => ({ ...r }));
    },
    async countActiveHeldRuns(workspaceId, connectionId) {
      const counts = new Map<string, number>();
      for (const row of heldRuns.values()) {
        if (row.workspaceId !== workspaceId || row.resumedAt !== undefined) continue;
        if (connectionId && row.connectionId !== connectionId) continue;
        counts.set(row.connectionId, (counts.get(row.connectionId) ?? 0) + 1);
      }
      return counts;
    },
    async claimResumableHeldRuns(workspaceId, connectionId, resumedAt) {
      const claimed: OutsideBreakerHeldRun[] = [];
      for (const row of heldRuns.values()) {
        if (row.workspaceId === workspaceId && row.connectionId === connectionId && row.resumedAt === undefined) {
          row.resumedAt = resumedAt;
          claimed.push({ ...row });
        }
      }
      claimed.sort((a, b) => a.heldAt - b.heldAt || a.id.localeCompare(b.id));
      return claimed;
    },
    async putAgentTelemetry(record) {
      const saved: OutsideAgentTelemetryRecord = {
        ...record,
        ...(record.metadata ? { metadata: { ...record.metadata } } : {}),
      };
      telemetry.set(rKey(record.workspaceId, record.id), saved);
      return { ...saved, ...(saved.metadata ? { metadata: { ...saved.metadata } } : {}) };
    },
    async listAgentTelemetry(workspaceId, filter = {}) {
      let rows = [...telemetry.values()].filter((r) => r.workspaceId === workspaceId);
      if (filter.agentId) rows = rows.filter((r) => r.agentId === filter.agentId);
      if (filter.decisionId) rows = rows.filter((r) => r.decisionId === filter.decisionId);
      if (filter.correlationId) rows = rows.filter((r) => r.correlationId === filter.correlationId);
      if (filter.channel) rows = rows.filter((r) => r.channel === filter.channel);
      if (filter.telemetryPresent !== undefined) rows = rows.filter((r) => r.telemetryPresent === filter.telemetryPresent);
      if (filter.sinceMs !== undefined) rows = rows.filter((r) => r.recordedAt >= filter.sinceMs!);
      if (filter.untilMs !== undefined) rows = rows.filter((r) => r.recordedAt <= filter.untilMs!);
      rows.sort((a, b) => b.recordedAt - a.recordedAt || a.id.localeCompare(b.id));
      return rows.slice(0, Math.max(1, Math.min(5000, filter.limit ?? 1000))).map((r) => ({
        ...r,
        ...(r.metadata ? { metadata: { ...r.metadata } } : {}),
      }));
    },
  };
  return repo;
}
