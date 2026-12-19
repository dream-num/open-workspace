import { createHash, randomUUID } from "node:crypto";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { delegationInForce } from "@open-workspace/core/agent-delegation";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isQuickStanceKind, type QuickStanceKind } from "@open-workspace/core/project-records";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MinimumGroupSizeResult } from "@open-workspace/core/privacy";
import { appointmentMark, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { AgentAccounts } from "@open-workspace/server-core/agents";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { DecisionEvidencePort, DecisionRightsPort, DecisionRightsQuery } from "@open-workspace/server-core/projects";
import type { EditorSnapshots } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { turnedOffReason } from "@open-workspace/server-core/module";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { getMinimumGroupSize, suppressSmallGroup, type MinimumGroupSizeService } from "@open-workspace/server-core/privacy";
import type { ProjectRecordsRepository, StoredDecision } from "./repository.ts";
import { DECISION_RESOURCE } from "./service.ts";
import type {
  DecisionStancesRepository,
  StanceProposalSourceKind,
  StoredDecisionStance,
  StoredDecisionStanceProposal,
} from "./stance-repository.ts";

/*
 * BP90 — Stances in One Action service (Z.17 E.15; DEC-BP-114, DEC-BP-115;
 * DEC-AT-111 to DEC-AT-115, DEC-AT-117).
 *
 * Key invariants:
 *   - Offered STRICTLY on explicitly proposed items (`decision_stance_proposals`).
 *   - Every stance records `assertion: "stated"` on an exact `(optionId, optionVersion)`.
 *   - Strictly bitemporal: changing or withdrawing closes `validTo` & `supersededAt` on the prior
 *     row without overwriting history; a partial unique index guarantees at most one active stance.
 *   - NEVER a vote: NEVER changes `decision.state` to `"decided"` regardless of stance counts.
 *   - Consulted-only reminders: each `consulted` person receives AT MOST ONE Part K attention item
 *     per proposal (enforced via unique `(workspace_id, decision_id, proposal_id, user_id)`), and
 *     NOBODY else is reminded.
 *   - Privacy (E.14 / S.1): stances are readable ONLY by people who can read BOTH the proposal
 *     source AND the decision (strictly fail-closed on every anchor); aggregate measures respect
 *     `S.1` minimum group size and NEVER expose per-person history or scoring.
 *   - AX1 agent delegation: personal/bare agents require an active run-bound `appointmentMark`
 *     whose positive `free` allowlist permits the exact stance capability, plus explicit
 *     `onBehalfOfUserId` for bare agent actors.
 *   - 100% model-free (P.3 / DEC-AT-115).
 */

export const STANCE_EVENTS = {
  proposed: "projects.stance.proposed",
  set: "projects.stance.set",
  withdrawn: "projects.stance.withdrawn",
} as const;

const ALLOWED_WORKSPACE_SOURCE_PLATFORMS = new Set(["workspace", "ow:chat", "ow:comment", "ow:minutes"]);
const SINGLE_CONTAINER_PREFIX_RE = /^[^:\s\u0000-\u001f]+:$/;

export interface DecisionStanceProposalView {
  id: string;
  workspaceId: string;
  decisionId: string;
  decisionQuestion?: string;
  optionId: string;
  optionTitle?: string;
  optionVersion: number;
  sourceKind: StanceProposalSourceKind;
  sourceId: string;
  anchor: PinnedAnchor;
  proposedBy: string;
  proposedByName?: string;
  proposedAt: string;
  sourcePlatform?: string;
  remindedConsultedIds?: string[];
}

export interface DecisionStanceView {
  id: string;
  workspaceId: string;
  decisionId: string;
  proposalId?: string;
  optionId: string;
  optionVersion: number;
  userId: string;
  userName?: string;
  stance: QuickStanceKind;
  conditionText?: string;
  questionText?: string;
  anchor: PinnedAnchor;
  assertion: "stated";
  setByAgentId?: string;
  onBehalfOfUserId?: string;
  sourcePlatform?: string;
  validFrom: string;
  validTo?: string;
  recordedAt: string;
  supersededAt?: string;
  supersededById?: string;
}

export interface ResolvedDeciderInfo {
  userId: string;
  name: string;
}

export interface DecisionStanceListResult {
  decisionId?: string;
  decisionState?: string;
  proposals: DecisionStanceProposalView[];
  stances: DecisionStanceView[];
  history?: DecisionStanceView[];
  deciders: ResolvedDeciderInfo[];
  deciderNotice: string;
}

export type DecisionStanceMeasuresResult = MinimumGroupSizeResult<{
  totalProposals: number;
  proposalsWithStances: number;
  proposalsWithStancesRate: number;
  decidedProposalsCount: number;
  medianHoursFromProposalToDecision: number | null;
}>;

export interface ProposeStanceInput {
  decisionId: string;
  optionId: string;
  optionVersion?: number;
  sourceKind: StanceProposalSourceKind;
  sourceId: string;
  anchor: PinnedAnchor;
  sourcePlatform?: string;
}

export interface SetStanceInput {
  decisionId: string;
  optionId: string;
  optionVersion?: number;
  stance: QuickStanceKind;
  conditionText?: string;
  questionText?: string;
  anchor?: PinnedAnchor;
  proposalId?: string;
  sourcePlatform?: string;
  onBehalfOfUserId?: string;
}

export interface WithdrawStanceInput {
  decisionId: string;
  optionId: string;
  optionVersion?: number;
  onBehalfOfUserId?: string;
}

export interface ListStancesInput {
  decisionId?: string;
  sourceKind?: StanceProposalSourceKind;
  sourceId?: string;
  optionId?: string;
  optionVersion?: number;
  includeHistory?: boolean;
}

export interface StanceMeasuresInput {
  from?: string;
  to?: string;
  decisionTypeId?: string;
  departmentId?: string;
}

export interface DecisionStanceServiceOptions {
  projectRecordsRepository: ProjectRecordsRepository;
  stancesRepository: DecisionStancesRepository;
  events: Events;
  authorization?: Authorization;
  notifications?: Notifications;
  memberships?: Memberships;
  capabilities?: () => CapabilityRegistry | undefined;
  editorSnapshots?: () => EditorSnapshots | undefined;
  evidencePort?: () => DecisionEvidencePort | undefined;
  rightsPort?: () => DecisionRightsPort | undefined;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  agentAccounts?: () => AgentAccounts | undefined;
  agentDelegations?: () => AgentDelegations | undefined;
  isOn?: (workspace: string) => Promise<boolean>;
  now?: () => number;
}

function fingerprintOf(capability: string, input: Record<string, unknown>): string {
  return createHash("sha256").update(JSON.stringify({ capability, input })).digest("hex").slice(0, 32);
}

function isParticipant(userId: string, d: StoredDecision): boolean {
  return (
    d.ownerId === userId ||
    d.deciderIds.includes(userId) ||
    d.consultedIds.includes(userId) ||
    d.informedIds.includes(userId)
  );
}

function canReadDecision(context: ExecutionContext, d: StoredDecision): boolean {
  if (d.workspaceId !== context.workspace) return false;
  if (context.actor.kind === "system") return true;
  return isParticipant(context.actor.id, d);
}

function buildRightsQuery(d: StoredDecision): DecisionRightsQuery {
  const fields = d.fields;
  const amount = fields && typeof fields.amount === "number" && Number.isFinite(fields.amount) ? fields.amount : undefined;
  const currency = fields && typeof fields.currency === "string" && fields.currency.trim() ? fields.currency.trim() : undefined;
  return {
    decisionTypeId: d.typeId!,
    departmentId: d.departmentId,
    reversibility: d.reversibility,
    sensitivityLabelId: d.sensitivityLabelId ?? undefined,
    ...(amount !== undefined ? { amount } : {}),
    ...(currency ? { currency } : {}),
    ...(fields ? { fields } : {}),
  };
}

/**
 * Strictly validates that `sourceKind`, `sourceId`, and `anchor` refer to the exact same
 * underlying resource and sub-location (prevents sourceId/anchor spoofing).
 */
function sourceMatchesAnchor(
  sourceKind: StanceProposalSourceKind,
  sourceId: string,
  anchor: PinnedAnchor,
  expectedDecisionId?: string,
): boolean {
  const trimmed = sourceId.trim();
  if (!trimmed || /[\r\n\0]/.test(trimmed)) return false;

  switch (sourceKind) {
    case "chat_message": {
      if (anchor.resource.type !== "chat.message" || anchor.anchor.kind !== "message") return false;
      return trimmed === `${anchor.anchor.conversation}:${anchor.resource.id}`;
    }
    case "office_comment": {
      if (anchor.resource.type !== "drive.file" || anchor.anchor.kind !== "comment") return false;
      const fullId = `${anchor.resource.id}:${anchor.anchor.subUnitId}:${anchor.anchor.threadId}`;
      const shortId = `${anchor.resource.id}:${anchor.anchor.threadId}`;
      return trimmed === fullId || trimmed === shortId;
    }
    case "minutes_item": {
      if (anchor.resource.type !== "minutes.summary" || anchor.anchor.kind !== "minutes") return false;
      const numericId = `${anchor.resource.id}:${anchor.anchor.item}`;
      const prefixedId = `${anchor.resource.id}:item-${anchor.anchor.item}`;
      return trimmed === numericId || trimmed === prefixedId;
    }
    case "chat_platform": {
      if (anchor.resource.type !== DECISION_RESOURCE || anchor.anchor.kind !== "decision") return false;
      if (anchor.resource.id !== anchor.anchor.decisionId) return false;
      if (expectedDecisionId && anchor.resource.id !== expectedDecisionId) return false;
      return true;
    }
  }
}

function assertSourceMatchesAnchor(
  sourceKind: StanceProposalSourceKind,
  sourceId: string,
  anchor: PinnedAnchor,
  expectedDecisionId?: string,
): void {
  if (!sourceMatchesAnchor(sourceKind, sourceId, anchor, expectedDecisionId)) {
    throw new WorkspaceError(
      "invalid_input",
      `Proposal sourceId (${sourceId}) does not match sourceKind (${sourceKind}) and anchor (${anchor.resource.type}/${anchor.anchor.kind}).`,
    );
  }
}

function sameAnchorTarget(a: PinnedAnchor, b: PinnedAnchor): boolean {
  if (
    a.resource.workspace !== b.resource.workspace ||
    a.resource.type !== b.resource.type ||
    a.resource.id !== b.resource.id ||
    a.anchor.kind !== b.anchor.kind
  ) {
    return false;
  }
  switch (a.anchor.kind) {
    case "message":
      return b.anchor.kind === "message" && a.anchor.conversation === b.anchor.conversation;
    case "comment":
      return (
        b.anchor.kind === "comment" &&
        a.anchor.subUnitId === b.anchor.subUnitId &&
        a.anchor.threadId === b.anchor.threadId &&
        a.anchor.commentId === b.anchor.commentId
      );
    case "minutes":
      return b.anchor.kind === "minutes" && a.anchor.item === b.anchor.item;
    case "decision":
      return (
        b.anchor.kind === "decision" &&
        a.anchor.decisionId === b.anchor.decisionId &&
        a.anchor.optionId === b.anchor.optionId &&
        a.anchor.version === b.anchor.version
      );
    default:
      return true;
  }
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "23505" || code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
    return true;
  }
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /unique constraint|duplicate key/i.test(message);
}

