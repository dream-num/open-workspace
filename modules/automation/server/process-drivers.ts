import { randomUUID } from "node:crypto";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { externalRecordSchema, type ExternalRecordReference } from "@open-workspace/core/resource";
import {
  AUTOMATION_DRIVER_CAPABILITIES,
  declaredProcessDriverSchema,
  DRIVER_KINDS,
  DRIVER_TARGET_KINDS,
  driverRetryPolicySchema,
  HANDOVER_STATES,
  handoverPointSpecSchema,
  parseTraceparent,
  sanitizeCorrelationId,
  TRACE_REFS_DRIVERS_EVENTS,
  type DeclaredProcessDriver,
  type DriverKind,
  type DriverRetryPolicy,
  type DriverTargetKind,
  type HandoverPointSpec,
  type HandoverState,
} from "@open-workspace/core/trace-propagation";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ProjectRecordsPort } from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import {
  memoryCrossSystemTraces,
  recordCrossSystemSpan,
  resolveOutboundTrace,
  type CrossSystemTracesRepository,
} from "@open-workspace/server-core/trace-propagation";
import {
  canAccessConnectionLive,
  hasConnectionsAdminPrivilege,
} from "./knowledge-outside-record-anchor.ts";
import type { AutomationRepository } from "./repository.ts";

/*
 * Part Y.5 (BP78; XSY-BP-005, XSY-BP-AT-05):
 * Declared Process Drivers & Handover Points.
 *
 * - Every flow, sub-flow, or decision action may declare:
 *   - `driverKind: "workspace"`: Open Workspace owns waits, retries, timeouts, and completion.
 *   - `driverKind: "outside_system"`: Names `driverSystemName` (e.g. "SAP ERP"), `startHandover`, and `endHandover`.
 *     Open Workspace executes its declared part, reports completion STRICTLY ONCE at `endHandover`
 *     (enforced by atomic DB compare-and-set so duplicate handover calls NEVER emit duplicate events/callbacks),
 *     and NEVER schedules retries or timeouts on the outside process (refusing retry/timeout attempts!).
 * - Operates 100% unconditionally without any AI model configured (Part P.3).
 */

const allChannels = ["http", "mcp", "cli", "automation"] as const;
const nonempty: JsonSchema = { type: "string", minLength: 1 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };
const freeObj: JsonSchema = { type: "object", additionalProperties: true };

export const processDriverEvents: readonly EventDefinition[] = [
  {
    type: TRACE_REFS_DRIVERS_EVENTS.driverHandoverCompleted,
    version: 1,
    resource: "automation.flow",
    description: "Open Workspace completed its declared part of a cross-system process and reported handover completion once at the declared ending point.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "targetKind", "targetId", "driverKind", "handoverState", "completedAt", "reportedOnce"],
      properties: {
        id: nonempty,
        targetKind: { type: "string", enum: [...DRIVER_TARGET_KINDS] },
        targetId: nonempty,
        driverKind: { type: "string", enum: [...DRIVER_KINDS] },
        driverSystemName: nonempty,
        connectionId: nonempty,
        endHandoverName: nonempty,
        handoverState: { type: "string", enum: [...HANDOVER_STATES] },
        completedAt: nonNegInt,
        reportedOnce: { type: "boolean" },
        correlationId: nonempty,
        traceparent: nonempty,
        decisionId: nonempty,
        flowRunId: nonempty,
      },
    },
  },
];

export interface DeclareDriverInput {
  targetKind: DriverTargetKind;
  targetId: string;
  driverKind: DriverKind;
  driverSystemName?: string;
  connectionId?: string;
  startHandover?: HandoverPointSpec;
  endHandover?: HandoverPointSpec;
  retryPolicy?: DriverRetryPolicy;
}

export interface GetDriverInput {
  id?: string;
  targetKind?: DriverTargetKind;
  targetId?: string;
}

export interface ListDriversInput {
  targetKind?: DriverTargetKind;
  targetId?: string;
  driverKind?: DriverKind;
  handoverState?: HandoverState;
  connectionId?: string;
  limit?: number;
}

