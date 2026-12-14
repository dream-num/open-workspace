import { randomUUID } from "node:crypto";
import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { ExecutionContext } from "@open-workspace/core/context";
import {
  DECISION_GOAL_EVENTS,
  GOAL_ADVISOR_FINDING_KINDS,
  GOAL_ADVISOR_SEVERITIES,
  GOAL_ADVISOR_STATUSES,
  type GoalAdvisorFinding,
  type GoalAdvisorFindingKind,
  type GoalAdvisorSeverity,
  type GoalAdvisorStatus,
} from "@open-workspace/core/decision-goals";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import type { ModelService } from "@open-workspace/server-core/models";
import { DECISIONS_BRIEF_USE } from "./brief-service.ts";
import {
  materializeGoalFinding,
  type DecisionGoalsRepository,
  type StoredGoalAdvisorFinding,
} from "./goal-repository.ts";
import type { DecisionGoalsService } from "./goal-service.ts";
import type { DecisionEvidenceService } from "./evidence-service.ts";
import type { PoliciesService } from "./policy-service.ts";
import type { PrecedentService } from "./precedent-service.ts";
import type { DecisionsRepository } from "./repository.ts";
import type { createDecisionsService } from "./service.ts";
import type { createDecisionStanceService } from "./stance-service.ts";

/*
 * Serious, restrained Asynchronous Decision Advisor (ADR 0117).
 *
 * Works 100% deterministically without a model:
 *   1. Cross-source consistency check (meeting/discussion conditions vs bound primary artifact & decision options).
 *   2. Policy threshold check against approved in-force organization policies.
 *   3. Pre-decision readiness check (missing artifact pin, missing options, unanswered consulted stances).
 *   4. Counter-argument & precedent synthesis from objections, conditional stances, and prior decisions.
 */

export interface GoalAdvisorServiceOptions {
  goalsRepository: DecisionGoalsRepository;
  goalsService: DecisionGoalsService;
  decisionsRepository: DecisionsRepository;
  decisionsService: ReturnType<typeof createDecisionsService>;
  evidenceService: DecisionEvidenceService;
  stanceService: ReturnType<typeof createDecisionStanceService>;
  policyService: PoliciesService;
  precedentService: PrecedentService;
  models?: () => ModelService | undefined;
  capabilities?: () => CapabilityRegistry | undefined;
  events: Events;
  now?: () => number;
}

const ALLOWED_MODEL_FINDING_KINDS = new Set<GoalAdvisorFindingKind>([
  "counter_argument",
  "missing_input",
  "consistency_mismatch",
  "policy_breach",
]);

function tryParseAdvisorJson(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced?.[1]?.trim() ?? trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export interface RecordAdvisorFindingInput {
  goalId: string;
  kind: GoalAdvisorFindingKind;
  severity: GoalAdvisorSeverity;
  title: string;
  summary: string;
  anchors?: PinnedAnchor[];
  sourcePath?: "rule" | "model" | "attending_agent";
}

const DISCOUNT_RE = /(\d+(?:\.\d+)?)\s*%/g;
const NET_TERM_RE = /\b(net\s*\d+|payment\s+within\s+\d+\s+days|sla\s+\d+(?:\.\d+)?%?)\b/gi;
const AMOUNT_RE = /(?:\$|usd|rmb|cny|eur|¥|€)\s*(\d[\d,]*(?:\.\d+)?)/gi;

function extractNormalizedTerms(text: string): {
  percentages: number[];
  clauses: string[];
  amounts: number[];
} {
  const percentages: number[] = [];
  const clauses: string[] = [];
  const amounts: number[] = [];
  for (const m of text.matchAll(DISCOUNT_RE)) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) percentages.push(n);
  }
  for (const m of text.matchAll(NET_TERM_RE)) {
    const clause = m[1]?.trim().toLowerCase().replace(/\s+/g, " ");
    if (clause) clauses.push(clause);
  }
  for (const m of text.matchAll(AMOUNT_RE)) {
    const n = Number(m[1]?.replace(/,/g, ""));
    if (Number.isFinite(n)) amounts.push(n);
  }
  return {
    percentages: [...new Set(percentages)],
    clauses: [...new Set(clauses)],
    amounts: [...new Set(amounts)],
  };
}

