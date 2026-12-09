import { randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  classifyRecommendationAdoption,
  DECISION_EVENTS,
  type AgentDecisionMode,
  type DecisionRecommendation,
  type DecisionRecord,
  type DecisionScope,
  type DecisionState,
} from "@open-workspace/core/decisions";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isUnrestrictedOrgAdmin, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type {
  DecisionRightsPort,
  DecisionRightsQuery,
  ResolvedDecisionRights,
} from "@open-workspace/server-core/decisions";
import type { Events } from "@open-workspace/server-core/events";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { PendingChangesPort } from "@open-workspace/server-core/pending-changes";
import { scanOutsideContent } from "@open-workspace/server-core/prompt-injection";
import type { DecisionsRepository, StoredDecision, StoredDecisionAction } from "./repository.ts";
import { DECISION_RESOURCE } from "./service.ts";

/*
 * Delegated Agent Decisions Service (BP74; Part Z.3a, ADR 0086, Part N.5, AGP-052;
 * DEC-BP-022, DEC-BP-023, DEC-BP-AT-07a).
 *
 * Kept in its own dedicated module file beside `service.ts` for clean separation from Wave 2 siblings.
 * Enforces:
 *   1. Outside-content exclusion (Part N.5): untrusted external mail/webhooks/outside sources NEVER trigger
 *      an agent decision (hard 403 refusal + audit + usage record).
 *   2. AX1 delegation & limit checking: agent must act under an active delegation from an authorized decider;
 *      claims exceeding the member's delegation limit are refused as a decision and recorded strictly as a
 *      recommendation (`mode: "recommended_only"`, decision stays `"ready"`).
 *   3. `agentDecision: "not_allowed"` -> recommendation only (`"ready"`).
 *   4. `agentDecision: "with_review"` -> creates a BP60 pending change (`PENDING_CHANGES_PORT`), blocks
 *      agent self-confirmation (`AGP-052`), and lets the delegating human confirm or decline in one click.
 *   5. `agentDecision: "without_review"` -> enforces maxAmount/field bounds + atomic daily cap counter in
 *      `modules/authorization`, marks `"Decided by an agent without review"`, lists under unreviewed agent
 *      decisions, and supports one-click human reopen within the configured review window.
 */

const PRE_DECISION_STATES = new Set<DecisionState>(["open", "preparing", "ready"]);
const DEFAULT_REOPEN_DAYS = 14;

const OUTSIDE_CONTENT_SOURCE_KINDS = new Set([
  "external_mail",
  "inbound_mail",
  "outside_mail",
  "mail_inbound",
  "external_email",
  "webhook",
  "web_search",
  "external_web",
  "outside_record",
  "external_chat",
  "untrusted_upload",
  "outside_content",
]);

export interface PendingAgentDecisionRecord {
  pendingChangeId: string;
  status: "pending" | "confirmed" | "declined";
  optionId: string;
  optionTitle: string;
  optionVersion: number | null;
  agentId: string;
  delegationId: string;
  delegatingUserId: string;
  matchedRuleIds: string[];
  effectiveRightsSummary: string;
  briefId?: string;
  briefSummary?: string;
  rationale?: string;
  conditions: string[];
  scope: DecisionScope;
  amount?: number;
  currency?: string;
  proposedAt: string;
  reviewedBy?: string;
  reviewedAt?: string;
  declineReason?: string;
}

export interface AgentDecideInput {
  decisionId: string;
  optionId: string;
  optionVersion?: number;
  delegationId?: string;
  onBehalfOf?: string;
  agentId?: string;
  rationale?: string;
  briefId?: string;
  briefSummary?: string;
  conditions?: string[];
  scope?: DecisionScope;
  amount?: number;
  currency?: string;
  outsideContent?: boolean;
  sourceKind?: string;
  sourceText?: string;
  triggerMaterialIds?: string[];
}

export interface AgentDecideResult {
  outcome: "recommended_only" | "pending_review" | "decided";
  mode: "recommended_only" | "with_review" | "without_review";
  decision: DecisionRecord;
  pendingChangeId?: string;
  recommendation?: DecisionRecommendation;
  badge?: string;
  reason?: string;
  usedToday?: number;
  dailyCap?: number;
  reopenUntil?: string;
  effectiveRights: ResolvedDecisionRights;
}

export interface ReviewAgentDecisionInput {
  decisionId: string;
  action: "confirm" | "decline";
  rationale?: string;
  note?: string;
}

export interface ReopenAgentDecisionInput {
  decisionId: string;
  reason?: string;
}

export interface AgentDecisionServiceOptions {
  repository: DecisionsRepository;
  events: Events;
  decisionRights: () => DecisionRightsPort | undefined;
  pendingChanges: () => PendingChangesPort | undefined;
  adminPrivileges: () => AdminPrivilegeService | undefined;
  notifications?: Notifications;
  audit?: AuditRepository;
  hydrateDecision: (context: ExecutionContext, stored: StoredDecision) => Promise<DecisionRecord>;
  now?: () => number;
}

function uniqueStrings(values: readonly string[] | undefined): string[] {
  if (!values?.length) return [];
  return [...new Set(values.map((v) => v.trim()).filter(Boolean))];
}

function isAgentOrProgramContext(context: ExecutionContext): boolean {
  if (context.delegation) return true;
  if (context.actor.kind === "agent" || context.actor.kind === "service") return true;
  if (context.actor.agent) return true;
  if (context.channel === "mcp" || context.channel === "automation") return true;
  return false;
}

function readPendingAgentDecision(stored: StoredDecision): PendingAgentDecisionRecord | undefined {
  const raw = stored.fields?.pendingAgentDecision;
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Partial<PendingAgentDecisionRecord>;
  if (!rec.pendingChangeId || !rec.agentId || !rec.delegationId || !rec.delegatingUserId || !rec.optionId) {
    return undefined;
  }
  return rec as PendingAgentDecisionRecord;
}

