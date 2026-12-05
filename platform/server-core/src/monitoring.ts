import { token } from "./module.ts";

/*
 * Single-machine operational monitoring port (BP48, MON-001, MON-002): the API host provides a live snapshot of
 * dependency health, queues, outbox lag, storage disk usage, active TLS certificate expiry and Node.js process
 * metrics without exposing secrets, internal hostnames or tenant data. The admin module exposes this snapshot to
 * deployment administrators via `admin.monitoring.health.get`.
 */

export type DependencyState = "up" | "down";
export type OptionalServiceState = "ready" | "unavailable" | "not_configured";
export type WorkerState = "running" | "disabled" | "held";
export type TlsCertificateSource = "public" | "lan" | "gateway";

export interface ReadinessReport {
  status: "ok" | "degraded";
  ready: boolean;
  reason?: string;
  checks: {
    database: DependencyState;
    storage: DependencyState;
    bus: DependencyState;
    worker: WorkerState;
  };
  services: {
    covers: OptionalServiceState;
    recording: OptionalServiceState;
    media: OptionalServiceState;
  };
}

export interface DiskUsageSummary {
  totalBytes: number;
  usedBytes: number;
  availableBytes: number;
  usageRatio: number;
}

export interface TlsCertificateSummary {
  source: TlsCertificateSource;
  expiresAt: string;
  expiresInSeconds: number;
}

export interface MonitoringHealthSnapshot {
  status: "ok" | "degraded";
  ready: boolean;
  reason?: string;
  version: string;
  roles: string[];
  database: {
    engine: string;
    state: DependencyState;
    pingSeconds: number;
    pool?: { open: number; idle: number; waiting: number; max: number };
  };
  storage: {
    kind: "local" | "s3";
    state: DependencyState;
    disk?: DiskUsageSummary;
  };
  bus: {
    kind: "memory" | "redis";
    state: DependencyState;
  };
  worker: {
    state: WorkerState;
  };
  services: {
    covers: OptionalServiceState;
    recording: OptionalServiceState;
    media: OptionalServiceState;
  };
  queues: {
    totalQueued: number;
    totalRetrying: number;
    totalRunning: number;
    totalFailed: number;
    byQueue: { queue: string; state: string; count: number }[];
  };
  outbox: {
    undispatched: number;
    lagSeconds: number;
  };
  sessions: {
    websockets: { live: number; collaboration: number; other: number };
    collaborationRooms: number;
    collaborationParticipants: number;
  };
  tls: {
    certificates: TlsCertificateSummary[];
  };
  process: {
    uptimeSeconds: number;
    residentMemoryBytes: number;
    heapUsedBytes: number;
    heapTotalBytes: number;
    eventLoopLagSeconds: { p50: number; p90: number; p99: number };
  };
  metricsEndpointEnabled: boolean;
}

export interface MonitoringHealthProvider {
  snapshot(): Promise<MonitoringHealthSnapshot>;
}

export const MONITORING_HEALTH = token<MonitoringHealthProvider>(
  "workspace.monitoring.health",
  "single-machine operational health, queue, storage, TLS and process snapshot for deployment administrators",
);
