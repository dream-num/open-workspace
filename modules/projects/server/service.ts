import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import { createHash, randomUUID } from "node:crypto";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import {
  classifyRecommendationAdoption,
  DECISION_CAPABILITIES,
  DECISION_RESOURCE_TYPE,
  DECISION_EVENTS,
  type ContextCompleteness,
  type ContextGap,
  type DecisionAction,
  type DecisionActionKind,
  type DecisionChoice,
  type DecisionMaterial,
  type DecisionMaterialKind,
  type DecisionOption,
  type DecisionPrecedent,
  type DecisionRecommendation,
  type DecisionRecord,
  type DecisionReversibility,
  type DecisionScope,
  type DecisionSource,
  type DecisionSourcePath,
  type DecisionState,
  AWAITING_DECISION_STATES,
  DECIDED_STATES,
  type DecisionProjectCounts,
  type DecisionTimeFields,
  type GradedOutcomeState,
  type OutcomeStepState,
  type WorkDriver,
  type WorkFailureClass,
} from "@open-workspace/core/project-records";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { ExternalRecordReference, ResourceRef } from "@open-workspace/core/resource";
import type { Authorization, Placement } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type {
  DecisionListQuery,
  DecisionProposalInput,
  DecisionProposalOptionInput,
  DecisionRightsPort,
  DecisionRightsQuery,
  ResolvedDecisionRights,
  DecisionSourceKind,
  DecisionSourcePort,
  DecisionSourceProvider,
  DecisionSourceResolution,
  ProjectRecordsPort,
} from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import type { IndexedSource } from "@open-workspace/server-core/knowledge";
import { needsProductGrant, productResources } from "@open-workspace/server-core/knowledge-query";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import {
  materializeAction,
  materializeMaterial,
  materializeOptions,
  type DecisionProposalStatus,
  type ProjectRecordsRepository,
  type StoredDecision,
  type StoredDecisionAction,
  type StoredDecisionMaterial,
  type StoredDecisionOption,
  type StoredDecisionOptionVersion,
  type StoredDecisionProposal,
  type StoredDecisionSourceLink,
} from "./repository.ts";

/*
 * Decisions service (BP73; Part Z.1, Z.2, Z.12–Z.14, Z.17 E.2):
 *   - First-class working Decision objects with versioned options, pinned materials,
 *     recommendations with adoption labels, linked actions, and bitemporal Knowledge Graph projection.
 *   - Non-duplicating source links (`DECISION_SOURCE_PORT`) and human-confirmed decision proposals.
 *   - Live rights checking and masking for attached workspace resources.
 *   - Strict enforcement that outside agents and models NEVER finalize `decided` without human confirmation.
 *   - 100% model-free operation (Z.13 / P.3).
 */

export const DECISION_RESOURCE = DECISION_RESOURCE_TYPE;
export const PROPOSAL_RESOURCE = "projects.proposal";

export function isRationaleRequiredOnDecision(stored: StoredDecision): boolean {
  const typeConfig = stored.fields?.typeConfig as { rationaleRequired?: boolean } | undefined;
  const decisionType = stored.fields?.decisionType as { rationaleRequired?: boolean } | undefined;
  return (
    stored.fields?.rationaleRequired === true ||
    typeConfig?.rationaleRequired === true ||
    decisionType?.rationaleRequired === true
  );
}

export interface ProjectRecordsServiceOptions {
  documents?: () => Documents | undefined;
  repository: ProjectRecordsRepository;
  events: Events;
  authorization?: Authorization;
  notifications?: Notifications;
  memberships?: Memberships;
  isManagerVisibilityEnabled?: (workspace: string) => Promise<boolean>;
  decisionRights?: () => DecisionRightsPort | undefined;
  capabilities?: () => CapabilityRegistry | undefined;
  isOn?: (workspace: string) => Promise<boolean>;
  now?: () => number;
  hasEvidence?: (workspaceId: string, decisionId: string, evidenceId: string) => Promise<boolean>;
  canReadPolicy?: () => ((context: ExecutionContext, policyId: string) => Promise<boolean>) | undefined;
  validateBeforeDecide?: (workspaceId: string, decision: StoredDecision, rationale: string | null | undefined) => Promise<void>;
  assertNotUnderLegalHold?: (context: ExecutionContext, decision: StoredDecision, action: string) => Promise<void>;
  onProjectDecisionOrMaterialAdded?: (
    context: ExecutionContext,
    decision: StoredDecision,
    extraPins?: Array<{
      decisionId: string;
      materialId: string;
      kind: string;
      title: string;
      resourceType?: string;
      resourceId?: string;
      revision?: string;
      knownAt?: string;
      anchor?: PinnedAnchor;
    }>,
  ) => Promise<void>;
  onDecided?: (
    workspaceId: string,
    decision: StoredDecision,
    chosenOptionId: string,
    chosenOptionVersion: number | null,
    decidedAtMs: number,
    versions: readonly StoredDecisionOptionVersion[],
  ) => Promise<void>;
  onReopened?: (workspaceId: string, decisionId: string) => Promise<void>;
  onWithdrawn?: (workspaceId: string, decisionId: string) => Promise<void>;
  validateTimeFields?: (
    context: ExecutionContext,
    decisionId: string,
    time: DecisionTimeFields,
    existing?: StoredDecision,
  ) => Promise<void>;
  validateSupersessionBeforeDecide?: (context: ExecutionContext, decision: StoredDecision) => Promise<void>;
  onTimeFieldsChanged?: (
    context: ExecutionContext,
    decision: StoredDecision,
    previous?: StoredDecision,
  ) => Promise<void>;
  onOptionsChanged?: (context: ExecutionContext, decision: StoredDecision) => Promise<void>;
  afterSupersessionChanged?: (workspaceId: string, decision: StoredDecision) => Promise<void>;
  onRationaleRequiredCheck?: (context: ExecutionContext, decision: StoredDecision) => Promise<boolean>;
  onRecordDecidedRationale?: () =>
    | ((
        context: ExecutionContext,
        decision: StoredDecision,
        input: {
          rationaleText: string;
          draftedByModel: boolean;
          outputId?: string;
          editedByUser: boolean;
          validFromMs: number;
        },
      ) => Promise<unknown>)
    | undefined;
  onRecordDecidedConditions?: () =>
    | ((
        context: ExecutionContext,
        decision: StoredDecision,
        optionId: string | null,
        optionVersion: number | null,
        conditions: readonly string[],
        scope: DecisionScope,
      ) => Promise<unknown>)
    | undefined;
  searchPrecedentsOverride?: () => ProjectRecordsPort["searchPrecedents"] | undefined;
}

export interface DecisionProposalView {
  id: string;
  workspaceId: string;
  status: DecisionProposalStatus;
  sourceKind: DecisionSourceKind;
  sourceModule: string;
  sourcePath: DecisionSourcePath;
  sourceRef: ResourceRef;
  question: string;
  typeId?: string;
  ownerId: string;
  deciderIds: string[];
  consultedIds: string[];
  informedIds: string[];
  participantIds: string[];
  options: DecisionProposalOptionInput[];
  materials: Omit<DecisionMaterial, "id" | "decisionId" | "addedBy" | "addedAt">[];
  anchor?: PinnedAnchor;
  rationale?: string;
  agentId?: string;
  onBehalfOf?: string;
  confirmAsDecided: boolean;
  decisionId?: string;
  decidedBy?: string;
  decidedAt?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

const PRE_DECISION_STATES = new Set<DecisionState>(["open", "preparing", "ready"]);
const POST_DECISION_STATES = new Set<DecisionState>(["decided", "carrying_out", "done", "reviewed"]);
const POST_DECISION_ORDER: Record<string, number> = {
  decided: 0,
  carrying_out: 1,
  done: 2,
  reviewed: 3,
};

function uniqueStrings(values: readonly string[] | undefined): string[] {
  if (!values?.length) return [];
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
}

function isOutsideAgentCall(context: ExecutionContext): boolean {
  if (context.delegation) return true;
  if (context.actor.kind === "agent") return true;
  if (context.actor.agent) return true;
  if (context.channel === "mcp" && context.actor.kind !== "system") return true;
  return false;
}

function fingerprintOf(capability: string, input: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify({ capability, input })).digest("hex").slice(0, 32);
}

function normalizeMaterialType(type: string | undefined): string | undefined {
  if (!type) return undefined;
  return type === "file" ? "drive.file" : type;
}

function resolveMaterialResourceRef(
  workspace: string,
  input: {
    sourceResourceType?: string;
    sourceResourceId?: string;
    pinned?: PinnedAnchor;
  },
): { refType?: string; refId?: string; refWs?: string } {
  const hasExplicitType = Boolean(input.sourceResourceType?.trim());
  const hasExplicitId = Boolean(input.sourceResourceId?.trim());
  if (hasExplicitType !== hasExplicitId) {
    throw new WorkspaceError("invalid_input", "sourceResourceType and sourceResourceId must be provided together.");
  }
  const explicitType = normalizeMaterialType(input.sourceResourceType?.trim());
  const explicitId = input.sourceResourceId?.trim();
  const pinnedRef = input.pinned?.resource;
  if (pinnedRef && pinnedRef.workspace !== workspace) {
    throw new WorkspaceError("forbidden", "Cannot attach material from another workspace.");
  }
  const pinnedType = normalizeMaterialType(pinnedRef?.type);
  const pinnedId = pinnedRef?.id;
  if (explicitType && explicitId && pinnedType && pinnedId) {
    if (explicitType !== pinnedType || explicitId !== pinnedId) {
      throw new WorkspaceError(
        "invalid_input",
        "Material sourceResourceType and sourceResourceId must match pinned.resource.",
      );
    }
  }
  const refType = pinnedType ?? explicitType;
  const refId = pinnedId ?? explicitId;
  const refWs = pinnedRef?.workspace ?? (refType && refId ? workspace : undefined);
  return { refType, refId, refWs };
}

function defaultSourceFor(context: ExecutionContext, explicit?: Partial<DecisionSource>): DecisionSource {
  if (explicit?.sourceRef && explicit.sourceRef.workspace !== context.workspace) {
    throw new WorkspaceError("forbidden", "Decision source reference must belong to the active workspace.");
  }
  if (explicit?.anchor?.resource && explicit.anchor.resource.workspace !== context.workspace) {
    throw new WorkspaceError("forbidden", "Decision source anchor must belong to the active workspace.");
  }

  // Only trusted internal system calls (via DECISION_SOURCE_PORT) may specify structured/model provenance or explicit agent attribution.
  if (context.actor.kind === "system") {
    return {
      path: explicit?.path ?? "structured",
      module: explicit?.module ?? "projects",
      ...(explicit?.sourceRef ? { sourceRef: explicit.sourceRef } : {}),
      ...(explicit?.anchor ? { anchor: explicit.anchor } : {}),
      ...(explicit?.agentId ? { agentId: explicit.agentId } : {}),
      ...(explicit?.onBehalfOf ? { onBehalfOf: explicit.onBehalfOf } : {}),
    };
  }

  // Non-system callers NEVER spoof provenance: path, agentId, and onBehalfOf are derived strictly from ExecutionContext.
  const outside = isOutsideAgentCall(context);
  const path: DecisionSourcePath = outside ? "outside_agent" : "manual";
  const delegatedAgentId =
    context.actor.agent?.id ??
    context.delegation?.client ??
    (context.actor.kind === "agent" ? context.actor.id : undefined);

  return {
    path,
    module: explicit?.module ?? "projects",
    ...(explicit?.sourceRef ? { sourceRef: explicit.sourceRef } : {}),
    ...(explicit?.anchor ? { anchor: explicit.anchor } : {}),
    ...(outside ? { agentId: delegatedAgentId ?? `mcp:${context.actor.id}` } : {}),
    ...(outside ? { onBehalfOf: context.actor.id } : {}),
  };
}

function computeContextCompleteness(
  decision: StoredDecision,
  materials: readonly StoredDecisionMaterial[],
  extraGaps: readonly ContextGap[] = [],
): ContextCompleteness {
  const bySourcePath: Partial<Record<DecisionSourcePath, number>> = {};
  const bump = (path: DecisionSourcePath) => {
    bySourcePath[path] = (bySourcePath[path] ?? 0) + 1;
  };
  bump(decision.sourcePath);

  let workspaceItemsCount = 0;
  let outsideReferencesCount = 0;
  const knownGaps: ContextGap[] = [...extraGaps];

  for (const m of materials) {
    if (m.sourcePath) bump(m.sourcePath);
    if (m.kind === "outside_record" || m.externalRecord) {
      outsideReferencesCount += 1;
    } else {
      workspaceItemsCount += 1;
    }
    if (m.stale) {
      knownGaps.push({
        kind: "stale_material",
        description: `Material "${m.title}" may have changed since ${m.knownAt ?? "it was pinned"}.`,
        source: m.id,
      });
    }
  }

  const partialOutsideWorkspace =
    outsideReferencesCount > 0 ||
    knownGaps.some(
      (g) =>
        g.kind === "outside_meeting_no_minutes" ||
        g.kind === "outside_chat_thread" ||
        g.kind === "outside_system_no_receipts",
    );

  const totalSignals = Math.max(1, workspaceItemsCount + outsideReferencesCount + 1);
  const gapPenalty = Math.min(0.6, knownGaps.length * 0.15);
  const outsidePenalty = outsideReferencesCount > 0 ? Math.min(0.25, (outsideReferencesCount / totalSignals) * 0.3) : 0;
  const score = Math.max(0.1, Math.min(1, Number((1 - gapPenalty - outsidePenalty).toFixed(2))));

  return {
    score,
    workspaceItemsCount,
    outsideReferencesCount,
    bySourcePath,
    knownGaps,
    partialOutsideWorkspace,
  };
}

function extractDecidedInFields(
  decision: StoredDecision,
  materials: readonly StoredDecisionMaterial[],
  links: readonly StoredDecisionSourceLink[],
): { meetingId?: string; conversationId?: string; messageId?: string; documentId?: string } {
  let meetingId: string | undefined;
  let conversationId: string | undefined;
  let messageId: string | undefined;
  let documentId: string | undefined;

  const inspectRef = (ref?: ResourceRef) => {
    if (!ref) return;
    if ((ref.type === "meet.meeting" || ref.type === "rtc.call") && !meetingId) meetingId = ref.id;
    if (ref.type === "chat.conversation" && !conversationId) conversationId = ref.id;
    if (ref.type === "chat.message" && !messageId) messageId = ref.id;
    if ((ref.type === "drive.file" || ref.type === "file") && !documentId) documentId = ref.id;
  };

  inspectRef(decision.source.sourceRef);
  inspectRef(decision.source.anchor?.resource);
  const metaMeeting = decision.fields && typeof decision.fields.meetingId === "string" ? decision.fields.meetingId : undefined;
  if (metaMeeting && !meetingId) meetingId = metaMeeting;
  const metaConversation = decision.fields && typeof decision.fields.conversationId === "string" ? decision.fields.conversationId : undefined;
  if (metaConversation && !conversationId) conversationId = metaConversation;

  for (const link of links) {
    if (link.sourceKind === "minutes" && typeof link.metadata?.meetingId === "string" && !meetingId) {
      meetingId = link.metadata.meetingId;
    }
    if (link.sourceKind === "chat_thread" && !conversationId) {
      conversationId = typeof link.metadata?.conversationId === "string" ? link.metadata.conversationId : link.sourceId;
    }
    if ((link.sourceType === "drive.file" || link.sourceType === "file") && !documentId) {
      documentId = link.sourceId;
    }
  }
  for (const m of materials) {
    if (m.pinned?.resource) inspectRef(m.pinned.resource);
    if (m.sourceResourceType && m.sourceResourceId) {
      inspectRef({ workspace: decision.workspaceId, type: m.sourceResourceType, id: m.sourceResourceId });
    }
  }
  return {
    ...(meetingId ? { meetingId } : {}),
    ...(conversationId ? { conversationId } : {}),
    ...(messageId ? { messageId } : {}),
    ...(documentId ? { documentId } : {}),
  };
}

function proposalViewOf(p: StoredDecisionProposal): DecisionProposalView {
  return {
    id: p.id,
    workspaceId: p.workspaceId,
    status: p.status,
    sourceKind: p.sourceKind,
    sourceModule: p.sourceModule,
    sourcePath: p.sourcePath,
    sourceRef: p.sourceRef,
    question: p.question,
    ...(p.typeId ? { typeId: p.typeId } : {}),
    ownerId: p.ownerId,
    deciderIds: p.deciderIds,
    consultedIds: p.consultedIds,
    informedIds: p.informedIds,
    participantIds: p.participantIds,
    options: p.options,
    materials: p.materials,
    ...(p.anchor ? { anchor: p.anchor } : {}),
    ...(p.rationale ? { rationale: p.rationale } : {}),
    ...(p.agentId ? { agentId: p.agentId } : {}),
    ...(p.onBehalfOf ? { onBehalfOf: p.onBehalfOf } : {}),
    confirmAsDecided: p.confirmAsDecided,
    ...(p.decisionId ? { decisionId: p.decisionId } : {}),
    ...(p.decidedBy ? { decidedBy: p.decidedBy } : {}),
    ...(p.decidedAt !== undefined ? { decidedAt: new Date(p.decidedAt).toISOString() } : {}),
    createdBy: p.createdBy,
    createdAt: new Date(p.createdAt).toISOString(),
    updatedAt: new Date(p.updatedAt).toISOString(),
  };
}