function checkRuleFieldBounds(
  bounds: Record<string, unknown> | undefined,
  fields: Record<string, unknown> | undefined,
): { ok: boolean; reason?: string } {
  if (!bounds || !Object.keys(bounds).length) return { ok: true };
  for (const [key, limit] of Object.entries(bounds)) {
    const actual = fields?.[key];
    if (limit !== null && typeof limit === "object" && !Array.isArray(limit)) {
      const obj = limit as Record<string, unknown>;
      if (typeof obj.max === "number") {
        const n = Number(actual);
        if (!Number.isFinite(n) || n > obj.max) {
          return { ok: false, reason: `Field '${key}' (${String(actual)}) exceeds without_review bound ${obj.max}.` };
        }
      }
      if (typeof obj.min === "number") {
        const n = Number(actual);
        if (!Number.isFinite(n) || n < obj.min) {
          return { ok: false, reason: `Field '${key}' (${String(actual)}) is below without_review bound ${obj.min}.` };
        }
      }
      if (Array.isArray(obj.allowed) && obj.allowed.length > 0 && !obj.allowed.includes(actual)) {
        return { ok: false, reason: `Field '${key}' (${String(actual)}) is outside without_review allowed values.` };
      }
    } else if (typeof limit === "number") {
      const n = Number(actual);
      if (actual !== undefined && (!Number.isFinite(n) || n > limit)) {
        return { ok: false, reason: `Field '${key}' (${String(actual)}) exceeds without_review limit ${limit}.` };
      }
    } else if (Array.isArray(limit) && limit.length > 0 && !limit.includes(actual)) {
      return { ok: false, reason: `Field '${key}' (${String(actual)}) is outside without_review allowed values.` };
    }
  }
  return { ok: true };
}

