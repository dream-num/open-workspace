import { randomUUID } from "node:crypto";
import {
  anchorResolutionResultSchema,
  passageAnchorHref,
  toWebAnnotationTarget,
  webAnnotationTargetSchema,
} from "@open-workspace/core/anchors";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { passageAnchorSchema } from "@open-workspace/core/knowledge";
import { externalRecordLocator } from "@open-workspace/core/resource";
import {
  AUTOMATION_EXTERNAL_REF_CAPABILITIES,
  formatExternalStatusAsOf,
  sanitizeCorrelationId,
  storedExternalRecordReferenceSchema,
  toExternalRecordReference,
  TRACE_REFS_DRIVERS_EVENTS,
  type StoredExternalRecordReference,
} from "@open-workspace/core/trace-propagation";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ProjectRecordsPort } from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import {
  memoryCrossSystemTraces,
  type CrossSystemTracesRepository,
} from "@open-workspace/server-core/trace-propagation";
import {
  canAccessConnectionLive,
  createOutsideRecordAnchorResolver,
  isExternalReferenceReadableLive,
  OUTSIDE_RECORD_ANCHOR_RESOURCE,
  type OutsideRecordPassageAnchor,
} from "./knowledge-outside-record-anchor.ts";
import type { AutomationRepository } from "./repository.ts";

/*
 * Part Y.4 (BP78; XSY-BP-004):
 * Payload-Free `ExternalRecordReference` Management & `outsideRecord` Anchor Resolution.
 *
 * - Stores ONLY the business record pointer (`connectionId`, `systemName`, `recordType`, `recordId`,
 *   `displayLabel`, optional `field`, optional safe `https:` `href`, `lastSeenStatus`, `lastSeenAt`).
 * - NEVER stores copies of remote ERP/CRM record bodies or state payloads (`additionalProperties: false` on inputs).
 * - Formats canonical display text: `"<status> — status as of <time>, from <system>"`.
 * - Enforces live connection access (and optional decision access) on every read and write.
 * - Operates 100% unconditionally without any AI model configured (Part P.3).
 */

const allChannels = ["http", "mcp", "cli", "automation"] as const;
const nonempty: JsonSchema = { type: "string", minLength: 1 };
const nonNegInt: JsonSchema = { type: "integer", minimum: 0 };

export const externalReferenceEvents: readonly EventDefinition[] = [
  {
    type: TRACE_REFS_DRIVERS_EVENTS.externalRefObserved,
    version: 1,
    resource: "automation.connection",
    description: "An external business record reference and its observed status/timestamp were recorded without copying remote record payload state.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "connectionId", "systemName", "recordType", "recordId", "displayLabel", "updatedAt"],
      properties: {
        id: nonempty,
        connectionId: nonempty,
        systemName: nonempty,
        recordType: nonempty,
        recordId: nonempty,
        displayLabel: nonempty,
        field: nonempty,
        lastSeenStatus: nonempty,
        lastSeenAt: nonempty,
        decisionId: nonempty,
        correlationId: nonempty,
        updatedAt: nonNegInt,
      },
    },
  },
];

export interface UpsertExternalRefInput {
  id?: string;
  connectionId: string;
  systemName?: string;
  recordType?: string;
  recordId: string;
  displayLabel: string;
  field?: string;
  href?: string;
  lastSeenStatus?: string;
  lastSeenAt?: string;
  decisionId?: string;
  correlationId?: string;
}

export interface GetExternalRefInput {
  id?: string;
  connectionId?: string;
  recordId?: string;
  field?: string;
}

export interface ListExternalRefsInput {
  connectedOnly?: boolean;
  connectionId?: string;
  recordId?: string;
  field?: string;
  decisionId?: string;
  correlationId?: string;
  limit?: number;
}

export interface RefreshExternalRefStatusInput {
  id?: string;
  connectionId?: string;
  recordId?: string;
  field?: string;
  lastSeenStatus: string;
  lastSeenAt?: string;
  href?: string;
  displayLabel?: string;
  correlationId?: string;
}

export interface ResolveOutsideRecordAnchorInput {
  connectionId: string;
  recordId: string;
  field?: string;
  revision?: string;
}

