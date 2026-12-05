import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { MonitoringHealthProvider } from "@open-workspace/server-core/monitoring";

/*
 * Deployment-level operational monitoring capability (BP48, MON-002):
 * Exposes structured single-machine health, database/storage/bus readiness, queue depth, outbox lag, active
 * WebSocket/collaboration sessions, TLS certificate expiry, and process memory/event-loop metrics to deployment
 * administrators over HTTP, CLI, and (when enabled) MCP. Never leaks secrets, internal URLs, or tenant PII.
 */

const dependencyState = { type: "string", enum: ["up", "down"] };
const serviceState = { type: "string", enum: ["ready", "unavailable", "not_configured"] };
const workerState = { type: "string", enum: ["running", "disabled", "held"] };

const healthOutput: JsonSchema = {
  type: "object",
  required: ["status", "ready", "version", "roles", "database", "storage", "bus", "worker", "services", "queues", "outbox", "sessions", "tls", "process", "metricsEndpointEnabled"],
  properties: {
    status: { type: "string", enum: ["ok", "degraded"] },
    ready: { type: "boolean" },
    reason: { type: "string" },
    version: { type: "string" },
    roles: { type: "array", items: { type: "string" } },
    database: {
      type: "object",
      required: ["engine", "state", "pingSeconds"],
      properties: {
        engine: { type: "string" },
        state: dependencyState,
        pingSeconds: { type: "number" },
        pool: {
          type: "object",
          required: ["open", "idle", "waiting", "max"],
          properties: { open: { type: "integer" }, idle: { type: "integer" }, waiting: { type: "integer" }, max: { type: "integer" } },
        },
      },
    },
    storage: {
      type: "object",
      required: ["kind", "state"],
      properties: {
        kind: { type: "string", enum: ["local", "s3"] },
        state: dependencyState,
        disk: {
          type: "object",
          required: ["totalBytes", "usedBytes", "availableBytes", "usageRatio"],
          properties: {
            totalBytes: { type: "number" },
            usedBytes: { type: "number" },
            availableBytes: { type: "number" },
            usageRatio: { type: "number" },
          },
        },
      },
    },
    bus: {
      type: "object",
      required: ["kind", "state"],
      properties: { kind: { type: "string", enum: ["memory", "redis"] }, state: dependencyState },
    },
    worker: {
      type: "object",
      required: ["state"],
      properties: { state: workerState },
    },
    services: {
      type: "object",
      required: ["covers", "recording", "media"],
      properties: { covers: serviceState, recording: serviceState, media: serviceState },
    },
    queues: {
      type: "object",
      required: ["totalQueued", "totalRetrying", "totalRunning", "totalFailed", "byQueue"],
      properties: {
        totalQueued: { type: "integer" },
        totalRetrying: { type: "integer" },
        totalRunning: { type: "integer" },
        totalFailed: { type: "integer" },
        byQueue: {
          type: "array",
          items: {
            type: "object",
            required: ["queue", "state", "count"],
            properties: { queue: { type: "string" }, state: { type: "string" }, count: { type: "integer" } },
          },
        },
      },
    },
    outbox: {
      type: "object",
      required: ["undispatched", "lagSeconds"],
      properties: { undispatched: { type: "integer" }, lagSeconds: { type: "number" } },
    },
    sessions: {
      type: "object",
      required: ["websockets", "collaborationRooms", "collaborationParticipants"],
      properties: {
        websockets: {
          type: "object",
          required: ["live", "collaboration", "other"],
          properties: { live: { type: "integer" }, collaboration: { type: "integer" }, other: { type: "integer" } },
        },
        collaborationRooms: { type: "integer" },
        collaborationParticipants: { type: "integer" },
      },
    },
    tls: {
      type: "object",
      required: ["certificates"],
      properties: {
        certificates: {
          type: "array",
          items: {
            type: "object",
            required: ["source", "expiresAt", "expiresInSeconds"],
            properties: {
              source: { type: "string", enum: ["public", "lan", "gateway"] },
              expiresAt: { type: "string" },
              expiresInSeconds: { type: "integer" },
            },
          },
        },
      },
    },
    process: {
      type: "object",
      required: ["uptimeSeconds", "residentMemoryBytes", "heapUsedBytes", "heapTotalBytes", "eventLoopLagSeconds"],
      properties: {
        uptimeSeconds: { type: "integer" },
        residentMemoryBytes: { type: "number" },
        heapUsedBytes: { type: "number" },
        heapTotalBytes: { type: "number" },
        eventLoopLagSeconds: {
          type: "object",
          required: ["p50", "p90", "p99"],
          properties: { p50: { type: "number" }, p90: { type: "number" }, p99: { type: "number" } },
        },
      },
    },
    metricsEndpointEnabled: { type: "boolean" },
  },
};

const definition: CapabilityDefinition = {
  id: "admin.monitoring.health.get",
  version: 1,
  module: "admin",
  kind: "query",
  effect: "none",
  idempotent: true,
  openWorld: false,
  administrative: true,
  channels: ["http", "cli"],
  leftOut: administrationLeftOut,
  execution: "inline",
  requires: { scopes: ["read"] },
  acts: [{ act: "read", resource: "workspace.deployment" }],
  description: "Returns a deployment administrator's structured single-machine operational health snapshot: database and storage readiness, disk usage, optional service reachability, task queue depth, outbox lag, active WebSocket and collaboration sessions, TLS certificate expiry, and Node.js memory and event-loop lag without exposing secrets or tenant data.",
  input: { type: "object", additionalProperties: false, properties: {} },
  output: healthOutput,
};

export function monitoringCapabilities(provider?: MonitoringHealthProvider): Capability[] {
  return [{
    definition,
    availability: () => provider
      ? { state: "ready" }
      : { state: "not_enabled", reason: "Operational monitoring health is available only on a composed workspace server." },
    run: async (_input, context: ExecutionContext) => {
      if (!context.scopes.includes("admin")) {
        throw new WorkspaceError("forbidden", "Only deployment administrators can inspect operational monitoring health.");
      }
      if (!provider) {
        throw new WorkspaceError("not_configured", "Operational monitoring health is not available on this host.");
      }
      return provider.snapshot();
    },
  }];
}