export function createAgentDecisionService(options: AgentDecisionServiceOptions) {
  const { repository, events, decisionRights, pendingChanges, adminPrivileges, notifications, audit, hydrateDecision } = options;
  const clock = options.now ?? Date.now;

  async function recordAudit(
    context: ExecutionContext,
    capability: string,
    outcome: "done" | "forbidden" | "conflict",
    decisionId: string,
    extra: Record<string, unknown>,
  ): Promise<void> {
    if (!audit) return;
    await audit
      .add({
        id: randomUUID(),
        workspace: context.workspace,
        at: clock(),
        actor: context.actor,
        channel: context.channel,
        capability,
        outcome,
        requestId: context.requestId,
        ...(context.delegation ? { delegation: context.delegation } : {}),
        operation: {
          service: "decisions",
          resource: { workspace: context.workspace, type: DECISION_RESOURCE, id: decisionId },
          ...extra,
        },
      })
      .catch(() => undefined);
  }

  function detectOutsideContent(
    input: AgentDecideInput,
    stored: StoredDecision,
    materials: Awaited<ReturnType<DecisionsRepository["listMaterials"]>>,
  ): string | undefined {
    if (input.outsideContent === true) {
      return "Trigger explicitly marked as outside content (Part N.5).";
    }
    const kind = input.sourceKind?.trim().toLowerCase();
    if (kind && OUTSIDE_CONTENT_SOURCE_KINDS.has(kind)) {
      return `Untrusted external source kind '${kind}' cannot trigger an agent decision (Part N.5).`;
    }
    if (stored.fields?.outsideContent === true || stored.fields?.sourceOutsideOrg === true) {
      return "Decision carries untrusted outside-organization content provenance (Part N.5).";
    }
    if (input.triggerMaterialIds?.length) {
      const triggered = materials.filter((m) => input.triggerMaterialIds!.includes(m.id));
      for (const m of triggered) {
        if (m.externalRecord || m.sourceResourceType?.startsWith("outside.") || m.sourceResourceType === "mail.external") {
          return `Material '${m.title}' originates from outside the organization (Part N.5).`;
        }
      }
    }
    const scanText = [input.sourceText, input.briefSummary, input.rationale].filter(Boolean).join("\n");
    if (scanText) {
      const scan = scanOutsideContent(scanText);
      if (scan.flagged) {
        return `Prompt-injection or untrusted outside directive detected (${scan.matchedRules.join(", ")}) (Part N.5).`;
      }
    }
    return undefined;
  }

  async function agentDecide(context: ExecutionContext, input: AgentDecideInput): Promise<AgentDecideResult> {
    const rightsPort = decisionRights();
    if (!rightsPort) {
      throw new WorkspaceError("unavailable", "Unified authorization decision rights service is unavailable.");
    }

    const stored = await repository.getDecision(context.workspace, input.decisionId);
    if (!stored) {
      throw new WorkspaceError("not_found", "Decision not found.");
    }

    const materials = await repository.listMaterials(context.workspace, stored.id);

    // 1. Outside-content exclusion (Part N.5, ADR 0086, DEC-BP-022, DEC-BP-AT-07a): checked FIRST and unconditionally!
    const outsideReason = detectOutsideContent(input, stored, materials);
    if (outsideReason) {
      const actorAgentId =
        context.actor.agent?.id ??
        context.delegation?.client ??
        (context.actor.kind === "agent" ? context.actor.id : input.agentId?.trim() || "unknown-agent");
      const delegatingUser =
        context.actor.kind === "person" ? context.actor.id : input.onBehalfOf?.trim() || stored.ownerId;
      await rightsPort.recordAgentDecisionUsage?.(context, {
        decisionTypeId: stored.typeId ?? "default",
        decisionId: stored.id,
        mode: "refused_outside_content",
        agentId: actorAgentId,
        delegatingUserId: delegatingUser,
        ...(input.delegationId ? { delegationId: input.delegationId } : {}),
        metadata: { reason: outsideReason, sourceKind: input.sourceKind ?? null },
      });
      await recordAudit(context, "decisions.agent.decide", "forbidden", stored.id, {
        reason: "outside_content_excluded",
        detail: outsideReason,
        agentId: actorAgentId,
      });
      throw new WorkspaceError(
        "forbidden",
        `Outside content cannot trigger an agent decision: ${outsideReason}`,
      );
    }

    // 2. Verify calling agent and delegating person identity
    if (!isAgentOrProgramContext(context)) {
      throw new WorkspaceError(
        "forbidden",
        "decisions.agent.decide is reserved for Workspace Agents and delegated outside agents; signed-in people use decisions.decide.",
      );
    }
    if (context.role === "guest" || context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Guests and service accounts cannot execute delegated agent decisions.");
    }

    const agentId =
      context.actor.agent?.id ??
      context.delegation?.client ??
      (context.actor.kind === "agent" ? context.actor.id : input.agentId?.trim());
    if (!agentId) {
      throw new WorkspaceError("forbidden", "Calling agent identity could not be verified.");
    }

    let delegatingUserId: string;
    if (context.actor.kind === "person") {
      if (input.onBehalfOf?.trim() && input.onBehalfOf.trim() !== context.actor.id) {
        throw new WorkspaceError(
          "forbidden",
          "An agent acting under a person's delegation cannot act on behalf of a different user.",
        );
      }
      delegatingUserId = context.actor.id;
    } else {
      const requested = input.onBehalfOf?.trim();
      if (!requested) {
        throw new WorkspaceError("invalid_input", "onBehalfOf is required when invoking as an agent principal.");
      }
      delegatingUserId = requested;
    }

    if (!PRE_DECISION_STATES.has(stored.state)) {
      throw new WorkspaceError(
        "conflict",
        `Cannot decide a decision that is already ${stored.state}; reopen the decision first.`,
      );
    }

    // Validate option and version
    let chosenOptionVersion: number | null = null;
    let optionTitle = "None";
    if (input.optionId !== "none") {
      const opt = await repository.getOption(context.workspace, input.optionId);
      if (!opt || opt.decisionId !== stored.id) {
        throw new WorkspaceError("invalid_input", "Chosen option does not belong to this decision.");
      }
      const versions = (await repository.listOptionVersions(context.workspace, stored.id)).filter(
        (v) => v.optionId === opt.id,
      );
      const targetVersion = input.optionVersion ?? opt.currentVersion;
      if (!versions.some((v) => v.version === targetVersion)) {
        throw new WorkspaceError("invalid_input", `Option version ${targetVersion} does not exist for option ${opt.id}.`);
      }
      chosenOptionVersion = targetVersion;
      optionTitle = opt.title;
    }

    // 3. Resolve unified authorization decision rights for the delegating person
    const amount = input.amount ?? (typeof stored.fields?.amount === "number" ? stored.fields.amount : undefined);
    const currency =
      input.currency?.trim().toUpperCase() ??
      (typeof stored.fields?.currency === "string" ? stored.fields.currency.trim().toUpperCase() : undefined);
    const mergedFields: Record<string, unknown> = {
      ...(stored.fields ?? {}),
      ...(amount !== undefined ? { amount } : {}),
      ...(currency ? { currency } : {}),
    };
    const decisionTypeId = stored.typeId ?? "default";
    const query: DecisionRightsQuery = {
      decisionTypeId,
      departmentId: stored.departmentId,
      ...(amount !== undefined ? { amount } : {}),
      ...(currency ? { currency } : {}),
      ...(stored.sensitivityLabelId ? { sensitivityLabelId: stored.sensitivityLabelId } : {}),
      reversibility: stored.reversibility,
      fields: mergedFields,
      requesterUserId: delegatingUserId,
    };

    const effectiveRights = await rightsPort.whoDecides(context, query);
    const delegatingMayDecide =
      effectiveRights.matchedRuleIds.length > 0
        ? effectiveRights.deciders.some((d) => d.userId === delegatingUserId)
        : stored.deciderIds.length > 0
          ? stored.deciderIds.includes(delegatingUserId)
          : stored.ownerId === delegatingUserId;

    if (!delegatingMayDecide) {
      await recordAudit(context, "decisions.agent.decide", "forbidden", stored.id, {
        reason: "delegating_user_not_decider",
        delegatingUserId,
        agentId,
      });
      throw new WorkspaceError(
        "forbidden",
        `Delegating person is not authorized to decide this decision: ${effectiveRights.explanation}`,
      );
    }

    // 4. Verify active AX1 delegation & limits (DEC-BP-022, DEC-BP-AT-07a)
    if (!rightsPort.checkAgentDelegation) {
      throw new WorkspaceError("unavailable", "Agent decision delegation verification is unavailable.");
    }
    const delegationCheck = await rightsPort.checkAgentDelegation(context, {
      ...(input.delegationId ? { delegationId: input.delegationId } : {}),
      agentId,
      delegatingUserId,
      ...(context.delegation?.grant ? { oauthGrantId: context.delegation.grant } : {}),
      decisionTypeId,
      departmentId: stored.departmentId,
      ...(amount !== undefined ? { amount } : {}),
      ...(currency ? { currency } : {}),
      fields: mergedFields,
    });

    if (!delegationCheck.valid || !delegationCheck.delegation) {
      await recordAudit(context, "decisions.agent.decide", "forbidden", stored.id, {
        reason: "invalid_delegation",
        detail: delegationCheck.reason,
        agentId,
        delegatingUserId,
      });
      throw new WorkspaceError(
        "forbidden",
        delegationCheck.reason ?? "No active AX1 agent decision delegation authorizes this action.",
      );
    }

    const delegation = delegationCheck.delegation;
    const at = clock();
    const isoNow = new Date(at).toISOString();

    const downgradeToRecommendation = async (reason: string): Promise<AgentDecideResult> => {
      const rec: DecisionRecommendation = {
        id: randomUUID(),
        optionId: input.optionId,
        optionVersion: chosenOptionVersion ?? 1,
        by: agentId,
        byKind: "agent",
        onBehalfOf: delegatingUserId,
        whatWouldChangeIt: reason,
        createdAt: isoNow,
      };
      const nextFields: Record<string, unknown> = {
        ...(stored.fields ?? {}),
        ...(amount !== undefined ? { amount } : {}),
        ...(currency ? { currency } : {}),
        ...(input.briefSummary?.trim()
          ? {
              agentBrief: {
                summary: input.briefSummary.trim(),
                aiGenerated: true,
                aiLabel: "AI-generated",
                agentId,
                onBehalfOf: delegatingUserId,
                createdAt: isoNow,
              },
            }
          : {}),
        lastAgentRecommendationOnly: {
          reason,
          agentId,
          delegationId: delegation.id,
          delegatingUserId,
          optionId: input.optionId,
          optionVersion: chosenOptionVersion,
          at: isoNow,
        },
      };
      const nextState: DecisionState = stored.state === "open" || stored.state === "preparing" ? "ready" : stored.state;
      const updated: StoredDecision = {
        ...stored,
        state: nextState,
        recommendations: [...stored.recommendations, rec],
        fields: nextFields,
        version: stored.version + 1,
        updatedAt: at,
      };
      await repository.atomically(async (store) => {
        await store.putDecision(updated);
        await events.publish(
          context,
          DECISION_EVENTS.decisionChanged,
          { id: stored.id, state: updated.state, version: updated.version, fields: ["recommendations"] },
          { subject: stored.id },
        );
      });
      await rightsPort.recordAgentDecisionUsage?.(context, {
        decisionTypeId,
        decisionId: stored.id,
        ...(effectiveRights.matchedRuleIds[0] ? { ruleId: effectiveRights.matchedRuleIds[0] } : {}),
        mode: "recommended_only",
        agentId,
        delegatingUserId,
        delegationId: delegation.id,
        ...(amount !== undefined ? { amount } : {}),
        ...(currency ? { currency } : {}),
        metadata: { reason, optionId: input.optionId },
      });
      await recordAudit(context, "decisions.agent.decide", "done", stored.id, {
        outcome: "recommended_only",
        reason,
        agentId,
        delegationId: delegation.id,
        delegatingUserId,
      });
      return {
        outcome: "recommended_only",
        mode: "recommended_only",
        decision: await hydrateDecision(context, updated),
        recommendation: rec,
        reason,
        effectiveRights,
      };
    };

    // If over member's delegation limit (e.g. 700 > 500 in DEC-BP-AT-07a), refuse as a decision & record ONLY as a recommendation!
    if (delegationCheck.exceededLimit) {
      return downgradeToRecommendation(
        delegationCheck.reason ?? "Request exceeds the member's delegation limit; recorded as a recommendation only.",
      );
    }

    // 5a. agentDecision === "not_allowed" -> recommendation only!
    const effectiveMode: AgentDecisionMode = effectiveRights.agentDecision;
    if (effectiveMode === "not_allowed") {
      return downgradeToRecommendation(
        "Workspace decision rights set agentDecision to 'not_allowed' for this decision; recorded as a recommendation only.",
      );
    }

    // 5b. agentDecision === "with_review" (or delegation restricts to review) -> create BP60 pending change!
    const mustReview = effectiveMode === "with_review" || !delegation.allowWithoutReview;
    if (mustReview) {
      let pendingChangeId = `pc-dec-${randomUUID()}`;
      const pcPort = pendingChanges();
      if (pcPort?.createDecisionPendingChange) {
        const created = await pcPort.createDecisionPendingChange(context, {
          ownerUserId: delegatingUserId,
          decisionId: stored.id,
          decisionQuestion: stored.question,
          optionId: input.optionId,
          optionTitle,
          optionVersion: chosenOptionVersion ?? 1,
          agentId,
          delegationId: delegation.id,
          matchedRuleIds: effectiveRights.matchedRuleIds,
          rightsSummary: effectiveRights.explanation,
          ...(input.briefId ? { briefId: input.briefId } : {}),
          ...(input.briefSummary ? { briefSummary: input.briefSummary } : {}),
          ...(input.rationale ? { rationale: input.rationale } : {}),
          ...(amount !== undefined ? { amount } : {}),
          ...(currency ? { currency } : {}),
          priority: stored.reversibility === "irreversible" ? "P0" : "P1",
        });
        pendingChangeId = created.id;
      }

      const pendingRecord: PendingAgentDecisionRecord = {
        pendingChangeId,
        status: "pending",
        optionId: input.optionId,
        optionTitle,
        optionVersion: chosenOptionVersion,
        agentId,
        delegationId: delegation.id,
        delegatingUserId,
        matchedRuleIds: effectiveRights.matchedRuleIds,
        effectiveRightsSummary: effectiveRights.explanation,
        ...(input.briefId ? { briefId: input.briefId } : {}),
        ...(input.briefSummary?.trim() ? { briefSummary: input.briefSummary.trim() } : {}),
        ...(input.rationale?.trim() ? { rationale: input.rationale.trim() } : {}),
        conditions: uniqueStrings(input.conditions),
        scope: input.scope ?? stored.scope,
        ...(amount !== undefined ? { amount } : {}),
        ...(currency ? { currency } : {}),
        proposedAt: isoNow,
      };

      const rec: DecisionRecommendation = {
        id: randomUUID(),
        optionId: input.optionId,
        optionVersion: chosenOptionVersion ?? 1,
        by: agentId,
        byKind: "agent",
        onBehalfOf: delegatingUserId,
        createdAt: isoNow,
      };

      const action: StoredDecisionAction = {
        id: randomUUID(),
        workspaceId: context.workspace,
        decisionId: stored.id,
        kind: "pending_change",
        title: `Review agent decision: ${optionTitle}`,
        resource: { workspace: context.workspace, type: "copilot.pendingChange", id: pendingChangeId },
        driver: "workspace",
        driverName: agentId,
        status: "waiting",
        gradedOutcome: "unknown",
        linkedBy: delegatingUserId,
        linkedAt: at,
      };

      const updated: StoredDecision = {
        ...stored,
        state: "ready",
        recommendations: [...stored.recommendations, rec],
        fields: {
          ...(stored.fields ?? {}),
          ...(amount !== undefined ? { amount } : {}),
          ...(currency ? { currency } : {}),
          pendingAgentDecision: pendingRecord,
        },
        version: stored.version + 1,
        updatedAt: at,
      };

      await repository.atomically(async (store) => {
        await store.putDecision(updated);
        await store.putAction(action);
        await events.publish(
          context,
          DECISION_EVENTS.decisionChanged,
          { id: stored.id, state: updated.state, version: updated.version, fields: ["pendingAgentDecision", "recommendations"] },
          { subject: stored.id },
        );
        await events.publish(
          context,
          DECISION_EVENTS.agentDecisionProposed,
          {
            decisionId: stored.id,
            pendingChangeId,
            optionId: input.optionId,
            ...(chosenOptionVersion !== null ? { optionVersion: chosenOptionVersion } : {}),
            agentId,
            delegationId: delegation.id,
            delegatingUserId,
            mode: "with_review",
            matchedRuleIds: effectiveRights.matchedRuleIds,
          },
          { subject: stored.id },
        );
      });

      await rightsPort.recordAgentDecisionUsage?.(context, {
        decisionTypeId,
        decisionId: stored.id,
        ...(effectiveRights.matchedRuleIds[0] ? { ruleId: effectiveRights.matchedRuleIds[0] } : {}),
        mode: "with_review",
        agentId,
        delegatingUserId,
        delegationId: delegation.id,
        ...(amount !== undefined ? { amount } : {}),
        ...(currency ? { currency } : {}),
        metadata: { pendingChangeId, optionId: input.optionId },
      });

      await recordAudit(context, "decisions.agent.decide", "done", stored.id, {
        outcome: "pending_review",
        pendingChangeId,
        agentId,
        delegationId: delegation.id,
        delegatingUserId,
      });

      if (notifications) {
        await notifications
          .notify(context, {
            recipients: [delegatingUserId],
            includeActor: true,
            app: "decisions",
            category: "decision",
            key: `decisions.agent.review:${stored.id}:${pendingChangeId}`,
            title: { id: "decisions.notify.agentPending", params: { question: stored.question } },
            body: { id: "decisions.notify.agentPendingBody", params: { option: optionTitle } },
            link: `/#/decisions/${encodeURIComponent(stored.id)}`,
            resource: { type: DECISION_RESOURCE, id: stored.id },
            actor: delegatingUserId,
          })
          .catch(() => undefined);
      }

      return {
        outcome: "pending_review",
        mode: "with_review",
        pendingChangeId,
        decision: await hydrateDecision(context, updated),
        recommendation: rec,
        effectiveRights,
      };
    }

    // 5c. agentDecision === "without_review" (privileged opt-in, bounded, atomic daily cap!)
    const limits = effectiveRights.agentWithoutReviewLimits;
    const dailyCap = limits?.dailyCap;
    if (!limits || typeof dailyCap !== "number" || !Number.isInteger(dailyCap) || dailyCap < 1) {
      throw new WorkspaceError(
        "forbidden",
        "agentDecision 'without_review' cannot run without explicit dailyCap and scope limits.",
      );
    }
    if (limits.maxAmount !== undefined) {
      if (amount === undefined) {
        throw new WorkspaceError(
          "forbidden",
          `agentDecision 'without_review' requires an explicit amount within limit ${limits.maxAmount}${limits.currency ? ` ${limits.currency}` : ""}.`,
        );
      }
      if (limits.currency && currency && limits.currency.toUpperCase() !== currency.toUpperCase()) {
        throw new WorkspaceError(
          "forbidden",
          `Decision currency '${currency}' does not match without_review limit currency '${limits.currency}'.`,
        );
      }
      if (amount > limits.maxAmount) {
        throw new WorkspaceError(
          "forbidden",
          `Amount ${amount} exceeds the without_review maximum of ${limits.maxAmount}${limits.currency ? ` ${limits.currency}` : ""}.`,
        );
      }
    }
    const boundsCheck = checkRuleFieldBounds(limits.fieldBounds ?? limits.fieldLimits, mergedFields);
    if (!boundsCheck.ok) {
      throw new WorkspaceError("forbidden", boundsCheck.reason ?? "Decision exceeds without_review field bounds.");
    }

    if (!rightsPort.consumeAgentWithoutReviewQuota) {
      throw new WorkspaceError("unavailable", "Atomic daily cap enforcement for agent without_review is unavailable.");
    }
    const quota = await rightsPort.consumeAgentWithoutReviewQuota(context, {
      decisionTypeId,
      decisionId: stored.id,
      ...(effectiveRights.matchedRuleIds[0] ? { ruleId: effectiveRights.matchedRuleIds[0] } : {}),
      agentId,
      delegatingUserId,
      delegationId: delegation.id,
      dailyCap,
      ...(amount !== undefined ? { amount } : {}),
      ...(currency ? { currency } : {}),
      metadata: { optionId: input.optionId, briefId: input.briefId ?? null },
    });

    if (!quota.allowed) {
      await recordAudit(context, "decisions.agent.decide", "forbidden", stored.id, {
        reason: "daily_cap_exceeded",
        usedToday: quota.usedToday,
        dailyCap: quota.dailyCap,
        dayKey: quota.dayKey,
        agentId,
        delegationId: delegation.id,
      });
      throw new WorkspaceError(
        "forbidden",
        `Agent without_review daily cap (${quota.dailyCap}/day) reached (${quota.usedToday} used on ${quota.dayKey}). Escalate for human review.`,
      );
    }

    const reopenDays = limits.reopenWindowDays ?? limits.reviewReopenDays ?? DEFAULT_REOPEN_DAYS;
    const reopenUntil = new Date(at + reopenDays * 24 * 60 * 60 * 1000).toISOString();
    const badge = "Decided by an agent without review";

    const updatedRecs = stored.recommendations.map((rec) => ({
      ...rec,
      adoptionLabel: classifyRecommendationAdoption(rec.optionId, rec.optionVersion, input.optionId, chosenOptionVersion),
    }));

    const nextFields: Record<string, unknown> = {
      ...(stored.fields ?? {}),
      ...(amount !== undefined ? { amount } : {}),
      ...(currency ? { currency } : {}),
      unreviewedAgentDecision: true,
      agentDecisionReviewStatus: "unreviewed",
    };
    delete nextFields.pendingAgentDecision;

    const finalized: StoredDecision = {
      ...stored,
      state: "decided",
      chosenOptionId: input.optionId,
      chosenOptionVersion,
      decidedBy: agentId,
      decidedByKind: "agent",
      decidedAt: isoNow,
      rationale: input.rationale !== undefined ? input.rationale.trim() : stored.rationale,
      rationaleDraftedByAi: true,
      conditions: input.conditions ? uniqueStrings(input.conditions) : stored.conditions,
      scope: input.scope ?? stored.scope,
      recommendations: updatedRecs,
      agentDecision: {
        mode: "without_review",
        agentId,
        delegationId: delegation.id,
        delegatingUserId,
        effectiveRights: { matchedRuleIds: effectiveRights.matchedRuleIds, summary: effectiveRights.explanation },
        ...(input.briefId ? { briefId: input.briefId } : {}),
        reopenUntil,
        badge,
      },
      fields: nextFields,
      version: stored.version + 1,
      updatedAt: at,
    };

    await repository.atomically(async (store) => {
      await store.putDecision(finalized);
      await events.publish(
        context,
        DECISION_EVENTS.decisionDecided,
        {
          id: finalized.id,
          optionId: input.optionId,
          ...(chosenOptionVersion !== null ? { optionVersion: chosenOptionVersion } : {}),
          decidedBy: agentId,
          decidedAt: isoNow,
          validFrom: finalized.time.effectiveFrom ?? isoNow,
          ...(finalized.time.effectiveUntil ? { validTo: finalized.time.effectiveUntil } : {}),
          sourcePath: finalized.sourcePath,
          ...(finalized.projectId ? { projectId: finalized.projectId } : {}),
        },
        { subject: finalized.id },
      );
      await events.publish(
        context,
        DECISION_EVENTS.agentDecisionDecided,
        {
          decisionId: finalized.id,
          optionId: input.optionId,
          ...(chosenOptionVersion !== null ? { optionVersion: chosenOptionVersion } : {}),
          mode: "without_review",
          agentId,
          delegationId: delegation.id,
          delegatingUserId,
          reopenUntil,
          badge,
        },
        { subject: finalized.id },
      );
    });

    await recordAudit(context, "decisions.agent.decide", "done", finalized.id, {
      outcome: "decided",
      mode: "without_review",
      agentId,
      delegationId: delegation.id,
      delegatingUserId,
      usedToday: quota.usedToday,
      dailyCap: quota.dailyCap,
      reopenUntil,
    });

    if (notifications) {
      await notifications
        .notify(context, {
          recipients: [delegatingUserId],
          includeActor: true,
          app: "decisions",
          category: "decision",
          key: `decisions.agent.decided:${finalized.id}:v${finalized.version}`,
          title: { id: "decisions.notify.agentDecided", params: { question: finalized.question } },
          body: { id: "decisions.notify.agentDecidedBody", params: { option: optionTitle } },
          link: `/#/decisions/${encodeURIComponent(finalized.id)}`,
          resource: { type: DECISION_RESOURCE, id: finalized.id },
          actor: delegatingUserId,
        })
        .catch(() => undefined);
    }

    return {
      outcome: "decided",
      mode: "without_review",
      badge,
      usedToday: quota.usedToday,
      dailyCap: quota.dailyCap,
      reopenUntil,
      decision: await hydrateDecision(context, finalized),
      effectiveRights,
    };
  }

  async function reviewAgentDecision(
    context: ExecutionContext,
    input: ReviewAgentDecisionInput,
  ): Promise<DecisionRecord> {
    // Hard AGP-052 invariant: agents, MCP clients, delegated tokens, and automations can NEVER self-confirm!
    if (context.actor.kind !== "person" || isAgentOrProgramContext(context)) {
      await recordAudit(context, "decisions.agent.review", "forbidden", input.decisionId, {
        reason: "agent_self_confirmation_blocked",
        action: input.action,
      });
      throw new WorkspaceError(
        "forbidden",
        "An agent or program cannot confirm or decline its own pending decision change (AGP-052). Only a signed-in human reviewer may confirm.",
      );
    }
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot review agent decisions.");
    }

    const stored = await repository.getDecision(context.workspace, input.decisionId);
    if (!stored) {
      throw new WorkspaceError("not_found", "Decision not found.");
    }
    const pending = readPendingAgentDecision(stored);
    if (!pending || pending.status !== "pending") {
      throw new WorkspaceError("conflict", "No pending agent decision is awaiting review on this decision.");
    }

    // Caller must be the delegating person or an authorized human decider for this decision.
    let authorizedReviewer = pending.delegatingUserId === context.actor.id || stored.deciderIds.includes(context.actor.id);
    if (!authorizedReviewer && stored.typeId && decisionRights()) {
      authorizedReviewer = await decisionRights()!.canUserDecide(context, context.actor.id, {
        decisionTypeId: stored.typeId,
        departmentId: stored.departmentId,
        ...(pending.amount !== undefined ? { amount: pending.amount } : {}),
        ...(pending.currency ? { currency: pending.currency } : {}),
        ...(stored.sensitivityLabelId ? { sensitivityLabelId: stored.sensitivityLabelId } : {}),
        reversibility: stored.reversibility,
        fields: stored.fields ?? undefined,
        requesterUserId: context.actor.id,
      });
    }
    if (!authorizedReviewer) {
      throw new WorkspaceError(
        "forbidden",
        "Only the delegating person or an authorized human decider may confirm or decline this pending agent decision.",
      );
    }

    const at = clock();
    const isoNow = new Date(at).toISOString();

    if (input.action === "decline") {
      await pendingChanges()?.resolveDecisionPendingChange?.(context, pending.pendingChangeId, "discarded", input.note);
      const updatedPending: PendingAgentDecisionRecord = {
        ...pending,
        status: "declined",
        reviewedBy: context.actor.id,
        reviewedAt: isoNow,
        ...(input.note?.trim() ? { declineReason: input.note.trim() } : {}),
      };
      const updated: StoredDecision = {
        ...stored,
        state: "ready",
        fields: {
          ...(stored.fields ?? {}),
          pendingAgentDecision: updatedPending,
        },
        version: stored.version + 1,
        updatedAt: at,
      };
      await repository.atomically(async (store) => {
        await store.putDecision(updated);
        await events.publish(
          context,
          DECISION_EVENTS.decisionChanged,
          { id: stored.id, state: updated.state, version: updated.version, fields: ["pendingAgentDecision"] },
          { subject: stored.id },
        );
      });
      await recordAudit(context, "decisions.agent.review", "done", stored.id, {
        action: "decline",
        pendingChangeId: pending.pendingChangeId,
        agentId: pending.agentId,
        delegationId: pending.delegationId,
        reviewerId: context.actor.id,
      });
      return hydrateDecision(context, updated);
    }

    // Confirm: mark decision decided with full agent + delegation + reviewer attribution!
    if (!PRE_DECISION_STATES.has(stored.state)) {
      throw new WorkspaceError("conflict", `Decision is already ${stored.state} and cannot be confirmed again.`);
    }

    await pendingChanges()?.resolveDecisionPendingChange?.(context, pending.pendingChangeId, "confirmed", input.note);

    const updatedRecs = stored.recommendations.map((rec) => ({
      ...rec,
      adoptionLabel: classifyRecommendationAdoption(rec.optionId, rec.optionVersion, pending.optionId, pending.optionVersion),
    }));
    const updatedPending: PendingAgentDecisionRecord = {
      ...pending,
      status: "confirmed",
      reviewedBy: context.actor.id,
      reviewedAt: isoNow,
    };

    const badge = "Decided by an agent (reviewed)";
    const finalized: StoredDecision = {
      ...stored,
      state: "decided",
      chosenOptionId: pending.optionId,
      chosenOptionVersion: pending.optionVersion,
      decidedBy: pending.agentId,
      decidedByKind: "agent",
      decidedAt: isoNow,
      rationale: input.rationale?.trim() || pending.rationale || stored.rationale,
      rationaleDraftedByAi: !input.rationale?.trim(),
      conditions: pending.conditions.length ? pending.conditions : stored.conditions,
      scope: pending.scope ?? stored.scope,
      recommendations: updatedRecs,
      agentDecision: {
        mode: "with_review",
        agentId: pending.agentId,
        delegationId: pending.delegationId,
        delegatingUserId: pending.delegatingUserId,
        effectiveRights: { matchedRuleIds: pending.matchedRuleIds, summary: pending.effectiveRightsSummary },
        ...(pending.briefId ? { briefId: pending.briefId } : {}),
        reviewerId: context.actor.id,
        reviewedAt: isoNow,
        pendingChangeId: pending.pendingChangeId,
        badge,
      },
      fields: {
        ...(stored.fields ?? {}),
        pendingAgentDecision: updatedPending,
        unreviewedAgentDecision: false,
        agentDecisionReviewStatus: "reviewed",
      },
      version: stored.version + 1,
      updatedAt: at,
    };

    await repository.atomically(async (store) => {
      await store.putDecision(finalized);
      await events.publish(
        context,
        DECISION_EVENTS.decisionDecided,
        {
          id: finalized.id,
          optionId: pending.optionId,
          ...(pending.optionVersion !== null ? { optionVersion: pending.optionVersion } : {}),
          decidedBy: pending.agentId,
          decidedAt: isoNow,
          validFrom: finalized.time.effectiveFrom ?? isoNow,
          ...(finalized.time.effectiveUntil ? { validTo: finalized.time.effectiveUntil } : {}),
          sourcePath: finalized.sourcePath,
          ...(finalized.projectId ? { projectId: finalized.projectId } : {}),
        },
        { subject: finalized.id },
      );
      await events.publish(
        context,
        DECISION_EVENTS.agentDecisionDecided,
        {
          decisionId: finalized.id,
          optionId: pending.optionId,
          ...(pending.optionVersion !== null ? { optionVersion: pending.optionVersion } : {}),
          mode: "with_review",
          agentId: pending.agentId,
          delegationId: pending.delegationId,
          delegatingUserId: pending.delegatingUserId,
          reviewerId: context.actor.id,
          reviewedAt: isoNow,
          pendingChangeId: pending.pendingChangeId,
          badge,
        },
        { subject: finalized.id },
      );
    });

    await recordAudit(context, "decisions.agent.review", "done", finalized.id, {
      action: "confirm",
      pendingChangeId: pending.pendingChangeId,
      agentId: pending.agentId,
      delegationId: pending.delegationId,
      reviewerId: context.actor.id,
    });

    return hydrateDecision(context, finalized);
  }

  async function reopenAgentDecision(
    context: ExecutionContext,
    input: ReopenAgentDecisionInput,
  ): Promise<DecisionRecord> {
    if (context.actor.kind !== "person" || isAgentOrProgramContext(context)) {
      throw new WorkspaceError("forbidden", "Only a signed-in person may reopen an automatic agent decision.");
    }
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot reopen workspace decisions.");
    }

    const stored = await repository.getDecision(context.workspace, input.decisionId);
    if (!stored) {
      throw new WorkspaceError("not_found", "Decision not found.");
    }
    if (stored.state !== "decided" && stored.state !== "carrying_out") {
      throw new WorkspaceError("conflict", `Decision is currently ${stored.state} and cannot be reopened as an agent decision.`);
    }
    if (stored.decidedByKind !== "agent" || stored.agentDecision?.mode !== "without_review") {
      throw new WorkspaceError(
        "conflict",
        "decisions.agent.reopen applies only to decisions made by an agent without review.",
      );
    }

    const isAdmin =
      isUnrestrictedOrgAdmin(context) ||
      Boolean(await adminPrivileges()?.isUnrestrictedAdmin(context));
    const isDelegatingPerson = stored.agentDecision.delegatingUserId === context.actor.id;
    const isDecider = stored.deciderIds.includes(context.actor.id) || stored.ownerId === context.actor.id;
    if (!isDelegatingPerson && !isDecider && !isAdmin) {
      throw new WorkspaceError(
        "forbidden",
        "Only the delegating person, a named decider, or a privileged administrator may reopen this agent decision.",
      );
    }

    const at = clock();
    if (stored.agentDecision.reopenUntil && !isAdmin) {
      const deadline = Date.parse(stored.agentDecision.reopenUntil);
      if (Number.isFinite(deadline) && at > deadline) {
        throw new WorkspaceError(
          "conflict",
          "The review reopen window for this automatic agent decision has elapsed.",
        );
      }
    }

    const isoNow = new Date(at).toISOString();
    const prevHistory = Array.isArray(stored.fields?.reopenedAgentDecisions)
      ? (stored.fields.reopenedAgentDecisions as unknown[])
      : [];
    const archivedEntry = {
      optionId: stored.chosenOptionId,
      optionVersion: stored.chosenOptionVersion,
      decidedAt: stored.decidedAt,
      agentDecision: stored.agentDecision,
      reopenedBy: context.actor.id,
      reopenedAt: isoNow,
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
    };

    const nextFields: Record<string, unknown> = {
      ...(stored.fields ?? {}),
      unreviewedAgentDecision: false,
      agentDecisionReviewStatus: "reopened",
      reopenedAgentDecisions: [...prevHistory, archivedEntry],
      lastReopenedAt: isoNow,
      lastReopenedBy: context.actor.id,
    };

    const reopened: StoredDecision = {
      ...stored,
      state: "ready",
      chosenOptionId: null,
      chosenOptionVersion: null,
      decidedBy: null,
      decidedByKind: null,
      decidedAt: null,
      agentDecision: undefined,
      reopenCount: stored.reopenCount + 1,
      fields: nextFields,
      version: stored.version + 1,
      updatedAt: at,
    };

    const prevAgentDecision = stored.agentDecision;
    await repository.atomically(async (store) => {
      await store.putDecision(reopened);
      await events.publish(
        context,
        DECISION_EVENTS.decisionReopened,
        {
          id: reopened.id,
          reopenCount: reopened.reopenCount,
          state: reopened.state,
          ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        },
        { subject: reopened.id },
      );
      await events.publish(
        context,
        DECISION_EVENTS.agentDecisionReopened,
        {
          decisionId: reopened.id,
          previousAgentId: prevAgentDecision.agentId,
          delegationId: prevAgentDecision.delegationId,
          reopenedBy: context.actor.id,
          reopenCount: reopened.reopenCount,
          ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
        },
        { subject: reopened.id },
      );
    });

    await recordAudit(context, "decisions.agent.reopen", "done", reopened.id, {
      previousAgentId: prevAgentDecision.agentId,
      delegationId: prevAgentDecision.delegationId,
      reopenedBy: context.actor.id,
      reopenCount: reopened.reopenCount,
      reason: input.reason?.trim() ?? null,
    });

    return hydrateDecision(context, reopened);
  }

  async function listUnreviewedAgentDecisions(
    context: ExecutionContext,
    input: { includePendingReviews?: boolean; limit?: number } = {},
  ): Promise<{ items: DecisionRecord[]; pendingReviews: DecisionRecord[] }> {
    if (context.role === "guest" || context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Guests and service accounts cannot list agent decisions.");
    }
    const all = await repository.listDecisions(context.workspace, { limit: Math.min(input.limit ?? 100, 200) });
    const uid = context.actor.id;
    const isAdmin =
      isUnrestrictedOrgAdmin(context) ||
      Boolean(await adminPrivileges()?.isUnrestrictedAdmin(context));

    const items: DecisionRecord[] = [];
    const pendingReviews: DecisionRecord[] = [];
    const includePending = input.includePendingReviews !== false;

    for (const d of all) {
      if (
        d.state === "decided" &&
        d.decidedByKind === "agent" &&
        d.agentDecision?.mode === "without_review" &&
        d.fields?.unreviewedAgentDecision !== false
      ) {
        const visible =
          isAdmin ||
          d.agentDecision.delegatingUserId === uid ||
          d.deciderIds.includes(uid) ||
          d.ownerId === uid;
        if (visible) {
          items.push(await hydrateDecision(context, d));
        }
      }
      if (includePending && PRE_DECISION_STATES.has(d.state)) {
        const pending = readPendingAgentDecision(d);
        if (pending && pending.status === "pending") {
          const visible =
            isAdmin ||
            pending.delegatingUserId === uid ||
            d.deciderIds.includes(uid) ||
            d.ownerId === uid;
          if (visible) {
            pendingReviews.push(await hydrateDecision(context, d));
          }
        }
      }
    }

    return { items, pendingReviews };
  }

  async function whoDecides(
    context: ExecutionContext,
    query: DecisionRightsQuery,
  ): Promise<ResolvedDecisionRights> {
    const port = decisionRights();
    if (!port) {
      throw new WorkspaceError("unavailable", "Unified authorization decision rights service is unavailable.");
    }
    return port.whoDecides(context, query);
  }

  return {
    whoDecides,
    agentDecide,
    reviewAgentDecision,
    reopenAgentDecision,
    listUnreviewedAgentDecisions,
  };
}

export type AgentDecisionService = ReturnType<typeof createAgentDecisionService>;
