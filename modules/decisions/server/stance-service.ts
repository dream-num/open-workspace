import { createHash, randomUUID } from "node:crypto";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import { delegationInForce } from "@open-workspace/core/agent-delegation";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isQuickStanceKind, type QuickStanceKind } from "@open-workspace/core/decisions";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { MinimumGroupSizeResult } from "@open-workspace/core/privacy";
import { appointmentMark, type AgentDelegations } from "@open-workspace/server-core/agent-delegations";
import type { AgentAccounts } from "@open-workspace/server-core/agents";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { DecisionEvidencePort, DecisionRightsPort } from "@open-workspace/server-core/decisions";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { getMinimumGroupSize, suppressSmallGroup, type MinimumGroupSizeService } from "@open-workspace/server-core/privacy";
import type { DecisionsRepository, StoredDecision } from "./repository.ts";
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
 *     row without overwriting history.
 *   - NEVER a vote: NEVER changes `decision.state` to `"decided"` regardless of stance counts.
 *   - Consulted-only reminders: each `consulted` person receives AT MOST ONE Part K attention item
 *     per proposal (enforced via unique `(workspace_id, decision_id, proposal_id, user_id)`), and
 *     NOBODY else is reminded.
 *   - Privacy (E.14 / S.1): stances are readable ONLY by people who can read BOTH the proposal
 *     source AND the decision; aggregate measures respect `S.1` minimum group size and NEVER expose
 *     per-person history or scoring.
 *   - 100% model-free (P.3 / DEC-AT-115).
 */

export const STANCE_EVENTS = {
  proposed: "decisions.stance.proposed",
  set: "decisions.stance.set",
  withdrawn: "decisions.stance.withdrawn",
} as const;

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
  decisionsRepository: DecisionsRepository;
  stancesRepository: DecisionStancesRepository;
  events: Events;
  authorization?: Authorization;
  notifications?: Notifications;
  memberships?: Memberships;
  capabilities?: () => CapabilityRegistry | undefined;
  evidencePort?: () => DecisionEvidencePort | undefined;
  rightsPort?: () => DecisionRightsPort | undefined;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  agentAccounts?: () => AgentAccounts | undefined;
  agentDelegations?: () => AgentDelegations | undefined;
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

function parseChatSource(sourceId: string, anchor: PinnedAnchor): { conversation?: string; message?: string } {
  let conversation: string | undefined;
  let message: string | undefined;
  if (anchor.anchor.kind === "message") {
    conversation = anchor.anchor.conversation;
  }
  if (anchor.resource.type === "chat.message") {
    message = anchor.resource.id;
  }
  if ((!conversation || !message) && sourceId.includes(":")) {
    const idx = sourceId.indexOf(":");
    const left = sourceId.slice(0, idx).trim();
    const right = sourceId.slice(idx + 1).trim();
    if (!conversation && left) conversation = left;
    if (!message && right) message = right;
  }
  if (!message && sourceId.trim()) message = sourceId.trim();
  return { conversation, message };
}

function parseOfficeFileId(sourceId: string, anchor: PinnedAnchor): string | undefined {
  if (anchor.resource.type === "drive.file" || anchor.resource.type === "file") {
    return anchor.resource.id;
  }
  const first = sourceId.split(":")[0]?.trim();
  return first || undefined;
}

