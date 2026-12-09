import type {
  EmergencyStopState,
  Incident,
  IncidentSeverity,
  IncidentSignalInput,
  IncidentState,
  OpsRunbookSkillId,
  PatrolRun,
  RunbookEffectivenessStat,
} from "@open-workspace/core/aiops";
import { token } from "./module.ts";

/*
 * AIOps persistence and cross-module Emergency Stop port (Part O, BP63):
 * - `AIOPS_REPOSITORY` stores correlated incidents, runbook effectiveness stats,
 *   daily patrol runs, and organization-wide emergency stop state.
 * - `EMERGENCY_STOP_PORT` is provided by `modules/admin` (or bound by the API host)
 *   and consumed by `modules/copilot` so activating Emergency Stop immediately pauses
 *   every proactive Workspace Agent wake across the organization without module-to-module imports.
 */

export interface IncidentFilter {
  state?: IncidentState;
  severity?: IncidentSeverity;
  component?: string;
  ownerUserId?: string;
  /** Restricts results in SQL (before LIMIT) to incidents matching one of these required privileges. */
  requiredPrivileges?: readonly string[];
  limit?: number;
}

export interface AiopsRepository {
  atomically<T>(work: (store: AiopsRepository) => Promise<T>): Promise<T>;
  getIncident(workspaceId: string, id: string): Promise<Incident | undefined>;
  listIncidents(workspaceId: string, filter?: IncidentFilter): Promise<Incident[]>;
  findCorrelatableIncident(
    workspaceId: string,
    correlationKey: string,
    sinceMs: number,
  ): Promise<Incident | undefined>;
  saveIncident(incident: Incident): Promise<Incident>;
  getRunbookStat(workspaceId: string, runbookSkill: OpsRunbookSkillId): Promise<RunbookEffectivenessStat | undefined>;
  listRunbookStats(workspaceId: string): Promise<RunbookEffectivenessStat[]>;
  saveRunbookStat(stat: RunbookEffectivenessStat): Promise<RunbookEffectivenessStat>;
  savePatrolRun(run: PatrolRun): Promise<PatrolRun>;
  listPatrolRuns(workspaceId: string, limit?: number): Promise<PatrolRun[]>;
  getEmergencyStop(workspaceId: string): Promise<EmergencyStopState | undefined>;
  saveEmergencyStop(state: EmergencyStopState): Promise<EmergencyStopState>;
}

export const AIOPS_REPOSITORY = token<AiopsRepository>(
  "workspace.aiops-repository",
  "persistent storage for AIOps correlated incidents, runbook effectiveness stats, daily patrol runs, and emergency stop state",
);

/** Cross-module port letting Copilot and background runners check organization-wide Emergency Stop (Part O.6). */
export interface EmergencyStopPort {
  /** Returns true when the organization's Emergency Stop is currently active. */
  isActive(workspaceId: string): Promise<boolean>;
  /** Reads the full Emergency Stop state (inactive by default). */
  get(workspaceId: string): Promise<EmergencyStopState>;
}

export const EMERGENCY_STOP_PORT = token<EmergencyStopPort>(
  "workspace.emergency-stop",
  "organization-wide emergency stop status pausing proactive Workspace Agent wakes and automatic AIOps remediations",
);

/** Minimal emergency stop port backed directly by `AiopsRepository` for host binding. */
export function createEmergencyStopPort(repository: AiopsRepository): EmergencyStopPort {
  return {
    async isActive(workspaceId: string): Promise<boolean> {
      const state = await repository.getEmergencyStop(workspaceId);
      return state?.active === true;
    },
    async get(workspaceId: string): Promise<EmergencyStopState> {
      const state = await repository.getEmergencyStop(workspaceId);
      return state ?? { workspaceId, active: false, updatedAt: 0 };
    },
  };
}

/** Narrow read-only backup & workspace enumeration port for AIOps daily patrols and live remediation probes (Part O.4). */
export interface AiopsBackupStatus {
  ageHours?: number;
  lastBackupAt?: number;
  lastRestoreAt?: number;
  held: boolean;
  source: "backup_manifest" | "restore_report" | "none";
}

export interface AiopsBackupStatusPort {
  latestBackup(): Promise<AiopsBackupStatus>;
  /** Lists active organization IDs for the scheduled daily patrol timer. */
  listWorkspaces?(): Promise<string[]>;
}

export const AIOPS_BACKUP_STATUS_PORT = token<AiopsBackupStatusPort>(
  "workspace.aiops-backup-status",
  "read-only backup/restore status and organization enumeration for AIOps patrols and probes",
);

/** Narrow read-only automation & BP52 data-sync health port provided by `modules/automation` for AIOps patrols and probes. */
export interface AiopsAutomationHealthSummary {
  failedFlows: number;
  syncErrors: number;
  failingFlowIds: string[];
}

export interface AiopsAutomationHealthPort {
  summary(workspace: string, sinceMs: number): Promise<AiopsAutomationHealthSummary>;
}

export const AIOPS_AUTOMATION_HEALTH_PORT = token<AiopsAutomationHealthPort>(
  "workspace.aiops-automation-health",
  "read-only failed flow and data-sync health summary for AIOps patrols and probes",
);

/** Narrow read-only model spend & provider health port provided by `modules/models` for AIOps patrols and probes. */
export interface AiopsModelsHealthSummary {
  spentMicros: number;
  limitMicros?: number;
  usageRatio?: number;
  degradedProviders: number;
  totalConnections: number;
  unhealthyConnectionIds: string[];
}

export interface AiopsModelsHealthPort {
  health(workspace: string, nowMs: number): Promise<AiopsModelsHealthSummary>;
}

export const AIOPS_MODELS_HEALTH_PORT = token<AiopsModelsHealthPort>(
  "workspace.aiops-models-health",
  "read-only AI model budget spend and provider health summary for AIOps patrols and probes",
);

/** Narrow system-level signal ingestion port so outside connection errors (`Y.2`, `Y.6`) correlate into AIOps incidents cleanly. */
export interface AiopsSignalIngestionPort {
  correlateSystemSignal(
    workspaceId: string,
    signal: IncidentSignalInput,
  ): Promise<{ incidentId: string; created: boolean }>;
  /** Appends a system timeline note (and optionally resolves) a correlated incident when recovery occurs (Y.6). */
  appendSystemNote?(
    workspaceId: string,
    incidentId: string,
    summary: string,
    options?: { resolve?: boolean },
  ): Promise<void>;
}

export const AIOPS_SIGNAL_INGESTION_PORT = token<AiopsSignalIngestionPort>(
  "workspace.aiops-signal-ingestion",
  "correlates system-level operational signals such as outside connection errors into AIOps incidents",
  "on-use",
);