export interface ReportHandoverInput {
  id?: string;
  targetKind?: DriverTargetKind;
  targetId?: string;
  action?: "complete" | "retry" | "timeout";
  correlationId?: string;
  traceparent?: string;
  decisionId?: string;
  flowRunId?: string;
  receipt?: Record<string, unknown>;
  externalRecords?: ExternalRecordReference[];
}

export interface ProcessDriversServiceOptions {
  repository?: CrossSystemTracesRepository;
  automationRepository?: AutomationRepository;
  events: Events;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  memberships?: Pick<Memberships, "groupsOf">;
  decisions?: () => ProjectRecordsPort | undefined;
  flowsVisible?: (context: ExecutionContext, flowId: string) => Promise<boolean>;
  flowsEditable?: (context: ExecutionContext, flowId: string) => Promise<boolean>;
  now?: () => number;
}

function assertNonGuest(context: ExecutionContext): void {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot declare or inspect process drivers.");
  }
}

export function createProcessDriversService(options: ProcessDriversServiceOptions) {
  const repository = options.repository ?? memoryCrossSystemTraces();
  const { automationRepository, events, adminPrivileges, memberships, decisions, flowsVisible, flowsEditable } = options;
  const now = options.now ?? Date.now;
  const accessDeps = { automationRepository, adminPrivileges, memberships, decisions };

  async function canAccessTarget(
    context: ExecutionContext,
    targetKind: DriverTargetKind,
    targetId: string,
    mode: "read" | "write",
  ): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "guest") return false;

    if (targetKind === "flow" || targetKind === "subflow") {
      if (await hasConnectionsAdminPrivilege(context, adminPrivileges)) return true;
      // Authoritative when provided (no owner fallback override when flowsEditable/flowsVisible refuses!).
      if (mode === "write" && flowsEditable) {
        return flowsEditable(context, targetId).catch(() => false);
      }
      if (mode === "read" && flowsVisible) {
        return flowsVisible(context, targetId).catch(() => false);
      }
      if (automationRepository) {
        const docFlow = await automationRepository.documentFlow(context.workspace, targetId).catch(() => undefined);
        if (docFlow) {
          return docFlow.owner.id === context.actor.id || docFlow.enabledBy?.id === context.actor.id;
        }
        const legacy = await automationRepository.flow(context.workspace, targetId).catch(() => undefined);
        if (legacy) {
          return legacy.owner.id === context.actor.id;
        }
      }
      return false;
    }

    if (targetKind === "decision_action") {
      // Never bypass decision visibility/ownership for automation/connections admins!
      const decisionId = targetId.includes(":") ? targetId.split(":")[0] : targetId;
      const port = decisions?.();
      if (!port) return false;
      const decision = await port.getDecision(context, decisionId).catch(() => undefined);
      if (!decision) return false;
      if (mode === "read") return true;
      // Restrict decision_action driver declarations and handover reporting strictly to owner or deciders (NOT consultedIds!).
      const uid = context.actor.id;
      return decision.ownerId === uid || decision.deciderIds.includes(uid);
    }

    return false;
  }

  async function canAccessFlowRun(context: ExecutionContext, flowRunId: string): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    if (context.role === "guest") return false;
    if (!automationRepository) return false;
    const docRun = await automationRepository.documentRun(context.workspace, flowRunId).catch(() => undefined);
    if (!docRun) return false;
    if (await hasConnectionsAdminPrivilege(context, adminPrivileges)) return true;
    if (flowsEditable) {
      return flowsEditable(context, docRun.flow).catch(() => false);
    }
    return docRun.actor.id === context.actor.id;
  }

  async function declare(context: ExecutionContext, input: DeclareDriverInput): Promise<DeclaredProcessDriver> {
    assertNonGuest(context);
    const targetId = input.targetId?.trim();
    if (!targetId) throw new WorkspaceError("invalid_input", "targetId is required.");

    if (!(await canAccessTarget(context, input.targetKind, targetId, "write"))) {
      throw new WorkspaceError("forbidden", `You do not have permission to declare a process driver for ${input.targetKind} "${targetId}".`);
    }

    const connectionId = input.connectionId?.trim() || undefined;
    if (connectionId && !(await canAccessConnectionLive(context, connectionId, accessDeps))) {
      throw new WorkspaceError("forbidden", `You do not have permission to bind connection "${connectionId}" to this process driver.`);
    }

    const driverSystemName = input.driverSystemName?.trim() || undefined;
    if (input.driverKind === "outside_system") {
      if (!driverSystemName) {
        throw new WorkspaceError("invalid_input", "driverSystemName is required when driverKind is outside_system.");
      }
      if (
        input.retryPolicy
        && ((input.retryPolicy.maxRetries ?? 0) > 0
          || (input.retryPolicy.timeoutMs ?? 0) > 0
          || (input.retryPolicy.backoffMs ?? 0) > 0)
      ) {
        throw new WorkspaceError(
          "invalid_input",
          `Cannot configure workspace retries, backoff, or timeouts on an outside-system driven target (${driverSystemName} owns retries and timeouts).`,
        );
      }
    }

    const at = now();
    const existing = await repository.findDriverByTarget(context.workspace, input.targetKind, targetId);
    const record: DeclaredProcessDriver = {
      id: existing?.id ?? randomUUID(),
      workspaceId: context.workspace,
      targetKind: input.targetKind,
      targetId,
      driverKind: input.driverKind,
      ...(driverSystemName ? { driverSystemName } : {}),
      ...(connectionId ? { connectionId } : {}),
      ...(input.startHandover ? { startHandover: input.startHandover } : {}),
      ...(input.endHandover ? { endHandover: input.endHandover } : {}),
      ...(input.driverKind === "workspace" && input.retryPolicy ? { retryPolicy: input.retryPolicy } : {}),
      handoverState: existing?.handoverState ?? "idle",
      ...(existing?.completedAt !== undefined ? { completedAt: existing.completedAt } : {}),
      ...(existing?.completionReceipt ? { completionReceipt: existing.completionReceipt } : {}),
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };

    return repository.upsertDriver(record);
  }

  async function get(context: ExecutionContext, input: GetDriverInput): Promise<DeclaredProcessDriver> {
    assertNonGuest(context);
    const lookupById = Boolean(input.id?.trim());
    let found: DeclaredProcessDriver | undefined;
    if (lookupById) {
      found = await repository.getDriver(context.workspace, input.id!.trim());
    } else if (input.targetKind && input.targetId?.trim()) {
      found = await repository.findDriverByTarget(context.workspace, input.targetKind, input.targetId.trim());
    } else {
      throw new WorkspaceError("invalid_input", "Provide either id or both targetKind and targetId.");
    }
    if (!found || !(await canAccessTarget(context, found.targetKind, found.targetId, "read"))) {
      // Uniform 404 on direct lookup by ID eliminates 404-vs-403 existence oracle!
      if (lookupById || !found) {
        throw new WorkspaceError("not_found", "Declared process driver was not found.");
      }
      throw new WorkspaceError("forbidden", "You do not have permission to inspect this declared process driver.");
    }
    return found;
  }

  async function list(context: ExecutionContext, input: ListDriversInput): Promise<{ items: DeclaredProcessDriver[] }> {
    assertNonGuest(context);
    const rows = await repository.listDrivers(context.workspace, {
      ...(input.targetKind ? { targetKind: input.targetKind } : {}),
      ...(input.targetId?.trim() ? { targetId: input.targetId.trim() } : {}),
      ...(input.driverKind ? { driverKind: input.driverKind } : {}),
      ...(input.handoverState ? { handoverState: input.handoverState } : {}),
      ...(input.connectionId?.trim() ? { connectionId: input.connectionId.trim() } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });
    const visible: DeclaredProcessDriver[] = [];
    for (const row of rows) {
      if (await canAccessTarget(context, row.targetKind, row.targetId, "read")) {
        visible.push(row);
      }
    }
    return { items: visible };
  }

  async function reportHandover(context: ExecutionContext, input: ReportHandoverInput) {
    assertNonGuest(context);
    const lookupById = Boolean(input.id?.trim());
    let found: DeclaredProcessDriver | undefined;
    if (lookupById) {
      found = await repository.getDriver(context.workspace, input.id!.trim());
    } else if (input.targetKind && input.targetId?.trim()) {
      found = await repository.findDriverByTarget(context.workspace, input.targetKind, input.targetId.trim());
    } else {
      throw new WorkspaceError("invalid_input", "Provide either id or both targetKind and targetId.");
    }
    if (!found || !(await canAccessTarget(context, found.targetKind, found.targetId, "read"))) {
      if (lookupById || !found) {
        throw new WorkspaceError("not_found", "Declared process driver was not found.");
      }
      throw new WorkspaceError("forbidden", "You do not have permission to report handover for this process driver.");
    }
    if (!(await canAccessTarget(context, found.targetKind, found.targetId, "write"))) {
      throw new WorkspaceError("forbidden", "You do not have permission to report handover for this process driver.");
    }

    // Strictly validate caller-supplied traceparent, correlationId, decisionId, and flowRunId (Fix 2)!
    let explicitTraceparent: string | undefined;
    if (input.traceparent !== undefined && input.traceparent.trim().length > 0) {
      const parsed = parseTraceparent(input.traceparent);
      if (!parsed) {
        throw new WorkspaceError("invalid_input", "traceparent must be a valid W3C traceparent (00-<32hex>-<16hex>-<2hex>).");
      }
      explicitTraceparent = parsed.raw;
    }
    let explicitCorrelationId: string | undefined;
    if (input.correlationId !== undefined && input.correlationId.trim().length > 0) {
      const trimmed = input.correlationId.trim();
      const safe = sanitizeCorrelationId(trimmed);
      if (!safe || safe !== trimmed) {
        throw new WorkspaceError("invalid_input", "correlationId contains invalid characters.");
      }
      explicitCorrelationId = safe;
    }

    const linkedDecisionId = input.decisionId?.trim() || undefined;
    if (linkedDecisionId && !(await canAccessTarget(context, "decision_action", linkedDecisionId, "write"))) {
      throw new WorkspaceError("forbidden", "You do not have permission to attach handover spans to this decision.");
    }
    const linkedFlowRunId = input.flowRunId?.trim() || undefined;
    if (linkedFlowRunId && !(await canAccessFlowRun(context, linkedFlowRunId))) {
      throw new WorkspaceError("forbidden", "You do not have permission to attach handover spans to this flow run.");
    }

    const action = input.action ?? "complete";
    // Y.5 (XSY-BP-AT-05): STRICT enforcement — never schedule retries or timeouts on outside-system driven targets!
    if (found.driverKind === "outside_system" && (action === "retry" || action === "timeout")) {
      const system = found.driverSystemName ?? "the outside system";
      throw new WorkspaceError(
        "precondition_failed",
        `Open Workspace never schedules ${action === "retry" ? "retries" : "timeouts"} on outside-system driven targets: ${system} owns retries and timeouts for ${found.targetKind} "${found.targetId}".`,
      );
    }

    if (action !== "complete") {
      return {
        driver: found,
        reported: false,
        duplicateSuppressed: false,
        retriesScheduled: action === "retry" ? 1 : 0,
        timeoutsScheduled: action === "timeout" ? 1 : 0,
      };
    }

    const at = now();
    // Never inherit another user's traceId from workspace spans via arbitrary correlationId!
    const trace = await resolveOutboundTrace(
      {
        workspace: context.workspace,
        actor: context.actor,
        correlationId: explicitCorrelationId ?? sanitizeCorrelationId(context.correlationId) ?? found.targetId,
        traceparent: explicitTraceparent ?? context.traceparent,
        requestId: context.requestId,
      },
      { allowRepositoryInheritance: false, spanSeed: `handover:${found.id}:${at}` },
    );

    const outcome = await repository.completeHandoverOnce(context.workspace, found.id, at, input.receipt);
    if (!outcome.driver) {
      throw new WorkspaceError("not_found", "Declared process driver was removed before handover completion.");
    }
    if (outcome.transitioned) {
      const channel = outcome.driver.endHandover?.kind === "cloudevent" ? "cloudevents" : "webhook";
      await recordCrossSystemSpan(repository, events, { ...context, correlationId: trace.correlationId, traceparent: trace.traceparent }, {
        traceId: trace.traceId,
        spanId: trace.spanId,
        ...(trace.parentSpanId ? { parentSpanId: trace.parentSpanId } : {}),
        correlationId: trace.correlationId,
        traceparent: trace.traceparent,
        direction: "outbound",
        channel,
        operationName: outcome.driver.endHandover?.name ?? `driver.handover.${outcome.driver.targetKind}`,
        ...(outcome.driver.connectionId ? { connectionId: outcome.driver.connectionId } : {}),
        ...(linkedDecisionId ? { decisionId: linkedDecisionId } : {}),
        ...(linkedFlowRunId ? { flowRunId: linkedFlowRunId } : {}),
        stageTimeClass: "outside_call",
        status: "ok",
        startedAt: at,
        endedAt: at,
        durationMs: 0,
        ...(input.externalRecords?.[0] ? { externalRecord: input.externalRecords[0] } : {}),
        sourceResourceType: outcome.driver.targetKind === "decision_action" ? "projects.decision" : "automation.flow",
        sourceResourceId: outcome.driver.targetId,
        metadata: {
          driverId: outcome.driver.id,
          driverKind: outcome.driver.driverKind,
          ...(outcome.driver.driverSystemName ? { driverSystemName: outcome.driver.driverSystemName } : {}),
          reportedOnce: true,
        },
      });
      await events.publish(
        { ...context, correlationId: trace.correlationId, traceparent: trace.traceparent },
        TRACE_REFS_DRIVERS_EVENTS.driverHandoverCompleted,
        {
          id: outcome.driver.id,
          targetKind: outcome.driver.targetKind,
          targetId: outcome.driver.targetId,
          driverKind: outcome.driver.driverKind,
          ...(outcome.driver.driverSystemName ? { driverSystemName: outcome.driver.driverSystemName } : {}),
          ...(outcome.driver.connectionId ? { connectionId: outcome.driver.connectionId } : {}),
          ...(outcome.driver.endHandover?.name ? { endHandoverName: outcome.driver.endHandover.name } : {}),
          handoverState: outcome.driver.handoverState,
          completedAt: outcome.driver.completedAt ?? at,
          reportedOnce: true,
          correlationId: trace.correlationId,
          traceparent: trace.traceparent,
          ...(linkedDecisionId ? { decisionId: linkedDecisionId } : {}),
          ...(linkedFlowRunId ? { flowRunId: linkedFlowRunId } : {}),
        },
        { subject: outcome.driver.targetId },
      );
    }

    return {
      driver: outcome.driver,
      reported: outcome.transitioned,
      duplicateSuppressed: !outcome.transitioned,
      retriesScheduled: 0,
      timeoutsScheduled: 0,
      correlationId: trace.correlationId,
      traceparent: trace.traceparent,
    };
  }

  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({
    definition,
    run: run as Capability["run"],
  });

  const capabilities: Capability[] = [
    capability<DeclareDriverInput>({
      id: AUTOMATION_DRIVER_CAPABILITIES.declare,
      version: 1,
      module: "automation",
      kind: "command",
      effect: "write",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      execution: "inline",
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "automation.flow" }],
      description: "Declares whether a flow, sub-flow, or decision action is driven by Open Workspace or by a named outside system, together with explicit starting and ending handover contracts and retry ownership rules.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["targetKind", "targetId", "driverKind"],
        properties: {
          targetKind: { type: "string", enum: [...DRIVER_TARGET_KINDS], description: "Target process boundary kind: flow, subflow, or decision_action." },
          targetId: { type: "string", minLength: 1, maxLength: 200, description: "ID of the flow, sub-flow, or decision action." },
          driverKind: { type: "string", enum: [...DRIVER_KINDS], description: "Process driver ownership: workspace or outside_system." },
          driverSystemName: { type: "string", minLength: 1, maxLength: 200, description: "Name of the driving outside system (required when driverKind is outside_system)." },
          connectionId: { type: "string", minLength: 1, maxLength: 200, description: "Optional outside connection ID associated with the driving system." },
          startHandover: handoverPointSpecSchema,
          endHandover: handoverPointSpecSchema,
          retryPolicy: driverRetryPolicySchema,
        },
      },
      output: declaredProcessDriverSchema,
    }, (input, context) => declare(context, input)),

    capability<GetDriverInput>({
      id: AUTOMATION_DRIVER_CAPABILITIES.get,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      execution: "inline",
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.flow" }],
      description: "Reads one declared process driver and its starting/ending handover points and completion state by driver ID or by targetKind and targetId under live caller access checks.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200, description: "Declared process driver ID." },
          targetKind: { type: "string", enum: [...DRIVER_TARGET_KINDS], description: "Target kind when resolving by target." },
          targetId: { type: "string", minLength: 1, maxLength: 200, description: "Target ID when resolving by target." },
        },
      },
      output: declaredProcessDriverSchema,
    }, (input, context) => get(context, input)),

    capability<ListDriversInput>({
      id: AUTOMATION_DRIVER_CAPABILITIES.list,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      execution: "inline",
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.flow" }],
      description: "Lists declared process drivers and handover states filtered by target kind, driver kind, connection, or handover state, strictly restricted to targets the caller may read.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          targetKind: { type: "string", enum: [...DRIVER_TARGET_KINDS], description: "Filter by target kind." },
          targetId: { type: "string", minLength: 1, maxLength: 200, description: "Filter by target ID." },
          driverKind: { type: "string", enum: [...DRIVER_KINDS], description: "Filter by workspace or outside_system driver." },
          handoverState: { type: "string", enum: [...HANDOVER_STATES], description: "Filter by handover completion state." },
          connectionId: { type: "string", minLength: 1, maxLength: 200, description: "Filter by associated connection ID." },
          limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum drivers to return (default 500)." },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["items"],
        properties: {
          items: { type: "array", items: declaredProcessDriverSchema },
        },
      },
    }, (input, context) => list(context, input)),

    capability<ReportHandoverInput>({
      id: AUTOMATION_DRIVER_CAPABILITIES.reportHandover,
      version: 1,
      module: "automation",
      kind: "command",
      effect: "write",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      execution: "inline",
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "automation.flow" }],
      description: "Reports completion strictly once at a declared ending handover point using atomic compare-and-set to prevent duplicate callbacks, and refuses retry or timeout scheduling on outside-system driven processes.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200, description: "Declared process driver ID." },
          targetKind: { type: "string", enum: [...DRIVER_TARGET_KINDS], description: "Target kind when resolving by target." },
          targetId: { type: "string", minLength: 1, maxLength: 200, description: "Target ID when resolving by target." },
          action: { type: "string", enum: ["complete", "retry", "timeout"], description: "Handover action (complete reports once; retry and timeout are refused on outside_system drivers)." },
          correlationId: { type: "string", minLength: 1, maxLength: 200, description: "Correlation ID linking the handover completion span to the cross-system trace." },
          traceparent: { type: "string", minLength: 1, maxLength: 128, description: "Optional W3C traceparent header carried across the handover boundary." },
          decisionId: { type: "string", minLength: 1, maxLength: 200, description: "Optional decision ID included in the completion handover." },
          flowRunId: { type: "string", minLength: 1, maxLength: 200, description: "Optional flow run ID completing its delegated workspace stage." },
          receipt: { ...freeObj, description: "Structured completion receipt payload handed back at the ending handover point." },
          externalRecords: { type: "array", items: externalRecordSchema, description: "Optional payload-free external record references touched during the delegated stage." },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["driver", "reported", "duplicateSuppressed", "retriesScheduled", "timeoutsScheduled"],
        properties: {
          driver: declaredProcessDriverSchema,
          reported: { type: "boolean" },
          duplicateSuppressed: { type: "boolean" },
          retriesScheduled: nonNegInt,
          timeoutsScheduled: nonNegInt,
          correlationId: nonempty,
          traceparent: nonempty,
        },
      },
    }, (input, context) => reportHandover(context, input)),
  ];

  return {
    declare,
    get,
    list,
    reportHandover,
    capabilities,
  };
}