export function formatDeciderNotice(deciders: readonly ResolvedDeciderInfo[]): string {
  const names = deciders.map((d) => d.name.trim() || d.userId).filter(Boolean);
  const label = names.length > 0 ? names.join(", ") : "the designated decider";
  return `Stances inform the decision; ${label} decides`;
}

function medianOf(values: readonly number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const raw = sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  return Number(raw.toFixed(2));
}

export function createDecisionStanceService(options: DecisionStanceServiceOptions) {
  const {
    projectRecordsRepository,
    stancesRepository,
    events,
    authorization,
    notifications,
    memberships,
  } = options;
  const now = options.now ?? Date.now;

  async function assertActiveMember(context: ExecutionContext): Promise<void> {
    if (options.isOn && !(await options.isOn(context.workspace))) {
      throw new WorkspaceError("not_enabled", turnedOffReason("projects"));
    }
    if (context.actor.kind === "system") return;
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot access workspace decision stances.");
    }
    if (context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Service accounts cannot access member decision stance workflows.");
    }
  }

  async function resolveNames(workspaceId: string, userIds: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(userIds.filter(Boolean))];
    const map = new Map<string, string>();
    if (!unique.length || !memberships) return map;
    try {
      const people = await memberships.people(workspaceId, unique);
      for (const person of people) {
        if (person.id && person.name) map.set(person.id, person.name);
      }
    } catch {
      // Fall back to user IDs if directory lookup fails.
    }
    return map;
  }

  async function canReadDecisionWithRights(context: ExecutionContext, d: StoredDecision): Promise<boolean> {
    if (canReadDecision(context, d)) return true;
    if (d.workspaceId !== context.workspace) return false;
    const rightsPort = options.rightsPort?.();
    if (!rightsPort || !d.typeId) return false;
    try {
      const resolved = await rightsPort.whoDecides(context, buildRightsQuery(d));
      const uid = context.actor.id;
      return (
        resolved.deciders.some((p) => p.userId === uid) ||
        resolved.consulted.some((p) => p.userId === uid) ||
        resolved.informed.some((p) => p.userId === uid) ||
        resolved.drivers.some((p) => p.userId === uid)
      );
    } catch {
      return false;
    }
  }

  async function resolveDecisionRights(
    context: ExecutionContext,
    decision: StoredDecision,
  ): Promise<{ deciders: ResolvedDeciderInfo[]; consultedIds: string[] }> {
    let resolvedDeciders: ResolvedDeciderInfo[] = [];
    const consultedSet = new Set<string>(decision.consultedIds.filter(Boolean));

    const rightsPort = options.rightsPort?.();
    if (rightsPort && decision.typeId) {
      try {
        const resolved = await rightsPort.whoDecides(context, buildRightsQuery(decision));
        if (resolved.deciders.length > 0) {
          resolvedDeciders = resolved.deciders.map((p) => ({
            userId: p.userId,
            name: p.name?.trim() || "",
          }));
        }
        for (const c of resolved.consulted) {
          if (c.userId) consultedSet.add(c.userId);
        }
      } catch {
        // Fall back cleanly to decision.deciderIds & decision.consultedIds when rights lookup is absent or unmatched.
      }
    }

    if (resolvedDeciders.length === 0) {
      const ids = decision.deciderIds.length > 0 ? decision.deciderIds : [decision.ownerId];
      resolvedDeciders = ids.filter(Boolean).map((userId) => ({ userId, name: "" }));
    }

    const missingNameIds = resolvedDeciders.filter((d) => !d.name).map((d) => d.userId);
    if (missingNameIds.length > 0) {
      const nameMap = await resolveNames(decision.workspaceId, missingNameIds);
      resolvedDeciders = resolvedDeciders.map((d) => ({
        userId: d.userId,
        name: d.name || nameMap.get(d.userId) || d.userId,
      }));
    }

    return { deciders: resolvedDeciders, consultedIds: [...consultedSet] };
  }

  const hasCapability = (registry: CapabilityRegistry | undefined, id: string): boolean =>
    Boolean(registry?.definitions().some((def) => def.id === id));

  /**
   * Checks live caller read access to ANY pinned anchor (STRICTLY FAIL CLOSED).
   */
  async function canReadAnchor(context: ExecutionContext, anchor: PinnedAnchor): Promise<boolean> {
    if (anchor.resource.workspace !== context.workspace) return false;
    if (context.actor.kind === "system") return true;

    const registry = options.capabilities?.();
    switch (anchor.resource.type) {
      case DECISION_RESOURCE: {
        const dec = await projectRecordsRepository.getDecision(context.workspace, anchor.resource.id);
        return dec ? canReadDecisionWithRights(context, dec) : false;
      }
      case "chat.message": {
        if (anchor.anchor.kind !== "message") return false;
        if (!hasCapability(registry, "chat.message.get")) return false;
        try {
          await registry!.execute(
            "chat.message.get",
            { conversation: anchor.anchor.conversation, message: anchor.resource.id },
            context,
          );
          return true;
        } catch {
          return false;
        }
      }
      case "drive.file":
      case "file": {
        if (!authorization) return false;
        try {
          await authorization.check(
            context,
            { workspace: context.workspace, type: "drive.file", id: anchor.resource.id },
            "read",
          );
          return true;
        } catch {
          return false;
        }
      }
      case "minutes.summary": {
        if (!hasCapability(registry, "minutes.summary.get")) return false;
        try {
          await registry!.execute("minutes.summary.get", { summary: anchor.resource.id }, context);
          return true;
        } catch {
          return false;
        }
      }
      default: {
        if (!authorization) return false;
        try {
          await authorization.check(context, anchor.resource, "read");
          return true;
        } catch {
          return false;
        }
      }
    }
  }

  /**
   * Checks live caller read access to a proposal source (STRICTLY FAIL CLOSED).
   */
  async function canReadSource(
    context: ExecutionContext,
    sourceKind: StanceProposalSourceKind,
    sourceId: string,
    anchor: PinnedAnchor,
  ): Promise<boolean> {
    if (!sourceMatchesAnchor(sourceKind, sourceId, anchor)) return false;
    return canReadAnchor(context, anchor);
  }

  /**
   * Checks live caller read access to a single UI container prefix (`<containerId>:`) before scanning.
   */
  async function canReadContainer(
    context: ExecutionContext,
    sourceKind: StanceProposalSourceKind,
    containerId: string,
  ): Promise<boolean> {
    if (context.actor.kind === "system") return true;
    const registry = options.capabilities?.();
    switch (sourceKind) {
      case "chat_message": {
        if (!hasCapability(registry, "chat.conversation.get")) return false;
        try {
          await registry!.execute("chat.conversation.get", { conversation: containerId }, context);
          return true;
        } catch {
          return false;
        }
      }
      case "office_comment": {
        if (!authorization) return false;
        try {
          await authorization.check(
            context,
            { workspace: context.workspace, type: "drive.file", id: containerId },
            "read",
          );
          return true;
        } catch {
          return false;
        }
      }
      case "minutes_item": {
        if (!hasCapability(registry, "minutes.summary.get")) return false;
        try {
          await registry!.execute("minutes.summary.get", { summary: containerId }, context);
          return true;
        } catch {
          return false;
        }
      }
      case "chat_platform":
        return false;
    }
  }

  /**
   * Verifies that the caller is either the decision owner or the verified author of the source item
   * (DEC-BP-115: ONLY message/comment author or decision owner may mark "Propose for decision …").
   */
  async function assertMayProposeSource(
    context: ExecutionContext,
    decision: StoredDecision,
    sourceKind: StanceProposalSourceKind,
    sourceId: string,
    anchor: PinnedAnchor,
  ): Promise<void> {
    if (anchor.resource.workspace !== context.workspace) {
      throw new WorkspaceError("forbidden", "Proposal anchor must belong to the active workspace.");
    }
    assertSourceMatchesAnchor(sourceKind, sourceId, anchor, decision.id);

    const readable = await canReadSource(context, sourceKind, sourceId, anchor);
    if (!readable) {
      throw new WorkspaceError("forbidden", "You do not have read access to the referenced proposal source.");
    }
    if (context.actor.kind === "system" || decision.ownerId === context.actor.id) {
      return;
    }

    const registry = options.capabilities?.();
    if (sourceKind === "chat_message" && anchor.anchor.kind === "message") {
      if (hasCapability(registry, "chat.message.get")) {
        const msg = (await registry!.execute(
          "chat.message.get",
          { conversation: anchor.anchor.conversation, message: anchor.resource.id },
          context,
        )) as { sender?: { kind?: string; id?: string } };
        if (msg?.sender?.kind === "person" && msg.sender.id === context.actor.id) {
          return;
        }
      }
      throw new WorkspaceError(
        "forbidden",
        "Only the message author or the decision owner may propose a chat message for a decision.",
      );
    }

    if (sourceKind === "office_comment" && anchor.anchor.kind === "comment") {
      const snapshots = options.editorSnapshots?.();
      if (snapshots?.readComment) {
        const comment = await snapshots
          .readComment(
            { workspace: context.workspace, user: context.actor.id, context },
            anchor.resource.id,
            anchor.anchor.threadId,
            anchor.anchor.commentId,
          )
          .catch(() => undefined);
        if (comment && comment.authorUserId === context.actor.id) {
          return;
        }
      }
      throw new WorkspaceError(
        "forbidden",
        "Only the comment author or the decision owner may propose an Office comment for a decision.",
      );
    }

    if (sourceKind === "minutes_item" && anchor.anchor.kind === "minutes") {
      if (hasCapability(registry, "minutes.summary.get")) {
        const summary = (await registry!.execute("minutes.summary.get", { summary: anchor.resource.id }, context)) as {
          you?: { edit?: boolean };
        };
        if (summary?.you?.edit) return;
      }
      throw new WorkspaceError(
        "forbidden",
        "Only the minutes editor or the decision owner may propose a minutes item for a decision.",
      );
    }

    throw new WorkspaceError(
      "forbidden",
      "Only the decision owner or source author may propose this item for a decision.",
    );
  }

  /**
   * Resolves the human user and optional agent attribution for setting/withdrawing a stance.
   * Enforces AX1 positive allowlist (`dlg.free.includes(requiredCapability)`), run-bound
   * `appointmentMark(context)`, and explicit `onBehalfOfUserId` for bare agent actors.
   */
  async function resolveStanceActor(
    context: ExecutionContext,
    requiredCapability: "projects.stance.set" | "projects.stance.withdraw",
    requestedOnBehalfOf?: string,
  ): Promise<{ userId: string; setByAgentId?: string; onBehalfOfUserId?: string }> {
    const requested = requestedOnBehalfOf?.trim() || undefined;

    if (context.actor.kind === "system") {
      if (!requested) {
        throw new WorkspaceError("invalid_input", "System stance updates must name onBehalfOfUserId.");
      }
      return { userId: requested };
    }

    const isAgent = context.actor.kind === "agent" || Boolean(context.actor.agent) || Boolean(context.delegation);
    if (!isAgent) {
      if (requested && requested !== context.actor.id) {
        throw new WorkspaceError("forbidden", "You may only record or withdraw your own stance.");
      }
      return { userId: context.actor.id };
    }

    // 1. OAuth delegated external agent (`context.delegation` verified live by identity middleware + GrantStore).
    if (context.actor.kind === "person" && context.delegation) {
      if (!context.delegation.grant || !context.scopes.includes("write")) {
        throw new WorkspaceError("forbidden", "An active write-scoped delegation is required for an agent to change a stance.");
      }
      if (requested && requested !== context.actor.id) {
        throw new WorkspaceError("forbidden", "A delegated agent may only act for the person who granted its delegation.");
      }
      const agentId = context.delegation.client || context.actor.agent?.id || "delegated-agent";
      return {
        userId: context.actor.id,
        setByAgentId: agentId,
        onBehalfOfUserId: context.actor.id,
      };
    }

    const currentMs = now();
    const delegations = options.agentDelegations?.();
    const markId = appointmentMark(context);

    // 2. Personal Workspace Agent (`context.actor.agent` without OAuth delegation):
    //    MUST carry a run-bound `appointmentMark` with positive AX1 `free` allowlist for `requiredCapability`.
    if (context.actor.kind === "person" && context.actor.agent) {
      if (requested && requested !== context.actor.id) {
        throw new WorkspaceError("forbidden", "A personal agent may only act on behalf of its own person.");
      }
      const agentAccounts = options.agentAccounts?.();
      if (agentAccounts) {
        const account = await agentAccounts.of(context.workspace, context.actor.agent.id).catch(() => undefined);
        if (!account || !account.active || account.pausedAt !== undefined || account.person !== context.actor.id) {
          throw new WorkspaceError("forbidden", "This Workspace Agent is paused or inactive and cannot change a stance.");
        }
      }
      if (!delegations || !markId) {
        throw new WorkspaceError("forbidden", "An agent requires an active run-bound delegation to change a stance.");
      }
      const dlg = await delegations.get(context.workspace, markId);
      const permitted = Boolean(
        dlg &&
          delegationInForce(dlg, currentMs) &&
          dlg.agent.id === context.actor.agent.id &&
          dlg.appointedBy === context.actor.id &&
          dlg.free.includes(requiredCapability) &&
          !dlg.never.includes(requiredCapability),
      );
      if (!permitted) {
        throw new WorkspaceError("forbidden", `Active delegation does not allow ${requiredCapability} without asking.`);
      }
      return {
        userId: context.actor.id,
        setByAgentId: context.actor.agent.id,
        onBehalfOfUserId: context.actor.id,
      };
    }

    // 3. Bare `actor.kind === "agent"` actor:
    //    MUST specify explicit `onBehalfOfUserId` AND carry a run-bound `appointmentMark`
    //    appointed by that exact person whose positive `free` allowlist includes `requiredCapability`.
    if (context.actor.kind === "agent" && delegations && markId && requested) {
      const dlg = await delegations.get(context.workspace, markId);
      if (
        dlg &&
        delegationInForce(dlg, currentMs) &&
        dlg.agent.id === context.actor.id &&
        dlg.appointedBy === requested &&
        dlg.free.includes(requiredCapability) &&
        !dlg.never.includes(requiredCapability)
      ) {
        return {
          userId: dlg.appointedBy,
          setByAgentId: context.actor.id,
          onBehalfOfUserId: dlg.appointedBy,
        };
      }
    }

    throw new WorkspaceError(
      "forbidden",
      "An agent may only change a stance under an active run-bound delegation that explicitly permits it.",
    );
  }

  function formatProposalView(
    stored: StoredDecisionStanceProposal,
    meta: {
      decisionQuestion?: string;
      optionTitle?: string;
      names?: Map<string, string>;
      remindedConsultedIds?: string[];
    } = {},
  ): DecisionStanceProposalView {
    const proposedByName = meta.names?.get(stored.proposedBy);
    return {
      id: stored.id,
      workspaceId: stored.workspaceId,
      decisionId: stored.decisionId,
      ...(meta.decisionQuestion ? { decisionQuestion: meta.decisionQuestion } : {}),
      optionId: stored.optionId,
      ...(meta.optionTitle ? { optionTitle: meta.optionTitle } : {}),
      optionVersion: stored.optionVersion,
      sourceKind: stored.sourceKind,
      sourceId: stored.sourceId,
      anchor: stored.anchor,
      proposedBy: stored.proposedBy,
      ...(proposedByName ? { proposedByName } : {}),
      proposedAt: new Date(stored.proposedAt).toISOString(),
      ...(stored.sourcePlatform ? { sourcePlatform: stored.sourcePlatform } : {}),
      ...(meta.remindedConsultedIds ? { remindedConsultedIds: meta.remindedConsultedIds } : {}),
    };
  }

  function formatStanceView(stored: StoredDecisionStance, names?: Map<string, string>): DecisionStanceView {
    const userName = names?.get(stored.userId);
    return {
      id: stored.id,
      workspaceId: stored.workspaceId,
      decisionId: stored.decisionId,
      ...(stored.proposalId ? { proposalId: stored.proposalId } : {}),
      optionId: stored.optionId,
      optionVersion: stored.optionVersion,
      userId: stored.userId,
      ...(userName ? { userName } : {}),
      stance: stored.stance,
      ...(stored.conditionText !== undefined ? { conditionText: stored.conditionText } : {}),
      ...(stored.questionText !== undefined ? { questionText: stored.questionText } : {}),
      anchor: stored.anchor,
      assertion: "stated",
      ...(stored.setByAgentId ? { setByAgentId: stored.setByAgentId } : {}),
      ...(stored.onBehalfOfUserId ? { onBehalfOfUserId: stored.onBehalfOfUserId } : {}),
      ...(stored.sourcePlatform ? { sourcePlatform: stored.sourcePlatform } : {}),
      validFrom: new Date(stored.validFrom).toISOString(),
      ...(stored.validTo !== undefined ? { validTo: new Date(stored.validTo).toISOString() } : {}),
      recordedAt: new Date(stored.recordedAt).toISOString(),
      ...(stored.supersededAt !== undefined ? { supersededAt: new Date(stored.supersededAt).toISOString() } : {}),
      ...(stored.supersededById ? { supersededById: stored.supersededById } : {}),
    };
  }

  async function sendConsultedReminders(
    context: ExecutionContext,
    decision: StoredDecision,
    optionTitle: string,
    proposal: StoredDecisionStanceProposal,
    consultedIds: readonly string[],
  ): Promise<string[]> {
    const reminded: string[] = [];
    // Only consulted people named by decision rights/decision receive a single Part K attention item.
    // Nobody else (owner, deciders unless also consulted, informed, or non-participants) is ever reminded!
    const recipients = [...new Set(consultedIds.filter((uid) => uid && uid !== context.actor.id))];
    if (!recipients.length) return reminded;

    const sentAt = now();
    for (const userId of recipients) {
      const attentionKey = `projects.stance.consulted:${decision.id}:${proposal.id}:${userId}`;
      const claimed = await stancesRepository.claimConsultedReminder({
        workspaceId: context.workspace,
        decisionId: decision.id,
        proposalId: proposal.id,
        userId,
        attentionItemId: attentionKey,
        sentAt,
      });
      if (!claimed) continue;

      reminded.push(userId);
      if (notifications) {
        const agreeInput = {
          decisionId: decision.id,
          optionId: proposal.optionId,
          optionVersion: proposal.optionVersion,
          proposalId: proposal.id,
          stance: "agree" as const,
        };
        const disagreeInput = {
          decisionId: decision.id,
          optionId: proposal.optionId,
          optionVersion: proposal.optionVersion,
          proposalId: proposal.id,
          stance: "disagree" as const,
        };
        await notifications.notify(context, {
          recipients: [userId],
          includeActor: false,
          app: "projects",
          category: "decision",
          key: attentionKey,
          title: { id: "projects.notify.stanceRequested", params: { question: decision.question } },
          body: {
            id: "projects.notify.stanceRequestedBody",
            params: { option: optionTitle, version: proposal.optionVersion },
          },
          link: `/#/projects/${encodeURIComponent(decision.id)}`,
          resource: { type: DECISION_RESOURCE, id: decision.id },
          actor: context.actor.id,
          attention: {
            kind: "projects.stance.requested",
            level: "P2",
            levelReason: "You are named as consulted on this decision proposal.",
            decision: true,
            actions: [
              {
                id: "stance_agree",
                label: "Agree",
                capability: "projects.stance.set",
                input: agreeInput,
                fingerprint: fingerprintOf("projects.stance.set", agreeInput),
                primary: true,
                style: "primary",
              },
              {
                id: "stance_disagree",
                label: "Disagree",
                capability: "projects.stance.set",
                input: disagreeInput,
                fingerprint: fingerprintOf("projects.stance.set", disagreeInput),
                style: "outlined",
              },
            ],
            secondLevelLinks: [
              {
                kind: "other",
                label: "Open decision",
                href: `/#/projects/${encodeURIComponent(decision.id)}`,
              },
            ],
          },
        });
      }
    }
    return reminded;
  }

  async function proposeStance(
    context: ExecutionContext,
    input: ProposeStanceInput,
  ): Promise<{ proposal: DecisionStanceProposalView; deciders: ResolvedDeciderInfo[]; deciderNotice: string }> {
    await assertActiveMember(context);

    const decision = await projectRecordsRepository.getDecision(context.workspace, input.decisionId);
    if (!decision || !(await canReadDecisionWithRights(context, decision))) {
      throw new WorkspaceError("not_found", `Decision ${input.decisionId} was not found.`);
    }
    if (decision.state === "withdrawn") {
      throw new WorkspaceError("conflict", "Cannot link a proposal to a withdrawn decision.");
    }

    const option = await projectRecordsRepository.getOption(context.workspace, input.optionId);
    if (!option || option.decisionId !== decision.id) {
      throw new WorkspaceError("not_found", `Option ${input.optionId} was not found on decision ${decision.id}.`);
    }
    const versions = await projectRecordsRepository.listOptionVersions(context.workspace, decision.id);
    const targetVersion = input.optionVersion ?? option.currentVersion;
    const versionRow = versions.find((v) => v.optionId === option.id && v.version === targetVersion);
    if (!versionRow) {
      throw new WorkspaceError("not_found", `Option version v${targetVersion} was not found for option ${option.id}.`);
    }

    const sourceId = input.sourceId.trim();
    if (!sourceId) {
      throw new WorkspaceError("invalid_input", "sourceId must be non-empty.");
    }

    await assertMayProposeSource(context, decision, input.sourceKind, sourceId, input.anchor);

    const { deciders, consultedIds } = await resolveDecisionRights(context, decision);
    const deciderNotice = formatDeciderNotice(deciders);

    let proposal: StoredDecisionStanceProposal;
    let created = false;
    try {
      const outcome = await stancesRepository.atomically(async (repo) => {
        const existing = await repo.findProposal(context.workspace, {
          sourceKind: input.sourceKind,
          sourceId,
          decisionId: decision.id,
          optionId: option.id,
          optionVersion: targetVersion,
        });
        if (existing) {
          return { proposal: existing, created: false };
        }
        const fresh: StoredDecisionStanceProposal = {
          id: `sp-${randomUUID()}`,
          workspaceId: context.workspace,
          decisionId: decision.id,
          optionId: option.id,
          optionVersion: targetVersion,
          sourceKind: input.sourceKind,
          sourceId,
          anchor: input.anchor,
          proposedBy: context.actor.id,
          proposedAt: now(),
          ...(input.sourcePlatform?.trim() ? { sourcePlatform: input.sourcePlatform.trim() } : {}),
        };
        await repo.putProposal(fresh);
        return { proposal: fresh, created: true };
      });
      proposal = outcome.proposal;
      created = outcome.created;
    } catch (error) {
      if (!isUniqueConstraintError(error)) throw error;
      const raced = await stancesRepository.findProposal(context.workspace, {
        sourceKind: input.sourceKind,
        sourceId,
        decisionId: decision.id,
        optionId: option.id,
        optionVersion: targetVersion,
      });
      if (!raced) throw error;
      proposal = raced;
      created = false;
    }

    const remindedConsultedIds = await sendConsultedReminders(context, decision, option.title, proposal, consultedIds);

    if (created) {
      await events.publish(
        context,
        STANCE_EVENTS.proposed,
        {
          proposalId: proposal.id,
          decisionId: decision.id,
          optionId: option.id,
          optionVersion: targetVersion,
          sourceKind: proposal.sourceKind,
          sourceId: proposal.sourceId,
          proposedBy: proposal.proposedBy,
          remindedConsultedIds,
        },
        { subject: decision.id },
      );
    }

    const names = await resolveNames(context.workspace, [proposal.proposedBy]);
    return {
      proposal: formatProposalView(proposal, {
        decisionQuestion: decision.question,
        optionTitle: option.title,
        names,
        remindedConsultedIds,
      }),
      deciders,
      deciderNotice,
    };
  }

  async function setStance(
    context: ExecutionContext,
    input: SetStanceInput,
  ): Promise<{
    stance: DecisionStanceView;
    supersededStanceIds: string[];
    deciders: ResolvedDeciderInfo[];
    deciderNotice: string;
  }> {
    await assertActiveMember(context);

    if (!isQuickStanceKind(input.stance)) {
      throw new WorkspaceError("invalid_input", `Unsupported stance kind: ${String(input.stance)}.`);
    }
    const conditionText = input.conditionText?.trim() || undefined;
    const questionText = input.questionText?.trim() || undefined;
    if (input.stance === "agree_with_conditions" && !conditionText) {
      throw new WorkspaceError("invalid_input", "conditionText is required when stance is agree_with_conditions.");
    }
    if (input.stance === "question" && !questionText) {
      throw new WorkspaceError("invalid_input", "questionText is required when stance is question.");
    }

    // Prevent spoofing external sourcePlatform values (e.g. "slack") from untrusted HTTP/MCP callers.
    const rawPlatform = input.sourcePlatform?.trim() || undefined;
    if (rawPlatform && context.actor.kind !== "system" && !ALLOWED_WORKSPACE_SOURCE_PLATFORMS.has(rawPlatform)) {
      throw new WorkspaceError(
        "forbidden",
        `External sourcePlatform "${rawPlatform}" may only be recorded by a verified chat platform callback.`,
      );
    }

    const actorInfo = await resolveStanceActor(context, "projects.stance.set", input.onBehalfOfUserId);

    const decision = await projectRecordsRepository.getDecision(context.workspace, input.decisionId);
    if (!decision) {
      throw new WorkspaceError("not_found", `Decision ${input.decisionId} was not found.`);
    }
    const effectiveContext: ExecutionContext =
      actorInfo.userId === context.actor.id
        ? context
        : { ...context, actor: { kind: "person", id: actorInfo.userId, name: actorInfo.userId } };
    if (!(await canReadDecisionWithRights(effectiveContext, decision))) {
      throw new WorkspaceError("not_found", `Decision ${input.decisionId} was not found.`);
    }
    if (decision.state === "withdrawn") {
      throw new WorkspaceError("conflict", "Cannot record a stance on a withdrawn decision.");
    }

    const option = await projectRecordsRepository.getOption(context.workspace, input.optionId);
    if (!option || option.decisionId !== decision.id) {
      throw new WorkspaceError("not_found", `Option ${input.optionId} was not found on decision ${decision.id}.`);
    }
    const versions = await projectRecordsRepository.listOptionVersions(context.workspace, decision.id);

    let proposal: StoredDecisionStanceProposal | undefined;
    if (input.proposalId) {
      proposal = await stancesRepository.getProposal(context.workspace, input.proposalId);
      if (!proposal || proposal.decisionId !== decision.id) {
        throw new WorkspaceError("not_found", `Proposal ${input.proposalId} was not found on decision ${decision.id}.`);
      }
      if (proposal.optionId !== option.id) {
        throw new WorkspaceError(
          "invalid_input",
          `Proposal ${input.proposalId} belongs to option ${proposal.optionId}, not ${option.id}.`,
        );
      }
      if (input.optionVersion !== undefined && input.optionVersion !== proposal.optionVersion) {
        throw new WorkspaceError(
          "invalid_input",
          `Proposal ${input.proposalId} is pinned to option version v${proposal.optionVersion}, not v${input.optionVersion}.`,
        );
      }
      const readableSource = await canReadSource(effectiveContext, proposal.sourceKind, proposal.sourceId, proposal.anchor);
      if (!readableSource) {
        throw new WorkspaceError("forbidden", "You do not have read access to the linked proposal source.");
      }
    }

    const optionVersion = input.optionVersion ?? proposal?.optionVersion ?? option.currentVersion;
    if (!versions.some((v) => v.optionId === option.id && v.version === optionVersion)) {
      throw new WorkspaceError("not_found", `Option version v${optionVersion} was not found for option ${option.id}.`);
    }

    if (input.anchor) {
      if (input.anchor.resource.workspace !== context.workspace) {
        throw new WorkspaceError("forbidden", "Stance anchor must belong to the active workspace.");
      }
      if (proposal && !sameAnchorTarget(input.anchor, proposal.anchor)) {
        throw new WorkspaceError("invalid_input", "Provided stance anchor must match the linked proposal's anchor.");
      }
      if (!(await canReadAnchor(effectiveContext, input.anchor))) {
        throw new WorkspaceError("forbidden", "You do not have read access to the referenced stance anchor.");
      }
    }

    const resolvedAnchor: PinnedAnchor =
      proposal?.anchor ??
      input.anchor ?? {
        resource: { workspace: context.workspace, type: DECISION_RESOURCE, id: decision.id },
        anchor: { kind: "decision", decisionId: decision.id, optionId: option.id, version: optionVersion },
        revision: String(decision.version),
      };

    const ts = now();
    const stanceId = `st-${randomUUID()}`;
    const resolvedPlatform = rawPlatform ?? (context.actor.kind === "system" ? proposal?.sourcePlatform : undefined);
    const stored: StoredDecisionStance = {
      id: stanceId,
      workspaceId: context.workspace,
      decisionId: decision.id,
      ...(proposal ? { proposalId: proposal.id } : {}),
      optionId: option.id,
      optionVersion,
      userId: actorInfo.userId,
      stance: input.stance,
      ...(input.stance === "agree_with_conditions" ? { conditionText } : {}),
      ...(input.stance === "question" ? { questionText } : {}),
      anchor: resolvedAnchor,
      assertion: "stated",
      ...(actorInfo.setByAgentId ? { setByAgentId: actorInfo.setByAgentId } : {}),
      ...(actorInfo.onBehalfOfUserId ? { onBehalfOfUserId: actorInfo.onBehalfOfUserId } : {}),
      ...(resolvedPlatform ? { sourcePlatform: resolvedPlatform } : {}),
      validFrom: ts,
      recordedAt: ts,
    };

    // Strictly bitemporal: close prior active stance(s) on this exact (optionId, optionVersion)
    // and insert the new row under the partial unique index. NEVER alters decision.state!
    const superseded = await stancesRepository.atomically(async (repo) => {
      const closed = await repo.closeActiveStances(context.workspace, {
        decisionId: decision.id,
        optionId: option.id,
        optionVersion,
        userId: actorInfo.userId,
        closedAt: ts,
        supersededById: stanceId,
      });
      await repo.insertStance(stored);
      return closed;
    });

    // Optional integration with BP89 DECISION_EVIDENCE_PORT (on-use):
    //   - Preserve real agent provenance (do NOT strip actor.kind === "agent" / delegation into plain person!)
    //   - Do NOT pass `sp-<uuid>` as `proposalEvidenceId` (which expects a real EvidenceItem id in BP89).
    const evidencePort = options.evidencePort?.();
    if (evidencePort) {
      const mirrorContext = context.actor.kind === "system" ? effectiveContext : context;
      try {
        await evidencePort.setStance(mirrorContext, {
          decisionId: decision.id,
          optionId: option.id,
          optionVersion,
          stance: input.stance,
          anchor: resolvedAnchor,
          ...(stored.conditionText ? { conditions: [stored.conditionText] } : {}),
          ...(stored.questionText
            ? { summary: stored.questionText }
            : stored.conditionText
              ? { summary: stored.conditionText }
              : {}),
          ...(stored.sourcePlatform ? { sourcePlatform: stored.sourcePlatform } : {}),
        });
      } catch {
        // Primary bitemporal persistence already succeeded in decision_stances.
      }
    }

    const supersededStanceIds = superseded.map((row) => row.id);
    await events.publish(
      context,
      STANCE_EVENTS.set,
      {
        stanceId: stored.id,
        decisionId: decision.id,
        optionId: option.id,
        optionVersion,
        userId: stored.userId,
        stance: stored.stance,
        assertion: "stated",
        ...(stored.proposalId ? { proposalId: stored.proposalId } : {}),
        ...(stored.setByAgentId ? { setByAgentId: stored.setByAgentId } : {}),
        ...(stored.onBehalfOfUserId ? { onBehalfOfUserId: stored.onBehalfOfUserId } : {}),
        ...(stored.sourcePlatform ? { sourcePlatform: stored.sourcePlatform } : {}),
        supersededStanceIds,
      },
      { subject: decision.id },
    );

    const [{ deciders }, names] = await Promise.all([
      resolveDecisionRights(effectiveContext, decision),
      resolveNames(context.workspace, [stored.userId]),
    ]);

    return {
      stance: formatStanceView(stored, names),
      supersededStanceIds,
      deciders,
      deciderNotice: formatDeciderNotice(deciders),
    };
  }

  async function withdrawStance(
    context: ExecutionContext,
    input: WithdrawStanceInput,
  ): Promise<{ withdrawn: boolean; withdrawnStanceIds: string[] }> {
    await assertActiveMember(context);

    const actorInfo = await resolveStanceActor(context, "projects.stance.withdraw", input.onBehalfOfUserId);

    const decision = await projectRecordsRepository.getDecision(context.workspace, input.decisionId);
    if (!decision) {
      throw new WorkspaceError("not_found", `Decision ${input.decisionId} was not found.`);
    }
    const effectiveContext: ExecutionContext =
      actorInfo.userId === context.actor.id
        ? context
        : { ...context, actor: { kind: "person", id: actorInfo.userId, name: actorInfo.userId } };
    if (!(await canReadDecisionWithRights(effectiveContext, decision))) {
      throw new WorkspaceError("not_found", `Decision ${input.decisionId} was not found.`);
    }

    const closedAt = now();
    const closed = await stancesRepository.atomically((repo) =>
      repo.closeActiveStances(context.workspace, {
        decisionId: decision.id,
        optionId: input.optionId,
        ...(input.optionVersion !== undefined ? { optionVersion: input.optionVersion } : {}),
        userId: actorInfo.userId,
        closedAt,
      }),
    );

    if (closed.length > 0) {
      const evidencePort = options.evidencePort?.();
      if (evidencePort) {
        const mirrorContext = context.actor.kind === "system" ? effectiveContext : context;
        try {
          await evidencePort.withdrawStance(mirrorContext, {
            decisionId: decision.id,
            optionId: input.optionId,
            ...(input.optionVersion !== undefined ? { optionVersion: input.optionVersion } : {}),
          });
        } catch {
          // Primary bitemporal withdrawal already persisted in decision_stances.
        }
      }

      await events.publish(
        context,
        STANCE_EVENTS.withdrawn,
        {
          decisionId: decision.id,
          optionId: input.optionId,
          ...(input.optionVersion !== undefined ? { optionVersion: input.optionVersion } : {}),
          userId: actorInfo.userId,
          withdrawnStanceIds: closed.map((r) => r.id),
        },
        { subject: decision.id },
      );
    }

    return {
      withdrawn: closed.length > 0,
      withdrawnStanceIds: closed.map((r) => r.id),
    };
  }

  /**
   * Lists stances strictly scoped to ONE `decisionId` OR ONE `(sourceKind, sourceId)` proposal.
   * Enforces dual-read privacy (DEC-BP-114 / E.14): caller MUST be able to read BOTH the decision
   * AND every proposal source or standalone anchor. NEVER lists a person's stances across decisions!
   */
  async function listStances(
    context: ExecutionContext,
    input: ListStancesInput,
  ): Promise<DecisionStanceListResult> {
    await assertActiveMember(context);

    const hasDecision = Boolean(input.decisionId?.trim());
    const hasSource = Boolean(input.sourceKind && input.sourceId?.trim());
    if (!hasDecision && !hasSource) {
      throw new WorkspaceError(
        "invalid_input",
        "projects.stance.list requires either decisionId or both sourceKind and sourceId.",
      );
    }

    if (hasSource && !hasDecision) {
      const sourceKind = input.sourceKind!;
      const sourceId = input.sourceId!.trim();
      const rawProposals = await stancesRepository.listProposalsBySource(context.workspace, sourceKind, sourceId);
      if (!rawProposals.length) {
        return { proposals: [], stances: [], ...(input.includeHistory ? { history: [] } : {}), deciders: [], deciderNotice: "" };
      }

      const visibleProposals: StoredDecisionStanceProposal[] = [];
      const visibleProposalIds = new Set<string>();
      const decisionMap = new Map<string, StoredDecision>();
      const optionTitleMap = new Map<string, string>();
      for (const prop of rawProposals) {
        const decision = await projectRecordsRepository.getDecision(context.workspace, prop.decisionId);
        if (!decision || !(await canReadDecisionWithRights(context, decision))) continue;
        const readableSource = await canReadSource(context, prop.sourceKind, prop.sourceId, prop.anchor);
        if (!readableSource) continue;
        visibleProposals.push(prop);
        visibleProposalIds.add(prop.id);
        decisionMap.set(decision.id, decision);
        const opt = await projectRecordsRepository.getOption(context.workspace, prop.optionId);
        if (opt) optionTitleMap.set(opt.id, opt.title);
      }

      if (!visibleProposals.length) {
        return { proposals: [], stances: [], ...(input.includeHistory ? { history: [] } : {}), deciders: [], deciderNotice: "" };
      }

      const primary = visibleProposals[0]!;
      const primaryDecision = decisionMap.get(primary.decisionId)!;
      const allStancesRaw: StoredDecisionStance[] = [];
      const seenStanceIds = new Set<string>();
      for (const prop of visibleProposals) {
        const rows = await stancesRepository.listStancesForDecision(context.workspace, prop.decisionId, {
          optionId: input.optionId ?? prop.optionId,
          optionVersion: input.optionVersion ?? prop.optionVersion,
          includeHistory: Boolean(input.includeHistory),
        });
        for (const r of rows) {
          if (seenStanceIds.has(r.id)) continue;
          if (r.proposalId) {
            if (!visibleProposalIds.has(r.proposalId) || r.proposalId !== prop.id) continue;
          } else {
            // Standalone stance without proposalId: MUST pass fail-closed anchor read check!
            if (!(await canReadAnchor(context, r.anchor))) continue;
          }
          seenStanceIds.add(r.id);
          allStancesRaw.push(r);
        }
      }

      const activeRaw = allStancesRaw.filter((s) => s.validTo === undefined && s.supersededAt === undefined);
      const userIds = [
        ...visibleProposals.map((p) => p.proposedBy),
        ...allStancesRaw.map((s) => s.userId),
      ];
      const [names, { deciders }] = await Promise.all([
        resolveNames(context.workspace, userIds),
        resolveDecisionRights(context, primaryDecision),
      ]);

      return {
        decisionId: primaryDecision.id,
        decisionState: primaryDecision.state,
        proposals: visibleProposals.map((p) =>
          formatProposalView(p, {
            decisionQuestion: decisionMap.get(p.decisionId)?.question,
            optionTitle: optionTitleMap.get(p.optionId),
            names,
          }),
        ),
        stances: activeRaw.map((s) => formatStanceView(s, names)),
        ...(input.includeHistory ? { history: allStancesRaw.map((s) => formatStanceView(s, names)) } : {}),
        deciders,
        deciderNotice: formatDeciderNotice(deciders),
      };
    }

    // Scoped to ONE decisionId (optionally narrowed by sourceKind/sourceId/optionId/optionVersion).
    const decisionId = input.decisionId!.trim();
    const decision = await projectRecordsRepository.getDecision(context.workspace, decisionId);
    if (!decision || !(await canReadDecisionWithRights(context, decision))) {
      throw new WorkspaceError("not_found", `Decision ${decisionId} was not found.`);
    }

    const [rawProposals, rawStances, optionsList] = await Promise.all([
      stancesRepository.listProposalsForDecision(context.workspace, decision.id),
      stancesRepository.listStancesForDecision(context.workspace, decision.id, {
        ...(input.optionId ? { optionId: input.optionId } : {}),
        ...(input.optionVersion !== undefined ? { optionVersion: input.optionVersion } : {}),
        includeHistory: Boolean(input.includeHistory),
      }),
      projectRecordsRepository.listOptions(context.workspace, decision.id),
    ]);

    const optionTitleMap = new Map(optionsList.map((o) => [o.id, o.title]));
    const readableProposalIds = new Set<string>();
    const visibleProposals: StoredDecisionStanceProposal[] = [];

    for (const prop of rawProposals) {
      if (input.sourceKind && prop.sourceKind !== input.sourceKind) continue;
      if (input.sourceId && prop.sourceId !== input.sourceId.trim()) continue;
      const readableSource = await canReadSource(context, prop.sourceKind, prop.sourceId, prop.anchor);
      if (!readableSource) continue;
      readableProposalIds.add(prop.id);
      visibleProposals.push(prop);
    }

    // Strict fail-closed dual-read privacy check on EVERY stance (never defaults to true!).
    const visibleAll: StoredDecisionStance[] = [];
    for (const st of rawStances) {
      if (st.proposalId) {
        if (!readableProposalIds.has(st.proposalId)) continue;
      } else if (hasSource) {
        continue;
      } else {
        if (!(await canReadAnchor(context, st.anchor))) continue;
      }
      visibleAll.push(st);
    }

    const activeVisible = visibleAll.filter((s) => s.validTo === undefined && s.supersededAt === undefined);
    const userIds = [
      ...visibleProposals.map((p) => p.proposedBy),
      ...visibleAll.map((s) => s.userId),
    ];
    const [names, { deciders }] = await Promise.all([
      resolveNames(context.workspace, userIds),
      resolveDecisionRights(context, decision),
    ]);

    return {
      decisionId: decision.id,
      decisionState: decision.state,
      proposals: visibleProposals.map((p) =>
        formatProposalView(p, {
          decisionQuestion: decision.question,
          optionTitle: optionTitleMap.get(p.optionId),
          names,
        }),
      ),
      stances: activeVisible.map((s) => formatStanceView(s, names)),
      ...(input.includeHistory ? { history: visibleAll.map((s) => formatStanceView(s, names)) } : {}),
      deciders,
      deciderNotice: formatDeciderNotice(deciders),
    };
  }

  /**
   * Lists visible linked proposals for a single UI container (one Chat conversation, one Office file,
   * one Minutes summary, or one Decision) so ordinary items render NOTHING new without N+1 requests.
   * Validates single-container `sourcePrefix` and enforces live container + dual-read permissions.
   */
  async function listProposalsForContainer(
    context: ExecutionContext,
    input: { sourceKind: StanceProposalSourceKind; sourcePrefix?: string; sourceId?: string; decisionId?: string },
  ): Promise<DecisionStanceProposalView[]> {
    await assertActiveMember(context);

    let raw: StoredDecisionStanceProposal[];
    if (input.decisionId) {
      const dec = await projectRecordsRepository.getDecision(context.workspace, input.decisionId);
      if (!dec || !(await canReadDecisionWithRights(context, dec))) return [];
      raw = await stancesRepository.listProposalsForDecision(context.workspace, dec.id);
    } else if (input.sourceId) {
      raw = await stancesRepository.listProposalsBySource(context.workspace, input.sourceKind, input.sourceId);
    } else if (input.sourcePrefix) {
      if (!SINGLE_CONTAINER_PREFIX_RE.test(input.sourcePrefix)) {
        throw new WorkspaceError(
          "invalid_input",
          "sourcePrefix must identify a single container and end with ':'.",
        );
      }
      const containerId = input.sourcePrefix.slice(0, -1);
      if (!(await canReadContainer(context, input.sourceKind, containerId))) {
        return [];
      }
      raw = await stancesRepository.listProposalsBySourcePrefix(context.workspace, input.sourceKind, input.sourcePrefix);
    } else {
      return [];
    }

    const out: DecisionStanceProposalView[] = [];
    for (const prop of raw) {
      const dec = await projectRecordsRepository.getDecision(context.workspace, prop.decisionId);
      if (!dec || !(await canReadDecisionWithRights(context, dec))) continue;
      const readableSource = await canReadSource(context, prop.sourceKind, prop.sourceId, prop.anchor);
      if (!readableSource) continue;
      const opt = await projectRecordsRepository.getOption(context.workspace, prop.optionId);
      out.push(
        formatProposalView(prop, {
          decisionQuestion: dec.question,
          optionTitle: opt?.title,
        }),
      );
    }
    return out;
  }

  /**
   * Aggregate stance measures under S.1 minimum group size (DEC-BP-115, DEC-AT-113):
   * computes `proposalsWithStancesRate` and `medianHoursFromProposalToDecision`.
   * STRICTLY NEVER returns per-person counts, user IDs, or individual stance history,
   * and strictly filters both proposals and stances by `decisionTypeId` and `departmentId`.
   */
  async function getMeasures(
    context: ExecutionContext,
    input: StanceMeasuresInput = {},
  ): Promise<DecisionStanceMeasuresResult> {
    await assertActiveMember(context);

    const fromMs = input.from ? Date.parse(input.from) : undefined;
    const toMs = input.to ? Date.parse(input.to) : undefined;
    if (input.from && !Number.isFinite(fromMs)) {
      throw new WorkspaceError("invalid_input", "from must be a valid ISO-8601 timestamp.");
    }
    if (input.to && !Number.isFinite(toMs)) {
      throw new WorkspaceError("invalid_input", "to must be a valid ISO-8601 timestamp.");
    }

    const [allProposals, allStances, minGroupSize] = await Promise.all([
      stancesRepository.listAllProposals(context.workspace, {
        ...(fromMs !== undefined ? { from: fromMs } : {}),
        ...(toMs !== undefined ? { to: toMs } : {}),
      }),
      stancesRepository.listAllStances(context.workspace, {
        ...(fromMs !== undefined ? { from: fromMs } : {}),
        ...(toMs !== undefined ? { to: toMs } : {}),
      }),
      getMinimumGroupSize(options.minimumGroupSize?.(), context.workspace),
    ]);

    const decisionCache = new Map<string, StoredDecision | undefined>();
    const loadDecision = async (id: string) => {
      if (!decisionCache.has(id)) {
        decisionCache.set(id, await projectRecordsRepository.getDecision(context.workspace, id));
      }
      return decisionCache.get(id);
    };

    const matchesFilters = (dec: StoredDecision | undefined): dec is StoredDecision => {
      if (!dec) return false;
      if (input.decisionTypeId && dec.typeId !== input.decisionTypeId) return false;
      if (input.departmentId && dec.departmentId !== input.departmentId) return false;
      return true;
    };

    const matchingProposals: StoredDecisionStanceProposal[] = [];
    const cohortPeople = new Set<string>();

    for (const prop of allProposals) {
      const dec = await loadDecision(prop.decisionId);
      if (!matchesFilters(dec)) continue;
      matchingProposals.push(prop);
      if (prop.proposedBy) cohortPeople.add(prop.proposedBy);
    }

    const stancesByProposal = new Set<string>();
    const stancesByOptionKey = new Set<string>();
    for (const st of allStances) {
      const dec = await loadDecision(st.decisionId);
      if (!matchesFilters(dec)) continue;
      if (st.userId) cohortPeople.add(st.userId);
      if (st.proposalId) stancesByProposal.add(st.proposalId);
      stancesByOptionKey.add(`${st.decisionId}:${st.optionId}:${st.optionVersion}`);
    }

    let proposalsWithStances = 0;
    const decisionHours: number[] = [];
    for (const prop of matchingProposals) {
      const key = `${prop.decisionId}:${prop.optionId}:${prop.optionVersion}`;
      if (stancesByProposal.has(prop.id) || stancesByOptionKey.has(key)) {
        proposalsWithStances += 1;
      }
      const dec = await loadDecision(prop.decisionId);
      if (dec?.decidedAt) {
        const decidedMs = Date.parse(dec.decidedAt);
        if (Number.isFinite(decidedMs) && decidedMs >= prop.proposedAt) {
          decisionHours.push((decidedMs - prop.proposedAt) / 3_600_000);
        }
      }
    }

    const totalProposals = matchingProposals.length;
    const proposalsWithStancesRate =
      totalProposals > 0 ? Number((proposalsWithStances / totalProposals).toFixed(4)) : 0;

    return suppressSmallGroup(cohortPeople.size, minGroupSize, {
      totalProposals,
      proposalsWithStances,
      proposalsWithStancesRate,
      decidedProposalsCount: decisionHours.length,
      medianHoursFromProposalToDecision: medianOf(decisionHours),
    });
  }

  return {
    proposeStance,
    setStance,
    withdrawStance,
    listStances,
    listProposalsForContainer,
    getMeasures,
  };
}

export type DecisionStanceService = ReturnType<typeof createDecisionStanceService>;