export function createGoalAdvisorService(options: GoalAdvisorServiceOptions) {
  const now = options.now ?? Date.now;
  const {
    goalsRepository,
    goalsService,
    decisionsRepository,
    decisionsService,
    evidenceService,
    stanceService,
    policyService,
    precedentService,
    events,
  } = options;

  async function recordAdvisorFinding(
    context: ExecutionContext,
    input: RecordAdvisorFindingInput,
  ): Promise<GoalAdvisorFinding> {
    if (!GOAL_ADVISOR_FINDING_KINDS.includes(input.kind)) {
      throw new WorkspaceError("invalid_input", `Unsupported advisor finding kind: ${String(input.kind)}`);
    }
    if (!GOAL_ADVISOR_SEVERITIES.includes(input.severity)) {
      throw new WorkspaceError("invalid_input", `Unsupported advisor severity: ${String(input.severity)}`);
    }
    const title = input.title?.trim();
    const summary = input.summary?.trim();
    if (!title || !summary) {
      throw new WorkspaceError("invalid_input", "Advisor finding title and summary are required.");
    }

    // Verify goal exists and caller has access (system & internal attending-agent hooks bypass membership check).
    if (context.actor.kind === "system") {
      const goal = await goalsRepository.getGoal(context.workspace, input.goalId);
      if (!goal) throw new WorkspaceError("not_found", `Decision Goal "${input.goalId}" was not found.`);
    } else {
      await goalsService.requireGoalAccess(context, input.goalId, "collect");
    }

    // Deduplicate identical open findings so repeated runs stay clean.
    const existingOpen = await goalsRepository.listFindings(context.workspace, input.goalId, "open");
    const duplicate = existingOpen.find((f) => f.kind === input.kind && f.title === title);
    if (duplicate) {
      return materializeGoalFinding(duplicate);
    }

    const at = now();
    const stored: StoredGoalAdvisorFinding = {
      id: randomUUID(),
      workspaceId: context.workspace,
      goalId: input.goalId,
      kind: input.kind,
      severity: input.severity,
      title,
      summary,
      anchorsJson: JSON.stringify(input.anchors ?? []),
      status: "open",
      sourcePath: input.sourcePath ?? "rule",
      resolvedBy: null,
      resolvedAt: null,
      createdAt: at,
      updatedAt: at,
    };
    await goalsRepository.insertFinding(stored);
    await events.publish(context, DECISION_GOAL_EVENTS.advisorFindingCreated, {
      goalId: input.goalId,
      findingId: stored.id,
      kind: stored.kind,
      severity: stored.severity,
      title: stored.title,
    }, { subject: input.goalId });
    return materializeGoalFinding(stored);
  }

  async function listFindings(
    context: ExecutionContext,
    goalId: string,
    status?: GoalAdvisorStatus,
  ): Promise<GoalAdvisorFinding[]> {
    await goalsService.requireGoalAccess(context, goalId, "read");
    if (status && !GOAL_ADVISOR_STATUSES.includes(status)) {
      throw new WorkspaceError("invalid_input", `Unsupported finding status: ${String(status)}`);
    }
    const rows = await goalsRepository.listFindings(context.workspace, goalId, status);
    return rows.map(materializeGoalFinding);
  }

  async function updateFindingStatus(
    context: ExecutionContext,
    goalId: string,
    findingId: string,
    status: GoalAdvisorStatus,
  ): Promise<GoalAdvisorFinding> {
    await goalsService.requireGoalAccess(context, goalId, "collect");
    if (!GOAL_ADVISOR_STATUSES.includes(status)) {
      throw new WorkspaceError("invalid_input", `Unsupported finding status: ${String(status)}`);
    }
    const updated = await goalsRepository.updateFindingStatus(
      context.workspace,
      findingId,
      status,
      context.actor.id,
      now(),
    );
    if (!updated || updated.goalId !== goalId) {
      throw new WorkspaceError("not_found", `Advisor finding "${findingId}" was not found on this goal.`);
    }
    return materializeGoalFinding(updated);
  }

  async function runAdvisor(
    context: ExecutionContext,
    goalId: string,
  ): Promise<{ created: GoalAdvisorFinding[]; findings: GoalAdvisorFinding[]; usedModel: boolean }> {
    const { goal, participants } = await goalsService.requireGoalAccess(context, goalId, "collect");
    const [bindings, linkedDecisionIds, existingFindings] = await Promise.all([
      goalsRepository.listBindings(context.workspace, goal.id),
      goalsRepository.listLinkedDecisionIds(context.workspace, goal.id),
      goalsRepository.listFindings(context.workspace, goal.id),
    ]);
    const decisionIds = [...new Set([
      ...(goal.primaryDecisionId ? [goal.primaryDecisionId] : []),
      ...linkedDecisionIds,
    ])];

    const created: GoalAdvisorFinding[] = [];
    const emit = async (finding: Omit<RecordAdvisorFindingInput, "goalId">) => {
      const before = await goalsRepository.listFindings(context.workspace, goal.id, "open");
      const already = before.find((f) => f.kind === finding.kind && f.title === finding.title);
      if (already) return;
      const saved = await recordAdvisorFinding(context, { ...finding, goalId: goal.id });
      created.push(saved);
    };
    const autoResolveRuleFinding = async (title: string) => {
      const stale = existingFindings.find(
        (f) => f.status === "open" && f.sourcePath === "rule" && f.title === title,
      );
      if (stale) {
        await goalsRepository.updateFindingStatus(context.workspace, stale.id, "resolved", context.actor.id, now());
      }
    };

    const primaryArtifact = bindings.find((b) => b.bindingRole === "primary_artifact");
    if (primaryArtifact && !primaryArtifact.pinnedRevision && primaryArtifact.pinnedNativeRevision === null) {
      await emit({
        kind: "missing_input",
        severity: "warning",
        title: "Primary artifact has no pinned version",
        summary: `The bound primary artifact "${primaryArtifact.title ?? primaryArtifact.resourceId}" is not yet pinned to a specific version or collaboration revision. Pin a version before finalizing approval so readers can jump back to the exact approved snapshot.`,
        sourcePath: "rule",
      });
    } else if (primaryArtifact) {
      await autoResolveRuleFinding("Primary artifact has no pinned version");
    }

    const hasDecider = participants.some((p) => p.role === "decider");
    if (!hasDecider) {
      await emit({
        kind: "missing_input",
        severity: "info",
        title: "No separate decider assigned",
        summary: "Only the goal owner is currently assigned. Confirm whether an additional executive or budget decider should be added before calling the decision ready.",
        sourcePath: "rule",
      });
    } else {
      await autoResolveRuleFinding("No separate decider assigned");
    }

    // Gather discussion/meeting/recap text vs structured artifact/option text across linked decisions.
    const discussionTexts: Array<{ text: string; anchor?: PinnedAnchor }> = [];
    const artifactTexts: string[] = [];
    const objectionSummaries: Array<{ text: string; anchor?: PinnedAnchor }> = [];

    for (const f of existingFindings) {
      if (f.kind === "attending_agent_recap") {
        let parsedAnchors: PinnedAnchor[] = [];
        try {
          parsedAnchors = JSON.parse(f.anchorsJson) as PinnedAnchor[];
        } catch {
          parsedAnchors = [];
        }
        discussionTexts.push({ text: `${f.title} ${f.summary}`, anchor: parsedAnchors[0] });
      }
    }

    const policiesInForce = await policyService
      .listPoliciesInForceForPort(context, {})
      .catch(() => []);

    for (const dId of decisionIds) {
      const decision = await decisionsService.getDecision(context, dId).catch(() => undefined);
      if (!decision) continue;

      if (decision.options.length === 0 && decision.state !== "decided") {
        await emit({
          kind: "missing_input",
          severity: "warning",
          title: `Decision "${decision.question.slice(0, 60)}" has no options yet`,
          summary: "Add at least one concrete option with summary and cost/risks before moving the decision to ready.",
          sourcePath: "rule",
        });
      }

      for (const opt of decision.options) {
        const latest = opt.versions[opt.versions.length - 1];
        if (latest) {
          artifactTexts.push(`${opt.title} ${latest.summary} ${latest.cost ?? ""} ${(latest.needs ?? []).join(" ")}`);
          for (const risk of latest.risks ?? []) {
            objectionSummaries.push({ text: `Option "${opt.title}" risk: ${risk}` });
          }
        }
      }
      if (decision.choice?.conditions?.length) {
        artifactTexts.push(decision.choice.conditions.join(" "));
      }
      for (const mat of decision.materials) {
        artifactTexts.push(`${mat.title} ${mat.driftSummary ?? ""}`);
      }

      // Check stances for consulted gaps or conditional/objection feedback.
      const stanceList = await stanceService.listStances(context, { decisionId: dId }).catch(() => undefined);
      if (stanceList && stanceList.proposals.length > 0) {
        const respondedUsers = new Set(stanceList.stances.map((s) => s.userId));
        const contributors = participants.filter((p) => p.role === "contributor").map((p) => p.userId);
        const missingContributors = contributors.filter((uid) => !respondedUsers.has(uid));
        if (missingContributors.length > 0 && decision.state !== "decided") {
          await emit({
            kind: "missing_input",
            severity: "info",
            title: `${missingContributors.length} contributor(s) have not recorded a stance yet`,
            summary: "Stance proposals are open on this decision goal, and some contributors have not yet stated their position or conditions.",
            sourcePath: "rule",
          });
        }
        for (const stance of stanceList.stances) {
          if (stance.stance === "agree_with_conditions" && stance.conditionText) {
            discussionTexts.push({ text: stance.conditionText, anchor: stance.anchor });
            objectionSummaries.push({
              text: `Conditional stance (${stance.userName ?? stance.userId}): ${stance.conditionText}`,
              anchor: stance.anchor,
            });
          } else if (stance.stance === "disagree" || stance.stance === "question") {
            const detail = stance.questionText || stance.conditionText || "Raised concern";
            objectionSummaries.push({
              text: `${stance.stance === "disagree" ? "Disagreement" : "Open question"} (${stance.userName ?? stance.userId}): ${detail}`,
              anchor: stance.anchor,
            });
          }
        }
      }

      // Inspect decision evidence items.
      const evidenceList = await evidenceService.listEvidenceDetailed(context, { decisionId: dId }).catch(() => undefined);
      if (evidenceList) {
        for (const entry of evidenceList.entries) {
          if (entry.redacted) continue;
          const ev = entry.item;
          const evText = [ev.summary ?? "", ...(ev.conditions ?? []), ev.quote?.exact ?? ""].filter(Boolean).join(" ");
          if (!evText) continue;
          const resType = ev.anchor.resource.type;
          if (
            resType === "meet.meeting"
            || resType === "minutes.summary"
            || resType === "chat.message"
            || resType === "chat.conversation"
            || resType === "mail.message"
            || ev.kind === "condition"
          ) {
            discussionTexts.push({ text: evText, anchor: ev.anchor });
          } else if (resType === "drive.file" || resType === "file") {
            artifactTexts.push(evText);
          }
          if (ev.kind === "condition" || ev.kind === "correction" || ev.stance === "disagree" || ev.stance === "agree_with_conditions") {
            objectionSummaries.push({ text: evText, anchor: ev.anchor });
          }
        }
      }

      // Precedent check for counter-brief context.
      const precedents = await precedentService
        .searchPrecedentsForPort(context, { query: decision.question, limit: 3 })
        .catch(() => []);
      if (precedents.length > 0) {
        const top = precedents.filter((p) => p.decisionId !== decision.id).slice(0, 2);
        if (top.length > 0) {
          objectionSummaries.push({
            text: `Relevant prior precedent(s): ${top.map((p) => `"${p.question}"`).join("; ")}`,
          });
        }
      }

      // Policy threshold checks against in-force policies.
      const combinedDecisionText = `${decision.question} ${artifactTexts.join(" ")} ${discussionTexts.map((d) => d.text).join(" ")}`;
      const allTerms = extractNormalizedTerms(combinedDecisionText);
      const storedDecision = await decisionsRepository.getDecision(context.workspace, dId);
      const hasExceptionForPolicy = new Set(
        (storedDecision?.exceptions ?? []).map((ex) => ex.policyId),
      );
      for (const pin of policiesInForce) {
        if (hasExceptionForPolicy.has(pin.policyId)) continue;
        const fullPolicy = await policyService.getPolicy(context, pin.policyId).catch(() => undefined);
        const limits = fullPolicy?.policyLimits as Record<string, unknown> | undefined;
        if (!limits) continue;
        const maxDiscount = typeof limits.maxDiscountPct === "number" ? limits.maxDiscountPct : undefined;
        if (maxDiscount !== undefined && allTerms.percentages.some((pct) => pct > maxDiscount)) {
          const highest = Math.max(...allTerms.percentages);
          await emit({
            kind: "policy_breach",
            severity: "high",
            title: `Discount ${highest}% exceeds policy limit (${maxDiscount}%)`,
            summary: `Policy "${pin.title}" (v${pin.version}) limits discounts to ${maxDiscount}%, while this goal references ${highest}%. Record an explicit policy exception or adjust the quote before approval.`,
            sourcePath: "rule",
          });
        }
        const maxAmount = typeof limits.maxAmount === "number" ? limits.maxAmount : undefined;
        if (maxAmount !== undefined && allTerms.amounts.some((amt) => amt > maxAmount)) {
          const highest = Math.max(...allTerms.amounts);
          await emit({
            kind: "policy_breach",
            severity: "high",
            title: `Amount ${highest} exceeds policy threshold (${maxAmount})`,
            summary: `Policy "${pin.title}" (v${pin.version}) sets a threshold of ${maxAmount}, while this goal references ${highest}. Confirm approval authority or record an exception.`,
            sourcePath: "rule",
          });
        }
      }
    }

    // Cross-source consistency check: terms raised in meetings/discussions missing from artifact/options.
    const artifactJoined = artifactTexts.join(" ").toLowerCase();
    const artifactTerms = extractNormalizedTerms(artifactJoined);
    const mismatchReasons: string[] = [];
    const mismatchAnchors: PinnedAnchor[] = [];
    for (const disc of discussionTexts) {
      const discTerms = extractNormalizedTerms(disc.text);
      for (const clause of discTerms.clauses) {
        if (!artifactJoined.includes(clause)) {
          mismatchReasons.push(`"${clause}" was raised in discussion/evidence but is not reflected in the current options or artifact summary`);
          if (disc.anchor) mismatchAnchors.push(disc.anchor);
        }
      }
      for (const pct of discTerms.percentages) {
        if (artifactTerms.percentages.length > 0 && !artifactTerms.percentages.includes(pct)) {
          mismatchReasons.push(`Discussion cited ${pct}%, while the current options/artifact reference ${artifactTerms.percentages.join("%, ")}%`);
          if (disc.anchor) mismatchAnchors.push(disc.anchor);
        }
      }
    }
    if (mismatchReasons.length > 0) {
      await emit({
        kind: "consistency_mismatch",
        severity: "high",
        title: "Discussion terms differ from current option or quote",
        summary: [...new Set(mismatchReasons)].slice(0, 4).join(". ") + ".",
        anchors: mismatchAnchors.slice(0, 4),
        sourcePath: "rule",
      });
    }

    // Counter-argument & risk readiness brief when risks/objections/precedents exist.
    if (objectionSummaries.length > 0) {
      await emit({
        kind: "counter_argument",
        severity: "info",
        title: "Pre-decision counter-brief & risk checkpoints",
        summary: objectionSummaries.slice(0, 5).map((o, idx) => `${idx + 1}. ${o.text}`).join(" "),
        anchors: objectionSummaries.map((o) => o.anchor).filter((a): a is PinnedAnchor => Boolean(a)).slice(0, 4),
        sourcePath: "rule",
      });
    }

    // Optional AI Advisor pass when an organization model is configured (ADR 0117):
    // produces at most 2 serious, non-duplicative executive insights grounded strictly in authorized goal facts.
    let usedModel = false;
    const modelSvc = options.models?.();
    if (modelSvc) {
      const [currentOpenFindings, watches, oaApprovalSummaries, hydratedDecisions] = await Promise.all([
        goalsRepository.listFindings(context.workspace, goal.id, "open"),
        goalsRepository.listWatches(context.workspace, { goalId: goal.id }),
        (async () => {
          const capReg = options.capabilities?.();
          const out: Array<{ id: string; title: string; status: string }> = [];
          for (const b of bindings.filter((entry) => entry.resourceType === "approvals.request")) {
            let status = "linked";
            let title = b.title ?? b.resourceId;
            if (capReg) {
              const req = (await capReg
                .execute("approvals.request.get", { id: b.resourceId }, context)
                .catch(() => undefined)) as { title?: string; status?: string } | undefined;
              if (req?.status) status = req.status;
              if (req?.title) title = req.title;
            }
            out.push({ id: b.resourceId, title, status });
          }
          return out;
        })(),
        Promise.all(decisionIds.map((dId) => decisionsService.getDecision(context, dId).catch(() => undefined))),
      ]);

      const alreadyHasOpenModelFinding = currentOpenFindings.some((f) => f.sourcePath === "model");
      if (!alreadyHasOpenModelFinding) {
        const advisorPayload = {
          goal: {
            title: goal.title,
            summary: goal.summary ?? "",
            state: goal.state,
            deadlineAt: goal.deadlineAt !== null ? new Date(goal.deadlineAt).toISOString() : null,
            participantRoles: participants.map((p) => p.role),
          },
          boundResources: bindings.map((b) => ({
            type: b.resourceType,
            role: b.bindingRole,
            title: b.title ?? b.resourceId,
            pinnedRevision: b.pinnedRevision,
          })),
          oaApprovals: oaApprovalSummaries,
          decisions: hydratedDecisions
            .filter((d): d is NonNullable<typeof d> => Boolean(d))
            .map((d) => ({
              question: d.question,
              state: d.state,
              chosenOption: d.choice
                ? (d.options.find((o) => o.id === d.choice?.optionId)?.title ?? d.choice.optionId)
                : null,
              rationale: d.choice?.rationale ?? null,
              options: d.options.map((o) => ({
                title: o.title,
                summary: o.versions[o.versions.length - 1]?.summary ?? "",
                cost: o.versions[o.versions.length - 1]?.cost ?? null,
                risks: o.versions[o.versions.length - 1]?.risks ?? [],
              })),
            })),
          discussionAndEvidence: discussionTexts.slice(0, 8).map((d) => d.text),
          watches: watches.slice(0, 6).map((w) => ({
            kind: w.kind,
            status: w.status,
            conditionSummary: w.conditionSummary,
          })),
          existingOpenFindings: currentOpenFindings.slice(0, 8).map((f) => ({
            kind: f.kind,
            severity: f.severity,
            title: f.title,
          })),
        };

        try {
          const response = await modelSvc.generate(
            {
              use: DECISIONS_BRIEF_USE,
              authorize: async () => {
                await goalsService.requireGoalAccess(context, goal.id, "collect");
              },
              messages: [
                {
                  role: "system",
                  content:
                    "You are an enterprise Decision Advisor (Chief-of-Staff) for Open Workspace. " +
                    "Review the authorized JSON snapshot of a Decision Goal and produce 1 to 2 serious, concrete, non-redundant advisory findings (e.g. commercial/margin risk, post-approval governance remediation, legal/renewal exposure, or missing executive sign-off). " +
                    "Do NOT repeat any item already in existingOpenFindings. NEVER invent facts, numbers, or names not in the JSON. " +
                    "Match the language of the goal title/summary. " +
                    "Respond with strict JSON: {\"findings\":[{\"kind\":\"counter_argument\"|\"missing_input\"|\"consistency_mismatch\"|\"policy_breach\",\"severity\":\"info\"|\"warning\"|\"high\",\"title\":\"short crisp headline\",\"summary\":\"2-3 concrete sentences with actionable recommendation\"}]}",
                },
                {
                  role: "user",
                  content: JSON.stringify(advisorPayload),
                },
              ],
              maxOutputTokens: 700,
            },
            context,
          );
          const parsed = tryParseAdvisorJson(response.text);
          const rawFindings = Array.isArray(parsed?.findings) ? parsed.findings : [];
          for (const entry of rawFindings.slice(0, 2)) {
            if (!entry || typeof entry !== "object") continue;
            const rec = entry as Record<string, unknown>;
            const kind = ALLOWED_MODEL_FINDING_KINDS.has(rec.kind as GoalAdvisorFindingKind)
              ? (rec.kind as GoalAdvisorFindingKind)
              : "counter_argument";
            const severity = GOAL_ADVISOR_SEVERITIES.includes(rec.severity as GoalAdvisorSeverity)
              ? (rec.severity as GoalAdvisorSeverity)
              : "warning";
            const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 140) : "";
            const summary = typeof rec.summary === "string" ? rec.summary.trim().slice(0, 1200) : "";
            if (!title || !summary) continue;
            await emit({
              kind,
              severity,
              title,
              summary,
              sourcePath: "model",
            });
            usedModel = true;
          }
        } catch {
          // Graceful degradation: deterministic rule findings already succeeded.
        }
      }
    }

    const allFindings = await listFindings(context, goal.id);
    return { created, findings: allFindings, usedModel };
  }

  return {
    recordAdvisorFinding,
    listFindings,
    updateFindingStatus,
    runAdvisor,
  };
}

export type GoalAdvisorService = ReturnType<typeof createGoalAdvisorService>;