export interface ExternalReferenceView extends StoredExternalRecordReference {
  statusAsOfText: string;
  anchor: OutsideRecordPassageAnchor;
  anchorHref: string;
  webAnnotationTarget: ReturnType<typeof toWebAnnotationTarget>;
  externalRecord: ReturnType<typeof toExternalRecordReference>;
}

export interface ExternalReferencesServiceOptions {
  connected?(context: ExecutionContext): Promise<Set<string>>;
  repository?: CrossSystemTracesRepository;
  automationRepository?: AutomationRepository;
  events: Events;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  memberships?: Pick<Memberships, "groupsOf">;
  decisions?: () => ProjectRecordsPort | undefined;
  now?: () => number;
}

function assertNonGuest(context: ExecutionContext): void {
  if (context.role === "guest") {
    throw new WorkspaceError("forbidden", "Guests cannot read or write external record references.");
  }
}

function sanitizeOptionalHref(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const safe = externalRecordLocator(raw, true);
  if (!safe) {
    throw new WorkspaceError("invalid_input", "External record href must be a safe https:// URL without embedded credentials or secrets.");
  }
  return safe;
}

function normalizeIsoTimestamp(raw: string | undefined, fallbackMs: number): string {
  if (raw === undefined || raw.trim() === "") return new Date(fallbackMs).toISOString();
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new WorkspaceError("invalid_input", `Invalid ISO-8601 timestamp for lastSeenAt: ${raw}`);
  }
  return new Date(parsed).toISOString();
}

export function buildExternalReferenceView(ref: StoredExternalRecordReference): ExternalReferenceView {
  const anchor: OutsideRecordPassageAnchor = {
    kind: "outsideRecord",
    connectionId: ref.connectionId,
    recordId: ref.recordId,
    ...(ref.field ? { field: ref.field } : {}),
  };
  const resource = {
    workspace: ref.workspaceId,
    type: OUTSIDE_RECORD_ANCHOR_RESOURCE,
    id: ref.id,
    source: { connection: ref.connectionId, id: ref.recordId },
  };
  const resourceUri = `https://workspace.open-workspace.local/external-refs/${encodeURIComponent(ref.connectionId)}/${encodeURIComponent(ref.recordId)}`;
  return {
    ...ref,
    statusAsOfText: formatExternalStatusAsOf(ref),
    anchor,
    anchorHref: passageAnchorHref(resource, anchor, { revision: String(ref.updatedAt) }) ?? `#/flows/external-ref?connection=${encodeURIComponent(ref.connectionId)}&record=${encodeURIComponent(ref.recordId)}`,
    webAnnotationTarget: toWebAnnotationTarget(resourceUri, anchor, String(ref.updatedAt)),
    externalRecord: toExternalRecordReference(ref),
  };
}

