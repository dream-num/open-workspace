import { X509Certificate } from "node:crypto";
import { readFile, statfs } from "node:fs/promises";
import { join } from "node:path";
import type { Config } from "@open-workspace/server-core/config";
import type { ConfigurationService } from "@open-workspace/server-core/config/service";
import type { OutboxRepository } from "@open-workspace/server-core/events/repository";
import type {
  DiskUsageSummary,
  MonitoringHealthSnapshot,
  OptionalServiceState,
  ReadinessReport,
  TlsCertificateSummary,
  WorkerState,
} from "@open-workspace/server-core/monitoring";
import type { TaskRepository } from "@open-workspace/server-core/tasks/repository";
import type { workspaceMetrics } from "./metrics.ts";

/*
 * Single-machine operational monitoring (BP48, MON-001, MON-002):
 * - Shared probe logic for `/readyz`, Prometheus collectors, and `admin.monitoring.health.get`.
 * - Reports only safe operational states and aggregates: never secrets, internal URLs/hostnames, or tenant PII.
 */

export async function readDiskUsage(directory: string): Promise<DiskUsageSummary | undefined> {
  try {
    const info = await statfs(directory);
    const totalBytes = Number(info.blocks) * Number(info.bsize);
    const availableBytes = Number(info.bavail) * Number(info.bsize);
    if (!Number.isFinite(totalBytes) || totalBytes <= 0 || !Number.isFinite(availableBytes) || availableBytes < 0) return undefined;
    const usedBytes = Math.max(0, totalBytes - availableBytes);
    const usageRatio = Math.min(1, Math.max(0, usedBytes / totalBytes));
    return { totalBytes, usedBytes, availableBytes, usageRatio };
  } catch {
    return undefined;
  }
}

async function certificateExpiryFromPem(path: string, source: "lan" | "gateway", now: number): Promise<TlsCertificateSummary | undefined> {
  try {
    const pem = await readFile(path, "utf8");
    const first = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(pem)?.[0];
    if (!first) return undefined;
    const cert = new X509Certificate(first);
    const expiresMs = Date.parse(cert.validTo);
    if (!Number.isFinite(expiresMs)) return undefined;
    return {
      source,
      expiresAt: new Date(expiresMs).toISOString(),
      expiresInSeconds: Math.floor((expiresMs - now) / 1000),
    };
  } catch {
    return undefined;
  }
}

export async function readTlsCertificates(input: {
  dataDir: string;
  gatewayCertPath?: string;
  publicExpiresAt?: string;
  now?: () => number;
}): Promise<TlsCertificateSummary[]> {
  const now = (input.now ?? Date.now)();
  const found: TlsCertificateSummary[] = [];
  if (input.publicExpiresAt) {
    const expiresMs = Date.parse(input.publicExpiresAt);
    if (Number.isFinite(expiresMs)) {
      found.push({
        source: "public",
        expiresAt: new Date(expiresMs).toISOString(),
        expiresInSeconds: Math.floor((expiresMs - now) / 1000),
      });
    }
  }
  const lan = await certificateExpiryFromPem(join(input.dataDir, "lan-https", "server.pem"), "lan", now);
  if (lan) found.push(lan);
  if (input.gatewayCertPath) {
    const gw = await certificateExpiryFromPem(input.gatewayCertPath, "gateway", now);
    if (gw) found.push(gw);
  }
  return found;
}

async function probeReadyUrl(address: string): Promise<OptionalServiceState> {
  try {
    const base = new URL(address);
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) return "unavailable";
    const target = new URL("health/ready", base.href.endsWith("/") ? base : `${base.href}/`);
    const response = await fetch(target, { signal: AbortSignal.timeout(1500), redirect: "error" });
    await response.body?.cancel().catch(() => undefined);
    return response.ok ? "ready" : "unavailable";
  } catch {
    return "unavailable";
  }
}

export interface MonitoringInputs {
  config: Config;
  version: string;
  isClosing: () => boolean;
  isDraining: () => boolean;
  isHeld: () => boolean;
  pingDatabase: () => Promise<void>;
  databasePool: () => { open: number; idle: number; waiting: number; max: number } | undefined;
  pingStorage: () => Promise<void>;
  busState: () => "up" | "down";
  tasks: Pick<TaskRepository, "counts">;
  outbox: Pick<OutboxRepository, "stats" | "undispatched">;
  configuration: Pick<ConfigurationService, "definition" | "value">;
  moduleStatus: () => Promise<Record<string, unknown>>;
  publicCertificateExpiresAt: () => string | undefined;
  socketCounts: () => { live: number; collaboration: number; other: number };
  collaborationRooms: () => Map<string, number>;
  eventLoopLag: () => { p50: number; p90: number; p99: number };
  metricsEnabled: () => boolean;
  now?: () => number;
}