export function createProjectRecordsService(options: ProjectRecordsServiceOptions) {
  const { repository, events, authorization, notifications } = options;
  const now = options.now ?? Date.now;
  const providers = new Map<DecisionSourceKind, DecisionSourceProvider>();

  async function reportingSubtreeIdsOf(context: ExecutionContext): Promise<Set<string>> {
    const out = new Set<string>();
    if (!options.memberships || context.actor.kind === "system" || context.role === "guest" || context.actor.kind === "service") {
      return out;
    }
    if (options.isManagerVisibilityEnabled) {
      const enabled = await options.isManagerVisibilityEnabled(context.workspace).catch(() => false);
      if (!enabled) return out;
    }
    if (options.memberships.reportIds) {
      const reports = await options.memberships.reportIds(context.workspace, context.actor.id).catch(() => []);
      return new Set(reports);
    }
    if (options.memberships.memberProfiles) {
      const profiles = await options.memberships.memberProfiles(context.workspace).catch(() => undefined);
      if (profiles) {
        const children = new Map<string, string[]>();
        for (const p of profiles.values()) {
          const mgr = p.managerId?.trim();
          if (!mgr || mgr === p.userId) continue;
          const list = children.get(mgr) ?? [];
          list.push(p.userId);
          children.set(mgr, list);
        }
        const queue = [...(children.get(context.actor.id) ?? [])];
        const visited = new Set<string>([context.actor.id]);
        while (queue.length > 0) {
          const uid = queue.shift()!;
          if (visited.has(uid)) continue;
          visited.add(uid);
          out.add(uid);
          for (const child of children.get(uid) ?? []) {
            if (!visited.has(child)) queue.push(child);
          }
        }
        return out;
      }
    }
    return out;
  }

  async function isOrgManagerOfOwner(context: ExecutionContext, ownerId: string): Promise<boolean> {
    if (!options.memberships || !ownerId || ownerId === context.actor.id) return false;
    if (context.actor.kind === "system" || context.role === "guest" || context.actor.kind === "service") return false;
    if (options.isManagerVisibilityEnabled) {
      const enabled = await options.isManagerVisibilityEnabled(context.workspace).catch(() => false);
      if (!enabled) return false;
    }
    if (options.memberships.reportIds || options.memberships.memberProfiles) {
      const subtree = await reportingSubtreeIdsOf(context);
      return subtree.has(ownerId);
    }
    if (options.memberships.managerOf) {
      let current: string | undefined = ownerId;
      const seen = new Set<string>([ownerId]);
      for (let depth = 0; depth < 12 && current; depth++) {
        const mgr: string | undefined = await options.memberships.managerOf(context.workspace, current).catch(() => undefined);
        if (!mgr) return false;
        if (mgr === context.actor.id) return true;
        if (seen.has(mgr)) return false;
        seen.add(mgr);
        current = mgr;
      }
    }
    return false;
  }

  // Register boundary-aware resolvers in the single authorization service for both decisions and proposals.
  authorization?.register({
    type: DECISION_RESOURCE,
    reviewActions: ["read", "comment", "edit"],
    async reviewResources({ workspace }, id) {
      if (id) {
        const item = await repository.getDecision(workspace, id);
        return new Map(item ? [[id, item.question]] : []);
      }
      const items = await repository.listDecisions(workspace, { limit: Number.MAX_SAFE_INTEGER });
      return new Map(items.map(item => [item.id, item.question]));
    },
    async resolve(workspace, ids, context) {
      const placements = new Map<string, Placement>();
      for (const id of ids) {
        const d = await repository.getDecision(workspace, id);
        if (!d) continue;
        if (context.actor.kind === "system") {
          placements.set(id, { owner: d.ownerId, parents: [], boundary: { id, reviewSource: d.ownerId === context.actor.id ? "owner" : "participant", role: "manager" } });
          continue;
        }
        if (context.role === "guest" || context.actor.kind === "service") {
          placements.set(id, { owner: d.ownerId, parents: [], boundary: { id, hidden: true } });
          continue;
        }
        const rightsRole = await resolveRightsRole(context, d);
        if (!canReadDecision(context, d) && !rightsRole) {
          if (await isOrgManagerOfOwner(context, d.ownerId)) {
            placements.set(id, {
              owner: d.ownerId,
              parents: [],
              boundary: { id, reviewSource: d.ownerId === context.actor.id ? "owner" : "participant", role: "viewer", actions: { read: true, comment: false, edit: false } },
            });
            continue;
          }
          // Leave unhidden without boundary role so explicit unified authorization grants (e.g. group/department goal shares) apply cleanly.
          placements.set(id, { owner: d.ownerId, parents: [] });
          continue;
        }
        if (canManageGovernance(context, d) || rightsRole === "decider") {
          placements.set(id, {
            owner: d.ownerId,
            parents: [],
            boundary: { id, reviewSource: d.ownerId === context.actor.id ? "owner" : "participant", role: "manager", actions: { read: true, comment: true, edit: true } },
          });
        } else if (rightsRole === "driver") {
          placements.set(id, {
            owner: d.ownerId,
            parents: [],
            boundary: { id, reviewSource: d.ownerId === context.actor.id ? "owner" : "participant", role: "editor", actions: { read: true, comment: true, edit: true } },
          });
        } else if (d.consultedIds.includes(context.actor.id) || rightsRole === "consulted") {
          placements.set(id, {
            owner: d.ownerId,
            parents: [],
            boundary: { id, reviewSource: d.ownerId === context.actor.id ? "owner" : "participant", role: "commenter", actions: { read: true, comment: true, edit: true } },
          });
        } else {
          placements.set(id, {
            owner: d.ownerId,
            parents: [],
            boundary: { id, reviewSource: d.ownerId === context.actor.id ? "owner" : "participant", role: "viewer", actions: { read: true, comment: false, edit: false } },
          });
        }
      }
      return placements;
    },
  });

  authorization?.register({
    type: PROPOSAL_RESOURCE,
    reviewActions: ["read", "comment", "edit"],
    async reviewResources({ workspace }, id) {
      if (id) {
        const item = await repository.getProposal(workspace, id);
        return new Map(item ? [[id, item.question]] : []);
      }
      const items = await repository.listProposals(workspace, { limit: Number.MAX_SAFE_INTEGER });
      return new Map(items.map(item => [item.id, item.question]));
    },
    async resolve(workspace, ids, context) {
      const placements = new Map<string, Placement>();
      for (const id of ids) {
        const p = await repository.getProposal(workspace, id);
        if (!p) continue;
        if (context.actor.kind === "system") {
          placements.set(id, { owner: p.ownerId, parents: [], boundary: { id, role: "manager" } });
          continue;
        }
        if (context.role === "guest" || context.actor.kind === "service" || !canAccessProposal(context, p)) {
          placements.set(id, { owner: p.ownerId, parents: [], boundary: { id, hidden: true } });
          continue;
        }
        if (canConfirmOrDeclineProposal(context, p)) {
          placements.set(id, {
            owner: p.ownerId,
            parents: [],
            boundary: { id, reviewSource: p.ownerId === context.actor.id ? "owner" : "participant", role: "editor", actions: { read: true, comment: true, edit: true } },
          });
        } else {
          placements.set(id, {
            owner: p.ownerId,
            parents: [],
            boundary: { id, reviewSource: p.ownerId === context.actor.id ? "owner" : "participant", role: "viewer", actions: { read: true, comment: false, edit: false } },
          });
        }
      }
      return placements;
    },
  });

  function assertMemberAccess(context: ExecutionContext) {
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot access workspace decisions.");
    }
    if (context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Service accounts cannot access member decision workflows.");
    }
  }

  function assertHumanDecider(context: ExecutionContext, action: string) {
    if (context.actor.kind === "system") return;
    assertMemberAccess(context);
    if (isOutsideAgentCall(context) || context.channel === "automation") {
      throw new WorkspaceError(
        "forbidden",
        `Only a signed-in human decider may ${action}. Agents and MCP clients may prepare materials and recommend options, but require human confirmation before finalizing, withdrawing, or reopening a decision (Z.3a).`,
      );
    }
  }

  function isParticipant(userId: string, d: StoredDecision): boolean {
    return (
      d.ownerId === userId ||
      d.deciderIds.includes(userId) ||
      d.consultedIds.includes(userId) ||
      d.informedIds.includes(userId)
    );
  }

  function isDelegatedParticipant(userId: string, d: StoredDecision): boolean {
    if (d.agentDecision?.delegatingUserId === userId) return true;
    const pending = d.fields?.pendingAgentDecision as { delegatingUserId?: string } | undefined;
    return pending?.delegatingUserId === userId;
  }

  const SERVER_OWNED_AGENT_FIELD_KEYS = [
    "pendingAgentDecision",
    "reopenedAgentDecisions",
    "unreviewedAgentDecision",
    "agentDecisionReviewStatus",
    "lastReopenedAt",
    "lastReopenedBy",
  ] as const;

  type LookupRights = (query: DecisionRightsQuery) => Promise<ResolvedDecisionRights>;

  function rightsQuery(context: ExecutionContext, d: StoredDecision): DecisionRightsQuery {
    const amount = d.fields?.amount;
    const currency = d.fields?.currency;
    return {
      decisionTypeId: d.typeId ?? "default",
      departmentId: d.departmentId,
      ...(typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? { amount } : {}),
      ...(typeof currency === "string" && currency.trim() ? { currency: currency.trim() } : {}),
      ...(d.sensitivityLabelId ? { sensitivityLabelId: d.sensitivityLabelId } : {}),
      reversibility: d.reversibility,
      fields: d.fields ?? undefined,
      requesterUserId: context.actor.id,
    };
  }

  async function resolveRightsRole(
    context: ExecutionContext,
    d: StoredDecision,
    lookup?: LookupRights,
  ): Promise<"decider" | "driver" | "consulted" | "informed" | null> {
    if (isDelegatedParticipant(context.actor.id, d)) return "decider";
    const port = options.decisionRights?.();
    if (!port) return null;
    const query = rightsQuery(context, d);
    if (query.fields && (query.amount === undefined || query.currency === undefined)) {
      query.fields = { ...query.fields };
      if (query.amount === undefined) delete query.fields.amount;
      if (query.currency === undefined) delete query.fields.currency;
    }
    try {
      const resolved = await (lookup ? lookup(query) : port.whoDecides(context, query));
      if (resolved.matchedRuleIds.length === 0) return null;
      const uid = context.actor.id;
      if (resolved.deciders.some((p) => p.userId === uid)) return "decider";
      if (resolved.drivers.some((p) => p.userId === uid)) return "driver";
      if (resolved.consulted.some((p) => p.userId === uid)) return "consulted";
      if (resolved.informed.some((p) => p.userId === uid)) return "informed";
      return null;
    } catch (err) {
      if (err instanceof WorkspaceError && err.code === "invalid_input") return null;
      throw err;
    }
  }

  async function decisionPermission(context: ExecutionContext, d: StoredDecision, lookup?: LookupRights) {
    const port = options.decisionRights?.();
    if (port && context.actor.kind !== "system") {
      const query = rightsQuery(context, d);
      const resolved = await (lookup ? lookup(query) : port.whoDecides(context, query));
      if (resolved.matchedRuleIds.length) return { allowed: resolved.callerMayDecide, explanation: resolved.explanation };
    }
    return { allowed: canDecideDecision(context, d), explanation: "You are not named as a decider for this decision." };
  }

  function canReadDecision(context: ExecutionContext, d: StoredDecision): boolean {
    if (d.workspaceId !== context.workspace) return false;
    if (context.actor.kind === "system") return true;
    // Z.1 & KNO-003: No blanket admin bypass; workspace admins only see decisions they participate in.
    return isParticipant(context.actor.id, d) || isDelegatedParticipant(context.actor.id, d);
  }

  function canManageGovernance(context: ExecutionContext, d: StoredDecision): boolean {
    if (d.workspaceId !== context.workspace) return false;
    if (context.actor.kind === "system") return true;
    const uid = context.actor.id;
    return d.ownerId === uid || d.deciderIds.includes(uid);
  }

  function canEditDecision(context: ExecutionContext, d: StoredDecision): boolean {
    if (d.workspaceId !== context.workspace) return false;
    if (context.actor.kind === "system") return true;
    const uid = context.actor.id;
    return d.ownerId === uid || d.deciderIds.includes(uid) || d.consultedIds.includes(uid);
  }

  function canDecideDecision(context: ExecutionContext, d: StoredDecision): boolean {
    if (d.workspaceId !== context.workspace) return false;
    if (context.actor.kind === "system") return true;
    if (d.deciderIds.length > 0) return d.deciderIds.includes(context.actor.id);
    return d.ownerId === context.actor.id;
  }

  function canAccessProposal(context: ExecutionContext, p: StoredDecisionProposal): boolean {
    if (p.workspaceId !== context.workspace) return false;
    if (context.actor.kind === "system") return true;
    const uid = context.actor.id;
    return (
      p.ownerId === uid ||
      p.deciderIds.includes(uid) ||
      p.consultedIds.includes(uid) ||
      p.informedIds.includes(uid) ||
      p.participantIds.includes(uid)
    );
  }

  function canFinalizeProposalAsDecided(context: ExecutionContext, p: StoredDecisionProposal): boolean {
    if (p.workspaceId !== context.workspace) return false;
    if (context.actor.kind === "system") return true;
    const uid = context.actor.id;
    return p.ownerId === uid || p.deciderIds.includes(uid);
  }

  function canConfirmOrDeclineProposal(context: ExecutionContext, p: StoredDecisionProposal): boolean {
    if (p.workspaceId !== context.workspace) return false;
    if (context.actor.kind === "system") return true;
    const uid = context.actor.id;
    if (p.ownerId === uid || p.deciderIds.includes(uid)) return true;
    // Informed-only observers may view proposals, never confirm or decline them.
    if (p.sourceKind === "chat_thread" || p.sourceKind === "office_comment") {
      if (p.consultedIds.includes(uid)) return true;
      return p.participantIds.includes(uid) && !p.informedIds.includes(uid);
    }
    return false;
  }

  /**
   * Verifies live caller read access to a cited workspace resource (FAIL CLOSED).
   * Returns `true` ONLY when no workspace resource is referenced, or when the caller's live
   * read access on the referenced workspace resource is positively verified.
   */
  async function canReadMaterialResource(
    context: ExecutionContext,
    resourceType: string | undefined,
    resourceId: string | undefined,
    resourceWorkspace?: string,
  ): Promise<boolean> {
    if (!resourceType && !resourceId) return true;
    if (!resourceType || !resourceId) return false;
    if (resourceWorkspace && resourceWorkspace !== context.workspace) return false;
    if (context.actor.kind === "system") return true;

    const normalizedType = normalizeMaterialType(resourceType)!;
    const ref: ResourceRef = { workspace: context.workspace, type: normalizedType, id: resourceId };

    if (normalizedType === "drive.file" || normalizedType === "drive.folder" || normalizedType === "drive.drive") {
      if (!authorization) return false;
      try {
        await authorization.check(context, ref, "read");
        return true;
      } catch (error) {
        if (isWorkspaceError(error) && (error.code === "not_found" || error.code === "forbidden" || error.code === "unauthenticated")) {
          return false;
        }
        return false;
      }
    }

    if (normalizedType === DECISION_RESOURCE) {
      const target = await repository.getDecision(context.workspace, resourceId);
      return Boolean(target && canReadDecision(context, target));
    }

    const registry = options.capabilities?.();
    if (!registry) return false;

    const verifyViaCapability = async (capId: string, args: Record<string, unknown>): Promise<boolean> => {
      try {
        await registry.execute(capId, args, context);
        return true;
      } catch {
        return false;
      }
    };

    switch (normalizedType) {
      case "approvals.request":
        return verifyViaCapability("approvals.request.get", { id: resourceId });
      case "minutes.summary":
        return verifyViaCapability("minutes.summary.get", { summary: resourceId });
      case "chat.conversation":
        return verifyViaCapability("chat.conversation.get", { conversation: resourceId });
      case "meet.meeting": {
        if (await verifyViaCapability("meet.meeting.get", { meeting: resourceId })) return true;
        return verifyViaCapability("rtc.call.get", { call: resourceId });
      }
      case "rtc.call":
        return verifyViaCapability("rtc.call.get", { call: resourceId });
      case "forms.form":
        return verifyViaCapability("forms.form.get", { id: resourceId });
      case "sites.site":
      case "sites.project":
        return verifyViaCapability("sites.project.get", { site: resourceId });
      case "calendar.event":
        return verifyViaCapability("calendar.event.get", { event: resourceId });
      case "todos.todo":
      case "todos.item":
        return verifyViaCapability("todos.item.get", { item: resourceId });
      default:
        // Fail closed for any unrecognized or unmanaged workspace resource reference.
        return false;
    }
  }

  async function canReadStoredMaterial(
    context: ExecutionContext,
    m: { sourceResourceType?: string; sourceResourceId?: string; pinned?: PinnedAnchor },
  ): Promise<boolean> {
    if (m.pinned?.resource) {
      const okPinned = await canReadMaterialResource(
        context,
        m.pinned.resource.type,
        m.pinned.resource.id,
        m.pinned.resource.workspace,
      );
      if (!okPinned) return false;
    }
    if (m.sourceResourceType || m.sourceResourceId) {
      const okSource = await canReadMaterialResource(
        context,
        m.sourceResourceType,
        m.sourceResourceId,
        m.pinned?.resource.workspace ?? context.workspace,
      );
      if (!okSource) return false;
    }
    return true;
  }

  async function hydrateProposalView(context: ExecutionContext, p: StoredDecisionProposal): Promise<DecisionProposalView> {
    const maskedMaterials: Omit<DecisionMaterial, "id" | "decisionId" | "addedBy" | "addedAt">[] = [];
    for (const rawMat of p.materials) {
      const mExt = rawMat as Omit<DecisionMaterial, "id" | "decisionId" | "addedBy" | "addedAt"> & {
        sourceResourceType?: string;
        sourceResourceId?: string;
      };
      const readable = await canReadStoredMaterial(context, mExt);
      if (readable) {
        maskedMaterials.push(rawMat);
      } else {
        maskedMaterials.push({
          kind: rawMat.kind,
          title: "Restricted material",
          ...(rawMat.knownAt ? { knownAt: rawMat.knownAt } : {}),
          ...(rawMat.sourcePath ? { sourcePath: rawMat.sourcePath } : {}),
        });
      }
    }
    let visibleAnchor = p.anchor;
    if (visibleAnchor) {
      const anchorReadable = await canReadMaterialResource(
        context,
        visibleAnchor.resource.type,
        visibleAnchor.resource.id,
        visibleAnchor.resource.workspace,
      );
      if (!anchorReadable) visibleAnchor = undefined;
    }
    return proposalViewOf({
      ...p,
      materials: maskedMaterials,
      ...(visibleAnchor ? { anchor: visibleAnchor } : { anchor: undefined }),
    });
  }

  // Read only the selected page. Material and task visibility still depend on the caller below.
  async function relatedDecisions(workspace: string, ids: string[]) {
    const [options, versions, materials, actions] = await Promise.all([
      repository.listOptions(workspace, ids),
      repository.listOptionVersions(workspace, ids),
      repository.listMaterials(workspace, ids),
      repository.listActions(workspace, ids),
    ]);
    function byDecision<T extends { decisionId: string }>(rows: T[]) {
      const grouped = new Map<string, T[]>();
      for (const row of rows) {
        const group = grouped.get(row.decisionId);
        if (group) group.push(row);
        else grouped.set(row.decisionId, [row]);
      }
      return grouped;
    }
    return { options: byDecision(options), versions: byDecision(versions), materials: byDecision(materials), actions: byDecision(actions) };
  }

  async function hydrateDecision(context: ExecutionContext, stored: StoredDecision, page?: Awaited<ReturnType<typeof relatedDecisions>>): Promise<DecisionRecord> {
    const related = page ?? await relatedDecisions(stored.workspaceId, [stored.id]);
    const rawOptions = related.options.get(stored.id) ?? [];
    const rawVersions = related.versions.get(stored.id) ?? [];
    const rawMaterials = related.materials.get(stored.id) ?? [];
    const rawActions = related.actions.get(stored.id) ?? [];

    const optionsList: DecisionOption[] = materializeOptions(rawOptions, rawVersions);
    const materials: DecisionMaterial[] = [];
    const sanitizedForCompleteness: StoredDecisionMaterial[] = [];
    const viewerGaps: ContextGap[] = [];

    for (const m of rawMaterials) {
      const readable = await canReadStoredMaterial(context, m);
      if (readable) {
        materials.push(materializeMaterial(m));
        sanitizedForCompleteness.push(m);
      } else {
        // Never leak title, anchor, quote, or drift summary of an unreadable workspace resource to this viewer.
        materials.push({
          id: m.id,
          decisionId: m.decisionId,
          kind: m.kind,
          title: "Restricted material",
          ...(m.knownAt ? { knownAt: m.knownAt } : {}),
          ...(m.sourcePath ? { sourcePath: m.sourcePath } : {}),
          addedBy: m.addedBy,
          addedAt: new Date(m.addedAt).toISOString(),
        });
        sanitizedForCompleteness.push({
          ...m,
          title: "Restricted material",
          pinned: undefined,
          sourceResourceType: undefined,
          sourceResourceId: undefined,
          stale: false,
          driftSummary: undefined,
        });
        viewerGaps.push({
          kind: "unreadable_material",
          description: "One attached material is restricted under your current access permissions.",
          source: m.id,
        });
      }
    }

    const actions: DecisionAction[] = [];
    for (const a of rawActions) {
      if (
        a.kind === "task" &&
        (a.resource?.type === "todos.todo" || a.resource?.type === "todos.item") &&
        context.actor.kind !== "system"
      ) {
        const readable = await canReadMaterialResource(
          context,
          a.resource.type,
          a.resource.id,
          a.resource.workspace,
        );
        if (!readable) {
          actions.push({
            id: a.id,
            decisionId: a.decisionId,
            kind: a.kind,
            title: "Restricted task",
            driver: a.driver,
            ...(a.driverName ? { driverName: a.driverName } : {}),
            status: "unknown",
            gradedOutcome: "unknown",
            linkedBy: a.linkedBy,
            linkedAt: new Date(a.linkedAt).toISOString(),
          });
          continue;
        }
      }
      actions.push(materializeAction(a));
    }
    const choice: DecisionChoice | undefined = stored.chosenOptionId && stored.decidedBy && stored.decidedAt
      ? {
        optionId: stored.chosenOptionId,
        ...(stored.chosenOptionVersion !== null ? { optionVersion: stored.chosenOptionVersion } : {}),
        decidedBy: stored.decidedBy,
        decidedByKind: stored.decidedByKind ?? "person",
        decidedAt: stored.decidedAt,
        ...(stored.rationale !== null ? { rationale: stored.rationale } : {}),
        ...(stored.rationaleDraftedByAi ? { rationaleDraftedByAi: true } : {}),
        ...(stored.conditions.length ? { conditions: stored.conditions } : {}),
        scope: stored.scope,
        ...(stored.agentDecision ? { agentDecision: stored.agentDecision } : {}),
      }
      : undefined;

    const completeness = computeContextCompleteness(stored, sanitizedForCompleteness, viewerGaps);

    let policiesApplied = stored.policiesApplied;
    let exceptions = stored.exceptions;
    const policyReadable = options.canReadPolicy?.();
    if (policyReadable && (stored.policiesApplied.length > 0 || stored.exceptions.length > 0)) {
      const ids = new Set<string>([
        ...stored.policiesApplied.map((p) => p.policyId),
        ...stored.exceptions.map((e) => e.policyId),
      ]);
      const allowed = new Map<string, boolean>();
      for (const pid of ids) {
        try {
          allowed.set(pid, await policyReadable(context, pid));
        } catch {
          allowed.set(pid, false);
        }
      }
      policiesApplied = stored.policiesApplied.filter((p) => allowed.get(p.policyId) === true);
      exceptions = stored.exceptions.filter((e) => allowed.get(e.policyId) === true);
    }

    return {
      id: stored.id,
      workspaceId: stored.workspaceId,
      question: stored.question,
      ...(stored.typeId ? { typeId: stored.typeId } : {}),
      state: stored.state,
      source: stored.source,
      ownerId: stored.ownerId,
      deciderIds: stored.deciderIds,
      consultedIds: stored.consultedIds,
      informedIds: stored.informedIds,
      ...(stored.departmentId ? { departmentId: stored.departmentId } : {}),
      ...(stored.projectId ? { projectId: stored.projectId } : {}),
      reversibility: stored.reversibility,
      scope: stored.scope,
      options: optionsList,
      recommendations: stored.recommendations,
      materials,
      actions,
      ...(stored.expectedOutcome !== null ? { expectedOutcome: stored.expectedOutcome } : {}),
      outcomeSteps: stored.outcomeSteps,
      ...(choice ? { choice } : {}),
      time: {
        ...stored.time,
        ...(stored.deadlineAt ? { deadlineAt: stored.deadlineAt } : {}),
      },
      policiesApplied,
      exceptions,
      assumptions: stored.assumptions,
      dependsOnIds: stored.dependsOnIds,
      contextCompleteness: completeness,
      ...(stored.sensitivityLabelId ? { sensitivityLabelId: stored.sensitivityLabelId } : {}),
      reopenCount: stored.reopenCount,
      ...(stored.fields ? { fields: stored.fields } : {}),
      createdAt: new Date(stored.createdAt).toISOString(),
      updatedAt: new Date(stored.updatedAt).toISOString(),
      version: stored.version,
    };
  }

  async function notifyWaitingDeciders(context: ExecutionContext, decision: StoredDecision, optionsList?: DecisionOption[]) {
    if (!notifications) return;
    if (decision.state !== "open" && decision.state !== "preparing" && decision.state !== "ready") return;
    const recipients = decision.deciderIds.filter((uid) => uid && uid !== context.actor.id);
    if (!recipients.length) return;
    const deadlineMs = decision.deadlineAt ? Date.parse(decision.deadlineAt) : NaN;
    const dueSoon = Number.isFinite(deadlineMs) && deadlineMs - now() <= 24 * 60 * 60 * 1000;
    const firstOption = optionsList?.[0];
    const decideInput = {
      decisionId: decision.id,
      optionId: firstOption?.id ?? "none",
      ...(firstOption ? { optionVersion: firstOption.currentVersion } : {}),
    };
    await notifications.notify(context, {
      recipients,
      includeActor: false,
      app: "projects",
      category: "decision",
      key: `projects.waiting:${decision.id}:v${decision.version}`,
      title: { id: "projects.notify.waiting", params: { question: decision.question } },
      body: { id: "projects.notify.waitingBody", params: { state: decision.state } },
      link: `/#/projects/${encodeURIComponent(decision.id)}`,
      resource: { type: DECISION_RESOURCE, id: decision.id },
      actor: context.actor.id,
      attention: {
        kind: "projects.waiting",
        level: dueSoon ? "P0" : "P1",
        levelReason: dueSoon
          ? "Decision deadline is due within 24 hours."
          : "You are named as a decider on this decision.",
        decision: true,
        ...(Number.isFinite(deadlineMs) ? { deadlineAt: deadlineMs } : {}),
        actions: [
          {
            id: "decide",
            label: firstOption ? `Decide: ${firstOption.title}` : "Open & decide",
            capability: "projects.decide",
            input: decideInput,
            fingerprint: fingerprintOf("projects.decide", decideInput),
            primary: true,
            style: "primary",
          },
        ],
        secondLevelLinks: [
          { kind: "other", label: "Open decision", href: `/#/projects/${encodeURIComponent(decision.id)}` },
        ],
        effect: {
          summary: decision.question,
          canUndo: decision.reversibility !== "irreversible",
          undoNote: "Decided decisions can be reopened if conditions change.",
        },
      },
    }).catch(() => undefined);
  }

  async function requireReadableDecision(context: ExecutionContext, decisionId: string): Promise<StoredDecision> {
    const stored = await repository.getDecision(context.workspace, decisionId);
    if (!stored) {
      throw new WorkspaceError("not_found", "Decision not found.");
    }
    if (authorization && context.actor.kind !== "system") {
      try {
        await authorization.check(context, { workspace: context.workspace, type: DECISION_RESOURCE, id: stored.id }, "read");
        return stored;
      } catch (err) {
        if (err instanceof WorkspaceError && err.code === "forbidden") throw err;
        throw new WorkspaceError("not_found", "Decision not found.");
      }
    }
    if (
      !canReadDecision(context, stored)
      && (await resolveRightsRole(context, stored)) === null
      && !(await isOrgManagerOfOwner(context, stored.ownerId))
    ) {
      throw new WorkspaceError("not_found", "Decision not found.");
    }
    return stored;
  }

  async function requireEditableDecision(context: ExecutionContext, decisionId: string): Promise<StoredDecision> {
    const stored = await requireReadableDecision(context, decisionId);
    const dynamicRole = canEditDecision(context, stored) ? null : await resolveRightsRole(context, stored);
    const dynamicCanEdit = dynamicRole === "decider" || dynamicRole === "driver" || dynamicRole === "consulted";
    if (!canEditDecision(context, stored) && !dynamicCanEdit) {
      throw new WorkspaceError("forbidden", "You do not have permission to edit this decision.");
    }
    if (authorization && context.actor.kind !== "system") {
      await authorization.check(context, { workspace: context.workspace, type: DECISION_RESOURCE, id: stored.id }, "edit");
    }
    return stored;
  }

  async function requireGovernanceDecision(context: ExecutionContext, decisionId: string, action: string): Promise<StoredDecision> {
    const stored = await requireReadableDecision(context, decisionId);
    if (!canManageGovernance(context, stored)) {
      throw new WorkspaceError("forbidden", `Only the decision owner or a named decider may ${action}.`);
    }
    if (authorization && context.actor.kind !== "system") {
      await authorization.check(context, { workspace: context.workspace, type: DECISION_RESOURCE, id: stored.id }, "edit");
    }
    return stored;
  }

  // ---------------------------------------------------------------------------
  // Core Decision CRUD & Lifecycle
  // ---------------------------------------------------------------------------

  async function createDecision(
    context: ExecutionContext,
    input: {
      question: string;
      typeId?: string;
      state?: "open" | "preparing" | "ready";
      ownerId?: string;
      deciderIds?: string[];
      consultedIds?: string[];
      informedIds?: string[];
      deadlineAt?: string;
      scope?: DecisionScope;
      reversibility?: DecisionReversibility;
      departmentId?: string;
      projectId?: string;
      sensitivityLabelId?: string;
      expectedOutcome?: string;
      time?: DecisionTimeFields;
      source?: Partial<DecisionSource>;
      options?: DecisionProposalOptionInput[];
      materials?: Omit<DecisionMaterial, "id" | "decisionId" | "addedBy" | "addedAt">[];
      dependsOnIds?: string[];
      fields?: Record<string, unknown>;
    },
  ): Promise<DecisionRecord> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const question = input.question.trim();
    if (!question) throw new WorkspaceError("invalid_input", "A decision question is required.");

    // Verify caller read access and dual-field consistency on all workspace resource materials before writing.
    const checkedMaterialRefs: Array<{ refType?: string; refId?: string; refWs?: string }> = [];
    for (const m of input.materials ?? []) {
      const mExt = m as typeof m & { sourceResourceType?: string; sourceResourceId?: string };
      const resolved = resolveMaterialResourceRef(context.workspace, {
        sourceResourceType: mExt.sourceResourceType,
        sourceResourceId: mExt.sourceResourceId,
        pinned: m.pinned,
      });
      if (resolved.refType && resolved.refId && !(await canReadMaterialResource(context, resolved.refType, resolved.refId, resolved.refWs))) {
        throw new WorkspaceError("forbidden", `You do not have read access to attach material "${m.title}".`);
      }
      checkedMaterialRefs.push(resolved);
    }

    const at = now();
    const id = randomUUID();
    const source = defaultSourceFor(context, input.source);
    const ownerId = input.ownerId?.trim() || context.actor.id;
    const deciderIds = uniqueStrings(input.deciderIds);
    const consultedIds = uniqueStrings(input.consultedIds);
    const informedIds = uniqueStrings(input.informedIds);
    const deadlineAt = input.deadlineAt ?? input.time?.deadlineAt ?? null;
    const state: DecisionState = input.state ?? "open";
    const timeFields: DecisionTimeFields = {
      ...(input.time ?? {}),
      ...(deadlineAt ? { deadlineAt } : {}),
    };
    if (context.actor.kind !== "system") {
      delete timeFields.supersededByDecisionId;
    }
    if (
      options.validateTimeFields &&
      (timeFields.supersedesDecisionId !== undefined ||
        timeFields.effectiveFrom !== undefined ||
        timeFields.effectiveUntil !== undefined)
    ) {
      await options.validateTimeFields(context, id, timeFields);
    }

    const storedMaterials: StoredDecisionMaterial[] = (input.materials ?? []).map((m, idx) => {
      const resolved = checkedMaterialRefs[idx] ?? {};
      const matSourcePath: DecisionSourcePath =
        context.actor.kind === "system" ? (m.sourcePath ?? source.path) : source.path;
      return {
        id: randomUUID(),
        workspaceId: context.workspace,
        decisionId: id,
        kind: m.kind,
        title: m.title.trim() || "Material",
        ...(m.pinned ? { pinned: m.pinned } : {}),
        knownAt: m.knownAt ?? new Date(at).toISOString(),
        ...(resolved.refType ? { sourceResourceType: resolved.refType } : {}),
        ...(resolved.refId ? { sourceResourceId: resolved.refId } : {}),
        ...(m.externalRecord ? { externalRecord: m.externalRecord } : {}),
        sourcePath: matSourcePath,
        stale: Boolean(m.stale),
        ...(m.driftSummary ? { driftSummary: m.driftSummary } : {}),
        addedBy: context.actor.id,
        addedAt: at + idx,
      };
    });

    const stored: StoredDecision = {
      id,
      workspaceId: context.workspace,
      question,
      typeId: input.typeId?.trim() || null,
      state,
      sourcePath: source.path,
      source,
      ownerId,
      deciderIds,
      consultedIds,
      informedIds,
      deadlineAt,
      chosenOptionId: null,
      chosenOptionVersion: null,
      decidedBy: null,
      decidedByKind: null,
      decidedAt: null,
      rationale: null,
      rationaleDraftedByAi: false,
      conditions: [],
      scope: input.scope ?? "this_case_only",
      reversibility: input.reversibility ?? "reversible",
      departmentId: input.departmentId ?? null,
      projectId: input.projectId ?? null,
      sensitivityLabelId: input.sensitivityLabelId ?? null,
      expectedOutcome: input.expectedOutcome ?? null,
      time: timeFields,
      contextCompleteness: {
        score: 1,
        workspaceItemsCount: 0,
        outsideReferencesCount: 0,
        bySourcePath: { [source.path]: 1 },
        knownGaps: [],
        partialOutsideWorkspace: false,
      },
      reopenCount: 0,
      recommendations: [],
      agentDecision: null,
      policiesApplied: [],
      exceptions: [],
      assumptions: [],
      dependsOnIds: uniqueStrings(input.dependsOnIds),
      outcomeSteps: [],
      fields: (() => {
        if (!input.fields) return null;
        if (context.actor.kind === "system") return { ...input.fields };
        const sanitized: Record<string, unknown> = { ...input.fields };
        for (const key of SERVER_OWNED_AGENT_FIELD_KEYS) {
          delete sanitized[key];
        }
        return sanitized;
      })(),
      version: 1,
      createdBy: context.actor.id,
      createdAt: at,
      updatedAt: at,
    };
    stored.contextCompleteness = computeContextCompleteness(stored, storedMaterials);

    await repository.atomically(async (store) => {
      await store.putDecision(stored);
      for (const [idx, optInput] of (input.options ?? []).entries()) {
        const optionId = randomUUID();
        const opt: StoredDecisionOption = {
          id: optionId,
          workspaceId: context.workspace,
          decisionId: id,
          title: optInput.title.trim(),
          currentVersion: 1,
          createdAt: at + idx,
          updatedAt: at + idx,
        };
        const ver: StoredDecisionOptionVersion = {
          id: randomUUID(),
          workspaceId: context.workspace,
          decisionId: id,
          optionId,
          version: 1,
          summary: optInput.summary.trim(),
          ...(optInput.risks?.length ? { risks: optInput.risks } : {}),
          ...(optInput.cost !== undefined ? { cost: optInput.cost } : {}),
          ...(optInput.needs?.length ? { needs: optInput.needs } : {}),
          ...(optInput.closesAt ? { closesAt: optInput.closesAt } : {}),
          createdAt: at + idx,
        };
        await store.putOption(opt);
        await store.putOptionVersion(ver);
      }
      for (const mat of storedMaterials) {
        await store.putMaterial(mat);
      }
      await events.publish(
        context,
        DECISION_EVENTS.decisionOpened,
        {
          id,
          question,
          state,
          sourcePath: source.path,
          ...(stored.typeId ? { typeId: stored.typeId } : {}),
          ownerId,
          deciderIds,
        },
        { subject: id },
      );
      if (state === "ready") {
        await events.publish(
          context,
          DECISION_EVENTS.decisionReady,
          { id, question, deciderIds, ...(deadlineAt ? { deadlineAt } : {}) },
          { subject: id },
        );
      }
    });

    if (
      options.onTimeFieldsChanged &&
      (deadlineAt !== null ||
        Boolean(input.time) ||
        (input.options ?? []).some((o) => Boolean(o.closesAt)))
    ) {
      await options.onTimeFieldsChanged(context, stored);
    }

    if (options.onProjectDecisionOrMaterialAdded && (stored.projectId || storedMaterials.length > 0)) {
      await options.onProjectDecisionOrMaterialAdded(
        context,
        stored,
        storedMaterials.map((m) => ({
          decisionId: stored.id,
          materialId: m.id,
          kind: m.kind,
          title: m.title,
          ...(m.sourceResourceType ?? m.pinned?.resource.type ? { resourceType: m.sourceResourceType ?? m.pinned?.resource.type } : {}),
          ...(m.sourceResourceId ?? m.pinned?.resource.id ? { resourceId: m.sourceResourceId ?? m.pinned?.resource.id } : {}),
          ...(m.pinned?.revision ? { revision: m.pinned.revision } : {}),
          ...(m.knownAt ? { knownAt: m.knownAt } : {}),
          ...(m.pinned ? { anchor: m.pinned } : {}),
        })),
      );
    }

    const record = await hydrateDecision(context, stored);
    await notifyWaitingDeciders(context, stored, record.options);
    return record;
  }

  async function getDecision(context: ExecutionContext, decisionId: string): Promise<DecisionRecord> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const stored = await requireReadableDecision(context, decisionId);
    return hydrateDecision(context, stored);
  }

  async function listDecisions(
    context: ExecutionContext,
    query: DecisionListQuery & {
      overviewOnly?: boolean;
      cursor?: string;
      deadlineBefore?: string;
      role?: "all" | "decider" | "owner" | "consulted" | "informed";
      search?: string;
    } = {},
  ): Promise<{ decisions: DecisionRecord[]; nextCursor?: string; projects?: DecisionProjectCounts[] }> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const states = query.state
      ? (Array.isArray(query.state) ? query.state : [query.state])
      : undefined;
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 200);
    const batchSize = Math.min(Math.max(limit * 2, 10), 200);
    const needle = query.search?.trim().toLowerCase();
    const uid = context.actor.id;

    // Keyset pagination loop prevents newer decisions belonging to other members from truncating the caller's list.
    const matched: StoredDecision[] = [];
    let beforeUpdatedAt: number | undefined;
    let beforeId: string | undefined;
    if (query.cursor) {
      const separator = query.cursor.indexOf("/");
      beforeUpdatedAt = Number(query.cursor.slice(0, separator));
      beforeId = query.cursor.slice(separator + 1);
      if (separator <= 0 || !Number.isSafeInteger(beforeUpdatedAt) || beforeUpdatedAt < 0 || !beforeId) {
        throw new WorkspaceError("invalid_input", "Invalid decision cursor.");
      }
    }
    const lookup = options.decisionRights?.()?.forListing?.(context);
    // An owner's own results (and any direct participation) do not need a directory read.
    // Resolve indirect access once per listing, only if a candidate actually needs it.
    const loadIndirect = () => Promise.all([
      authorization && context.actor.kind !== "system"
        ? authorization.sharedWith(context, DECISION_RESOURCE).then((ids) => new Set(ids)).catch(() => new Set<string>())
        : Promise.resolve(new Set<string>()),
      reportingSubtreeIdsOf(context),
    ]);
    let indirect: Awaited<ReturnType<typeof loadIndirect>> | undefined;
    const projects = new Map<string | null, DecisionProjectCounts>();
    let nextCursor: string | undefined;
    for (let rounds = 0; ; rounds++) {
      const roundBatch = rounds === 0 ? batchSize : Math.min(batchSize * 2 ** Math.min(rounds, 4), 200);
      const batch = await repository.listDecisions(context.workspace, {
        states,
        ownerId: query.role === "owner" ? uid : undefined,
        typeId: query.typeId,
        projectId: query.projectId,
        departmentId: query.departmentId,
        sourcePath: query.sourcePath,
        deadlineBefore: query.deadlineBefore,
        beforeUpdatedAt,
        beforeId,
        limit: roundBatch,
      });
      if (batch.length === 0) break;
      for (const d of batch) {
        let cachedRole: "decider" | "driver" | "consulted" | "informed" | null | undefined;
        const checkRightsRole = async () => {
          if (cachedRole === undefined) {
            cachedRole = await resolveRightsRole(context, d, lookup);
          }
          return cachedRole;
        };
        if (!canReadDecision(context, d)) {
          indirect ??= await loadIndirect();
          const [sharedDecisionIds, teamReportIds] = indirect;
          if (!teamReportIds.has(d.ownerId) && !sharedDecisionIds.has(d.id) && (await checkRightsRole()) === null) continue;
        }
        if (query.participantUserId && !isParticipant(query.participantUserId, d)) continue;
        if (query.deciderUserId && !d.deciderIds.includes(query.deciderUserId)) continue;
        let waitingForCaller = false;
        if (query.role === "decider" || (query.overviewOnly && AWAITING_DECISION_STATES.includes(d.state))) {
          try {
            waitingForCaller = (await decisionPermission(context, d, lookup)).allowed;
          } catch (err) {
            if (!(err instanceof WorkspaceError && err.code === "invalid_input")) throw err;
          }
          if (query.role === "decider" && !waitingForCaller) continue;
        }
        if (query.role === "owner" && d.ownerId !== uid) continue;
        if (query.role === "consulted" && !d.consultedIds.includes(uid) && (await checkRightsRole()) !== "consulted") continue;
        if (query.role === "informed" && !d.informedIds.includes(uid) && (await checkRightsRole()) !== "informed") continue;
        if (needle) {
          const hay = `${d.question} ${d.rationale ?? ""} ${d.typeId ?? ""}`.toLowerCase();
          if (!hay.includes(needle)) continue;
        }
        if (query.overviewOnly) {
          const counts = projects.get(d.projectId) ?? { projectId: d.projectId, total: 0, waiting: 0, decided: 0, carryingOut: 0 };
          counts.total++;
          if (AWAITING_DECISION_STATES.includes(d.state) && waitingForCaller) counts.waiting++;
          if (DECIDED_STATES.includes(d.state)) counts.decided++;
          if (d.state === "carrying_out") counts.carryingOut++;
          projects.set(d.projectId, counts);
        } else if (matched.length === limit) {
          const last = matched[limit - 1];
          nextCursor = `${last.updatedAt}/${last.id}`;
          break;
        } else {
          matched.push(d);
        }
      }
      if (nextCursor || batch.length < roundBatch) break;
      const tail = batch[batch.length - 1];
      beforeUpdatedAt = tail.updatedAt;
      beforeId = tail.id;
    }

    if (query.overviewOnly) return { decisions: [], projects: [...projects.values()] };
    if (!matched.length) return { decisions: [] };
    const page = await relatedDecisions(context.workspace, matched.map(d => d.id));
    const decisions = await Promise.all(matched.map((d) => hydrateDecision(context, d, page)));
    return { decisions, ...(nextCursor ? { nextCursor } : {}) };
  }

  async function updateDecision(
    context: ExecutionContext,
    input: {
      id: string;
      question?: string;
      typeId?: string | null;
      state?: "open" | "preparing" | "ready" | "carrying_out" | "done" | "reviewed";
      ownerId?: string;
      deciderIds?: string[];
      consultedIds?: string[];
      informedIds?: string[];
      deadlineAt?: string | null;
      scope?: DecisionScope;
      reversibility?: DecisionReversibility;
      departmentId?: string | null;
      projectId?: string | null;
      sensitivityLabelId?: string | null;
      expectedOutcome?: string | null;
      time?: DecisionTimeFields;
      dependsOnIds?: string[];
      fields?: Record<string, unknown>;
    },
  ): Promise<DecisionRecord> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const stored = await requireEditableDecision(context, input.id);
    if (stored.state === "withdrawn") {
      throw new WorkspaceError("conflict", "Reopen a withdrawn decision before editing it.");
    }
    // Block destructive / tampering edits while covered by an active legal hold (Finding 7).
    const isTamperingHoldField =
      (input.question !== undefined && input.question.trim() !== stored.question)
      || (input.projectId !== undefined && input.projectId !== stored.projectId)
      || (input.expectedOutcome !== undefined && input.expectedOutcome !== stored.expectedOutcome)
      || (input.sensitivityLabelId !== undefined && input.sensitivityLabelId !== stored.sensitivityLabelId);
    if (isTamperingHoldField && options.assertNotUnderLegalHold) {
      await options.assertNotUnderLegalHold(context, stored, "modify preserved decision fields");
    }

    // Governance protection: ONLY owner or named deciders may mutate ownerId or deciderIds (never consulted/informed).
    if ((input.ownerId !== undefined || input.deciderIds !== undefined) && !canManageGovernance(context, stored)) {
      throw new WorkspaceError("forbidden", "Only the decision owner or a named decider may change owner or deciders.");
    }

    // Strict lifecycle state machine & post-decision core-field freeze.
    if (PRE_DECISION_STATES.has(stored.state)) {
      if (input.state !== undefined && !PRE_DECISION_STATES.has(input.state)) {
        throw new WorkspaceError(
          "conflict",
          `Cannot transition a ${stored.state} decision directly to ${input.state}; finalize it via projects.decide first.`,
        );
      }
    } else if (POST_DECISION_STATES.has(stored.state)) {
      if (
        input.question !== undefined ||
        input.scope !== undefined ||
        input.ownerId !== undefined ||
        input.deciderIds !== undefined ||
        input.reversibility !== undefined
      ) {
        throw new WorkspaceError(
          "conflict",
          "Core decision fields (question, scope, reversibility, owner, deciders) are frozen after deciding; reopen the decision first.",
        );
      }
      if (input.state !== undefined) {
        if (!canManageGovernance(context, stored)) {
          throw new WorkspaceError(
            "forbidden",
            "Only the decision owner or a named decider may advance post-decision execution state.",
          );
        }
        if (!POST_DECISION_STATES.has(input.state)) {
          throw new WorkspaceError(
            "conflict",
            `Cannot revert a ${stored.state} decision back to ${input.state}; use projects.decision.reopen instead.`,
          );
        }
        if ((POST_DECISION_ORDER[input.state] ?? -1) < (POST_DECISION_ORDER[stored.state] ?? 0)) {
          throw new WorkspaceError(
            "conflict",
            `Cannot move a ${stored.state} decision backward to ${input.state}.`,
          );
        }
      }
    }

    const at = now();
    const changedFields: string[] = [];
    const next: StoredDecision = { ...stored, updatedAt: at, version: stored.version + 1 };

    if (input.question !== undefined) {
      const q = input.question.trim();
      if (!q) throw new WorkspaceError("invalid_input", "Decision question cannot be empty.");
      next.question = q;
      changedFields.push("question");
    }
    if (input.typeId !== undefined) { next.typeId = input.typeId?.trim() || null; changedFields.push("typeId"); }
    if (input.state !== undefined) { next.state = input.state; changedFields.push("state"); }
    if (input.ownerId !== undefined) { next.ownerId = input.ownerId.trim() || stored.ownerId; changedFields.push("ownerId"); }
    if (input.deciderIds !== undefined) { next.deciderIds = uniqueStrings(input.deciderIds); changedFields.push("deciderIds"); }
    if (input.consultedIds !== undefined) { next.consultedIds = uniqueStrings(input.consultedIds); changedFields.push("consultedIds"); }
    if (input.informedIds !== undefined) { next.informedIds = uniqueStrings(input.informedIds); changedFields.push("informedIds"); }
    if (input.deadlineAt !== undefined || input.time !== undefined) {
      if (options.assertNotUnderLegalHold) {
        await options.assertNotUnderLegalHold(context, stored, "edit decision time metadata");
      }
      if (!PRE_DECISION_STATES.has(stored.state)) {
        await requireGovernanceDecision(context, stored.id, "edit post-decision validity or supersession");
      }
    }
    if (input.deadlineAt !== undefined) {
      next.deadlineAt = input.deadlineAt;
      next.time = { ...next.time, ...(input.deadlineAt ? { deadlineAt: input.deadlineAt } : {}) };
      if (!input.deadlineAt) delete next.time.deadlineAt;
      changedFields.push("deadlineAt");
    }
    if (input.time !== undefined) {
      const sanitizedTime: DecisionTimeFields = { ...input.time };
      if (context.actor.kind !== "system") {
        // supersededByDecisionId is server-owned and may never be forged directly via updateDecision.
        delete sanitizedTime.supersededByDecisionId;
      }
      next.time = { ...next.time, ...sanitizedTime };
      if (context.actor.kind !== "system") {
        if (stored.time.supersededByDecisionId !== undefined) {
          next.time.supersededByDecisionId = stored.time.supersededByDecisionId;
        } else {
          delete next.time.supersededByDecisionId;
        }
      }
      if (sanitizedTime.deadlineAt !== undefined) next.deadlineAt = sanitizedTime.deadlineAt;
      changedFields.push("time");
    }
    if (
      options.validateTimeFields &&
      (input.deadlineAt !== undefined || input.time !== undefined)
    ) {
      await options.validateTimeFields(context, stored.id, next.time, stored);
    }
    if (input.scope !== undefined) { next.scope = input.scope; changedFields.push("scope"); }
    if (input.reversibility !== undefined) { next.reversibility = input.reversibility; changedFields.push("reversibility"); }
    if (input.departmentId !== undefined) { next.departmentId = input.departmentId; changedFields.push("departmentId"); }
    if (input.projectId !== undefined) { next.projectId = input.projectId; changedFields.push("projectId"); }
    if (input.sensitivityLabelId !== undefined) { next.sensitivityLabelId = input.sensitivityLabelId; changedFields.push("sensitivityLabelId"); }
    if (input.expectedOutcome !== undefined) { next.expectedOutcome = input.expectedOutcome; changedFields.push("expectedOutcome"); }
    if (input.dependsOnIds !== undefined) { next.dependsOnIds = uniqueStrings(input.dependsOnIds); changedFields.push("dependsOnIds"); }
    if (input.fields !== undefined) {
      const mergedFields: Record<string, unknown> = { ...(stored.fields ?? {}), ...input.fields };
      // Part N.5: outside-content provenance flags are monotonic once set and cannot be cleared via updateDecision.
      if (stored.fields?.outsideContent === true) mergedFields.outsideContent = true;
      if (stored.fields?.sourceOutsideOrg === true) mergedFields.sourceOutsideOrg = true;
      if (stored.fields?.outsideOrg === true) mergedFields.outsideOrg = true;
      // Preserve/strip all server-owned agent decision tracking fields against manual forgery or clobbering.
      if (context.actor.kind !== "system") {
        for (const key of SERVER_OWNED_AGENT_FIELD_KEYS) {
          if (stored.fields?.[key] !== undefined) {
            mergedFields[key] = stored.fields[key];
          } else {
            delete mergedFields[key];
          }
        }
      }
      next.fields = mergedFields;
      changedFields.push("fields");
    }

    const becameReady = stored.state !== "ready" && next.state === "ready";
    await repository.atomically(async (store) => {
      await store.putDecision(next);
      await events.publish(
        context,
        DECISION_EVENTS.decisionChanged,
        { id: next.id, state: next.state, version: next.version, fields: changedFields },
        { subject: next.id },
      );
      if (becameReady) {
        await events.publish(
          context,
          DECISION_EVENTS.decisionReady,
          { id: next.id, question: next.question, deciderIds: next.deciderIds, ...(next.deadlineAt ? { deadlineAt: next.deadlineAt } : {}) },
          { subject: next.id },
        );
      }
    });

    if (
      options.onTimeFieldsChanged &&
      (input.deadlineAt !== undefined || input.time !== undefined)
    ) {
      await options.onTimeFieldsChanged(context, next, stored);
    }

    const record = await hydrateDecision(context, next);
    if (becameReady) await notifyWaitingDeciders(context, next, record.options);
    return record;
  }

  async function withdrawDecision(context: ExecutionContext, input: { id: string; reason?: string }): Promise<DecisionRecord> {
    assertHumanDecider(context, "withdraw a decision");
    const stored = await requireGovernanceDecision(context, input.id, "withdraw this decision");
    if (stored.state === "withdrawn") return hydrateDecision(context, stored);
    if (options.assertNotUnderLegalHold) {
      await options.assertNotUnderLegalHold(context, stored, "withdraw a decision");
    }
    const at = now();
    const next: StoredDecision = {
      ...stored,
      state: "withdrawn",
      ...(input.reason?.trim() ? { rationale: input.reason.trim() } : {}),
      version: stored.version + 1,
      updatedAt: at,
    };
    await repository.atomically(async (store) => {
      await store.putDecision(next);
      await options.onWithdrawn?.(context.workspace, next.id);
      await events.publish(
        context,
        DECISION_EVENTS.decisionWithdrawn,
        { id: next.id, ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}) },
        { subject: next.id },
      );
    });
    await options.afterSupersessionChanged?.(context.workspace, next);
    return hydrateDecision(context, next);
  }

  async function reopenDecision(
    context: ExecutionContext,
    input: { id: string; reason?: string; state?: "open" | "preparing" | "ready" },
  ): Promise<DecisionRecord> {
    assertHumanDecider(context, "reopen a decision");
    const stored = await requireGovernanceDecision(context, input.id, "reopen this decision");
    if (PRE_DECISION_STATES.has(stored.state)) {
      throw new WorkspaceError("conflict", "Only a decided, completed, reviewed, or withdrawn decision can be reopened.");
    }
    const at = now();
    const prevChoices = Array.isArray(stored.fields?.previousChoices) ? [...(stored.fields.previousChoices as unknown[])] : [];
    if (stored.chosenOptionId && stored.decidedAt) {
      prevChoices.push({
        optionId: stored.chosenOptionId,
        optionVersion: stored.chosenOptionVersion,
        decidedBy: stored.decidedBy,
        decidedAt: stored.decidedAt,
        rationale: stored.rationale,
        reopenedAt: new Date(at).toISOString(),
        reopenedBy: context.actor.id,
        ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      });
    }
    const clearedRecommendations = stored.recommendations.map((rec) => {
      const { adoptionLabel: _stale, ...rest } = rec;
      return rest;
    });
    const nextState: DecisionState = input.state ?? "open";
    const next: StoredDecision = {
      ...stored,
      state: nextState,
      reopenCount: stored.reopenCount + 1,
      chosenOptionId: null,
      chosenOptionVersion: null,
      decidedBy: null,
      decidedByKind: null,
      decidedAt: null,
      recommendations: clearedRecommendations,
      agentDecision: null,
      fields: {
        ...(stored.fields ?? {}),
        previousChoices: prevChoices,
        ...(stored.agentDecision ? { unreviewedAgentDecision: false, agentDecisionReviewStatus: "reopened" } : {}),
        ...(input.reason?.trim() ? { lastReopenReason: input.reason.trim() } : {}),
      },
      version: stored.version + 1,
      updatedAt: at,
    };
    await repository.atomically(async (store) => {
      await store.putDecision(next);
      await options.onReopened?.(context.workspace, next.id);
      await events.publish(
        context,
        DECISION_EVENTS.decisionReopened,
        {
          id: next.id,
          reopenCount: next.reopenCount,
          state: next.state,
          ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        },
        { subject: next.id },
      );
    });
    await options.afterSupersessionChanged?.(context.workspace, next);
    return hydrateDecision(context, next);
  }

  // ---------------------------------------------------------------------------
  // Versioned Options (Z.17 E.2)
  // ---------------------------------------------------------------------------

  async function addOption(
    context: ExecutionContext,
    input: {
      decisionId: string;
      title: string;
      summary: string;
      risks?: string[];
      cost?: string;
      needs?: string[];
      closesAt?: string;
      proposedByEvidenceId?: string;
    },
  ): Promise<{ decision: DecisionRecord; option: DecisionOption }> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const stored = await requireEditableDecision(context, input.decisionId);
    if (!PRE_DECISION_STATES.has(stored.state)) {
      throw new WorkspaceError("conflict", "Options are frozen after a decision is decided or withdrawn; reopen the decision first.");
    }
    const title = input.title.trim();
    const summary = input.summary.trim();
    if (!title || !summary) throw new WorkspaceError("invalid_input", "Option title and summary are required.");
    if (input.proposedByEvidenceId && options.hasEvidence) {
      const exists = await options.hasEvidence(context.workspace, stored.id, input.proposedByEvidenceId);
      if (!exists) {
        throw new WorkspaceError("invalid_input", "proposedByEvidenceId does not reference an evidence item on this decision.");
      }
    }
    const at = now();
    const optionId = randomUUID();
    const opt: StoredDecisionOption = {
      id: optionId,
      workspaceId: context.workspace,
      decisionId: stored.id,
      title,
      currentVersion: 1,
      createdAt: at,
      updatedAt: at,
    };
    const ver: StoredDecisionOptionVersion = {
      id: randomUUID(),
      workspaceId: context.workspace,
      decisionId: stored.id,
      optionId,
      version: 1,
      summary,
      ...(input.risks?.length ? { risks: input.risks } : {}),
      ...(input.cost !== undefined ? { cost: input.cost } : {}),
      ...(input.needs?.length ? { needs: input.needs } : {}),
      ...(input.closesAt ? { closesAt: input.closesAt } : {}),
      ...(input.proposedByEvidenceId ? { proposedByEvidenceId: input.proposedByEvidenceId } : {}),
      createdAt: at,
    };
    const updatedDecision: StoredDecision = { ...stored, version: stored.version + 1, updatedAt: at };
    await repository.atomically(async (store) => {
      await store.putOption(opt);
      await store.putOptionVersion(ver);
      await store.putDecision(updatedDecision);
      await events.publish(
        context,
        DECISION_EVENTS.decisionChanged,
        { id: stored.id, state: updatedDecision.state, version: updatedDecision.version, fields: ["options"] },
        { subject: stored.id },
      );
    });
    await options.onOptionsChanged?.(context, updatedDecision);
    const decision = await hydrateDecision(context, updatedDecision);
    const option = decision.options.find((o) => o.id === optionId)!;
    return { decision, option };
  }

  async function updateOption(
    context: ExecutionContext,
    input: {
      decisionId: string;
      optionId: string;
      title?: string;
      summary?: string;
      risks?: string[];
      cost?: string;
      needs?: string[];
      closesAt?: string;
      proposedByEvidenceId?: string;
    },
  ): Promise<{ decision: DecisionRecord; option: DecisionOption }> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const stored = await requireEditableDecision(context, input.decisionId);
    if (!PRE_DECISION_STATES.has(stored.state)) {
      throw new WorkspaceError("conflict", "Options are frozen after a decision is decided or withdrawn; reopen the decision first.");
    }
    const existingOpt = await repository.getOption(context.workspace, input.optionId);
    if (!existingOpt || existingOpt.decisionId !== stored.id) {
      throw new WorkspaceError("not_found", "Decision option not found.");
    }
    const existingVersions = (await repository.listOptionVersions(context.workspace, stored.id))
      .filter((v) => v.optionId === existingOpt.id)
      .sort((a, b) => a.version - b.version);
    const latest = existingVersions.at(-1);
    if (!latest) throw new WorkspaceError("not_found", "Option version history is missing.");
    if (input.proposedByEvidenceId && options.hasEvidence) {
      const exists = await options.hasEvidence(context.workspace, stored.id, input.proposedByEvidenceId);
      if (!exists) {
        throw new WorkspaceError("invalid_input", "proposedByEvidenceId does not reference an evidence item on this decision.");
      }
    }

    const createsNewVersion =
      input.summary !== undefined ||
      input.risks !== undefined ||
      input.cost !== undefined ||
      input.needs !== undefined ||
      input.closesAt !== undefined ||
      input.proposedByEvidenceId !== undefined;

    const at = now();
    const nextVersionNumber = createsNewVersion ? existingOpt.currentVersion + 1 : existingOpt.currentVersion;
    const nextOpt: StoredDecisionOption = {
      ...existingOpt,
      title: input.title?.trim() || existingOpt.title,
      currentVersion: nextVersionNumber,
      updatedAt: at,
    };

    const nextVer: StoredDecisionOptionVersion | undefined = createsNewVersion
      ? {
        id: randomUUID(),
        workspaceId: context.workspace,
        decisionId: stored.id,
        optionId: existingOpt.id,
        version: nextVersionNumber,
        summary: input.summary?.trim() || latest.summary,
        ...(input.risks !== undefined ? { risks: input.risks } : latest.risks ? { risks: latest.risks } : {}),
        ...(input.cost !== undefined ? { cost: input.cost } : latest.cost !== undefined ? { cost: latest.cost } : {}),
        ...(input.needs !== undefined ? { needs: input.needs } : latest.needs ? { needs: latest.needs } : {}),
        ...(input.closesAt !== undefined ? { closesAt: input.closesAt } : latest.closesAt ? { closesAt: latest.closesAt } : {}),
        ...(input.proposedByEvidenceId ? { proposedByEvidenceId: input.proposedByEvidenceId } : {}),
        createdAt: at,
      }
      : undefined;

    const updatedDecision: StoredDecision = { ...stored, version: stored.version + 1, updatedAt: at };
    await repository.atomically(async (store) => {
      await store.putOption(nextOpt);
      if (nextVer) await store.putOptionVersion(nextVer);
      await store.putDecision(updatedDecision);
      await events.publish(
        context,
        DECISION_EVENTS.decisionChanged,
        { id: stored.id, state: updatedDecision.state, version: updatedDecision.version, fields: ["options"] },
        { subject: stored.id },
      );
    });
    await options.onOptionsChanged?.(context, updatedDecision);
    const decision = await hydrateDecision(context, updatedDecision);
    const option = decision.options.find((o) => o.id === existingOpt.id)!;
    return { decision, option };
  }

  async function removeOption(
    context: ExecutionContext,
    input: { decisionId: string; optionId: string },
  ): Promise<{ removed: boolean; decision: DecisionRecord }> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const stored = await requireEditableDecision(context, input.decisionId);
    if (stored.chosenOptionId === input.optionId) {
      throw new WorkspaceError("conflict", "Cannot remove the chosen option of a decision.");
    }
    if (!PRE_DECISION_STATES.has(stored.state)) {
      throw new WorkspaceError("conflict", "Options are frozen after a decision is decided or withdrawn; reopen the decision first.");
    }
    if (options.assertNotUnderLegalHold) {
      await options.assertNotUnderLegalHold(context, stored, "remove a decision option");
    }
    const at = now();
    const updatedDecision: StoredDecision = { ...stored, version: stored.version + 1, updatedAt: at };
    let removed = false;
    await repository.atomically(async (store) => {
      removed = await store.deleteOption(context.workspace, stored.id, input.optionId);
      if (!removed) throw new WorkspaceError("not_found", "Decision option not found.");
      await store.putDecision(updatedDecision);
      await events.publish(
        context,
        DECISION_EVENTS.decisionChanged,
        { id: stored.id, state: updatedDecision.state, version: updatedDecision.version, fields: ["options"] },
        { subject: stored.id },
      );
    });
    await options.onOptionsChanged?.(context, updatedDecision);
    return { removed, decision: await hydrateDecision(context, updatedDecision) };
  }

  // ---------------------------------------------------------------------------
  // Pinned Materials (live read verification & masking)
  // ---------------------------------------------------------------------------

  async function attachMaterial(
    context: ExecutionContext,
    decisionId: string,
    input: Omit<DecisionMaterial, "id" | "decisionId" | "addedBy" | "addedAt"> & {
      sourceResourceType?: string;
      sourceResourceId?: string;
    },
  ): Promise<DecisionMaterial> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const stored = await requireEditableDecision(context, decisionId);
    if (stored.state === "withdrawn") {
      throw new WorkspaceError("conflict", "Reopen a withdrawn decision before attaching materials.");
    }
    const { refType, refId, refWs } = resolveMaterialResourceRef(context.workspace, {
      sourceResourceType: input.sourceResourceType,
      sourceResourceId: input.sourceResourceId,
      pinned: input.pinned,
    });
    if (refType && refId) {
      const allowed = await canReadMaterialResource(context, refType, refId, refWs);
      if (!allowed) {
        throw new WorkspaceError("forbidden", "You do not have read permission on the referenced workspace material.");
      }
    }
    const at = now();
    const derivedPath: DecisionSourcePath = isOutsideAgentCall(context) ? "outside_agent" : "manual";
    const matPath: DecisionSourcePath =
      context.actor.kind === "system" ? (input.sourcePath ?? "structured") : derivedPath;
    const mat: StoredDecisionMaterial = {
      id: randomUUID(),
      workspaceId: context.workspace,
      decisionId: stored.id,
      kind: input.kind,
      title: input.title.trim() || "Material",
      ...(input.pinned ? { pinned: input.pinned } : {}),
      knownAt: input.knownAt ?? new Date(at).toISOString(),
      ...(refType ? { sourceResourceType: refType } : {}),
      ...(refId ? { sourceResourceId: refId } : {}),
      ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
      sourcePath: matPath,
      stale: Boolean(input.stale),
      ...(input.driftSummary ? { driftSummary: input.driftSummary } : {}),
      addedBy: context.actor.id,
      addedAt: at,
    };
    const allMats = [...(await repository.listMaterials(context.workspace, stored.id)), mat];
    const updatedDecision: StoredDecision = {
      ...stored,
      contextCompleteness: computeContextCompleteness(stored, allMats),
      version: stored.version + 1,
      updatedAt: at,
    };
    const recordFiles = refType === "drive.file" && refId
      ? await options.documents?.()?.prepareSent?.(callerOf(context), [refId], { app: "projects", resource: DECISION_RESOURCE, place: stored.id, name: stored.question })
      : undefined;
    await repository.atomically(async (store) => {
      await store.putMaterial(mat);
      await recordFiles?.();
      await store.putDecision(updatedDecision);
      await events.publish(
        context,
        DECISION_EVENTS.decisionChanged,
        { id: stored.id, state: updatedDecision.state, version: updatedDecision.version, fields: ["materials"] },
        { subject: stored.id },
      );
    });
    if (options.onProjectDecisionOrMaterialAdded) {
      await options.onProjectDecisionOrMaterialAdded(context, updatedDecision, [
        {
          decisionId: stored.id,
          materialId: mat.id,
          kind: mat.kind,
          title: mat.title,
          ...(mat.sourceResourceType ?? mat.pinned?.resource.type ? { resourceType: mat.sourceResourceType ?? mat.pinned?.resource.type } : {}),
          ...(mat.sourceResourceId ?? mat.pinned?.resource.id ? { resourceId: mat.sourceResourceId ?? mat.pinned?.resource.id } : {}),
          ...(mat.pinned?.revision ? { revision: mat.pinned.revision } : {}),
          ...(mat.knownAt ? { knownAt: mat.knownAt } : {}),
          ...(mat.pinned ? { anchor: mat.pinned } : {}),
        },
      ]);
    }
    return materializeMaterial(mat);
  }

  async function detachMaterial(
    context: ExecutionContext,
    input: { decisionId: string; materialId: string },
  ): Promise<{ detached: boolean; decision: DecisionRecord }> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const stored = await requireEditableDecision(context, input.decisionId);
    if (stored.state === "withdrawn") {
      throw new WorkspaceError("conflict", "Reopen a withdrawn decision before detaching materials.");
    }
    if (options.assertNotUnderLegalHold) {
      await options.assertNotUnderLegalHold(context, stored, "detach a cited material");
    }
    const at = now();
    let detached = false;
    let updatedDecision: StoredDecision = stored;
    await repository.atomically(async (store) => {
      detached = await store.deleteMaterial(context.workspace, stored.id, input.materialId);
      if (!detached) throw new WorkspaceError("not_found", "Decision material not found.");
      const remaining = await store.listMaterials(context.workspace, stored.id);
      updatedDecision = {
        ...stored,
        contextCompleteness: computeContextCompleteness(stored, remaining),
        version: stored.version + 1,
        updatedAt: at,
      };
      await store.putDecision(updatedDecision);
      await events.publish(
        context,
        DECISION_EVENTS.decisionChanged,
        { id: stored.id, state: updatedDecision.state, version: updatedDecision.version, fields: ["materials"] },
        { subject: stored.id },
      );
    });
    return { detached, decision: await hydrateDecision(context, updatedDecision) };
  }

  // ---------------------------------------------------------------------------
  // Recommendations (with agent/AI attribution & E.2 optionVersion binding)
  // ---------------------------------------------------------------------------

  async function recommend(
    context: ExecutionContext,
    input: {
      decisionId: string;
      optionId: string;
      optionVersion?: number;
      confidence?: number;
      whatWouldChangeIt?: string;
      strongestCounterArgument?: string;
      briefSummary?: string;
      proposedRationale?: string;
    },
  ): Promise<{ decision: DecisionRecord; recommendation: DecisionRecommendation }> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const stored = await requireEditableDecision(context, input.decisionId);
    if (!PRE_DECISION_STATES.has(stored.state)) {
      throw new WorkspaceError("conflict", "Recommendations can only be added while a decision is open, preparing, or ready.");
    }
    const opt = await repository.getOption(context.workspace, input.optionId);
    if (!opt || opt.decisionId !== stored.id) {
      throw new WorkspaceError("not_found", "Recommended option does not exist on this decision.");
    }
    const versions = (await repository.listOptionVersions(context.workspace, stored.id)).filter((v) => v.optionId === opt.id);
    const targetVersion = input.optionVersion ?? opt.currentVersion;
    if (!versions.some((v) => v.version === targetVersion)) {
      throw new WorkspaceError("invalid_input", `Option version ${targetVersion} does not exist for option ${opt.id}.`);
    }

    const at = now();
    const isAgent = isOutsideAgentCall(context);
    const agentId =
      context.actor.agent?.id ??
      context.delegation?.client ??
      (isAgent ? `mcp:${context.actor.id}` : undefined);

    const rec: DecisionRecommendation = {
      id: randomUUID(),
      optionId: opt.id,
      optionVersion: targetVersion,
      by: isAgent ? (agentId ?? context.actor.id) : context.actor.id,
      byKind: isAgent ? "agent" : "person",
      ...(isAgent ? { onBehalfOf: context.actor.id } : {}),
      ...(input.confidence !== undefined ? { confidence: input.confidence } : {}),
      ...(input.whatWouldChangeIt?.trim() ? { whatWouldChangeIt: input.whatWouldChangeIt.trim() } : {}),
      ...(input.strongestCounterArgument?.trim() ? { strongestCounterArgument: input.strongestCounterArgument.trim() } : {}),
      createdAt: new Date(at).toISOString(),
    };

    const nextFields: Record<string, unknown> = { ...(stored.fields ?? {}) };
    if (input.briefSummary?.trim()) {
      nextFields.agentBrief = {
        summary: input.briefSummary.trim(),
        aiGenerated: isAgent,
        ...(isAgent ? { aiLabel: "AI-generated", agentId: rec.by, onBehalfOf: context.actor.id } : {}),
        createdAt: rec.createdAt,
      };
    }
    if (input.proposedRationale?.trim()) {
      nextFields.proposedRationale = {
        text: input.proposedRationale.trim(),
        aiGenerated: isAgent,
        ...(isAgent ? { aiLabel: "AI-generated", agentId: rec.by, onBehalfOf: context.actor.id } : {}),
        createdAt: rec.createdAt,
      };
    }

    const nextRecs = [...stored.recommendations, rec];
    const updatedDecision: StoredDecision = {
      ...stored,
      recommendations: nextRecs,
      fields: Object.keys(nextFields).length ? nextFields : stored.fields,
      version: stored.version + 1,
      updatedAt: at,
    };

    await repository.atomically(async (store) => {
      await store.putDecision(updatedDecision);
      await events.publish(
        context,
        DECISION_EVENTS.decisionChanged,
        { id: stored.id, state: updatedDecision.state, version: updatedDecision.version, fields: ["recommendations"] },
        { subject: stored.id },
      );
    });
    return { decision: await hydrateDecision(context, updatedDecision), recommendation: rec };
  }

  // ---------------------------------------------------------------------------
  // Deciding (Human-only in BP73, E.2 adoption classification, Knowledge Graph)
  // ---------------------------------------------------------------------------

  async function decide(
    context: ExecutionContext,
    input: {
      decisionId: string;
      optionId: string;
      optionVersion?: number;
      rationale?: string;
      rationaleDraftedByAi?: boolean;
      rationaleEditedByUser?: boolean;
      rationaleOutputId?: string;
      conditions?: string[];
      scope?: DecisionScope;
    },
  ): Promise<DecisionRecord> {
    // Hard invariant (Z.3a / Z.14 / AC 9a): outside agents / delegated tokens cannot finalize `decided` directly in BP73.
    assertHumanDecider(context, "finalize a decision");
    const stored = await requireReadableDecision(context, input.decisionId);
    const permission = await decisionPermission(context, stored);
    if (!permission.allowed) throw new WorkspaceError("forbidden", permission.explanation);
    if (!PRE_DECISION_STATES.has(stored.state)) {
      throw new WorkspaceError(
        "conflict",
        `Cannot decide a decision that is already ${stored.state}; reopen the decision first.`,
      );
    }
    const effectiveRationale = (input.rationale !== undefined ? input.rationale : (stored.rationale ?? "")).trim();
    if (options.validateBeforeDecide) {
      await options.validateBeforeDecide(context.workspace, stored, effectiveRationale);
    }
    if (options.validateSupersessionBeforeDecide) {
      await options.validateSupersessionBeforeDecide(context, stored);
    }

    // Z.5 (DEC-BP-031): Enforce rationaleRequired when configured on the decision or its type.
    const rationaleRequired =
      isRationaleRequiredOnDecision(stored) ||
      Boolean(await options.onRationaleRequiredCheck?.(context, stored));
    if (rationaleRequired && !effectiveRationale) {
      throw new WorkspaceError("invalid_input", "Rationale is required for this decision type.");
    }

    let chosenOptionVersion: number | null = null;
    if (input.optionId !== "none") {
      const opt = await repository.getOption(context.workspace, input.optionId);
      if (!opt || opt.decisionId !== stored.id) {
        throw new WorkspaceError("invalid_input", "Chosen option does not belong to this decision.");
      }
      const versions = (await repository.listOptionVersions(context.workspace, stored.id)).filter((v) => v.optionId === opt.id);
      const targetVersion = input.optionVersion ?? opt.currentVersion;
      if (!versions.some((v) => v.version === targetVersion)) {
        throw new WorkspaceError("invalid_input", `Option version ${targetVersion} does not exist for option ${opt.id}.`);
      }
      chosenOptionVersion = targetVersion;
    }

    const at = now();
    const decidedAt = new Date(at).toISOString();
    const updatedRecommendations = stored.recommendations.map((rec) => ({
      ...rec,
      adoptionLabel: classifyRecommendationAdoption(rec.optionId, rec.optionVersion, input.optionId, chosenOptionVersion),
    }));

    const draftedByModel = Boolean(input.rationaleDraftedByAi);
    const editedByUser = Boolean(input.rationaleEditedByUser);
    const next: StoredDecision = {
      ...stored,
      state: "decided",
      chosenOptionId: input.optionId,
      chosenOptionVersion,
      decidedBy: context.actor.id,
      decidedByKind: "person",
      decidedAt,
      rationale: input.rationale !== undefined ? input.rationale.trim() : stored.rationale,
      // Requirement W.2: inline AI mark clears when a person edits the drafted rationale.
      rationaleDraftedByAi: draftedByModel && !editedByUser,
      conditions: input.conditions ? uniqueStrings(input.conditions) : stored.conditions,
      scope: input.scope ?? stored.scope,
      recommendations: updatedRecommendations,
      version: stored.version + 1,
      updatedAt: at,
    };

    const [materials, links] = await Promise.all([
      repository.listMaterials(context.workspace, stored.id),
      repository.listSourceLinksForDecision(context.workspace, stored.id),
    ]);
    const decidedIn = extractDecidedInFields(next, materials, links);

    await repository.atomically(async (store) => {
      await store.putDecision(next);
      if (options.onDecided) {
        const allVersions = await store.listOptionVersions(context.workspace, next.id);
        await options.onDecided(context.workspace, next, input.optionId, chosenOptionVersion, at, allVersions);
      }
      await events.publish(
        context,
        DECISION_EVENTS.decisionDecided,
        {
          id: next.id,
          optionId: input.optionId,
          ...(chosenOptionVersion !== null ? { optionVersion: chosenOptionVersion } : {}),
          decidedBy: context.actor.id,
          decidedAt,
          validFrom: next.time.effectiveFrom ?? decidedAt,
          ...(next.time.effectiveUntil ? { validTo: next.time.effectiveUntil } : {}),
          sourcePath: next.sourcePath,
          ...(next.projectId ? { projectId: next.projectId } : {}),
          ...decidedIn,
        },
        { subject: next.id },
      );
    });

    const recordRationaleHook = options.onRecordDecidedRationale?.();
    if (effectiveRationale && recordRationaleHook) {
      await recordRationaleHook(context, next, {
        rationaleText: effectiveRationale,
        draftedByModel,
        ...(input.rationaleOutputId ? { outputId: input.rationaleOutputId } : {}),
        editedByUser,
        validFromMs: at,
      });
    }
    const recordConditionsHook = options.onRecordDecidedConditions?.();
    if (next.conditions.length > 0 && recordConditionsHook) {
      await recordConditionsHook(context, next, input.optionId, chosenOptionVersion, next.conditions, next.scope);
    }
    await options.afterSupersessionChanged?.(context.workspace, next);

    return hydrateDecision(context, next);
  }

  // ---------------------------------------------------------------------------
  // Linked Carrying-Out Actions
  // ---------------------------------------------------------------------------

  async function linkAction(
    context: ExecutionContext,
    decisionId: string,
    input: Omit<DecisionAction, "id" | "decisionId" | "linkedBy" | "linkedAt">,
  ): Promise<DecisionAction> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    if (input.resource && input.resource.workspace !== context.workspace) {
      throw new WorkspaceError("forbidden", "Cannot link an action resource from another workspace.");
    }
    const stored = await requireEditableDecision(context, decisionId);
    if (stored.state === "withdrawn") {
      throw new WorkspaceError("conflict", "Reopen a withdrawn decision before linking actions.");
    }
    const at = now();
    const action: StoredDecisionAction = {
      id: randomUUID(),
      workspaceId: context.workspace,
      decisionId: stored.id,
      kind: input.kind,
      title: input.title.trim() || "Linked action",
      ...(input.resource ? { resource: input.resource } : {}),
      ...(input.externalRecord ? { externalRecord: input.externalRecord } : {}),
      driver: input.driver,
      ...(input.driverName ? { driverName: input.driverName } : {}),
      status: input.status,
      gradedOutcome: input.gradedOutcome,
      ...(input.failureClass ? { failureClass: input.failureClass } : {}),
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      linkedBy: context.actor.id,
      linkedAt: at,
      ...(input.completedAt ? { completedAt: Date.parse(input.completedAt) || at } : {}),
    };
    const updatedDecision: StoredDecision = { ...stored, version: stored.version + 1, updatedAt: at };
    await repository.atomically(async (store) => {
      await store.putAction(action);
      await store.putDecision(updatedDecision);
      await events.publish(
        context,
        DECISION_EVENTS.actionLinked,
        {
          decisionId: stored.id,
          actionId: action.id,
          kind: action.kind,
          driver: action.driver,
          status: action.status,
          gradedOutcome: action.gradedOutcome,
        },
        { subject: stored.id },
      );
    });
    return materializeAction(action);
  }

  // ---------------------------------------------------------------------------
  // Proposed Decisions Queue (Z.2 / Z.14 — NEVER recorded without human confirmation)
  // ---------------------------------------------------------------------------

  async function createProposalRecord(
    context: ExecutionContext,
    input: DecisionProposalInput & { confirmAsDecided?: boolean; participantIds?: string[]; rationale?: string },
  ): Promise<StoredDecisionProposal> {
    const at = now();
    if (input.externalSourceKey) {
      const existing = await repository.findProposalByExternalKey(context.workspace, input.externalSourceKey);
      if (existing && existing.status === "pending") {
        const updated: StoredDecisionProposal = {
          ...existing,
          question: input.question.trim() || existing.question,
          options: input.options?.length ? input.options : existing.options,
          materials: input.materials?.length ? input.materials : existing.materials,
          updatedAt: at,
        };
        await repository.putProposal(updated);
        return updated;
      }
      if (existing) return existing;
    }

    const ownerId = input.ownerId?.trim() || context.actor.id;
    const deciderIds = uniqueStrings(input.deciderIds);
    const consultedIds = uniqueStrings(input.consultedIds);
    const informedIds = uniqueStrings(input.informedIds);
    const participantIds = uniqueStrings([
      ownerId,
      ...deciderIds,
      ...consultedIds,
      ...informedIds,
      ...(input.participantIds ?? []),
    ]);

    const defaultConfirmDecided =
      input.confirmAsDecided ?? input.sourceKind === "minutes";

    const proposal: StoredDecisionProposal = {
      id: randomUUID(),
      workspaceId: context.workspace,
      status: "pending",
      sourceKind: input.sourceKind,
      sourceModule: input.sourceModule,
      sourcePath: input.sourcePath,
      sourceRef: input.sourceRef,
      ...(input.externalSourceKey ? { externalSourceKey: input.externalSourceKey } : {}),
      question: input.question.trim(),
      ...(input.typeId || input.typeSlug ? { typeId: input.typeId ?? input.typeSlug } : {}),
      ownerId,
      deciderIds: deciderIds.length ? deciderIds : [ownerId],
      consultedIds,
      informedIds,
      participantIds,
      options: input.options ?? [],
      materials: input.materials ?? [],
      ...(input.anchor ? { anchor: input.anchor } : {}),
      ...(input.rationale ? { rationale: input.rationale } : {}),
      ...(input.agentId ? { agentId: input.agentId } : {}),
      ...(input.onBehalfOf ? { onBehalfOf: input.onBehalfOf } : {}),
      confirmAsDecided: defaultConfirmDecided,
      createdBy: context.actor.id,
      createdAt: at,
      updatedAt: at,
    };

    await repository.putProposal(proposal);
    return proposal;
  }

  async function listProposals(
    context: ExecutionContext,
    filter: { status?: DecisionProposalStatus; sourceKind?: DecisionSourceKind; limit?: number } = {},
  ): Promise<DecisionProposalView[]> {
    if (context.actor.kind !== "system") assertMemberAccess(context);
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 200);
    const batchSize = Math.min(Math.max(limit * 2, 10), 200);
    const matched: StoredDecisionProposal[] = [];
    let beforeCreatedAt: number | undefined;
    let beforeId: string | undefined;

    for (let rounds = 0; rounds < 100 && matched.length < limit; rounds++) {
      const roundBatch = rounds === 0 ? batchSize : Math.min(batchSize * 2 ** Math.min(rounds, 4), 200);
      const batch = await repository.listProposals(context.workspace, {
        ...(filter.status ? { status: filter.status } : {}),
        sourceKind: filter.sourceKind,
        beforeCreatedAt,
        beforeId,
        limit: roundBatch,
      });
      if (batch.length === 0) break;
      for (const p of batch) {
        if (!canAccessProposal(context, p)) continue;
        matched.push(p);
        if (matched.length >= limit) break;
      }
      if (batch.length < roundBatch) break;
      const tail = batch[batch.length - 1];
      beforeCreatedAt = tail.createdAt;
      beforeId = tail.id;
    }

    return Promise.all(matched.map((p) => hydrateProposalView(context, p)));
  }

  async function confirmProposal(
    context: ExecutionContext,
    input: {
      id: string;
      question?: string;
      rationale?: string;
      markDecided?: boolean;
      chosenOptionIndex?: number;
      scope?: DecisionScope;
    },
  ): Promise<{ proposal: DecisionProposalView; decision: DecisionRecord }> {
    assertHumanDecider(context, "confirm a proposed decision");
    const proposal = await repository.getProposal(context.workspace, input.id);
    if (!proposal || !canAccessProposal(context, proposal)) {
      throw new WorkspaceError("not_found", "Proposed decision not found.");
    }
    if (authorization && context.actor.kind !== "system") {
      await authorization.check(context, { workspace: context.workspace, type: PROPOSAL_RESOURCE, id: proposal.id }, "read");
    }
    if (!canConfirmOrDeclineProposal(context, proposal)) {
      throw new WorkspaceError("forbidden", "You do not have permission to confirm this proposed decision.");
    }
    if (authorization && context.actor.kind !== "system") {
      await authorization.check(context, { workspace: context.workspace, type: PROPOSAL_RESOURCE, id: proposal.id }, "edit");
    }
    const shouldDecide = input.markDecided ?? proposal.confirmAsDecided;
    if (shouldDecide && !canFinalizeProposalAsDecided(context, proposal)) {
      throw new WorkspaceError(
        "forbidden",
        "Only the decision owner, meeting host, or a named decider may confirm a proposal directly as decided.",
      );
    }
    if (proposal.status !== "pending") {
      throw new WorkspaceError("conflict", `This proposed decision was already ${proposal.status}.`);
    }

    const question = input.question?.trim() || proposal.question;
    type ProposalMat = Omit<DecisionMaterial, "id" | "decisionId" | "addedBy" | "addedAt"> & {
      sourceResourceType?: string;
      sourceResourceId?: string;
    };
    const materials: ProposalMat[] = [...(proposal.materials as ProposalMat[])];
    // Ensure the originating anchor (e.g., meeting minutes or chat thread) is pinned as material.
    if (proposal.anchor && !materials.some((m) => m.pinned?.resource.id === proposal.anchor!.resource.id)) {
      const matKind: DecisionMaterialKind =
        proposal.sourceKind === "minutes"
          ? "minutes"
          : proposal.sourceKind === "chat_thread"
            ? "message"
            : proposal.sourceKind === "office_comment"
              ? "document"
              : "other";
      materials.push({
        kind: matKind,
        title:
          proposal.sourceKind === "minutes"
            ? "Meeting minutes"
            : proposal.sourceKind === "chat_thread"
              ? "Chat thread"
              : "Source reference",
        pinned: proposal.anchor,
        knownAt: new Date(proposal.createdAt).toISOString(),
        sourcePath: proposal.sourcePath,
      });
    }

    // Validate caller read access on every material BEFORE claiming the proposal atomically.
    const checkedMatRefs: Array<{ refType?: string; refId?: string; refWs?: string }> = [];
    for (const m of materials) {
      const resolved = resolveMaterialResourceRef(context.workspace, {
        sourceResourceType: m.sourceResourceType,
        sourceResourceId: m.sourceResourceId,
        pinned: m.pinned,
      });
      if (resolved.refType && resolved.refId && !(await canReadMaterialResource(context, resolved.refType, resolved.refId, resolved.refWs))) {
        throw new WorkspaceError("forbidden", `You do not have read access to attach material "${m.title}".`);
      }
      checkedMatRefs.push(resolved);
    }

    const decisionFields: Record<string, unknown> = {
      confirmedFromProposalId: proposal.id,
      sourceKind: proposal.sourceKind,
      ...(proposal.rationale && !proposal.confirmAsDecided ? { proposedBrief: proposal.rationale } : {}),
    };
    if (proposal.sourceRef.type === "meet.meeting" || proposal.sourceRef.type === "rtc.call") {
      decisionFields.meetingId = proposal.sourceRef.id;
    } else if (proposal.sourceKind === "minutes") {
      const meetingMat = checkedMatRefs.find((r) => (r.refType === "meet.meeting" || r.refType === "rtc.call") && r.refId);
      if (meetingMat?.refId) {
        decisionFields.meetingId = meetingMat.refId;
      } else if (proposal.anchor?.resource.type === "meet.meeting") {
        decisionFields.meetingId = proposal.anchor.resource.id;
      }
    }
    if (proposal.sourceRef.type === "chat.conversation") {
      decisionFields.conversationId = proposal.sourceRef.id;
    }

    const at = now();
    const decisionId = randomUUID();
    const scope: DecisionScope = input.scope ?? "this_case_only";
    const ownerId = proposal.ownerId;
    // Preserve declared deciderIds without silently elevating non-decider confirmers.
    const deciderIds = proposal.deciderIds.length ? uniqueStrings(proposal.deciderIds) : [ownerId];
    const consultedIds = uniqueStrings([
      ...proposal.consultedIds,
      ...(!deciderIds.includes(context.actor.id) && ownerId !== context.actor.id ? [context.actor.id] : []),
    ]);
    const informedIds = uniqueStrings(proposal.informedIds);

    const storedMaterials: StoredDecisionMaterial[] = materials.map((m, idx) => {
      const resolved = checkedMatRefs[idx] ?? {};
      return {
        id: randomUUID(),
        workspaceId: context.workspace,
        decisionId,
        kind: m.kind,
        title: m.title.trim() || "Material",
        ...(m.pinned ? { pinned: m.pinned } : {}),
        knownAt: m.knownAt ?? new Date(at).toISOString(),
        ...(resolved.refType ? { sourceResourceType: resolved.refType } : {}),
        ...(resolved.refId ? { sourceResourceId: resolved.refId } : {}),
        ...(m.externalRecord ? { externalRecord: m.externalRecord } : {}),
        sourcePath: proposal.sourcePath,
        stale: Boolean(m.stale),
        ...(m.driftSummary ? { driftSummary: m.driftSummary } : {}),
        addedBy: context.actor.id,
        addedAt: at + idx,
      };
    });

    const optionRows: StoredDecisionOption[] = [];
    const versionRows: StoredDecisionOptionVersion[] = [];
    for (let i = 0; i < proposal.options.length; i++) {
      const optInput = proposal.options[i];
      const optId = randomUUID();
      optionRows.push({
        id: optId,
        workspaceId: context.workspace,
        decisionId,
        title: optInput.title.trim(),
        currentVersion: 1,
        createdAt: at + i,
        updatedAt: at + i,
      });
      versionRows.push({
        id: randomUUID(),
        workspaceId: context.workspace,
        decisionId,
        optionId: optId,
        version: 1,
        summary: optInput.summary.trim(),
        ...(optInput.risks?.length ? { risks: optInput.risks } : {}),
        ...(optInput.cost !== undefined ? { cost: optInput.cost } : {}),
        ...(optInput.needs?.length ? { needs: optInput.needs } : {}),
        ...(optInput.closesAt ? { closesAt: optInput.closesAt } : {}),
        createdAt: at + i,
      });
    }

    const optionIdx = input.chosenOptionIndex ?? 0;
    const chosenOpt = shouldDecide ? optionRows[optionIdx] : undefined;
    const decidedAtIso = new Date(at).toISOString();
    const rationale = shouldDecide
      ? (input.rationale?.trim() || proposal.rationale || `Confirmed from ${proposal.sourceKind.replaceAll("_", " ")}.`)
      : null;

    const storedDecision: StoredDecision = {
      id: decisionId,
      workspaceId: context.workspace,
      question,
      typeId: proposal.typeId ?? null,
      state: shouldDecide ? "decided" : "open",
      sourcePath: proposal.sourcePath,
      source: {
        path: proposal.sourcePath,
        module: proposal.sourceModule,
        sourceRef: proposal.sourceRef,
        ...(proposal.anchor ? { anchor: proposal.anchor } : {}),
        ...(proposal.agentId ? { agentId: proposal.agentId } : {}),
        ...(proposal.onBehalfOf ? { onBehalfOf: proposal.onBehalfOf } : {}),
      },
      ownerId,
      deciderIds,
      consultedIds,
      informedIds,
      deadlineAt: null,
      chosenOptionId: shouldDecide ? (chosenOpt?.id ?? "none") : null,
      chosenOptionVersion: shouldDecide && chosenOpt ? chosenOpt.currentVersion : null,
      decidedBy: shouldDecide ? context.actor.id : null,
      decidedByKind: shouldDecide ? "person" : null,
      decidedAt: shouldDecide ? decidedAtIso : null,
      rationale,
      rationaleDraftedByAi: false,
      conditions: [],
      scope,
      reversibility: "reversible",
      departmentId: null,
      projectId: null,
      sensitivityLabelId: null,
      expectedOutcome: null,
      time: {},
      contextCompleteness: {
        score: 1,
        workspaceItemsCount: 0,
        outsideReferencesCount: 0,
        bySourcePath: { [proposal.sourcePath]: 1 },
        knownGaps: [],
        partialOutsideWorkspace: false,
      },
      reopenCount: 0,
      recommendations: [],
      agentDecision: null,
      policiesApplied: [],
      exceptions: [],
      assumptions: [],
      dependsOnIds: [],
      outcomeSteps: [],
      fields: decisionFields,
      version: 1,
      createdBy: context.actor.id,
      createdAt: at,
      updatedAt: at,
    };
    storedDecision.contextCompleteness = computeContextCompleteness(storedDecision, storedMaterials);

    const linkRow: StoredDecisionSourceLink = {
      id: randomUUID(),
      workspaceId: context.workspace,
      decisionId,
      sourceKind: proposal.sourceKind,
      sourceModule: proposal.sourceModule,
      sourceType: proposal.sourceRef.type,
      sourceId: proposal.sourceRef.id,
      ...(proposal.externalSourceKey ? { externalSourceKey: proposal.externalSourceKey } : {}),
      metadata: decisionFields,
      createdAt: at,
      updatedAt: at,
    };

    const decidedIn = extractDecidedInFields(storedDecision, storedMaterials, [linkRow]);
    const updatedProposal: StoredDecisionProposal = {
      ...proposal,
      status: "confirmed",
      decisionId,
      decidedBy: context.actor.id,
      decidedAt: at,
      updatedAt: at,
    };

    // Atomic compare-and-swap claim + decision creation eliminates concurrent double-confirm duplicate decisions.
    await repository.atomically(async (store) => {
      const claimed = await store.claimProposal(context.workspace, proposal.id, "confirmed", context.actor.id, at);
      if (!claimed) {
        throw new WorkspaceError("conflict", "This proposed decision was already confirmed or declined.");
      }
      await store.putDecision(storedDecision);
      for (const opt of optionRows) await store.putOption(opt);
      for (const ver of versionRows) await store.putOptionVersion(ver);
      for (const mat of storedMaterials) await store.putMaterial(mat);
      await store.putSourceLink(linkRow);
      await store.putProposal(updatedProposal);

      await events.publish(
        context,
        DECISION_EVENTS.decisionOpened,
        {
          id: decisionId,
          question,
          state: storedDecision.state,
          sourcePath: storedDecision.sourcePath,
          ...(storedDecision.typeId ? { typeId: storedDecision.typeId } : {}),
          ownerId,
          deciderIds,
        },
        { subject: decisionId },
      );

      if (shouldDecide) {
        await events.publish(
          context,
          DECISION_EVENTS.decisionDecided,
          {
            id: decisionId,
            optionId: storedDecision.chosenOptionId ?? "none",
            ...(storedDecision.chosenOptionVersion !== null ? { optionVersion: storedDecision.chosenOptionVersion } : {}),
            decidedBy: context.actor.id,
            decidedAt: decidedAtIso,
            validFrom: storedDecision.time.effectiveFrom ?? decidedAtIso,
            ...(storedDecision.time.effectiveUntil ? { validTo: storedDecision.time.effectiveUntil } : {}),
            sourcePath: storedDecision.sourcePath,
            ...(storedDecision.projectId ? { projectId: storedDecision.projectId } : {}),
            ...decidedIn,
          },
          { subject: decisionId },
        );
      }
    });

    const finalDecision = await hydrateDecision(context, storedDecision);
    if (!shouldDecide) {
      await notifyWaitingDeciders(context, storedDecision, finalDecision.options);
    }
    return {
      proposal: await hydrateProposalView(context, updatedProposal),
      decision: finalDecision,
    };
  }

  async function declineProposal(
    context: ExecutionContext,
    input: { id: string; reason?: string },
  ): Promise<DecisionProposalView> {
    assertHumanDecider(context, "decline a proposed decision");
    const proposal = await repository.getProposal(context.workspace, input.id);
    if (!proposal || !canAccessProposal(context, proposal)) {
      throw new WorkspaceError("not_found", "Proposed decision not found.");
    }
    if (authorization && context.actor.kind !== "system") {
      await authorization.check(context, { workspace: context.workspace, type: PROPOSAL_RESOURCE, id: proposal.id }, "read");
    }
    if (!canConfirmOrDeclineProposal(context, proposal)) {
      throw new WorkspaceError("forbidden", "You do not have permission to decline this proposed decision.");
    }
    if (authorization && context.actor.kind !== "system") {
      await authorization.check(context, { workspace: context.workspace, type: PROPOSAL_RESOURCE, id: proposal.id }, "edit");
    }
    const at = now();
    const reason = input.reason?.trim() || undefined;
    const claimed = await repository.claimProposal(context.workspace, proposal.id, "declined", context.actor.id, at, reason);
    if (!claimed) {
      throw new WorkspaceError("conflict", "This proposed decision was already confirmed or declined.");
    }
    const updated: StoredDecisionProposal = {
      ...proposal,
      status: "declined",
      ...(reason ? { rationale: reason } : {}),
      decidedBy: context.actor.id,
      decidedAt: at,
      updatedAt: at,
    };
    return hydrateProposalView(context, updated);
  }

  // ---------------------------------------------------------------------------
  // DECISION_SOURCE_PORT (Z.2 — One view of decisions from many places)
  // ---------------------------------------------------------------------------

  const sourcePort: DecisionSourcePort = {
    registerSource(provider: DecisionSourceProvider) {
      providers.set(provider.kind, provider);
    },

    async propose(context: ExecutionContext, input: DecisionProposalInput): Promise<DecisionRecord> {
      const at = now();

      // Proposals requiring human confirmation NEVER write into `decisions` until confirmed (Z.2, Z.14).
      if (input.requiresConfirmation) {
        const confirmAsDecided =
          typeof input.fields?.confirmAsDecided === "boolean"
            ? input.fields.confirmAsDecided
            : input.sourceKind === "minutes";
        const rationale = typeof input.fields?.rationale === "string" ? input.fields.rationale : undefined;
        const participantIds = Array.isArray(input.fields?.participantIds)
          ? (input.fields.participantIds as unknown[]).filter((v): v is string => typeof v === "string")
          : undefined;

        type ProposalMat = Omit<DecisionMaterial, "id" | "decisionId" | "addedBy" | "addedAt"> & {
          sourceResourceType?: string;
          sourceResourceId?: string;
        };
        const proposalMaterials: ProposalMat[] = [...(input.materials ?? [])];
        const meetingIdField = typeof input.fields?.meetingId === "string" ? input.fields.meetingId.trim() : "";
        if (
          meetingIdField &&
          !proposalMaterials.some(
            (m) => (m.sourceResourceType ?? m.pinned?.resource.type) === "meet.meeting" &&
              (m.sourceResourceId ?? m.pinned?.resource.id) === meetingIdField,
          )
        ) {
          proposalMaterials.push({
            kind: "meeting",
            title: "Originating meeting",
            sourceResourceType: "meet.meeting",
            sourceResourceId: meetingIdField,
            knownAt: new Date(at).toISOString(),
            sourcePath: input.sourcePath,
          });
        }

        const proposal = await createProposalRecord(context, {
          ...input,
          materials: proposalMaterials,
          confirmAsDecided,
          ...(rationale ? { rationale } : {}),
          ...(participantIds ? { participantIds } : {}),
        });

        // Return a non-persisted DecisionRecord preview pointing to the pending proposal ID.
        return {
          id: proposal.id,
          workspaceId: proposal.workspaceId,
          question: proposal.question,
          ...(proposal.typeId ? { typeId: proposal.typeId } : {}),
          state: "open",
          source: {
            path: proposal.sourcePath,
            module: proposal.sourceModule,
            sourceRef: proposal.sourceRef,
            ...(proposal.anchor ? { anchor: proposal.anchor } : {}),
            ...(proposal.agentId ? { agentId: proposal.agentId } : {}),
            ...(proposal.onBehalfOf ? { onBehalfOf: proposal.onBehalfOf } : {}),
          },
          ownerId: proposal.ownerId,
          deciderIds: proposal.deciderIds,
          consultedIds: proposal.consultedIds,
          informedIds: proposal.informedIds,
          reversibility: input.reversibility ?? "reversible",
          scope: input.scope ?? "this_case_only",
          options: proposal.options.map((o, idx) => ({
            id: `${proposal.id}:opt:${idx}`,
            decisionId: proposal.id,
            title: o.title,
            currentVersion: 1,
            versions: [{
              id: `${proposal.id}:opt:${idx}:v1`,
              optionId: `${proposal.id}:opt:${idx}`,
              version: 1,
              summary: o.summary,
              createdAt: new Date(proposal.createdAt).toISOString(),
            }],
          })),
          recommendations: [],
          materials: [],
          actions: [],
          outcomeSteps: [],
          time: {},
          policiesApplied: [],
          exceptions: [],
          assumptions: [],
          dependsOnIds: [],
          contextCompleteness: {
            score: 1,
            workspaceItemsCount: proposal.materials.length,
            outsideReferencesCount: 0,
            bySourcePath: { [proposal.sourcePath]: 1 },
            knownGaps: [],
            partialOutsideWorkspace: false,
          },
          reopenCount: 0,
          fields: {
            ...(input.fields ?? {}),
            proposalId: proposal.id,
            proposalStatus: proposal.status,
            requiresConfirmation: true,
          },
          createdAt: new Date(proposal.createdAt).toISOString(),
          updatedAt: new Date(proposal.updatedAt).toISOString(),
          version: 1,
        };
      }

      // Structured sources deduplicate by (sourceRef.type, sourceRef.id) without copying domain records.
      const existingLink = await repository.getSourceLinkByRef(context.workspace, input.sourceRef.type, input.sourceRef.id);
      if (existingLink) {
        const existingDecision = await repository.getDecision(context.workspace, existingLink.decisionId);
        if (existingDecision) {
          const sysCtx: ExecutionContext = { ...context, actor: { kind: "system", id: "system:decisions", name: "Projects" }, delegation: undefined };
          // When a multi-step approval activates a later step, widen deciderIds strictly to newly reached approvers.
          if (input.deciderIds?.length && PRE_DECISION_STATES.has(existingDecision.state)) {
            const mergedDeciders = uniqueStrings([...existingDecision.deciderIds, ...input.deciderIds]);
            const mergedInformed = uniqueStrings([...existingDecision.informedIds, ...(input.informedIds ?? [])]);
            const changed =
              mergedDeciders.length !== existingDecision.deciderIds.length ||
              mergedInformed.length !== existingDecision.informedIds.length;
            if (changed) {
              const updated: StoredDecision = {
                ...existingDecision,
                deciderIds: mergedDeciders,
                informedIds: mergedInformed,
                version: existingDecision.version + 1,
                updatedAt: at,
              };
              await repository.putDecision(updated);
              return hydrateDecision(sysCtx, updated);
            }
          }
          return hydrateDecision(sysCtx, existingDecision);
        }
      }

      const systemCtx: ExecutionContext = {
        ...context,
        actor: { kind: "system", id: "system:decisions", name: "Projects" },
        delegation: undefined,
      };
      const originatingAgentId =
        input.agentId ??
        context.actor.agent?.id ??
        context.delegation?.client;
      const originatingOnBehalfOf =
        input.onBehalfOf ??
        (originatingAgentId && context.actor.kind !== "system" ? context.actor.id : undefined);

      const defaultOptions: DecisionProposalOptionInput[] =
        input.options?.length
          ? input.options
          : input.sourceKind === "approval" || input.sourceKind === "pending_change" || input.sourceKind === "flow_step"
            ? [
              { title: "Approve", summary: `Approve ${input.question}` },
              { title: "Decline", summary: `Decline ${input.question}` },
            ]
            : [];

      const created = await createDecision(systemCtx, {
        question: input.question,
        typeId: input.typeId ?? input.typeSlug,
        state: "ready",
        ownerId: input.ownerId ?? context.actor.id,
        deciderIds: input.deciderIds,
        consultedIds: input.consultedIds,
        informedIds: input.informedIds,
        departmentId: input.departmentId,
        projectId: input.projectId,
        reversibility: input.reversibility,
        scope: input.scope,
        source: {
          path: input.sourcePath,
          module: input.sourceModule,
          sourceRef: input.sourceRef,
          ...(input.anchor ? { anchor: input.anchor } : {}),
          ...(originatingAgentId ? { agentId: originatingAgentId } : {}),
          ...(originatingOnBehalfOf ? { onBehalfOf: originatingOnBehalfOf } : {}),
        },
        options: defaultOptions,
        materials: input.materials,
        fields: {
          ...(input.fields ?? {}),
          sourceKind: input.sourceKind,
          sourceRefType: input.sourceRef.type,
          sourceRefId: input.sourceRef.id,
        },
      });

      const link: StoredDecisionSourceLink = {
        id: randomUUID(),
        workspaceId: context.workspace,
        decisionId: created.id,
        sourceKind: input.sourceKind,
        sourceModule: input.sourceModule,
        sourceType: input.sourceRef.type,
        sourceId: input.sourceRef.id,
        ...(input.externalSourceKey ? { externalSourceKey: input.externalSourceKey } : {}),
        ...(input.fields ? { metadata: input.fields } : {}),
        createdAt: at,
        updatedAt: at,
      };
      await repository.putSourceLink(link);

      // Automatically link the originating action (approval, pending_change, flow_run).
      const actionKind: DecisionActionKind | undefined =
        input.sourceKind === "approval"
          ? "approval"
          : input.sourceKind === "pending_change"
            ? "pending_change"
            : input.sourceKind === "flow_step"
              ? "flow_run"
              : undefined;
      if (actionKind) {
        const actionResource: ResourceRef =
          input.sourceKind === "flow_step" && typeof input.fields?.runId === "string"
            ? { workspace: context.workspace, type: "automation.run", id: input.fields.runId }
            : input.sourceRef;
        await linkAction(systemCtx, created.id, {
          kind: actionKind,
          title: input.question,
          resource: actionResource,
          driver: "workspace",
          driverName: input.sourceModule,
          status: "waiting",
          gradedOutcome: "unknown",
          correlationId: input.sourceRef.id,
        });
      }

      const fresh = await repository.getDecision(context.workspace, created.id);
      return hydrateDecision(systemCtx, fresh!);
    },

    async syncResolution(context: ExecutionContext, input: DecisionSourceResolution): Promise<DecisionRecord | undefined> {
      const link = await repository.getSourceLinkByRef(context.workspace, input.sourceRef.type, input.sourceRef.id);
      if (!link) return undefined;
      const stored = await repository.getDecision(context.workspace, link.decisionId);
      if (!stored) return undefined;

      const at = now();
      const decidedAt = new Date(at).toISOString();
      const opts = await repository.listOptions(context.workspace, stored.id);

      let chosenOptionId: string | null = stored.chosenOptionId;
      let chosenOptionVersion: number | null = stored.chosenOptionVersion;
      if (input.state === "decided") {
        if (input.chosenOptionId) {
          const matched =
            opts.find((o) => o.id === input.chosenOptionId) ??
            opts.find((o) => o.title.toLowerCase() === input.chosenOptionId!.toLowerCase());
          chosenOptionId = matched ? matched.id : input.chosenOptionId;
          chosenOptionVersion = input.chosenOptionVersion ?? matched?.currentVersion ?? null;
        } else if (opts.length > 0) {
          chosenOptionId = opts[0].id;
          chosenOptionVersion = opts[0].currentVersion;
        } else {
          chosenOptionId = "none";
          chosenOptionVersion = null;
        }
      }

      const updatedRecommendations =
        input.state === "decided"
          ? stored.recommendations.map((rec) => ({
            ...rec,
            adoptionLabel: classifyRecommendationAdoption(rec.optionId, rec.optionVersion, chosenOptionId, chosenOptionVersion),
          }))
          : stored.recommendations;

      const next: StoredDecision = {
        ...stored,
        state: input.state,
        ...(input.state === "decided"
          ? {
            chosenOptionId,
            chosenOptionVersion,
            decidedBy: input.decidedBy ?? context.actor.id,
            decidedByKind: input.decidedByKind ?? "person",
            decidedAt,
          }
          : {}),
        ...(input.rationale !== undefined ? { rationale: input.rationale } : {}),
        ...(input.conditions?.length ? { conditions: uniqueStrings(input.conditions) } : {}),
        recommendations: updatedRecommendations,
        version: stored.version + 1,
        updatedAt: at,
      };

      // Update any linked action corresponding to this source record.
      const existingActions = await repository.listActions(context.workspace, stored.id);
      const matchingActions = existingActions.filter(
        (a) =>
          (a.resource?.type === input.sourceRef.type && a.resource?.id === input.sourceRef.id) ||
          a.correlationId === input.sourceRef.id,
      );

      const materials = await repository.listMaterials(context.workspace, stored.id);
      const links = await repository.listSourceLinksForDecision(context.workspace, stored.id);
      const decidedIn = extractDecidedInFields(next, materials, links);

      await repository.atomically(async (store) => {
        await store.putDecision(next);
        for (const act of matchingActions) {
          await store.putAction({
            ...act,
            status: input.state === "withdrawn" ? "cancelled" : input.state === "decided" ? "done" : act.status,
            gradedOutcome: input.gradedOutcome ?? (input.state === "decided" ? "completed_in_business_terms" : act.gradedOutcome),
            completedAt: input.state === "decided" || input.state === "withdrawn" ? at : act.completedAt,
          });
        }
        if (input.state === "decided") {
          if (options.onDecided) {
            const allVersions = await store.listOptionVersions(context.workspace, next.id);
            await options.onDecided(context.workspace, next, chosenOptionId ?? "none", chosenOptionVersion, at, allVersions);
          }
          await events.publish(
            context,
            DECISION_EVENTS.decisionDecided,
            {
              id: next.id,
              optionId: chosenOptionId ?? "none",
              ...(chosenOptionVersion !== null ? { optionVersion: chosenOptionVersion } : {}),
              decidedBy: next.decidedBy ?? context.actor.id,
              decidedAt,
              validFrom: next.time.effectiveFrom ?? decidedAt,
              ...(next.time.effectiveUntil ? { validTo: next.time.effectiveUntil } : {}),
              sourcePath: next.sourcePath,
              ...(next.projectId ? { projectId: next.projectId } : {}),
              ...decidedIn,
            },
            { subject: next.id },
          );
        } else if (input.state === "withdrawn") {
          await events.publish(
            context,
            DECISION_EVENTS.decisionWithdrawn,
            { id: next.id, ...(input.rationale ? { reason: input.rationale } : {}) },
            { subject: next.id },
          );
        } else {
          await events.publish(
            context,
            DECISION_EVENTS.decisionChanged,
            { id: next.id, state: next.state, version: next.version, fields: ["state"] },
            { subject: next.id },
          );
        }
      });

      const sysCtx: ExecutionContext = { ...context, actor: { kind: "system", id: "system:decisions", name: "Projects" } };
      return hydrateDecision(sysCtx, next);
    },

    async findBySource(context: ExecutionContext, sourceRef: ResourceRef): Promise<DecisionRecord | undefined> {
      if (context.actor.kind !== "system") assertMemberAccess(context);
      const link = await repository.getSourceLinkByRef(context.workspace, sourceRef.type, sourceRef.id);
      if (!link) return undefined;
      const stored = await repository.getDecision(context.workspace, link.decisionId);
      if (!stored || !canReadDecision(context, stored)) return undefined;
      return hydrateDecision(context, stored);
    },
  };

  // ---------------------------------------------------------------------------
  // PROJECT_RECORDS_PORT (Cross-module decision queries, precedents, materials, actions)
  // ---------------------------------------------------------------------------

  const projectRecordsPort: ProjectRecordsPort = {
    async getDecision(context, decisionId) {
      if (context.actor.kind !== "system") assertMemberAccess(context);
      const stored = await repository.getDecision(context.workspace, decisionId);
      if (!stored || !canReadDecision(context, stored)) return undefined;
      return hydrateDecision(context, stored);
    },
    listDecisions: (context, query) => listDecisions(context, query),
    async searchPrecedents(context, input): Promise<DecisionPrecedent[]> {
      const override = options.searchPrecedentsOverride?.();
      if (override) return override(context, input);
      if (context.actor.kind !== "system") assertMemberAccess(context);
      const raw = await repository.listDecisions(context.workspace, {
        typeId: input.typeId,
        projectId: input.projectId,
        limit: 200,
      });
      const terms = input.query
        .toLowerCase()
        .split(/\s+/)
        .map((t) => t.replace(/[^\p{L}\p{N}_-]/gu, ""))
        .filter((t) => t.length >= 2);
      const knownAtMs = input.knownAt ? Date.parse(input.knownAt) : NaN;
      const scored: DecisionPrecedent[] = [];
      for (const d of raw) {
        if (!canReadDecision(context, d)) continue;
        if (Number.isFinite(knownAtMs) && d.createdAt > knownAtMs) continue;
        const hay = `${d.question} ${d.rationale ?? ""} ${d.typeId ?? ""}`.toLowerCase();
        let hits = 0;
        for (const term of terms) if (hay.includes(term)) hits += 1;
        if (terms.length > 0 && hits === 0) continue;
        const similarityScore = terms.length > 0 ? Math.min(1, Number((hits / terms.length).toFixed(2))) : 0.5;
        const opts = await repository.listOptions(d.workspaceId, d.id);
        const chosenOpt = d.chosenOptionId ? opts.find((o) => o.id === d.chosenOptionId) : undefined;
        scored.push({
          decisionId: d.id,
          question: d.question,
          ...(d.typeId ? { typeId: d.typeId } : {}),
          state: d.state,
          scope: d.scope,
          ...(chosenOpt ? { chosenOptionTitle: chosenOpt.title } : {}),
          ...(d.rationale ? { rationale: d.rationale } : {}),
          ...(d.decidedAt ? { decidedAt: d.decidedAt } : {}),
          ...(d.time.effectiveFrom ? { effectiveFrom: d.time.effectiveFrom } : {}),
          ...(d.time.effectiveUntil ? { effectiveUntil: d.time.effectiveUntil } : {}),
          similarityScore,
          ...(input.knownAt ? { knownAt: input.knownAt } : {}),
          contextCompleteness: d.contextCompleteness,
        });
      }
      scored.sort((a, b) => b.similarityScore - a.similarityScore || (b.decidedAt ?? "").localeCompare(a.decidedAt ?? ""));
      return scored.slice(0, Math.min(Math.max(input.limit ?? 20, 1), 100));
    },
    attachMaterial: (context, decisionId, material) => attachMaterial(context, decisionId, material),
    linkAction: (context, decisionId, action) => linkAction(context, decisionId, action),
    async recordOutcomeStep(context, decisionId, step: OutcomeStepState) {
      if (context.actor.kind !== "system") assertMemberAccess(context);
      const stored = await requireEditableDecision(context, decisionId);
      const at = now();
      const nextSteps = [...stored.outcomeSteps.filter((s) => s.stepKey !== step.stepKey), step];
      const next: StoredDecision = { ...stored, outcomeSteps: nextSteps, version: stored.version + 1, updatedAt: at };
      await repository.putDecision(next);
      return hydrateDecision(context, next);
    },
  };

  // ---------------------------------------------------------------------------
  // Knowledge Graph PASSAGE_SOURCES provider (`projects.decision`)
  // ---------------------------------------------------------------------------

  const passageSource: IndexedSource = {
    module: "projects",
    events: [
      DECISION_EVENTS.decisionOpened,
      DECISION_EVENTS.decisionChanged,
      DECISION_EVENTS.decisionDecided,
      DECISION_EVENTS.decisionReopened,
      DECISION_EVENTS.decisionWithdrawn,
    ],
    async affected(event) {
      if (!event.type.startsWith("projects.")) return [];
      const id = event.subject ?? (event.data as { id?: string; decisionId?: string })?.id ?? (event.data as { decisionId?: string })?.decisionId;
      return id ? [{ workspace: event.workspace, type: DECISION_RESOURCE, id }] : [];
    },
    existing: productResources(DECISION_RESOURCE, repository.listDecisionIdsForIndex),
    async read(resource) {
      if (resource.type !== DECISION_RESOURCE || resource.source) return undefined;
      const stored = await repository.getDecision(resource.workspace, resource.id);
      if (!stored) return undefined;
      const [opts, vers] = await Promise.all([
        repository.listOptions(resource.workspace, stored.id),
        repository.listOptionVersions(resource.workspace, stored.id),
      ]);
      const materializedOpts = materializeOptions(opts, vers);
      const chosen = stored.chosenOptionId ? materializedOpts.find((o) => o.id === stored.chosenOptionId) : undefined;
      const textParts = [
        stored.question,
        chosen ? `Chosen option: ${chosen.title}` : undefined,
        stored.rationale ? `Rationale: ${stored.rationale}` : undefined,
      ].filter(Boolean);
      const href = `#/projects/${encodeURIComponent(stored.id)}`;
      return {
        resource,
        places: stored.projectId ? [{ workspace: resource.workspace, type: "drive.file", id: stored.projectId }] : [],
        passages: [
          {
            key: "question",
            text: textParts.join("\n"),
            language: "und",
            anchor: {
              kind: "decision",
              decisionId: stored.id,
              ...(stored.chosenOptionId ? { optionId: stored.chosenOptionId } : {}),
              ...(stored.chosenOptionVersion !== null ? { optionVersion: stored.chosenOptionVersion } : {}),
              href,
            },
          },
        ],
        updatedAt: stored.updatedAt,
        revision: String(stored.version),
      };
    },
    async readableRevisions(context, resources, mode) {
      if (context.role === "guest" || context.actor.kind === "service") {
        return resources.map(() => undefined);
      }
      const out: (string | undefined)[] = [];
      const enabled = options.isOn ? await options.isOn(context.workspace) : true;
      const needsGrant = needsProductGrant(context);
      const registry = needsGrant ? options.capabilities?.() : undefined;
      for (const ref of resources) {
        if (!enabled || ref.type !== DECISION_RESOURCE || ref.workspace !== context.workspace || ref.source) {
          out.push(undefined);
          continue;
        }
        const stored = await repository.getDecision(context.workspace, ref.id);
        if (!stored || !canReadDecision(context, stored)) {
          out.push(undefined);
          continue;
        }
        if (needsGrant) {
          const admitted = registry
            ? await registry.admitRead(DECISION_CAPABILITIES.decisionGet, { id: ref.id }, context, mode)
            : false;
          if (!admitted) {
            out.push(undefined);
            continue;
          }
        }
        out.push(String(stored.version));
      }
      return out;
    },
  };

  return {
    createDecision,
    getDecision,
    listDecisions,
    updateDecision,
    withdrawDecision,
    reopenDecision,
    addOption,
    updateOption,
    removeOption,
    attachMaterial,
    detachMaterial,
    recommend,
    decide,
    linkAction,
    listProposals,
    confirmProposal,
    declineProposal,
    projectRecordsPort,
    sourcePort,
    passageSource,
    hydrateDecision,
    requireReadableDecision,
    requireEditableDecision,
    requireGovernanceDecision,
    canEditDecisionAsync: async (context: ExecutionContext, d: StoredDecision) => {
      if (d.workspaceId !== context.workspace) return false;
      if (context.actor.kind === "system") return true;
      const dynamicRole = canEditDecision(context, d) ? null : await resolveRightsRole(context, d);
      const dynamicCanEdit = dynamicRole === "decider" || dynamicRole === "driver" || dynamicRole === "consulted";
      if (!canEditDecision(context, d) && !dynamicCanEdit) return false;
      if (authorization) {
        try {
          await authorization.check(
            context,
            { workspace: context.workspace, type: DECISION_RESOURCE, id: d.id },
            "edit",
          );
        } catch {
          return false;
        }
      }
      return true;
    },
    canReadDecisionAsync: async (context: ExecutionContext, d: StoredDecision) => {
      if (d.workspaceId !== context.workspace) return false;
      if (context.actor.kind === "system") return true;
      if (authorization) {
        try {
          await authorization.check(
            context,
            { workspace: context.workspace, type: DECISION_RESOURCE, id: d.id },
            "read",
          );
          return true;
        } catch {
          return false;
        }
      }
      if (
        !canReadDecision(context, d)
        && (await resolveRightsRole(context, d)) === null
        && !(await isOrgManagerOfOwner(context, d.ownerId))
      ) {
        return false;
      }
      return true;
    },
    canReadStoredMaterial,
    registeredProviders: () => [...providers.values()],
  };
}