export function createExternalReferencesService(options: ExternalReferencesServiceOptions) {
  const repository = options.repository ?? memoryCrossSystemTraces();
  const { automationRepository, events, adminPrivileges, memberships, decisions } = options;
  const now = options.now ?? Date.now;
  const accessDeps = { automationRepository, adminPrivileges, memberships, decisions };
  const anchorResolver = createOutsideRecordAnchorResolver({ repository, ...accessDeps });

  async function resolveSystemName(workspaceId: string, connectionId: string, explicit?: string): Promise<string> {
    if (explicit?.trim()) return explicit.trim();
    if (automationRepository) {
      const conn = await automationRepository.connection(workspaceId, connectionId).catch(() => undefined);
      if (conn?.name) return conn.name;
      const connector = await automationRepository.connector(workspaceId, connectionId).catch(() => undefined);
      if (connector?.name) return connector.name;
    }
    return connectionId;
  }

  function validateOptionalCorrelationId(raw?: string): string | undefined {
    if (raw === undefined) return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const safe = sanitizeCorrelationId(trimmed);
    if (!safe || safe !== trimmed) {
      throw new WorkspaceError("invalid_input", "correlationId must contain only safe identifier characters (alphanumeric, '.', '_', ':', '/', '-').");
    }
    return safe;
  }

  async function assertDecisionReadAccessIfGiven(context: ExecutionContext, decisionId: string | undefined): Promise<void> {
    if (!decisionId) return;
    if (context.actor.kind === "system") return;
    const port = decisions?.();
    // Fail closed when ProjectRecordsPort is unavailable!
    if (!port) {
      throw new WorkspaceError("forbidden", "Decision access verification is unavailable.");
    }
    const decision = await port.getDecision(context, decisionId).catch(() => undefined);
    if (!decision) {
      throw new WorkspaceError("forbidden", "You do not have permission to access this decision.");
    }
  }

  async function assertDecisionEditAccessIfGiven(context: ExecutionContext, decisionId: string | undefined): Promise<void> {
    if (!decisionId) return;
    if (context.actor.kind === "system") return;
    const port = decisions?.();
    // Fail closed when ProjectRecordsPort is unavailable!
    if (!port) {
      throw new WorkspaceError("forbidden", "Decision edit access verification is unavailable.");
    }
    const decision = await port.getDecision(context, decisionId).catch(() => undefined);
    if (!decision) {
      throw new WorkspaceError("forbidden", "You do not have permission to attach or modify external record references on this decision.");
    }
    const uid = context.actor.id;
    const canEdit = decision.ownerId === uid || decision.deciderIds.includes(uid) || decision.consultedIds.includes(uid);
    if (!canEdit) {
      throw new WorkspaceError("forbidden", "Modifying external record references linked to a decision requires owner, decider, or consulted edit access.");
    }
  }

  async function emitObserved(context: ExecutionContext, saved: StoredExternalRecordReference): Promise<void> {
    await events.publish(
      { ...context, ...(saved.correlationId ? { correlationId: saved.correlationId } : {}) },
      TRACE_REFS_DRIVERS_EVENTS.externalRefObserved,
      {
        id: saved.id,
        connectionId: saved.connectionId,
        systemName: saved.systemName,
        recordType: saved.recordType,
        recordId: saved.recordId,
        displayLabel: saved.displayLabel,
        ...(saved.field ? { field: saved.field } : {}),
        ...(saved.lastSeenStatus ? { lastSeenStatus: saved.lastSeenStatus } : {}),
        ...(saved.lastSeenAt ? { lastSeenAt: saved.lastSeenAt } : {}),
        ...(saved.decisionId ? { decisionId: saved.decisionId } : {}),
        ...(saved.correlationId ? { correlationId: saved.correlationId } : {}),
        updatedAt: saved.updatedAt,
      },
      { subject: saved.id },
    );
  }

  async function upsert(context: ExecutionContext, input: UpsertExternalRefInput): Promise<ExternalReferenceView> {
    assertNonGuest(context);
    const connectionId = input.connectionId?.trim();
    const recordId = input.recordId?.trim();
    const displayLabel = input.displayLabel?.trim();
    if (!connectionId) throw new WorkspaceError("invalid_input", "connectionId is required.");
    if (!recordId) throw new WorkspaceError("invalid_input", "recordId is required.");
    if (!displayLabel) throw new WorkspaceError("invalid_input", "displayLabel is required.");

    if (!(await canAccessConnectionLive(context, connectionId, accessDeps))) {
      throw new WorkspaceError("forbidden", `You do not have permission to access connection "${connectionId}".`);
    }
    const decisionId = input.decisionId?.trim() || undefined;
    await assertDecisionEditAccessIfGiven(context, decisionId);

    const at = now();
    const systemName = await resolveSystemName(context.workspace, connectionId, input.systemName);
    const href = sanitizeOptionalHref(input.href);
    const lastSeenStatus = input.lastSeenStatus?.trim() || undefined;
    const lastSeenAt = lastSeenStatus || input.lastSeenAt
      ? normalizeIsoTimestamp(input.lastSeenAt, at)
      : undefined;
    const field = input.field?.trim() || undefined;
    const explicitCorrelation = validateOptionalCorrelationId(input.correlationId);
    const correlationId = explicitCorrelation ?? sanitizeCorrelationId(context.correlationId) ?? undefined;
    const explicitId = input.id?.trim() || undefined;

    // Anti-IDOR check (Fix 1): verify live read + decision edit access on ANY existing row matched by `id` OR natural key!
    const existingById = explicitId
      ? await repository.getExternalReference(context.workspace, explicitId)
      : undefined;
    if (existingById) {
      if (existingById.connectionId !== connectionId) {
        throw new WorkspaceError("forbidden", "You cannot overwrite an external record reference belonging to another connection.");
      }
      if (!(await isExternalReferenceReadableLive(context, existingById, accessDeps))) {
        throw new WorkspaceError("forbidden", "You do not have permission to modify this external record reference.");
      }
      if (existingById.decisionId) {
        await assertDecisionEditAccessIfGiven(context, existingById.decisionId);
      }
    }

    const naturalCandidate = await repository.findExternalReference(context.workspace, {
      connectionId,
      recordId,
      ...(field ? { field } : {}),
    });
    const existingByKey = naturalCandidate && (naturalCandidate.field ?? "") === (field ?? "")
      ? naturalCandidate
      : undefined;
    if (existingByKey) {
      if (!(await isExternalReferenceReadableLive(context, existingByKey, accessDeps))) {
        throw new WorkspaceError("forbidden", "You do not have permission to modify this external record reference.");
      }
      if (existingByKey.decisionId) {
        await assertDecisionEditAccessIfGiven(context, existingByKey.decisionId);
      }
    }

    const record: StoredExternalRecordReference = {
      id: explicitId || randomUUID(),
      workspaceId: context.workspace,
      connectionId,
      systemName,
      recordType: input.recordType?.trim() || "record",
      recordId,
      displayLabel,
      ...(field ? { field } : {}),
      ...(href ? { href } : {}),
      ...(lastSeenStatus ? { lastSeenStatus } : {}),
      ...(lastSeenAt ? { lastSeenAt } : {}),
      ...(decisionId ? { decisionId } : {}),
      ...(correlationId ? { correlationId } : {}),
      createdAt: at,
      updatedAt: at,
      createdBy: context.actor.id,
    };

    const saved = await repository.atomically(async (store) => {
      if (explicitId) {
        const txById = await store.getExternalReference(context.workspace, explicitId);
        if (txById) {
          if (txById.connectionId !== connectionId) {
            throw new WorkspaceError("forbidden", "You cannot overwrite an external record reference belonging to another connection.");
          }
          if (!existingById || (txById.decisionId && txById.decisionId !== existingById.decisionId)) {
            throw new WorkspaceError("forbidden", "External record reference changed concurrently; re-verify permissions and retry.");
          }
        }
      }
      const txNatural = await store.findExternalReference(context.workspace, {
        connectionId,
        recordId,
        ...(field ? { field } : {}),
      });
      const txByKey = txNatural && (txNatural.field ?? "") === (field ?? "") ? txNatural : undefined;
      if (txByKey && txByKey.decisionId && txByKey.decisionId !== existingByKey?.decisionId) {
        throw new WorkspaceError("forbidden", "External record reference changed concurrently; re-verify permissions and retry.");
      }
      return store.upsertExternalReference(record);
    });
    await emitObserved(context, saved);
    return buildExternalReferenceView(saved);
  }

  async function get(context: ExecutionContext, input: GetExternalRefInput): Promise<ExternalReferenceView> {
    assertNonGuest(context);
    const lookupById = Boolean(input.id?.trim());
    let stored: StoredExternalRecordReference | undefined;
    if (lookupById) {
      stored = await repository.getExternalReference(context.workspace, input.id!.trim());
    } else if (input.connectionId?.trim() && input.recordId?.trim()) {
      const connectionId = input.connectionId.trim();
      if (!(await canAccessConnectionLive(context, connectionId, accessDeps))) {
        throw new WorkspaceError("forbidden", `You do not have permission to read external references for connection "${connectionId}".`);
      }
      stored = await repository.findExternalReference(context.workspace, {
        connectionId,
        recordId: input.recordId.trim(),
        ...(input.field?.trim() ? { field: input.field.trim() } : {}),
      });
    } else {
      throw new WorkspaceError("invalid_input", "Provide either id or both connectionId and recordId.");
    }

    if (!stored || !(await isExternalReferenceReadableLive(context, stored, accessDeps))) {
      // Uniform 404 on direct lookup by ID eliminates 404-vs-403 existence oracle!
      if (lookupById || !stored) {
        throw new WorkspaceError("not_found", "External record reference was not found.");
      }
      throw new WorkspaceError("forbidden", "You do not have permission to read this external record reference.");
    }
    return buildExternalReferenceView(stored);
  }

  async function list(context: ExecutionContext, input: ListExternalRefsInput): Promise<{ items: ExternalReferenceView[] }> {
    assertNonGuest(context);
    if (input.connectionId?.trim()) {
      if (!(await canAccessConnectionLive(context, input.connectionId.trim(), accessDeps))) {
        throw new WorkspaceError("forbidden", `You do not have permission to list external references for connection "${input.connectionId.trim()}".`);
      }
    }
    if (input.decisionId?.trim()) {
      await assertDecisionReadAccessIfGiven(context, input.decisionId.trim());
    }

    const available = input.connectedOnly ? await options.connected?.(context) ?? new Set<string>() : undefined;
    if (available && (!available.size || input.connectionId && !available.has(input.connectionId))) return { items: [] };
    const rows = await repository.listExternalReferences(context.workspace, {
      ...(input.connectionId?.trim() ? { connectionId: input.connectionId.trim() } : {}),
      ...(input.recordId?.trim() ? { recordId: input.recordId.trim() } : {}),
      ...(input.field?.trim() ? { field: input.field.trim() } : {}),
      ...(input.decisionId?.trim() ? { decisionId: input.decisionId.trim() } : {}),
      ...(input.correlationId?.trim() ? { correlationId: input.correlationId.trim() } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    });

    const visible: ExternalReferenceView[] = [];
    for (const row of rows) {
      if (available && !available.has(row.connectionId)) continue;
      if (await isExternalReferenceReadableLive(context, row, accessDeps)) {
        visible.push(buildExternalReferenceView(row));
      }
    }
    return { items: visible };
  }

  async function refreshStatus(context: ExecutionContext, input: RefreshExternalRefStatusInput): Promise<ExternalReferenceView> {
    assertNonGuest(context);
    const lastSeenStatus = input.lastSeenStatus?.trim();
    if (!lastSeenStatus) throw new WorkspaceError("invalid_input", "lastSeenStatus is required.");

    const lookupById = Boolean(input.id?.trim());
    let existing: StoredExternalRecordReference | undefined;
    if (lookupById) {
      existing = await repository.getExternalReference(context.workspace, input.id!.trim());
    } else if (input.connectionId?.trim() && input.recordId?.trim()) {
      const connectionId = input.connectionId.trim();
      if (!(await canAccessConnectionLive(context, connectionId, accessDeps))) {
        throw new WorkspaceError("forbidden", `You do not have permission to update external references for connection "${connectionId}".`);
      }
      existing = await repository.findExternalReference(context.workspace, {
        connectionId,
        recordId: input.recordId.trim(),
        ...(input.field?.trim() ? { field: input.field.trim() } : {}),
      });
    } else {
      throw new WorkspaceError("invalid_input", "Provide either id or both connectionId and recordId.");
    }

    if (!existing || !(await isExternalReferenceReadableLive(context, existing, accessDeps))) {
      if (lookupById || !existing) {
        throw new WorkspaceError("not_found", "External record reference was not found.");
      }
      throw new WorkspaceError("forbidden", "You do not have permission to refresh status for this external record reference.");
    }
    if (existing.decisionId) {
      await assertDecisionEditAccessIfGiven(context, existing.decisionId);
    }

    const at = now();
    const lastSeenAt = normalizeIsoTimestamp(input.lastSeenAt, at);
    const href = input.href !== undefined ? sanitizeOptionalHref(input.href) : existing.href;
    const displayLabel = input.displayLabel?.trim() || existing.displayLabel;
    const explicitCorrelation = validateOptionalCorrelationId(input.correlationId);
    const correlationId = explicitCorrelation ?? existing.correlationId ?? sanitizeCorrelationId(context.correlationId);

    const updatedRecord: StoredExternalRecordReference = {
      ...existing,
      displayLabel,
      ...(href ? { href } : {}),
      lastSeenStatus,
      lastSeenAt,
      ...(correlationId ? { correlationId } : {}),
      updatedAt: at,
    };

    const saved = await repository.atomically(async (store) => store.upsertExternalReference(updatedRecord));
    await emitObserved(context, saved);
    return buildExternalReferenceView(saved);
  }

  async function resolveAnchor(context: ExecutionContext, input: ResolveOutsideRecordAnchorInput) {
    assertNonGuest(context);
    const connectionId = input.connectionId?.trim();
    const recordId = input.recordId?.trim();
    if (!connectionId || !recordId) {
      throw new WorkspaceError("invalid_input", "connectionId and recordId are required.");
    }
    const { resolution, reference } = await anchorResolver.resolve(context, {
      connectionId,
      recordId,
      ...(input.field?.trim() ? { field: input.field.trim() } : {}),
      ...(input.revision?.trim() ? { revision: input.revision.trim() } : {}),
    });
    if (!reference || resolution.status === "unavailable") {
      return { resolution };
    }
    const view = buildExternalReferenceView(reference);
    return {
      resolution,
      reference: view,
      statusAsOfText: view.statusAsOfText,
      anchorHref: view.anchorHref,
      webAnnotationTarget: view.webAnnotationTarget,
    };
  }

  const viewSchema: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: [...(storedExternalRecordReferenceSchema.required as string[]), "statusAsOfText", "anchor", "anchorHref", "webAnnotationTarget", "externalRecord"],
    properties: {
      ...(storedExternalRecordReferenceSchema.properties as Record<string, JsonSchema>),
      statusAsOfText: nonempty,
      anchor: passageAnchorSchema,
      anchorHref: nonempty,
      webAnnotationTarget: webAnnotationTargetSchema,
      externalRecord: { type: "object", additionalProperties: true },
    },
  };

  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({
    definition,
    run: run as Capability["run"],
  });

  const capabilities: Capability[] = [
    capability<UpsertExternalRefInput>({
      id: AUTOMATION_EXTERNAL_REF_CAPABILITIES.upsert,
      version: 1,
      module: "automation",
      kind: "command",
      effect: "write",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      execution: "inline",
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "automation.connection", target: "connectionId" }],
      description: "Records or updates a payload-free ExternalRecordReference pointing to a business record in an outside system with its last observed status and timestamp, enforcing live connection access and never copying remote record state.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["connectionId", "recordId", "displayLabel"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200, description: "Optional stable identifier for updating an existing external record reference." },
          connectionId: { type: "string", minLength: 1, maxLength: 200, description: "Registered outside connection or connector ID owning the business record." },
          systemName: { type: "string", minLength: 1, maxLength: 200, description: "Human-readable name of the external system such as Acme CRM or SAP ERP." },
          recordType: { type: "string", minLength: 1, maxLength: 120, description: "Business record type in the outside system, such as opportunity or purchase_order." },
          recordId: { type: "string", minLength: 1, maxLength: 500, description: "Stable external record ID inside the outside system." },
          displayLabel: { type: "string", minLength: 1, maxLength: 300, description: "Human-readable label identifying the referenced external record." },
          field: { type: "string", minLength: 1, maxLength: 200, description: "Optional specific field name within the referenced external record." },
          href: { type: "string", pattern: "^https://", maxLength: 2048, description: "Optional safe https:// deep link to open the live record in the outside system." },
          lastSeenStatus: { type: "string", minLength: 1, maxLength: 300, description: "Last observed status reported by the outside system." },
          lastSeenAt: { type: "string", minLength: 4, maxLength: 64, description: "ISO-8601 timestamp when lastSeenStatus was observed from the outside system." },
          decisionId: { type: "string", minLength: 1, maxLength: 200, description: "Optional workspace decision ID linked to this external record reference." },
          correlationId: { type: "string", minLength: 1, maxLength: 200, description: "Optional distributed trace correlation ID linking this reference to a trace timeline." },
        },
      },
      output: viewSchema,
    }, (input, context) => upsert(context, input)),

    capability<GetExternalRefInput>({
      id: AUTOMATION_EXTERNAL_REF_CAPABILITIES.get,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      execution: "inline",
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.connection" }],
      description: "Reads one stored ExternalRecordReference by id or by connectionId and recordId under live caller connection permissions, returning its formatted status-as-of label, outsideRecord anchor, and W3C Web Annotation target.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200, description: "Stored external record reference ID." },
          connectionId: { type: "string", minLength: 1, maxLength: 200, description: "Outside connection ID when looking up by natural key." },
          recordId: { type: "string", minLength: 1, maxLength: 500, description: "External business record ID when looking up by natural key." },
          field: { type: "string", minLength: 1, maxLength: 200, description: "Optional field name on the external record." },
        },
      },
      output: viewSchema,
    }, (input, context) => get(context, input)),

    capability<ListExternalRefsInput>({
      id: AUTOMATION_EXTERNAL_REF_CAPABILITIES.list,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      execution: "inline",
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.connection" }],
      description: "Lists stored payload-free ExternalRecordReferences filtered by connection, record, decision, or correlation ID, strictly enforcing live caller permissions on every returned reference.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          connectedOnly: { type: "boolean", description: "Only references through a configured, enabled connection available to this caller." },
          connectionId: { type: "string", minLength: 1, maxLength: 200, description: "Filter by outside connection ID." },
          recordId: { type: "string", minLength: 1, maxLength: 500, description: "Filter by external record ID." },
          field: { type: "string", minLength: 1, maxLength: 200, description: "Filter by referenced field name." },
          decisionId: { type: "string", minLength: 1, maxLength: 200, description: "Filter by linked decision ID." },
          correlationId: { type: "string", minLength: 1, maxLength: 200, description: "Filter by distributed trace correlation ID." },
          limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum references to return (default 500)." },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["items"],
        properties: {
          items: { type: "array", items: viewSchema },
        },
      },
    }, (input, context) => list(context, input)),

    capability<RefreshExternalRefStatusInput>({
      id: AUTOMATION_EXTERNAL_REF_CAPABILITIES.refreshStatus,
      version: 1,
      module: "automation",
      kind: "command",
      effect: "write",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      execution: "inline",
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: "automation.connection" }],
      description: "Refreshes the observed lastSeenStatus and lastSeenAt timestamp on an existing ExternalRecordReference under live caller connection access without storing any copy of remote record payload state.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["lastSeenStatus"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200, description: "Stored external record reference ID." },
          connectionId: { type: "string", minLength: 1, maxLength: 200, description: "Outside connection ID when resolving by natural key." },
          recordId: { type: "string", minLength: 1, maxLength: 500, description: "External business record ID when resolving by natural key." },
          field: { type: "string", minLength: 1, maxLength: 200, description: "Optional field name on the external record." },
          lastSeenStatus: { type: "string", minLength: 1, maxLength: 300, description: "Newly observed status reported by the external system." },
          lastSeenAt: { type: "string", minLength: 4, maxLength: 64, description: "ISO-8601 observation timestamp (defaults to current time)." },
          href: { type: "string", pattern: "^https://", maxLength: 2048, description: "Optional refreshed safe https:// URL to the live external record." },
          displayLabel: { type: "string", minLength: 1, maxLength: 300, description: "Optional refreshed human-readable record display label." },
          correlationId: { type: "string", minLength: 1, maxLength: 200, description: "Optional correlation ID for this status observation." },
        },
      },
      output: viewSchema,
    }, (input, context) => refreshStatus(context, input)),

    capability<ResolveOutsideRecordAnchorInput>({
      id: AUTOMATION_EXTERNAL_REF_CAPABILITIES.resolveAnchor,
      version: 1,
      module: "automation",
      kind: "query",
      effect: "none",
      idempotent: true,
      openWorld: false,
      channels: [...allChannels],
      execution: "inline",
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: "automation.connection", target: "connectionId" }],
      description: "Resolves a canonical outsideRecord PassageAnchor under live caller connection rights first, returning exact, moved, or unavailable status plus status-as-of metadata and W3C Web Annotation target when readable.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["connectionId", "recordId"],
        properties: {
          connectionId: { type: "string", minLength: 1, maxLength: 200, description: "Outside connection ID named in the outsideRecord anchor." },
          recordId: { type: "string", minLength: 1, maxLength: 500, description: "External business record ID named in the outsideRecord anchor." },
          field: { type: "string", minLength: 1, maxLength: 200, description: "Optional field name pinned in the outsideRecord anchor." },
          revision: { type: "string", minLength: 1, maxLength: 200, description: "Optional pinned observation revision timestamp." },
        },
      },
      output: {
        type: "object",
        additionalProperties: false,
        required: ["resolution"],
        properties: {
          resolution: anchorResolutionResultSchema,
          reference: viewSchema,
          statusAsOfText: nonempty,
          anchorHref: nonempty,
          webAnnotationTarget: webAnnotationTargetSchema,
        },
      },
    }, (input, context) => resolveAnchor(context, input)),
  ];

  return {
    upsert,
    get,
    list,
    refreshStatus,
    resolveAnchor,
    capabilities,
  };
}