export function createMonitoring(inputs: MonitoringInputs) {
  const now = inputs.now ?? Date.now;

  async function measureDatabase() {
    const started = performance.now();
    const ok = await inputs.pingDatabase().then(() => true, () => false);
    return { ok, pingSeconds: Math.max(0, (performance.now() - started) / 1000) };
  }

  async function measureStorage() {
    const ok = await inputs.pingStorage().then(() => true, () => false);
    const disk = await readDiskUsage(inputs.config.data);
    return { ok, disk };
  }

  async function measureOutbox() {
    const current = now();
    if (inputs.outbox.stats) {
      const stats = await inputs.outbox.stats();
      const lagSeconds = stats.undispatched > 0 && stats.oldestUndispatchedAt !== undefined
        ? Math.max(0, (current - stats.oldestUndispatchedAt) / 1000)
        : 0;
      return { undispatched: stats.undispatched, lagSeconds };
    }
    const pending = await inputs.outbox.undispatched(1000);
    const oldest = pending.length ? Date.parse(pending[0].time) : Number.NaN;
    return {
      undispatched: pending.length,
      lagSeconds: pending.length > 0 && Number.isFinite(oldest) ? Math.max(0, (current - oldest) / 1000) : 0,
    };
  }

  async function optionalServices(): Promise<ReadinessReport["services"]> {
    const modules = await inputs.moduleStatus().catch(() => ({} as Record<string, unknown>));
    const coversRaw = modules.covers as { ready?: boolean; reason?: string } | undefined;
    const covers: OptionalServiceState = !inputs.config.coversUrl
      ? "not_configured"
      : coversRaw?.ready === true
        ? "ready"
        : coversRaw?.reason === "unconfigured"
          ? "not_configured"
          : "unavailable";
    const recordingRaw = modules.recording as { recorder?: string } | undefined;
    const recording: OptionalServiceState = !recordingRaw?.recorder || recordingRaw.recorder === "not_configured"
      ? "not_configured"
      : recordingRaw.recorder === "ready"
        ? "ready"
        : "unavailable";
    let mediaUrl: string | undefined;
    if (inputs.configuration.definition("rtc.mediaUrl")) {
      mediaUrl = await inputs.configuration.value<string>("rtc.mediaUrl").catch(() => undefined);
    } else {
      mediaUrl = inputs.config.variables.WORKSPACE_RTC_MEDIA_URL?.trim() || undefined;
    }
    const media: OptionalServiceState = mediaUrl ? await probeReadyUrl(mediaUrl) : "not_configured";
    return { covers, recording, media };
  }

  function workerState(): WorkerState {
    if (inputs.config.worker === "off") return "disabled";
    return inputs.isHeld() ? "held" : "running";
  }

  async function readiness(): Promise<ReadinessReport> {
    const [db, storage, services] = await Promise.all([measureDatabase(), measureStorage(), optionalServices()]);
    const bus = inputs.busState();
    const checks: ReadinessReport["checks"] = {
      database: db.ok ? "up" : "down",
      storage: storage.ok ? "up" : "down",
      bus,
      worker: workerState(),
    };
    let reason: string | undefined;
    if (inputs.isClosing()) reason = "The server is shutting down.";
    else if (inputs.isDraining()) reason = "This machine is leaving its cluster.";
    else if (!db.ok) reason = "The database does not answer.";
    else if (!storage.ok) reason = "The file storage does not answer.";
    const ready = reason === undefined;
    return {
      status: ready ? "ok" : "degraded",
      ready,
      ...(reason ? { reason } : {}),
      checks,
      services,
    };
  }

  async function snapshot(): Promise<MonitoringHealthSnapshot> {
    const [db, storage, services, counts, outbox, certificates] = await Promise.all([
      measureDatabase(),
      measureStorage(),
      optionalServices(),
      inputs.tasks.counts().catch(() => [] as { queue: string; state: string; count: number }[]),
      measureOutbox().catch(() => ({ undispatched: 0, lagSeconds: 0 })),
      readTlsCertificates({
        dataDir: inputs.config.data,
        gatewayCertPath: inputs.config.gatewayTls?.certificate,
        publicExpiresAt: inputs.publicCertificateExpiresAt(),
        now,
      }),
    ]);
    let reason: string | undefined;
    if (inputs.isClosing()) reason = "The server is shutting down.";
    else if (inputs.isDraining()) reason = "This machine is leaving its cluster.";
    else if (!db.ok) reason = "The database does not answer.";
    else if (!storage.ok) reason = "The file storage does not answer.";
    const ready = reason === undefined;
    let totalQueued = 0;
    let totalRetrying = 0;
    let totalRunning = 0;
    let totalFailed = 0;
    for (const row of counts) {
      if (row.state === "queued" || row.state === "waiting") totalQueued += row.count;
      else if (row.state === "retrying") totalRetrying += row.count;
      else if (row.state === "running") totalRunning += row.count;
      else if (row.state === "failed") totalFailed += row.count;
    }
    const rooms = inputs.collaborationRooms();
    let participants = 0;
    for (const count of rooms.values()) participants += count;
    const pool = inputs.databasePool();
    const memory = process.memoryUsage();
    return {
      status: ready ? "ok" : "degraded",
      ready,
      ...(reason ? { reason } : {}),
      version: inputs.version,
      roles: [...inputs.config.roles],
      database: {
        engine: inputs.config.database,
        state: db.ok ? "up" : "down",
        pingSeconds: db.pingSeconds,
        ...(pool ? { pool } : {}),
      },
      storage: {
        kind: inputs.config.storage.kind,
        state: storage.ok ? "up" : "down",
        ...(storage.disk ? { disk: storage.disk } : {}),
      },
      bus: {
        kind: inputs.config.bus.kind,
        state: inputs.busState(),
      },
      worker: {
        state: workerState(),
      },
      services,
      queues: {
        totalQueued,
        totalRetrying,
        totalRunning,
        totalFailed,
        byQueue: counts.map((row) => ({ queue: row.queue, state: row.state, count: row.count })),
      },
      outbox,
      sessions: {
        websockets: inputs.socketCounts(),
        collaborationRooms: rooms.size,
        collaborationParticipants: participants,
      },
      tls: {
        certificates,
      },
      process: {
        uptimeSeconds: Math.round(process.uptime()),
        residentMemoryBytes: memory.rss,
        heapUsedBytes: memory.heapUsed,
        heapTotalBytes: memory.heapTotal,
        eventLoopLagSeconds: inputs.eventLoopLag(),
      },
      metricsEndpointEnabled: inputs.metricsEnabled(),
    };
  }

  async function collectMetrics(gauges: ReturnType<typeof workspaceMetrics>) {
    const [db, storage, outbox, certificates] = await Promise.all([
      measureDatabase(),
      measureStorage(),
      measureOutbox().catch(() => ({ undispatched: 0, lagSeconds: 0 })),
      readTlsCertificates({
        dataDir: inputs.config.data,
        gatewayCertPath: inputs.config.gatewayTls?.certificate,
        publicExpiresAt: inputs.publicCertificateExpiresAt(),
        now,
      }),
    ]);
    gauges.databaseUp.set(undefined, db.ok ? 1 : 0);
    gauges.databasePingSeconds.set(undefined, db.pingSeconds);
    gauges.storageUp.set(undefined, storage.ok ? 1 : 0);
    if (storage.disk) {
      gauges.storageDiskTotalBytes.set(undefined, storage.disk.totalBytes);
      gauges.storageDiskUsedBytes.set(undefined, storage.disk.usedBytes);
      gauges.storageDiskAvailableBytes.set(undefined, storage.disk.availableBytes);
      gauges.storageDiskUsageRatio.set(undefined, storage.disk.usageRatio);
    }
    gauges.outboxUndispatched.set(undefined, outbox.undispatched);
    gauges.outboxLagSeconds.set(undefined, outbox.lagSeconds);
    gauges.tlsCertificateExpirySeconds.reset();
    for (const certificate of certificates) {
      gauges.tlsCertificateExpirySeconds.set({ source: certificate.source }, certificate.expiresInSeconds);
    }
    gauges.tlsCertificatesActive.set(undefined, certificates.length);
  }

  return { readiness, snapshot, collectMetrics };
}