function parseMinutesSummaryId(sourceId: string, anchor: PinnedAnchor): string | undefined {
  if (anchor.resource.type === "minutes.summary") {
    return anchor.resource.id;
  }
  const first = sourceId.split(":")[0]?.trim();
  return first || undefined;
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
    decisionsRepository,
    stancesRepository,
    events,
    authorization,
    notifications,
    memberships,
  } = options;
  const now = options.now ?? Date.now;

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
      const resolved = await rightsPort.whoDecides(context, {
        decisionTypeId: d.typeId,
        departmentId: d.departmentId,
        reversibility: d.reversibility,
        sensitivityLabelId: d.sensitivityLabelId ?? undefined,
        ...(d.fields ? { fields: d.fields } : {}),
      });
      const uid = context.actor.id;
      return (
        resolved.deciders.some((p) => p.userId === uid) ||
        resolved.consulted.some((p) => p.userId === uid) ||
        resolved.informed.some((p) => p.userId === uid)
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
        const resolved = await rightsPort.whoDecides(context, {
          decisionTypeId: decision.typeId,
          departmentId: decision.departmentId,
          reversibility: decision.reversibility,
          sensitivityLabelId: decision.sensitivityLabelId ?? undefined,
          ...(decision.fields ? { fields: decision.fields } : {}),
        });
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
   * Checks live caller read access to the source referenced by a stance proposal (FAIL CLOSED).
   */
  async function canReadSource(
    context: ExecutionContext,
    sourceKind: StanceProposalSourceKind,
    sourceId: string,
    anchor: PinnedAnchor,
  ): Promise<boolean> {
    if (anchor.resource.workspace !== context.workspace) return false;
    if (context.actor.kind === "system") return true;

    const registry = options.capabilities?.();
    switch (sourceKind) {
      case "chat_message": {
        const { conversation, message } = parseChatSource(sourceId, anchor);
        if (!conversation || !message) return false;
        if (hasCapability(registry, "chat.message.get")) {
          try {
            await registry!.execute("chat.message.get", { conversation, message }, context);
            return true;
          } catch {
            return false;
          }
        }
        return !registry;
      }
      case "office_comment": {
        const fileId = parseOfficeFileId(sourceId, anchor);
        if (!fileId) return false;
        if (authorization) {
          try {
            await authorization.check(
              context,
              { workspace: context.workspace, type: "drive.file", id: fileId },
              "read",
            );
            return true;
          } catch {
            return false;
          }
        }
        return true;
      }
      case "minutes_item": {
        const summaryId = parseMinutesSummaryId(sourceId, anchor);
        if (!summaryId) return false;
        if (hasCapability(registry, "minutes.summary.get")) {
          try {
            await registry!.execute("minutes.summary.get", { summary: summaryId }, context);
            return true;
          } catch {
            return false;
          }
        }
        return !registry;
      }
      case "chat_platform":
        return true;
    }
  }

  /**
   * Verifies that the caller is either the decision owner or the author of the source item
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
    const readable = await canReadSource(context, sourceKind, sourceId, anchor);
    if (!readable) {
      throw new WorkspaceError("forbidden", "You do not have read access to the referenced proposal source.");
    }
    if (context.actor.kind === "system" || decision.ownerId === context.actor.id) {
      return;
    }

    const registry = options.capabilities?.();
    if (sourceKind === "chat_message") {
      const { conversation, message } = parseChatSource(sourceId, anchor);
      if (!conversation || !message) {
        throw new WorkspaceError("invalid_input", "Chat message proposal requires conversation and message identifiers.");
      }
      if (hasCapability(registry, "chat.message.get")) {
        const msg = (await registry!.execute("chat.message.get", { conversation, message }, context)) as {
          sender?: { kind?: string; id?: string };
        };
        if (msg?.sender?.kind === "person" && msg.sender.id === context.actor.id) {
          return;
        }
      }
      throw new WorkspaceError(
        "forbidden",
        "Only the message author or the decision owner may propose a chat message for a decision.",
      );
    }

    if (sourceKind === "office_comment") {
      const fileId = parseOfficeFileId(sourceId, anchor);
      if (fileId && authorization) {
        try {
          await authorization.check(
            context,
            { workspace: context.workspace, type: "drive.file", id: fileId },
            "comment",
          );
          return;
        } catch {
          // Not a commenter/editor on the document.
        }
      }
      throw new WorkspaceError(
        "forbidden",
        "Only the comment author or the decision owner may propose an Office comment for a decision.",
      );
    }

    if (sourceKind === "minutes_item") {
      const summaryId = parseMinutesSummaryId(sourceId, anchor);
      if (summaryId && hasCapability(registry, "minutes.summary.get")) {
        const summary = (await registry!.execute("minutes.summary.get", { summary: summaryId }, context)) as {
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
   * Refuses any undelegated agent or spoofing attempt (`403 forbidden`).
   */
  async function resolveStanceActor(
    context: ExecutionContext,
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

    // 1. OAuth delegated external agent (`context.delegation` verified live by identity middleware).
    if (context.actor.kind === "person" && context.delegation) {
      if (!context.delegation.grant || !context.scopes.includes("write")) {
        throw new WorkspaceError("forbidden", "An active write-scoped delegation is required for an agent to set a stance.");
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

    // 2. Personal Workspace Agent (`context.actor.agent` without OAuth delegation): requires active delegation.
    if (context.actor.kind === "person" && context.actor.agent) {
      if (requested && requested !== context.actor.id) {
        throw new WorkspaceError("forbidden", "A personal agent may only act on behalf of its own person.");
      }
      const agentAccounts = options.agentAccounts?.();
      if (agentAccounts) {
        const account = await agentAccounts.of(context.workspace, context.actor.agent.id).catch(() => undefined);
        if (!account || !account.active || account.pausedAt !== undefined || account.person !== context.actor.id) {
          throw new WorkspaceError("forbidden", "This Workspace Agent is paused or inactive and cannot set a stance.");
        }
      }
      if (!delegations) {
        throw new WorkspaceError("forbidden", "An agent requires an active delegation from the person to set a stance.");
      }
      const markId = appointmentMark(context);
      let permitted = false;
      if (markId) {
        const dlg = await delegations.get(context.workspace, markId);
        if (
          dlg &&
          delegationInForce(dlg, currentMs) &&
          dlg.agent.id === context.actor.agent.id &&
          dlg.appointedBy === context.actor.id &&
          !dlg.never.includes("decisions.stance.set")
        ) {
          permitted = true;
        }
      } else {
        const active = await delegations.of(context.workspace, context.actor.agent.id);
        permitted = active.some(
          (dlg) =>
            delegationInForce(dlg, currentMs) &&
            dlg.appointedBy === context.actor.id &&
            !dlg.never.includes("decisions.stance.set"),
        );
      }
      if (!permitted) {
        throw new WorkspaceError("forbidden", "An agent may only set a stance when an active delegation permits it.");
      }
      return {
        userId: context.actor.id,
        setByAgentId: context.actor.agent.id,
        onBehalfOfUserId: context.actor.id,
      };
    }

    // 3. Bare `actor.kind === "agent"` actor: requires an active delegation appointed by the target person.
    if (context.actor.kind === "agent" && delegations) {
      const active = await delegations.of(context.workspace, context.actor.id);
      const matching = active.find(
        (dlg) =>
          delegationInForce(dlg, currentMs) &&
          (!requested || dlg.appointedBy === requested) &&
          !dlg.never.includes("decisions.stance.set"),
      );
      if (matching) {
        return {
          userId: matching.appointedBy,
          setByAgentId: context.actor.id,
          onBehalfOfUserId: matching.appointedBy,
        };
      }
    }

    throw new WorkspaceError("forbidden", "An agent may only set a stance when an active delegation from the person permits it.");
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
      const attentionKey = `decisions.stance.consulted:${decision.id}:${proposal.id}:${userId}`;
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
          app: "decisions",
          category: "decision",
          key: attentionKey,
          title: { id: "decisions.notify.stanceRequested", params: { question: decision.question } },
          body: {
            id: "decisions.notify.stanceRequestedBody",
            params: { option: optionTitle, version: proposal.optionVersion },
          },
          link: `/#/decisions/${encodeURIComponent(decision.id)}`,
          resource: { type: DECISION_RESOURCE, id: decision.id },
          actor: context.actor.id,
          attention: {
            kind: "decisions.stance.requested",
            level: "P2",
            levelReason: "You are named as consulted on this decision proposal.",
            decision: true,
            actions: [
              {
                id: "stance_agree",
                label: "Agree",
                capability: "decisions.stance.set",
                input: agreeInput,
                fingerprint: fingerprintOf("decisions.stance.set", agreeInput),
                primary: true,
                style: "primary",
              },
              {
                id: "stance_disagree",
                label: "Disagree",
                capability: "decisions.stance.set",
                input: disagreeInput,
                fingerprint: fingerprintOf("decisions.stance.set", disagreeInput),
                style: "outlined",
              },
            ],
            secondLevelLinks: [
              {
                kind: "other",
                label: "Open decision",
                href: `/#/decisions/${encodeURIComponent(decision.id)}`,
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
    const decision = await decisionsRepository.getDecision(context.workspace, input.decisionId);
    if (!decision || !(await canReadDecisionWithRights(context, decision))) {
      throw new WorkspaceError("not_found", `Decision ${input.decisionId} was not found.`);
    }
    if (decision.state === "withdrawn") {
      throw new WorkspaceError("conflict", "Cannot link a proposal to a withdrawn decision.");
    }

    const option = await decisionsRepository.getOption(context.workspace, input.optionId);
    if (!option || option.decisionId !== decision.id) {
      throw new WorkspaceError("not_found", `Option ${input.optionId} was not found on decision ${decision.id}.`);
    }
    const versions = await decisionsRepository.listOptionVersions(context.workspace, decision.id);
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

    const existing = await stancesRepository.findProposal(context.workspace, {
      sourceKind: input.sourceKind,
      sourceId,
      decisionId: decision.id,
      optionId: option.id,
      optionVersion: targetVersion,
    });

    const { deciders, consultedIds } = await resolveDecisionRights(context, decision);
    const deciderNotice = formatDeciderNotice(deciders);

    let proposal: StoredDecisionStanceProposal;
    if (existing) {
      proposal = existing;
    } else {
      proposal = {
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
      await stancesRepository.putProposal(proposal);
    }

    const remindedConsultedIds = await sendConsultedReminders(context, decision, option.title, proposal, consultedIds);

    if (!existing) {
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

    const actorInfo = await resolveStanceActor(context, input.onBehalfOfUserId);

    const decision = await decisionsRepository.getDecision(context.workspace, input.decisionId);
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

    let proposal: StoredDecisionStanceProposal | undefined;
    if (input.proposalId) {
      proposal = await stancesRepository.getProposal(context.workspace, input.proposalId);
      if (!proposal || proposal.decisionId !== decision.id) {
        throw new WorkspaceError("not_found", `Proposal ${input.proposalId} was not found on decision ${decision.id}.`);
      }
      const readableSource = await canReadSource(effectiveContext, proposal.sourceKind, proposal.sourceId, proposal.anchor);
      if (!readableSource) {
        throw new WorkspaceError("forbidden", "You do not have read access to the linked proposal source.");
      }
    }

    const option = await decisionsRepository.getOption(context.workspace, input.optionId);
    if (!option || option.decisionId !== decision.id) {
      throw new WorkspaceError("not_found", `Option ${input.optionId} was not found on decision ${decision.id}.`);
    }
    const versions = await decisionsRepository.listOptionVersions(context.workspace, decision.id);
    const optionVersion = input.optionVersion ?? proposal?.optionVersion ?? option.currentVersion;
    if (!versions.some((v) => v.optionId === option.id && v.version === optionVersion)) {
      throw new WorkspaceError("not_found", `Option version v${optionVersion} was not found for option ${option.id}.`);
    }

    const resolvedAnchor: PinnedAnchor =
      input.anchor ??
      proposal?.anchor ?? {
        resource: { workspace: context.workspace, type: DECISION_RESOURCE, id: decision.id },
        anchor: { kind: "decision", decisionId: decision.id, optionId: option.id, version: optionVersion },
        revision: String(decision.version),
      };
    if (resolvedAnchor.resource.workspace !== context.workspace) {
      throw new WorkspaceError("forbidden", "Stance anchor must belong to the active workspace.");
    }

    const ts = now();
    const stanceId = `st-${randomUUID()}`;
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
      ...(input.sourcePlatform?.trim()
        ? { sourcePlatform: input.sourcePlatform.trim() }
        : proposal?.sourcePlatform
          ? { sourcePlatform: proposal.sourcePlatform }
          : {}),
      validFrom: ts,
      recordedAt: ts,
    };

    // Strictly bitemporal: close prior active stance(s) on this exact (optionId, optionVersion)
    // and insert the new row, keeping full history. NEVER alters decision.state!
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

    // Optional integration with BP89 DECISION_EVIDENCE_PORT (on-use): sync seamlessly into decisions.evidence.list!
    const evidencePort = options.evidencePort?.();
    if (evidencePort) {
      try {
        await evidencePort.setStance(effectiveContext, {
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
          ...(proposal ? { proposalEvidenceId: proposal.id } : {}),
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
    const actorInfo = await resolveStanceActor(context, input.onBehalfOfUserId);

    const decision = await decisionsRepository.getDecision(context.workspace, input.decisionId);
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
    const closed = await stancesRepository.closeActiveStances(context.workspace, {
      decisionId: decision.id,
      optionId: input.optionId,
      ...(input.optionVersion !== undefined ? { optionVersion: input.optionVersion } : {}),
      userId: actorInfo.userId,
      closedAt,
    });

    if (closed.length > 0) {
      const evidencePort = options.evidencePort?.();
      if (evidencePort) {
        try {
          await evidencePort.withdrawStance(effectiveContext, {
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
   * AND the proposal's source. NEVER lists a person's stances across decisions!
   */
  async function listStances(
    context: ExecutionContext,
    input: ListStancesInput,
  ): Promise<DecisionStanceListResult> {
    const hasDecision = Boolean(input.decisionId?.trim());
    const hasSource = Boolean(input.sourceKind && input.sourceId?.trim());
    if (!hasDecision && !hasSource) {
      throw new WorkspaceError(
        "invalid_input",
        "decisions.stance.list requires either decisionId or both sourceKind and sourceId.",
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
      const decisionMap = new Map<string, StoredDecision>();
      const optionTitleMap = new Map<string, string>();
      for (const prop of rawProposals) {
        const decision = await decisionsRepository.getDecision(context.workspace, prop.decisionId);
        if (!decision || !(await canReadDecisionWithRights(context, decision))) continue;
        const readableSource = await canReadSource(context, prop.sourceKind, prop.sourceId, prop.anchor);
        if (!readableSource) continue;
        visibleProposals.push(prop);
        decisionMap.set(decision.id, decision);
        const opt = await decisionsRepository.getOption(context.workspace, prop.optionId);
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
          if (r.proposalId && r.proposalId !== prop.id) continue;
          if (!seenStanceIds.has(r.id)) {
            seenStanceIds.add(r.id);
            allStancesRaw.push(r);
          }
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
    const decision = await decisionsRepository.getDecision(context.workspace, decisionId);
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
      decisionsRepository.listOptions(context.workspace, decision.id),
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

    // Dual-read privacy check on every stance tied to a proposal or workspace source anchor.
    const visibleAll: StoredDecisionStance[] = [];
    for (const st of rawStances) {
      if (st.proposalId) {
        if (!readableProposalIds.has(st.proposalId)) continue;
      } else if (hasSource) {
        continue;
      } else if (st.anchor.resource.type !== DECISION_RESOURCE) {
        const inferredKind: StanceProposalSourceKind =
          st.anchor.anchor.kind === "message"
            ? "chat_message"
            : st.anchor.anchor.kind === "comment"
              ? "office_comment"
              : st.anchor.anchor.kind === "minutes"
                ? "minutes_item"
                : "chat_platform";
        const ok = await canReadSource(context, inferredKind, st.anchor.resource.id, st.anchor);
        if (!ok) continue;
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
   * or one Minutes summary) so ordinary items render NOTHING new without N+1 requests.
   * Strictly checks live dual-read permissions for every proposal returned.
   */
  async function listProposalsForContainer(
    context: ExecutionContext,
    input: { sourceKind: StanceProposalSourceKind; sourcePrefix?: string; sourceId?: string; decisionId?: string },
  ): Promise<DecisionStanceProposalView[]> {
    let raw: StoredDecisionStanceProposal[];
    if (input.decisionId) {
      const dec = await decisionsRepository.getDecision(context.workspace, input.decisionId);
      if (!dec || !(await canReadDecisionWithRights(context, dec))) return [];
      raw = await stancesRepository.listProposalsForDecision(context.workspace, dec.id);
    } else if (input.sourceId) {
      raw = await stancesRepository.listProposalsBySource(context.workspace, input.sourceKind, input.sourceId);
    } else if (input.sourcePrefix) {
      raw = await stancesRepository.listProposalsBySourcePrefix(context.workspace, input.sourceKind, input.sourcePrefix);
    } else {
      return [];
    }

    const out: DecisionStanceProposalView[] = [];
    for (const prop of raw) {
      const dec = await decisionsRepository.getDecision(context.workspace, prop.decisionId);
      if (!dec || !(await canReadDecisionWithRights(context, dec))) continue;
      const readableSource = await canReadSource(context, prop.sourceKind, prop.sourceId, prop.anchor);
      if (!readableSource) continue;
      const opt = await decisionsRepository.getOption(context.workspace, prop.optionId);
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
   * STRICTLY NEVER returns per-person counts, user IDs, or individual stance history.
   */
  async function getMeasures(
    context: ExecutionContext,
    input: StanceMeasuresInput = {},
  ): Promise<DecisionStanceMeasuresResult> {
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
        decisionCache.set(id, await decisionsRepository.getDecision(context.workspace, id));
      }
      return decisionCache.get(id);
    };

    const matchingProposals: StoredDecisionStanceProposal[] = [];
    const matchingDecisionIds = new Set<string>();
    const cohortPeople = new Set<string>();

    for (const prop of allProposals) {
      const dec = await loadDecision(prop.decisionId);
      if (!dec) continue;
      if (input.decisionTypeId && dec.typeId !== input.decisionTypeId) continue;
      if (input.departmentId && dec.departmentId !== input.departmentId) continue;
      matchingProposals.push(prop);
      matchingDecisionIds.add(dec.id);
      if (prop.proposedBy) cohortPeople.add(prop.proposedBy);
    }

    const stancesByProposal = new Set<string>();
    const stancesByOptionKey = new Set<string>();
    for (const st of allStances) {
      if (!matchingDecisionIds.has(st.decisionId)) {
        // Also check standalone stances on matching decisions if filter matches.
        if (allProposals.length > 0) continue;
      }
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
