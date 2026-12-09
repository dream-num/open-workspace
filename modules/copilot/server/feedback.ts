import { createHash, randomUUID } from "node:crypto";
import {
  FEEDBACK_NOTE_MAX_LENGTH,
  FEEDBACK_QUESTION_MAX_LENGTH,
  FEEDBACK_REQUEST_MAX_PER_DAY,
  FEEDBACK_REQUEST_RESOURCE,
  FEEDBACK_RESOURCE,
  IMPLICIT_SIGNAL_DEFAULT_WEIGHTS,
  feedbackChannelSchema,
  feedbackChannels,
  feedbackEvalCandidateSchema,
  feedbackEvalCandidateStates,
  feedbackLevels,
  feedbackOutputKindSchema,
  feedbackOutputKinds,
  feedbackReasonSchema,
  feedbackReasons,
  feedbackRecordSchema,
  feedbackRequestSchema,
  feedbackRequestStatuses,
  feedbackRequestTargetKindSchema,
  feedbackRequestTargetKinds,
  feedbackStatsBucketSchema,
  feedbackVerdictSchema,
  feedbackVerdicts,
  implicitFeedbackSignalSchema,
  implicitFeedbackSignals,
  isFeedbackChannel,
  isFeedbackOutputKind,
  isFeedbackReason,
  isFeedbackVerdict,
  isImplicitFeedbackSignal,
  type ChatPlatformOutputLink,
  type FeedbackChannel,
  type FeedbackEvalCandidate,
  type FeedbackEvalCandidateState,
  type FeedbackLevel,
  type FeedbackOutputKind,
  type FeedbackOutputSnapshot,
  type FeedbackPromptOffer,
  type FeedbackReason,
  type FeedbackReasonCount,
  type FeedbackRecord,
  type FeedbackRequest,
  type FeedbackRequestPrompt,
  type FeedbackRequestStatus,
  type FeedbackRequestTargetKind,
  type FeedbackStats,
  type FeedbackStatsBucket,
  type FeedbackUserPreferences,
  type FeedbackVerdict,
  type ImplicitFeedbackSignal,
  type RegisteredAiOutput,
} from "@open-workspace/core/ai-feedback";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  applyComplementarySuppression,
  smallGroupMessage,
  suppressSmallGroup,
} from "@open-workspace/core/privacy";
import {
  isUnrestrictedOrgAdmin,
  type AdminPrivilegeService,
} from "@open-workspace/server-core/admin-roles";
import type {
  AcceptedEvalCasesFilter,
  AcceptedFeedbackEvalCase,
  AiFeedbackPort,
  LinkChatPlatformMessageInput,
  NotifyResolvedFeedbackInput,
  NotifyResolvedFeedbackResult,
  RecordImplicitSignalInput,
  RegisterAiOutputInput,
  RolloutFeedbackSummary,
  RolloutFeedbackSummaryInput,
  SubmitFeedbackInput,
} from "@open-workspace/server-core/ai-feedback";
import type { CalendarOooPort } from "@open-workspace/server-core/approvals";
import type { AuditRepository } from "@open-workspace/server-core/audit";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { ArtifactPermissions } from "@open-workspace/server-core/call-permissions";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { BitemporalKnowledgePort } from "@open-workspace/server-core/knowledge";
import type { LearningCapturePort, LearningGovernancePort } from "@open-workspace/server-core/learning";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { NO_MODEL_CONFIGURED_REASON, isModelConfigured as checkModelConfigured, type ModelService } from "@open-workspace/server-core/models";
import type { Notifications } from "@open-workspace/server-core/notifications";
import { getMinimumGroupSize, type MinimumGroupSizeService } from "@open-workspace/server-core/privacy";
import type { AiFeedbackRepository } from "./feedback-repository.ts";
import type { CopilotRepository } from "./repository.ts";
import { CHAT_USE } from "./runs.ts";

/*
 * Supplementary Requirement X (BP69; decision 0082) — AI Output Feedback Engine.
 *
 * Implements:
 * - X.1: 4-level non-interruptive explicit feedback taxonomy & hard-capped Level 3 requests
 * - X.2: Weighted implicit signals mirrored to BP54/N.6 `models_learning_captures`
 * - X.3: Canonical submission across page, MCP, CLI, Flows, external chat platforms, and AG-UI
 * - X.4: Knowledge-before-models review trigger, weekly spike P2 attention item, eval candidate queue
 * - X.5: One-time aggregate resolution notifications when a fixing release is promoted
 * - X.6: Strict org-local privacy, zero per-person admin queries, S.1 min group size + complementary
 *        suppression, BP54 content-capture gating, and cross-dataset self/erasure deletion
 * - X.7: Strict Decision 0054 availability gating when no AI model is configured
 */

const DAY_MS = 86_400_000;
const WEEK_MS = 7 * DAY_MS;
const ALL_CHANNELS = ["http", "mcp", "cli", "automation"] as const;
const NO_MODEL_REASON = NO_MODEL_CONFIGURED_REASON;

const FEEDBACK_ADMIN_PRIVILEGES = ["models.learning.manage"] as const;

const PERSONAL_OUTPUT_KINDS = new Set<FeedbackOutputKind>([
  "copilot_answer",
  "proactive_message",
  "gem",
  "research_report",
  "generated_image",
  "inline_completion",
  "auto_summary",
  "caption",
  "live_translation",
  "search_result",
]);

const memberBase = {
  version: 1,
  module: "copilot",
  execution: "inline",
  openWorld: false,
  channels: ALL_CHANNELS,
} as const;

const adminBase = {
  ...memberBase,
  administrative: true,
} as const;

export interface AiFeedbackServiceOptions {
  repository: AiFeedbackRepository;
  copilotRepository?: CopilotRepository;
  models: ModelService;
  learningCapture?: () => LearningCapturePort | undefined;
  learningGovernance?: () => LearningGovernancePort | undefined;
  bitemporalKnowledge?: () => BitemporalKnowledgePort | undefined;
  calendarOoo?: () => CalendarOooPort | undefined;
  documents?: Documents;
  authorization?: Authorization;
  artifactPermissions?: () => ArtifactPermissions | undefined;
  memberships?: Memberships;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  adminPrivileges?: AdminPrivilegeService;
  notifications?: Notifications;
  events?: Events;
  audit?: AuditRepository;
  now?: () => number;
}

export interface AiFeedbackService {
  port: AiFeedbackPort;
  capabilities: Capability[];
}

function cleanText(raw: string | undefined, max: number): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/gu, " ").trim().slice(0, max);
  return trimmed.length > 0 ? trimmed : undefined;
}

function channelFromContext(channel: ExecutionContext["channel"]): FeedbackChannel {
  switch (channel) {
    case "mcp": return "mcp";
    case "cli": return "cli";
    case "automation": return "flow";
    default: return "page";
  }
}

function defaultAppForOutputKind(kind: FeedbackOutputKind): string {
  switch (kind) {
    case "meeting_minutes": return "minutes";
    case "generated_doc":
    case "generated_slide":
    case "generated_image":
    case "inline_completion": return "office";
    case "search_result": return "knowledge";
    case "approval_summary": return "approvals";
    case "proposed_flow": return "automation";
    case "caption":
    case "live_translation": return "meet";
    default: return "copilot";
  }
}

function learningOutcomeForImplicit(signal: ImplicitFeedbackSignal): "accepted" | "retried" | "rejected" {
  switch (signal) {
    case "copied":
    case "inserted":
      return "accepted";
    case "regenerated":
    case "re_asked":
      return "retried";
    case "abandoned":
      return "rejected";
  }
}

function calendarDayBounds(nowMs: number, timeZone?: string): { start: number; end: number } {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23",
      }).formatToParts(new Date(nowMs));
      const num = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
      const elapsedInDayMs = ((num("hour") * 60 + num("minute")) * 60 + num("second")) * 1000 + (nowMs % 1000);
      const start = nowMs - elapsedInDayMs;
      return { start, end: start + DAY_MS };
    } catch {
      // Fallback to UTC day boundary below.
    }
  }
  const start = Math.floor(nowMs / DAY_MS) * DAY_MS;
  return { start, end: start + DAY_MS };
}

function departmentSubtreeIds(
  allDepts: readonly { id: string; parentId: string | null }[],
  rootId: string,
): Set<string> {
  const result = new Set<string>([rootId]);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const dept of allDepts) {
      if (dept.parentId && result.has(dept.parentId) && !result.has(dept.id)) {
        result.add(dept.id);
        expanded = true;
      }
    }
  }
  return result;
}

function fallbackRedactText(raw: string): string {
  return raw
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu, "[EMAIL]")
    .replace(/\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:sk|pk|ghp|gho|xoxb|xoxp|AKIA)[A-Za-z0-9_-]{8,})\b/gu, "[SECRET]")
    .replace(/\b\d{3}-\d{2}-\d{4}\b/gu, "[ID]")
    .replace(/(?:[$€£¥]|USD|EUR|GBP|CNY|JPY)\s*\d[\d,]*(?:\.\d{1,2})?/giu, "[MONEY]")
    .replace(/\b(?:INV|PO|ORD|CASE|ACCT|SSN)[-#]?\d[\w-]*\b/giu, "[ID]")
    .replace(/(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{2,4})[\s.-]\d{3,4}[\s.-]\d{4}\b/gu, "[PHONE]");
}

export function createAiFeedbackService(options: AiFeedbackServiceOptions): AiFeedbackService {
  const {
    repository,
    copilotRepository,
    models,
    learningCapture,
    learningGovernance,
    bitemporalKnowledge,
    calendarOoo,
    documents,
    authorization,
    artifactPermissions,
    memberships,
    minimumGroupSize,
    adminPrivileges,
    notifications,
    events,
    audit,
  } = options;
  const now = options.now ?? Date.now;

  async function isModelConfigured(context: ExecutionContext): Promise<boolean> {
    if (models.configured) return checkModelConfigured(models, context.workspace);
    const avail = await models.available(CHAT_USE, context);
    return avail.state === "ready";
  }

  async function requireModelConfigured(context: ExecutionContext): Promise<void> {
    if (!(await isModelConfigured(context))) {
      throw new WorkspaceError("not_configured", NO_MODEL_REASON);
    }
  }

  const availability = async (context: ExecutionContext) => {
    if (!(await isModelConfigured(context))) {
      return { state: "not_configured" as const, reason: NO_MODEL_REASON };
    }
    return { state: "ready" as const };
  };

  function requireActivePerson(context: ExecutionContext): void {
    if (context.actor.kind !== "person" || context.role === "guest") {
      throw new WorkspaceError("forbidden", "AI output feedback is available only to active organization members.");
    }
  }

  async function hasFeedbackAdmin(context: ExecutionContext): Promise<boolean> {
    if (context.delegation && !context.delegation.administer) return false;
    if (context.actor.kind === "service" && !context.scopes.includes("admin")) return false;
    if (context.role === "guest") return false;
    if (isUnrestrictedOrgAdmin(context)) return true;
    if (!adminPrivileges) return false;
    if (await adminPrivileges.isUnrestrictedAdmin(context).catch(() => false)) return true;
    const scope = await adminPrivileges.scopeForPrivileges(context, [...FEEDBACK_ADMIN_PRIVILEGES]).catch(() => undefined);
    return scope?.mode === "organization";
  }

  async function requireFeedbackAdmin(context: ExecutionContext, message: string): Promise<void> {
    if (!(await hasFeedbackAdmin(context))) {
      throw new WorkspaceError("forbidden", message);
    }
  }

  async function redactOutputText(workspace: string, raw: string): Promise<string> {
    const trimmed = raw.slice(0, 4_000);
    const capturePort = learningCapture?.();
    const primary = capturePort?.redactText
      ? await capturePort.redactText(workspace, trimmed).catch(() => trimmed)
      : trimmed;
    return fallbackRedactText(primary).slice(0, 4_000);
  }

  async function resolvePrimaryDepartment(workspace: string, userId: string): Promise<string | undefined> {
    if (!memberships) return undefined;
    if (memberships.memberProfiles) {
      const profiles = await memberships.memberProfiles(workspace, [userId]).catch(() => undefined);
      const dept = profiles?.get(userId)?.primaryDepartmentId ?? undefined;
      if (dept) return dept;
    }
    if (memberships.departmentChain) {
      const chain = await memberships.departmentChain(workspace, { user: userId }).catch(() => []);
      if (chain.length > 0) return chain[chain.length - 1];
    }
    return undefined;
  }

  async function resolveFeedbackAdmins(workspace: string): Promise<string[]> {
    const recipients = new Set<string>();
    if (adminPrivileges) {
      for (const priv of FEEDBACK_ADMIN_PRIVILEGES) {
        const who = await adminPrivileges.whoCan(workspace, priv).catch(() => undefined);
        for (const holder of who?.holders ?? []) recipients.add(holder.userId);
      }
    }
    if (recipients.size === 0 && memberships?.administrators) {
      for (const adminId of await memberships.administrators(workspace).catch(() => [])) {
        recipients.add(adminId);
      }
    }
    return [...recipients];
  }

  async function expireStaleRequests(workspace: string, context: ExecutionContext): Promise<FeedbackRequest[]> {
    const timestamp = now();
    const active = await repository.listRequests(workspace, { status: "active", limit: 500 });
    const stillActive: FeedbackRequest[] = [];
    for (const req of active) {
      if (req.endsAt <= timestamp) {
        const transitioned = await repository.expireRequestIfActive(workspace, req.id, timestamp);
        if (transitioned) {
          await events?.publish(context, "copilot.feedbackRequest.ended", {
            requestId: req.id,
            targetKind: req.targetKind,
            targetId: req.targetId,
            reason: "expired",
            endedAt: timestamp,
          }, { subject: req.id }).catch(() => undefined);
        }
      } else {
        stillActive.push(req);
      }
    }
    return stillActive;
  }

  async function resolveOutputMetadata(
    workspace: string,
    outputId: string,
    fallbackKind?: FeedbackOutputKind,
  ): Promise<RegisteredAiOutput | undefined> {
    const existing = await repository.getOutput(workspace, outputId);
    if (existing) return existing;
    if (copilotRepository) {
      const run = await copilotRepository.run(workspace, outputId).catch(() => undefined);
      if (run) {
        const sources: string[] = [];
        if (run.context && typeof run.context === "object") {
          if ("mentionRead" in run.context && Array.isArray(run.context.mentionRead)) {
            for (const ref of run.context.mentionRead) sources.push(`${ref.type}:${ref.id}`);
          }
          if ("resources" in run.context && Array.isArray(run.context.resources)) {
            for (const ref of run.context.resources) sources.push(`${ref.type}:${ref.id}`);
          }
          if ("passages" in run.context && Array.isArray(run.context.passages)) {
            for (const p of run.context.passages) sources.push(`knowledge.passage:${p.id}`);
          }
        }
        let redactedAnswer: string | undefined;
        if (run.answer) {
          const canCapture = await learningCapture?.()?.canStoreContent?.(workspace, run.user, "copilot").catch(() => false) ?? false;
          if (canCapture) {
            redactedAnswer = await redactOutputText(workspace, run.answer);
          }
        }
        return {
          workspace,
          outputId: run.id,
          outputKind: fallbackKind && PERSONAL_OUTPUT_KINDS.has(fallbackKind) ? fallbackKind : "copilot_answer",
          app: "copilot",
          useId: run.use,
          ...(run.skills?.[0]?.id ? { skillId: run.skills[0].id } : {}),
          knowledgeSources: [...new Set(sources)],
          recipientUserId: run.user,
          ...(redactedAnswer ? { outputTextRedacted: redactedAnswer } : {}),
          createdAt: run.startedAt,
        };
      }
    }
    return undefined;
  }

  async function assertCanAccessOutput(
    context: ExecutionContext,
    outputId: string,
    registered: RegisteredAiOutput | undefined,
    verifiedPlatform = false,
  ): Promise<void> {
    if (!registered) return;
    if (registered.recipientUserId === context.actor.id) return;

    // Single-recipient personal outputs strictly belong to their recipient (zero cross-user IDOR!).
    if (PERSONAL_OUTPUT_KINDS.has(registered.outputKind)) {
      if (registered.recipientUserId && registered.recipientUserId !== context.actor.id) {
        throw new WorkspaceError("forbidden", "You may only give feedback on your own private AI outputs.");
      }
      return;
    }

    // Shared outputs require live read authorization on the backing resource when another user submits feedback.
    if (registered.outputKind === "generated_doc" || registered.outputKind === "generated_slide") {
      let allowed = false;
      if (documents) {
        allowed = await documents.allowed(callerOf(context), outputId, "read").catch(() => false);
      } else if (authorization) {
        allowed = await authorization.check(context, { workspace: context.workspace, type: "drive.file", id: outputId }, "read")
          .then(() => true)
          .catch(() => false);
      }
      if (!allowed) {
        throw new WorkspaceError("forbidden", "You do not have read access to this AI-generated document.");
      }
      return;
    }

    if (registered.outputKind === "meeting_minutes") {
      let allowed = false;
      const artPerms = artifactPermissions?.();
      if (artPerms) {
        allowed = await artPerms.artifact(context, { workspace: context.workspace, type: "minutes.summary", id: outputId }, "minutes.read")
          .then(() => true)
          .catch(() => false);
      } else if (authorization) {
        allowed = await authorization.check(context, { workspace: context.workspace, type: "minutes.summary", id: outputId }, "read")
          .then(() => true)
          .catch(() => false);
      }
      if (!allowed) {
        throw new WorkspaceError("forbidden", "You do not have read access to these meeting minutes.");
      }
      return;
    }

    if (registered.outputKind === "chat_platform_reply") {
      // Cross-user feedback on a chat-platform reply is allowed ONLY via the unforgeable server-internal
      // `submitVerifiedPlatformFeedback` path after webhook signature + AGP-060 speaker link + message link verification.
      // Untrusted caller-supplied `input.channel` over HTTP/MCP/CLI can NEVER bypass this check!
      if (!verifiedPlatform) {
        throw new WorkspaceError("forbidden", "You may not access another person's chat platform AI reply.");
      }
      return;
    }

    if (registered.recipientUserId && registered.recipientUserId !== context.actor.id) {
      throw new WorkspaceError("forbidden", "You do not have access to this AI output.");
    }
  }

  async function resolveSkillCohortSize(
    workspace: string,
    skillId: string,
    scopePool: ReadonlySet<string>,
    rows: readonly FeedbackRecord[],
  ): Promise<number> {
    if (copilotRepository) {
      const skill = await copilotRepository.skill(workspace, skillId).catch(() => undefined);
      if (skill) {
        if (skill.scope === "personal") return scopePool.has(skill.owner.id) ? 1 : 0;
        if (skill.scope === "organization") return scopePool.size;
      }
      const gem = await copilotRepository.gem(workspace, skillId).catch(() => undefined);
      if (gem) {
        if (gem.scope !== "organization") return scopePool.has(gem.ownerId) ? 1 : 0;
        return scopePool.size;
      }
    }
    // Unregistered / ad-hoc skill IDs fail closed to distinct active contributors in scope!
    const contributors = new Set<string>();
    for (const r of rows) {
      if (scopePool.has(r.userId)) contributors.add(r.userId);
    }
    return contributors.size;
  }

  async function canRecipientReadSourceKey(
    workspace: string,
    recipientId: string,
    sourceKey: string,
  ): Promise<boolean> {
    const colon = sourceKey.indexOf(":");
    if (colon <= 0 || colon >= sourceKey.length - 1) return false;
    const type = sourceKey.slice(0, colon);
    const id = sourceKey.slice(colon + 1);
    const recipientCtx: ExecutionContext = {
      workspace,
      actor: { id: recipientId, name: recipientId, kind: "person" },
      scopes: ["read"],
      channel: "http",
      requestId: `spike-acl:${recipientId}`,
    };
    if (type === "drive.file" && documents) {
      return await documents.allowed(callerOf(recipientCtx), id, "read").catch(() => false);
    }
    if (authorization) {
      return await authorization.check(recipientCtx, { workspace, type, id }, "read")
        .then(() => true)
        .catch(() => false);
    }
    return false;
  }

  async function checkAndNotifySpike(context: ExecutionContext, record: FeedbackRecord): Promise<void> {
    if (!notifications || (record.verdict !== "bad" && record.verdict !== "problem")) return;
    const workspace = context.workspace;
    const timestamp = record.createdAt;
    const recentStart = timestamp - WEEK_MS;
    const baselineStart = timestamp - 2 * WEEK_MS;

    const [minSize, { hasMemberships, orgPool }] = await Promise.all([
      getMinimumGroupSize(minimumGroupSize?.(), workspace),
      loadOrgPools(workspace),
    ]);
    // S.1 privacy guard: never emit aggregate spike alerts when org cohort is below minimum group size.
    if (!hasMemberships || orgPool.size < minSize) return;

    const dimensions: { kind: "skill" | "task" | "source"; key: string; label: string; sourceKey?: string; filter: { skillId?: string; taskId?: string } }[] = [];
    if (record.skillId) {
      dimensions.push({ kind: "skill", key: `skill:${record.skillId}`, label: `skill ${record.skillId}`, filter: { skillId: record.skillId } });
    }
    if (record.taskId) {
      dimensions.push({ kind: "task", key: `task:${record.taskId}`, label: `task ${record.taskId}`, filter: { taskId: record.taskId } });
    }
    if (record.knowledgeSources.length > 0) {
      const src = record.knowledgeSources[0]!;
      dimensions.push({ kind: "source", key: `source:${src}`, label: `knowledge source ${src}`, sourceKey: src, filter: {} });
    }
    if (dimensions.length === 0) return;

    const recipients = await resolveFeedbackAdmins(workspace);
    if (recipients.length === 0) return;

    const weekBucket = Math.floor(timestamp / WEEK_MS);
    for (const dim of dimensions) {
      const rows = await repository.listFeedback(workspace, {
        ...dim.filter,
        explicitOnly: true,
        from: baselineStart,
        to: timestamp,
        limit: 2000,
      });
      const scoped = dim.kind === "source"
        ? rows.filter((r) => r.knowledgeSources.includes(dim.sourceKey!))
        : rows;

      // S.1 cohort check on skills: never spike-alert on a personal skill/Gem or narrow < minSize contributor skill.
      if (dim.kind === "skill" && record.skillId) {
        const skillCohort = await resolveSkillCohortSize(workspace, record.skillId, orgPool, scoped);
        if (skillCohort < minSize) continue;
      }

      // U.4 ACL check on knowledge source spikes: never embed an unreadable source ID into any admin's alert!
      let authorizedRecipients = recipients;
      if (dim.kind === "source" && dim.sourceKey) {
        const readableAdmins: string[] = [];
        for (const adminId of recipients) {
          if (await canRecipientReadSourceKey(workspace, adminId, dim.sourceKey)) {
            readableAdmins.push(adminId);
          }
        }
        if (readableAdmins.length === 0) continue;
        authorizedRecipients = readableAdmins;
      }

      const baselineRows = scoped.filter((r) => r.createdAt >= baselineStart && r.createdAt < recentStart);
      const recentRows = scoped.filter((r) => r.createdAt >= recentStart && r.createdAt <= timestamp);

      const isNeg = (r: FeedbackRecord) => r.verdict === "bad" || r.verdict === "problem";
      const isOutOfDateNeg = (r: FeedbackRecord) => isNeg(r) && r.reasons.includes("out_of_date");

      const recentTotal = recentRows.length;
      const recentBad = recentRows.filter(isNeg).length;
      const recentOutOfDate = recentRows.filter(isOutOfDateNeg).length;
      if (recentTotal < 2 || recentBad < 2) continue;

      const baselineTotal = baselineRows.length;
      const baselineBad = baselineRows.filter(isNeg).length;
      const baselineOutOfDate = baselineRows.filter(isOutOfDateNeg).length;

      const recentBadRate = recentBad / recentTotal;
      const baselineBadRate = baselineTotal > 0 ? baselineBad / baselineTotal : 0;
      const recentOodRate = recentOutOfDate / recentTotal;
      const baselineOodRate = baselineTotal > 0 ? baselineOutOfDate / baselineTotal : 0;

      const badDoubled = baselineTotal > 0
        ? (baselineBad > 0 ? recentBadRate >= baselineBadRate * 2 - 1e-9 : recentBadRate >= 0.5)
        : false;
      const oodDoubled = recentOutOfDate >= 2 && baselineTotal > 0
        ? (baselineOutOfDate > 0 ? recentOodRate >= baselineOodRate * 2 - 1e-9 : recentOodRate >= 0.5)
        : false;

      if (!badDoubled && !oodDoubled) continue;

      // Summarize main reasons (aggregate only — zero user IDs!).
      const reasonCounts = new Map<FeedbackReason, number>();
      for (const r of recentRows) {
        if (!isNeg(r)) continue;
        for (const reason of r.reasons) reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
      }
      const topReasons = [...reasonCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 3)
        .map(([reason, count]) => `${reason} (${count})`)
        .join(", ") || "unspecified";

      // Attach example output IDs STRICTLY gated by BP54 content capture (`outputSnapshot !== undefined`)!
      const capturedExamples = recentRows
        .filter((r) => isNeg(r) && r.outputSnapshot !== undefined)
        .slice(0, 3)
        .map((r) => r.outputId);

      const dedupHash = createHash("sha256")
        .update(`${workspace}:${dim.key}:${weekBucket}`)
        .digest("hex")
        .slice(0, 20);

      await notifications.notify(context, {
        recipients: authorizedRecipients,
        includeActor: authorizedRecipients.includes(context.actor.id),
        app: "copilot",
        category: "alert",
        key: `copilot.feedback.spike:${dedupHash}`,
        title: {
          id: "copilot.notify.feedback.spike.title",
          params: { target: dim.label },
        },
        body: {
          id: "copilot.notify.feedback.spike.body",
          params: {
            target: dim.label,
            rate: `${Math.round(recentBadRate * 100)}%`,
            baseline: `${Math.round(baselineBadRate * 100)}%`,
            reasons: topReasons,
            examples: capturedExamples.length > 0 ? capturedExamples.join(", ") : "none (content capture off)",
          },
        },
        link: "/#/admin/p/models.ai/feedback",
        resource: { type: FEEDBACK_RESOURCE, id: dedupHash },
        actor: "system",
        urgency: "normal",
        attention: {
          kind: "copilot.feedback.spike",
          level: "P2",
          levelReason: `Bad feedback rate on ${dim.label} doubled in the past 7 days (${Math.round(recentBadRate * 100)}% vs ${Math.round(baselineBadRate * 100)}% baseline). Top reasons: ${topReasons}.`,
          decision: false,
          secondLevelLinks: [
            { kind: "other", label: "Review AI feedback in Admin", href: "/#/admin/p/models.ai/feedback" },
            ...capturedExamples.map((oid) => ({
              kind: "other" as const,
              label: `Inspect captured output ${oid.slice(0, 12)}`,
              href: `/#/admin/p/models.ai/feedback?outputId=${encodeURIComponent(oid)}`,
            })),
          ],
        },
      }).catch(() => undefined);
      // Emit strictly ONE deduplicated P2 spike attention item for the highest-priority affected dimension.
      break;
    }
  }

  async function registerOutput(input: RegisterAiOutputInput): Promise<RegisteredAiOutput> {
    const app = input.app ?? defaultAppForOutputKind(input.outputKind);
    // SR-D / BP54: NEVER persist raw output text at rest unless content capture is enabled for the recipient & app,
    // and always de-identify PII/secrets before storing!
    let outputTextRedacted: string | undefined;
    if (input.outputText && input.recipientUserId) {
      const canCapture = await learningCapture?.()?.canStoreContent?.(input.workspace, input.recipientUserId, app).catch(() => false) ?? false;
      if (canCapture) {
        outputTextRedacted = await redactOutputText(input.workspace, input.outputText);
      }
    }
    const output: RegisteredAiOutput = {
      workspace: input.workspace,
      outputId: input.outputId.trim(),
      outputKind: input.outputKind,
      app,
      ...(input.useId ? { useId: input.useId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.modelId ? { modelId: input.modelId } : {}),
      ...(input.skillId ? { skillId: input.skillId } : {}),
      knowledgeSources: [...new Set((input.knowledgeSources ?? []).map((s) => s.trim()).filter(Boolean))],
      ...(input.releaseId ? { releaseId: input.releaseId } : {}),
      ...(input.processId ? { processId: input.processId } : {}),
      ...(input.processStep ? { processStep: input.processStep } : {}),
      ...(input.correlationId ? { correlationId: input.correlationId } : {}),
      ...(input.recipientUserId ? { recipientUserId: input.recipientUserId } : {}),
      ...(outputTextRedacted ? { outputTextRedacted } : {}),
      createdAt: now(),
    };
    await repository.putOutput(output);
    return output;
  }

  async function submitFeedbackInternal(
    context: ExecutionContext,
    input: SubmitFeedbackInput,
    verifiedPlatform: boolean,
  ): Promise<FeedbackRecord> {
    await requireModelConfigured(context);
    requireActivePerson(context);

    const outputId = input.outputId?.trim();
    if (!outputId) throw new WorkspaceError("invalid_input", "outputId must be a non-empty string.");
    if (!isFeedbackVerdict(input.verdict)) {
      throw new WorkspaceError("invalid_input", `verdict must be one of: ${feedbackVerdicts.join(", ")}.`);
    }

    const reasons = [...new Set((input.reasons ?? []).filter(isFeedbackReason))];
    if ((input.reasons ?? []).length !== reasons.length && (input.reasons ?? []).some((r) => !isFeedbackReason(r))) {
      throw new WorkspaceError("invalid_input", `reasons must be values from: ${feedbackReasons.join(", ")}.`);
    }
    if (input.verdict === "good" && reasons.length > 0) {
      throw new WorkspaceError("invalid_input", 'Positive ("good") feedback asks nothing more and cannot include negative reasons.');
    }

    if (input.requestId !== undefined) {
      const req = await repository.getRequest(context.workspace, input.requestId);
      if (!req) {
        throw new WorkspaceError("not_found", "Feedback request not found.");
      }
    }

    const note = cleanText(input.note, FEEDBACK_NOTE_MAX_LENGTH);
    const channel: FeedbackChannel = input.channel && isFeedbackChannel(input.channel)
      ? input.channel
      : channelFromContext(context.channel);
    const level: FeedbackLevel = input.level !== undefined
      ? input.level
      : (input.requestId ? 3 : 2);

    const registered = await resolveOutputMetadata(context.workspace, outputId, input.outputKind);
    await assertCanAccessOutput(context, outputId, registered, verifiedPlatform);

    const outputKind: FeedbackOutputKind = input.outputKind && isFeedbackOutputKind(input.outputKind)
      ? input.outputKind
      : (registered?.outputKind ?? "copilot_answer");
    const app = registered?.app ?? defaultAppForOutputKind(outputKind);
    const departmentId = await resolvePrimaryDepartment(context.workspace, context.actor.id);

    // Enforce SR-D / BP54 content capture gate: outputSnapshot stays NULL unless content capture is ON for
    // caller's dept & app AND NEVER persists another user's output snapshot onto the caller's feedback row!
    const isCrossUserOutput = Boolean(
      registered && (
        (registered.recipientUserId && registered.recipientUserId !== context.actor.id)
        || (registered.outputKind === "chat_platform_reply" && registered.recipientUserId !== context.actor.id)
      ),
    );
    let outputSnapshot: FeedbackOutputSnapshot | undefined;
    const capturePort = learningCapture?.();
    if (!isCrossUserOutput && registered?.outputTextRedacted && capturePort?.canStoreContent) {
      const callerAllowed = await capturePort.canStoreContent(context.workspace, context.actor.id, app).catch(() => false);
      if (callerAllowed) {
        const safeText = await redactOutputText(context.workspace, registered.outputTextRedacted);
        outputSnapshot = { text: safeText, redacted: true, app };
      }
    }

    // Determine true BP54 audience — NEVER fabricate "org_wide" solely because content capture is enabled!
    let trueAudience: "private" | "org_wide" = "private";
    if (!PERSONAL_OUTPUT_KINDS.has(outputKind) && (outputKind === "generated_doc" || outputKind === "generated_slide")) {
      const orgWide = await learningGovernance?.()?.isFileOrgWide?.(context.workspace, outputId).catch(() => false) ?? false;
      if (orgWide) trueAudience = "org_wide";
    }

    // Mirror weighted signal into `models_learning_captures` (same learning store as N.6/BP54!) and store `captureId` for cascade deletion.
    let captureId: string | undefined;
    if (capturePort) {
      const captureResult = await capturePort.recordAiOutcome(context, {
        app,
        outcome: input.verdict === "good" ? "accepted" : "rejected",
        ...(registered?.modelId ? { modelId: registered.modelId } : {}),
        capabilityIds: ["copilot.feedback.submit"],
        objectTypes: [
          `feedback_verdict:${input.verdict}`,
          `output_kind:${outputKind}`,
          ...reasons.map((r) => `feedback_reason:${r}`),
          ...(registered?.processId ? [`process:${registered.processId}`] : []),
          ...(registered?.skillId ? [`skill:${registered.skillId}`] : []),
        ],
        audience: trueAudience,
        sourceResourceType: outputKind,
        sourceResourceId: outputId,
        ...(outputSnapshot?.text
          ? { content: { answer: outputSnapshot.text, ...(note ? { edited: await redactOutputText(context.workspace, note) } : {}) } }
          : {}),
      }).catch(() => undefined);
      if (captureResult?.captured && captureResult.id) {
        captureId = captureResult.id;
      }
    }

    const timestamp = now();
    const evalCandidateState: FeedbackEvalCandidateState = input.verdict === "bad" && Boolean(note)
      ? "offered"
      : "none";

    const record: FeedbackRecord = {
      id: randomUUID(),
      workspace: context.workspace,
      userId: context.actor.id,
      ...(departmentId ? { departmentId } : {}),
      outputId,
      outputKind,
      level,
      channel,
      verdict: input.verdict,
      signalWeight: input.verdict === "good" ? "medium" : "high",
      reasons,
      ...(note ? { note } : {}),
      ...(outputSnapshot ? { outputSnapshot } : {}),
      ...(captureId ? { captureId } : {}),
      ...(registered?.useId ? { useId: registered.useId } : {}),
      ...(registered?.taskId ? { taskId: registered.taskId } : {}),
      ...(registered?.modelId ? { modelId: registered.modelId } : {}),
      ...(registered?.skillId ? { skillId: registered.skillId } : {}),
      knowledgeSources: registered?.knowledgeSources ?? [],
      ...(registered?.releaseId ? { releaseId: registered.releaseId } : {}),
      ...(registered?.processId ? { processId: registered.processId } : {}),
      ...(registered?.processStep ? { processStep: registered.processStep } : {}),
      ...(registered?.correlationId ? { correlationId: registered.correlationId } : (context.correlationId ? { correlationId: context.correlationId } : {})),
      ...(input.requestId ? { requestId: input.requestId } : {}),
      evalCandidateState,
      createdAt: timestamp,
    };

    await repository.atomically(async (store) => {
      await store.insertFeedback(record);
      if (input.requestId) {
        const existingPrompt = await store.findPrompt(context.workspace, input.requestId, context.actor.id, outputId);
        if (existingPrompt) {
          await store.putPrompt({ ...existingPrompt, status: "answered", resolvedAt: timestamp });
        } else {
          await store.putPrompt({
            id: randomUUID(),
            workspace: context.workspace,
            requestId: input.requestId,
            userId: context.actor.id,
            outputId,
            status: "answered",
            promptedAt: timestamp,
            resolvedAt: timestamp,
          });
        }
      }
    });

    // X.4 "Knowledge before models": check Part U validity/conflicts BEFORE tuning prompts or models!
    const knowledgeReason: "out_of_date" | "missing_sources" | undefined = reasons.includes("out_of_date")
      ? "out_of_date"
      : reasons.includes("missing_sources")
        ? "missing_sources"
        : undefined;
    if (knowledgeReason && record.knowledgeSources.length > 0) {
      await bitemporalKnowledge?.()?.flagSourceReview?.(context.workspace, {
        sourceKeys: record.knowledgeSources,
        reason: knowledgeReason,
        ...(record.skillId ? { skillId: record.skillId } : {}),
        ...(record.taskId ? { taskId: record.taskId } : {}),
        feedbackId: record.id,
      }).catch(() => undefined);
    }

    // X.4 Weekly spike detection (one deduplicated P2 attention item for models.learning.manage admins).
    await checkAndNotifySpike(context, record);

    await events?.publish(context, "copilot.feedback.submitted", {
      feedbackId: record.id,
      outputId: record.outputId,
      outputKind: record.outputKind,
      verdict: input.verdict,
      level: record.level,
      channel: record.channel,
      reasons: record.reasons,
      ...(record.useId ? { useId: record.useId } : {}),
      ...(record.taskId ? { taskId: record.taskId } : {}),
      ...(record.skillId ? { skillId: record.skillId } : {}),
      ...(record.releaseId ? { releaseId: record.releaseId } : {}),
      ...(record.requestId ? { requestId: record.requestId } : {}),
    }, { subject: record.id }).catch(() => undefined);

    // Never return another user's outputSnapshot text in the submit response.
    if (isCrossUserOutput && record.outputSnapshot) {
      const { outputSnapshot: _omitted, ...safeRecord } = record;
      return safeRecord;
    }
    return record;
  }

  async function submitFeedback(context: ExecutionContext, input: SubmitFeedbackInput): Promise<FeedbackRecord> {
    return submitFeedbackInternal(context, input, false);
  }

  async function submitVerifiedPlatformFeedback(
    context: ExecutionContext,
    input: SubmitFeedbackInput & { channel: FeedbackChannel },
  ): Promise<FeedbackRecord> {
    return submitFeedbackInternal(context, input, true);
  }

  async function recordImplicitSignal(context: ExecutionContext, input: RecordImplicitSignalInput): Promise<FeedbackRecord> {
    await requireModelConfigured(context);
    requireActivePerson(context);

    const outputId = input.outputId?.trim();
    if (!outputId) throw new WorkspaceError("invalid_input", "outputId must be a non-empty string.");
    if (!isImplicitFeedbackSignal(input.signal)) {
      throw new WorkspaceError("invalid_input", `signal must be one of: ${implicitFeedbackSignals.join(", ")}.`);
    }

    const weight = IMPLICIT_SIGNAL_DEFAULT_WEIGHTS[input.signal];
    const channel: FeedbackChannel = input.channel && isFeedbackChannel(input.channel)
      ? input.channel
      : channelFromContext(context.channel);
    const registered = await resolveOutputMetadata(context.workspace, outputId, input.outputKind);
    await assertCanAccessOutput(context, outputId, registered, false);

    const outputKind: FeedbackOutputKind = input.outputKind && isFeedbackOutputKind(input.outputKind)
      ? input.outputKind
      : (registered?.outputKind ?? "copilot_answer");
    const app = input.app ?? registered?.app ?? defaultAppForOutputKind(outputKind);
    const departmentId = await resolvePrimaryDepartment(context.workspace, context.actor.id);

    let captureId: string | undefined;
    const capturePort = learningCapture?.();
    if (capturePort) {
      const captureResult = await capturePort.recordAiOutcome(context, {
        app,
        outcome: learningOutcomeForImplicit(input.signal),
        ...(registered?.modelId ? { modelId: registered.modelId } : {}),
        capabilityIds: ["copilot.feedback.signal"],
        objectTypes: [
          `implicit_signal:${input.signal}`,
          `signal_weight:${weight}`,
          `output_kind:${outputKind}`,
          ...(registered?.skillId ? [`skill:${registered.skillId}`] : []),
          ...(registered?.processId ? [`process:${registered.processId}`] : []),
        ],
        audience: "private",
        sourceResourceType: outputKind,
        sourceResourceId: outputId,
      }).catch(() => undefined);
      if (captureResult?.captured && captureResult.id) {
        captureId = captureResult.id;
      }
    }

    const record: FeedbackRecord = {
      id: randomUUID(),
      workspace: context.workspace,
      userId: context.actor.id,
      ...(departmentId ? { departmentId } : {}),
      outputId,
      outputKind,
      level: 1,
      channel,
      implicitSignal: input.signal,
      signalWeight: weight,
      reasons: [],
      ...(captureId ? { captureId } : {}),
      ...(registered?.useId ? { useId: registered.useId } : {}),
      ...(registered?.taskId ? { taskId: registered.taskId } : {}),
      ...(registered?.modelId ? { modelId: registered.modelId } : {}),
      ...(registered?.skillId ? { skillId: registered.skillId } : {}),
      knowledgeSources: registered?.knowledgeSources ?? [],
      ...(registered?.releaseId ? { releaseId: registered.releaseId } : {}),
      ...(registered?.processId ? { processId: registered.processId } : {}),
      ...(registered?.processStep ? { processStep: registered.processStep } : {}),
      ...(registered?.correlationId ? { correlationId: registered.correlationId } : (context.correlationId ? { correlationId: context.correlationId } : {})),
      evalCandidateState: "none",
      createdAt: now(),
    };

    await repository.insertFeedback(record);
    return record;
  }

  async function loadOrgPools(workspace: string): Promise<{
    hasMemberships: boolean;
    orgPool: Set<string>;
    allDepts: { id: string; parentId: string | null; name: string; displayPath: string }[];
    deptUsers: Map<string, Set<string>>;
  }> {
    if (!memberships) {
      return { hasMemberships: false, orgPool: new Set(), allDepts: [], deptUsers: new Map() };
    }
    const [membersForReview, allDepts] = await Promise.all([
      memberships.listMembersForReview ? memberships.listMembersForReview(workspace).catch(() => []) : Promise.resolve([]),
      memberships.listDepartments ? memberships.listDepartments(workspace).catch(() => []) : Promise.resolve([]),
    ]);
    const orgPool = new Set<string>();
    const deptUsers = new Map<string, Set<string>>();
    for (const m of membersForReview) {
      if (m.state !== "active" || m.role === "guest") continue;
      orgPool.add(m.userId);
    }
    if (orgPool.size === 0 && memberships.memberIds) {
      const ids = await memberships.memberIds(workspace).catch(() => []);
      for (const id of ids) orgPool.add(id);
    }
    for (const dept of allDepts) {
      if (memberships.departmentMemberUserIds) {
        const members = await memberships.departmentMemberUserIds(workspace, dept.id, true).catch(() => []);
        deptUsers.set(dept.id, new Set(members.filter((uid) => orgPool.size === 0 || orgPool.has(uid))));
      } else {
        const set = new Set<string>();
        const subIds = departmentSubtreeIds(allDepts, dept.id);
        for (const m of membersForReview) {
          if (m.state !== "active" || m.role === "guest") continue;
          if (m.primaryDepartmentId && subIds.has(m.primaryDepartmentId)) set.add(m.userId);
        }
        deptUsers.set(dept.id, set);
      }
    }
    return { hasMemberships: true, orgPool, allDepts, deptUsers };
  }

  function buildStatsBucket(
    key: string,
    label: string,
    headcount: number,
    minSize: number,
    rows: readonly FeedbackRecord[],
  ): FeedbackStatsBucket {
    const gated = suppressSmallGroup(headcount, minSize, { ok: true as const });
    if (gated.suppressed) {
      return {
        key,
        label,
        suppressed: true,
        headcount: gated.headcount,
        minimumGroupSize: gated.minimumGroupSize,
        message: gated.message,
        totalCount: null,
        goodCount: null,
        badCount: null,
        problemCount: null,
        badRate: null,
        mainReasons: [],
      };
    }
    let goodCount = 0;
    let badCount = 0;
    let problemCount = 0;
    const reasonCounts = new Map<FeedbackReason, number>();
    for (const r of rows) {
      if (r.verdict === "good") goodCount += 1;
      else if (r.verdict === "bad") badCount += 1;
      else if (r.verdict === "problem") problemCount += 1;
      for (const reason of r.reasons) {
        reasonCounts.set(reason, (reasonCounts.get(reason) ?? 0) + 1);
      }
    }
    const totalCount = goodCount + badCount + problemCount;
    const badRate = totalCount > 0 ? Number(((badCount + problemCount) / totalCount).toFixed(4)) : 0;
    const mainReasons: FeedbackReasonCount[] = [...reasonCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 5)
      .map(([reason, count]) => ({ reason, count }));
    return {
      key,
      label,
      suppressed: false,
      headcount: gated.headcount,
      minimumGroupSize: gated.minimumGroupSize,
      totalCount,
      goodCount,
      badCount,
      problemCount,
      badRate,
      mainReasons,
    };
  }

  async function rolloutFeedbackSummary(workspace: string, input: RolloutFeedbackSummaryInput): Promise<RolloutFeedbackSummary> {
    const [minSize, { hasMemberships, orgPool, deptUsers }] = await Promise.all([
      getMinimumGroupSize(minimumGroupSize?.(), workspace),
      loadOrgPools(workspace),
    ]);
    let headcount = 0;
    const cohort = new Set<string>();
    if (hasMemberships) {
      if (input.departmentIds?.length) {
        for (const deptId of input.departmentIds) {
          const members = deptUsers.get(deptId);
          if (members) {
            for (const uid of members) cohort.add(uid);
          }
        }
        headcount = cohort.size;
      } else {
        for (const uid of orgPool) cohort.add(uid);
        headcount = orgPool.size;
      }
    }
    if (!hasMemberships || headcount < minSize) {
      return {
        suppressed: true,
        headcount,
        minimumGroupSize: minSize,
        totalCount: null,
        badCount: null,
        badRate: null,
      };
    }

    const rows = await repository.listFeedback(workspace, {
      releaseId: input.releaseId,
      explicitOnly: true,
      ...(input.since !== undefined ? { from: input.since } : {}),
      limit: 5000,
    });
    // Filter by resolved cohort membership (consistent with secondary-department headcount!).
    const scoped = rows.filter((r) => cohort.has(r.userId));
    const totalCount = scoped.length;
    const badCount = scoped.filter((r) => r.verdict === "bad" || r.verdict === "problem").length;
    const badRate = totalCount > 0 ? Number((badCount / totalCount).toFixed(4)) : 0;
    return {
      suppressed: false,
      headcount,
      minimumGroupSize: minSize,
      totalCount,
      badCount,
      badRate,
    };
  }

  async function listAcceptedEvalCases(workspace: string, input: AcceptedEvalCasesFilter = {}): Promise<AcceptedFeedbackEvalCase[]> {
    const rows = await repository.listFeedback(workspace, {
      evalCandidateState: "accepted",
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.skillId ? { skillId: input.skillId } : {}),
      limit: input.limit ?? 200,
    });
    const slugSet = input.processSlugs?.length ? new Set(input.processSlugs) : undefined;
    return rows
      .filter((r) => (!input.useId || r.useId === input.useId)
        && (!slugSet || (r.processId !== undefined && slugSet.has(r.processId))))
      .map((r): AcceptedFeedbackEvalCase => ({
        feedbackId: r.id,
        outputId: r.outputId,
        outputKind: r.outputKind,
        ...(r.useId ? { useId: r.useId } : {}),
        ...(r.taskId ? { taskId: r.taskId } : {}),
        ...(r.modelId ? { modelId: r.modelId } : {}),
        ...(r.skillId ? { skillId: r.skillId } : {}),
        ...(r.releaseId ? { releaseId: r.releaseId } : {}),
        ...(r.processId ? { processId: r.processId } : {}),
        ...(r.processStep ? { processStep: r.processStep } : {}),
        reasons: r.reasons,
        note: r.note ?? "",
        ...(r.outputSnapshot ? { outputSnapshot: r.outputSnapshot } : {}),
        evalCandidateState: r.evalCandidateState,
        ...(r.evalCaseId ? { evalCaseId: r.evalCaseId } : {}),
        ...(r.expectedGuidance ? { expectedGuidance: r.expectedGuidance } : {}),
        createdAt: r.createdAt,
      }));
  }

  async function notifyResolvedFeedback(
    context: ExecutionContext,
    input: NotifyResolvedFeedbackInput,
  ): Promise<NotifyResolvedFeedbackResult> {
    const summary = cleanText(input.summary, 400);
    if (!summary) return { notifiedCount: 0, resolvedFeedbackCount: 0 };

    const rows = await repository.listFeedback(context.workspace, {
      ...(input.skillId ? { skillId: input.skillId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      explicitOnly: true,
      limit: 5000,
    });
    const reasonSet = input.reasons?.length ? new Set(input.reasons) : undefined;
    const matching = rows.filter((r) => (r.verdict === "bad" || r.verdict === "problem")
      && r.resolutionNotifiedAt === undefined
      && (!reasonSet || r.reasons.some((reason) => reasonSet.has(reason))));
    if (matching.length === 0) return { notifiedCount: 0, resolvedFeedbackCount: 0 };

    const byUser = new Map<string, FeedbackRecord[]>();
    for (const row of matching) {
      const list = byUser.get(row.userId) ?? [];
      list.push(row);
      byUser.set(row.userId, list);
    }

    const timestamp = now();
    let notifiedCount = 0;
    for (const [userId, userRows] of byUser) {
      let sent = false;
      if (notifications) {
        const res = await notifications.notify(context, {
          recipients: [userId],
          includeActor: true,
          app: "copilot",
          category: "update",
          key: `copilot.feedback.resolved:${input.releaseId}:${userId}`,
          title: { id: "copilot.notify.feedback.resolved.title" },
          body: { id: "copilot.notify.feedback.resolved.body", params: { summary } },
          link: "/#/copilot",
          resource: { type: FEEDBACK_RESOURCE, id: input.releaseId },
          actor: "system",
          urgency: "normal",
          attention: {
            kind: "copilot.feedback.resolved",
            level: "P3",
            levelReason: "One-time aggregate notice that reported AI output quality issues were fixed in a promoted release.",
            decision: false,
          },
        }).catch(() => ({ told: [] as string[] }));
        sent = res.told.includes(userId);
      } else {
        sent = true;
      }
      if (sent) notifiedCount += 1;
      for (const row of userRows) {
        await repository.updateFeedback({
          ...row,
          resolvedByReleaseId: input.releaseId,
          resolutionNotifiedAt: timestamp,
        });
      }
    }

    // X.5 / X.6: Return strictly aggregate counts — NEVER return reporter user IDs!
    return {
      notifiedCount,
      resolvedFeedbackCount: matching.length,
    };
  }

  async function purgeUserFeedback(
    workspace: string,
    userId: string,
  ): Promise<{ feedbackDeleted: number; promptsDeleted: number; outputsDeleted: number }> {
    const [feedbackDeleted, promptsDeleted, outputsDeleted] = await repository.atomically(async (store) => {
      const fb = await store.deleteFeedbackByUser(workspace, userId);
      const pr = await store.deletePromptsByUser(workspace, userId);
      const out = await store.deleteOutputsByUser(workspace, userId);
      await store.deleteUserPreferences(workspace, userId);
      return [fb, pr, out] as const;
    });
    return { feedbackDeleted, promptsDeleted, outputsDeleted };
  }

  async function linkChatPlatformMessage(input: LinkChatPlatformMessageInput): Promise<ChatPlatformOutputLink> {
    const link: ChatPlatformOutputLink = {
      workspace: input.workspace,
      installationId: input.installationId,
      conversation: input.conversation,
      platformMessageId: input.platformMessageId,
      outputId: input.outputId,
      outputKind: input.outputKind,
      ...(input.runId ? { runId: input.runId } : {}),
      createdAt: now(),
    };
    await repository.putChatPlatformLink(link);
    return link;
  }

  const port: AiFeedbackPort = {
    registerOutput,
    listOutputsByCorrelation: async (workspace, correlationId) =>
      repository.listOutputsByCorrelation ? repository.listOutputsByCorrelation(workspace, correlationId) : [],
    recordImplicitSignal,
    submitFeedback,
    submitVerifiedPlatformFeedback,
    linkChatPlatformMessage,
    resolveChatPlatformMessage: (workspace, installationId, conversation, platformMessageId) =>
      repository.getChatPlatformLink(workspace, installationId, conversation, platformMessageId),
    rolloutFeedbackSummary,
    listAcceptedEvalCases,
    notifyResolvedFeedback,
    purgeUserFeedback,
  };

  function cap<Input>(
    definition: CapabilityDefinition,
    run: (input: Input, context: ExecutionContext) => Promise<unknown>,
  ): Capability {
    return {
      definition,
      availability,
      run: async (input, context) => {
        await requireModelConfigured(context);
        return run(input as Input, context);
      },
    };
  }

  const capabilities: Capability[] = [
    // 1. copilot.feedback.submit
    cap<SubmitFeedbackInput>({
      ...memberBase,
      id: "copilot.feedback.submit",
      kind: "command",
      effect: "write",
      idempotent: false,
      requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: FEEDBACK_RESOURCE }],
      description: "Submits explicit Good, Bad, or Problem feedback on any AI output across page, MCP, CLI, Flows, external chat platforms, or AG-UI, recording model/use/skill/release context, updating learning signals, offering evaluation candidates, and checking knowledge sources before tuning models.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["outputId", "verdict"],
        properties: {
          outputId: { type: "string", minLength: 1, maxLength: 200, description: "Identifier of the AI output being rated." },
          verdict: feedbackVerdictSchema,
          reasons: { type: "array", items: feedbackReasonSchema, maxItems: 7, description: "Optional structured reasons (only for bad or problem verdicts)." },
          note: { type: "string", maxLength: FEEDBACK_NOTE_MAX_LENGTH, description: "Optional short note describing what was wrong or needed." },
          level: { type: "integer", enum: [...feedbackLevels], description: "Feedback taxonomy level (0-3)." },
          channel: feedbackChannelSchema,
          outputKind: feedbackOutputKindSchema,
          requestId: { type: "string", minLength: 1, maxLength: 200, description: "Optional Level 3 feedback request identifier when answering a targeted prompt." },
        },
      },
      output: feedbackRecordSchema,
    }, (input, context) => submitFeedback(context, input)),

    // 2. copilot.feedback.signal
    cap<RecordImplicitSignalInput>({
      ...memberBase,
      id: "copilot.feedback.signal",
      kind: "command",
      effect: "write",
      idempotent: false,
      requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: FEEDBACK_RESOURCE }],
      description: "Records an extended Level 1 implicit work signal (copied, inserted, regenerated, re_asked, or abandoned) on an AI output with its default weight into both the feedback store and the unified BP54/N.6 learning captures table.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["outputId", "signal"],
        properties: {
          outputId: { type: "string", minLength: 1, maxLength: 200, description: "Identifier of the AI output." },
          signal: implicitFeedbackSignalSchema,
          outputKind: feedbackOutputKindSchema,
          channel: feedbackChannelSchema,
          app: { type: "string", minLength: 1, maxLength: 80, description: "Optional originating workspace app id." },
        },
      },
      output: feedbackRecordSchema,
    }, (input, context) => recordImplicitSignal(context, input)),

    // 3. copilot.feedback.list (strictly self-view only — X.6!)
    cap<{ includeImplicit?: boolean; limit?: number }>({
      ...memberBase,
      id: "copilot.feedback.list",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: FEEDBACK_RESOURCE }],
      description: "Lists the authenticated caller's own submitted AI output feedback records for self-inspection and deletion. Never exposes another person's feedback or supports querying by another user.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          includeImplicit: { type: "boolean", description: "When true, also includes Level 1 implicit signals recorded for the caller." },
          limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of feedback items to return." },
        },
      },
      output: {
        type: "object",
        required: ["items"],
        properties: {
          items: { type: "array", items: feedbackRecordSchema },
        },
      },
    }, async (input, context) => {
      requireActivePerson(context);
      const rawItems = await repository.listFeedback(context.workspace, {
        userId: context.actor.id,
        explicitOnly: input.includeImplicit !== true,
        limit: input.limit ?? 100,
      });
      // Defense-in-depth: never expose an outputSnapshot belonging to a different recipient user in self-list!
      const items: FeedbackRecord[] = [];
      for (const item of rawItems) {
        if (item.outputSnapshot) {
          const reg = await repository.getOutput(context.workspace, item.outputId);
          if (reg && (
            (reg.recipientUserId && reg.recipientUserId !== context.actor.id)
            || (reg.outputKind === "chat_platform_reply" && reg.recipientUserId !== context.actor.id)
          )) {
            const { outputSnapshot: _omitted, ...safeItem } = item;
            items.push(safeItem);
            continue;
          }
        }
        items.push(item);
      }
      return { items };
    }),

    // 4. copilot.feedback.delete (strict ownership + cross-dataset purge — X.6!)
    cap<{ id: string }>({
      ...memberBase,
      id: "copilot.feedback.delete",
      kind: "command",
      effect: "destructive",
      idempotent: false,
      requires: { scopes: ["write"] },
      acts: [{ act: "delete", resource: FEEDBACK_RESOURCE }],
      description: "Permanently deletes one of the caller's own AI feedback records from ai_feedback, prompt records, linked BP54 learning captures, derived dataset release samples, and evaluation candidate cases so deleted feedback leaves every dataset.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200, description: "Identifier of the caller's feedback record to delete." },
        },
      },
      output: {
        type: "object",
        required: ["deleted", "id", "captureDeleted", "samplesRemoved"],
        properties: {
          deleted: { type: "boolean" },
          id: { type: "string" },
          captureDeleted: { type: "boolean" },
          samplesRemoved: { type: "integer", minimum: 0 },
        },
      },
    }, async (input, context) => {
      requireActivePerson(context);
      const existing = await repository.getFeedback(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", "Feedback record not found.");
      if (existing.userId !== context.actor.id) {
        throw new WorkspaceError("forbidden", "You can only delete your own feedback.");
      }
      await repository.atomically(async (store) => {
        await store.deleteFeedback(context.workspace, existing.id);
        await store.clearPromptsForOutput(context.workspace, context.actor.id, existing.outputId);
      });
      let captureDeleted = false;
      let samplesRemoved = 0;
      if (existing.captureId && learningCapture?.()?.deleteCapture) {
        const res = await learningCapture()!.deleteCapture!(context.workspace, existing.captureId);
        captureDeleted = res.captureDeleted;
        samplesRemoved = res.samplesRemoved;
      }
      return { deleted: true, id: existing.id, captureDeleted, samplesRemoved };
    }),

    // 5. copilot.feedback.preferences.get
    cap<Record<string, never>>({
      ...memberBase,
      id: "copilot.feedback.preferences.get",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: FEEDBACK_RESOURCE }],
      description: "Reads the authenticated member's AI feedback preference indicating whether targeted Level 3 feedback request prompts are enabled on their account.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: {
        type: "object",
        required: ["workspace", "userId", "requestsEnabled", "updatedAt"],
        properties: {
          workspace: { type: "string" },
          userId: { type: "string" },
          requestsEnabled: { type: "boolean" },
          updatedAt: { type: "number" },
        },
      },
    }, async (_input, context) => {
      requireActivePerson(context);
      const existing = await repository.getUserPreferences(context.workspace, context.actor.id);
      return existing ?? {
        workspace: context.workspace,
        userId: context.actor.id,
        requestsEnabled: true,
        updatedAt: 0,
      };
    }),

    // 6. copilot.feedback.preferences.set
    cap<{ requestsEnabled: boolean }>({
      ...memberBase,
      id: "copilot.feedback.preferences.set",
      kind: "command",
      effect: "write",
      idempotent: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: FEEDBACK_RESOURCE }],
      description: "Updates the authenticated member's preference for Level 3 targeted feedback request prompts. Turning requests off suppresses all targeted prompts while keeping quiet Level 2 Good/Bad controls available.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["requestsEnabled"],
        properties: {
          requestsEnabled: { type: "boolean", description: "Whether targeted Level 3 feedback requests may prompt this person." },
        },
      },
      output: {
        type: "object",
        required: ["workspace", "userId", "requestsEnabled", "updatedAt"],
        properties: {
          workspace: { type: "string" },
          userId: { type: "string" },
          requestsEnabled: { type: "boolean" },
          updatedAt: { type: "number" },
        },
      },
    }, async (input, context) => {
      requireActivePerson(context);
      const prefs: FeedbackUserPreferences = {
        workspace: context.workspace,
        userId: context.actor.id,
        requestsEnabled: Boolean(input.requestsEnabled),
        updatedAt: now(),
      };
      await repository.putUserPreferences(prefs);
      return prefs;
    }),

    // 7. copilot.feedbackRequest.create
    cap<{
      askerLabel: string;
      targetKind: FeedbackRequestTargetKind;
      targetId: string;
      targetLabel: string;
      targetDepartments?: string[];
      targetGroups?: string[];
      startsAt?: number;
      endsAt: number;
      maxPerPerson?: number;
      questionText?: string;
    }>({
      ...adminBase,
      id: "copilot.feedbackRequest.create",
      kind: "command",
      effect: "write",
      idempotent: false,
      audited: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "create", resource: FEEDBACK_REQUEST_RESOURCE }],
      description: "Creates a scoped, time-boxed Level 3 feedback request naming the asker, target feature/task/skill/release rollout, target departments or groups, end time, and per-person cap, subject to hard platform pacing rules.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["askerLabel", "targetKind", "targetId", "targetLabel", "endsAt"],
        properties: {
          askerLabel: { type: "string", minLength: 1, maxLength: 120, description: "Who is asking for feedback, shown verbatim on prompts (for example IT or Operations)." },
          targetKind: feedbackRequestTargetKindSchema,
          targetId: { type: "string", minLength: 1, maxLength: 200, description: "Identifier of the feature, task, skill, or release rollout." },
          targetLabel: { type: "string", minLength: 1, maxLength: 200, description: "Human-readable name of the targeted AI feature or rollout." },
          targetDepartments: { type: "array", items: { type: "string", minLength: 1 }, description: "Department IDs eligible to receive this feedback request." },
          targetGroups: { type: "array", items: { type: "string", minLength: 1 }, description: "Group IDs eligible to receive this feedback request." },
          startsAt: { type: "number", description: "Optional Unix ms start timestamp (defaults to now)." },
          endsAt: { type: "number", description: "Required Unix ms timestamp when this request automatically ends." },
          maxPerPerson: { type: "integer", minimum: 1, maximum: 50, description: "Maximum number of times this request may prompt one person (defaults to 3; platform still caps at 1/day across all requests)." },
          questionText: { type: "string", maxLength: FEEDBACK_QUESTION_MAX_LENGTH, description: "Optional concise question shown on the prompt." },
        },
      },
      output: feedbackRequestSchema,
    }, async (input, context) => {
      await requireFeedbackAdmin(context, "Requires models.learning.manage privilege to create AI feedback requests.");
      const timestamp = now();
      const askerLabel = cleanText(input.askerLabel, 120);
      const targetId = cleanText(input.targetId, 200);
      const targetLabel = cleanText(input.targetLabel, 200);
      if (!askerLabel || !targetId || !targetLabel) {
        throw new WorkspaceError("invalid_input", "askerLabel, targetId, and targetLabel must be non-empty.");
      }
      if (!(feedbackRequestTargetKinds as readonly string[]).includes(input.targetKind)) {
        throw new WorkspaceError("invalid_input", `targetKind must be one of: ${feedbackRequestTargetKinds.join(", ")}.`);
      }
      const startsAt = input.startsAt !== undefined ? Math.trunc(input.startsAt) : timestamp;
      const endsAt = Math.trunc(input.endsAt);
      if (!Number.isFinite(endsAt) || endsAt <= startsAt) {
        throw new WorkspaceError("invalid_input", "endsAt must be strictly greater than startsAt.");
      }
      if (endsAt <= timestamp) {
        throw new WorkspaceError("invalid_input", "endsAt must be in the future.");
      }
      const maxPerPerson = Math.max(1, Math.min(50, Math.trunc(input.maxPerPerson ?? 3)));
      const targetDepartments = [...new Set((input.targetDepartments ?? []).map((d) => d.trim()).filter(Boolean))];
      const targetGroups = [...new Set((input.targetGroups ?? []).map((g) => g.trim()).filter(Boolean))];
      if (targetDepartments.length === 0 && targetGroups.length === 0) {
        throw new WorkspaceError("invalid_input", "Specify at least one target department or group for a targeted feedback request.");
      }
      const questionText = cleanText(input.questionText, FEEDBACK_QUESTION_MAX_LENGTH);

      const req: FeedbackRequest = {
        id: randomUUID(),
        workspace: context.workspace,
        status: "active",
        askerLabel,
        createdBy: context.actor.id,
        targetKind: input.targetKind,
        targetId,
        targetLabel,
        targetDepartments,
        targetGroups,
        startsAt,
        endsAt,
        maxPerPerson,
        ...(questionText ? { questionText } : {}),
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      await repository.putRequest(req);
      await audit?.add({
        id: randomUUID(),
        workspace: context.workspace,
        at: timestamp,
        actor: context.actor,
        channel: context.channel,
        capability: "copilot.feedbackRequest.create",
        outcome: "done",
        requestId: context.requestId,
        operation: { resource: { workspace: context.workspace, type: FEEDBACK_REQUEST_RESOURCE, id: req.id } },
      }).catch(() => undefined);
      await events?.publish(context, "copilot.feedbackRequest.started", {
        requestId: req.id,
        askerLabel: req.askerLabel,
        targetKind: req.targetKind,
        targetId: req.targetId,
        targetLabel: req.targetLabel,
        startsAt: req.startsAt,
        endsAt: req.endsAt,
        maxPerPerson: req.maxPerPerson,
      }, { subject: req.id }).catch(() => undefined);
      return req;
    }),

    // 8. copilot.feedbackRequest.list
    cap<{ status?: FeedbackRequestStatus; targetKind?: FeedbackRequestTargetKind; targetId?: string; limit?: number }>({
      ...adminBase,
      id: "copilot.feedbackRequest.list",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: FEEDBACK_REQUEST_RESOURCE }],
      description: "Lists targeted Level 3 AI feedback requests for this organization, automatically transitioning expired requests to ended status.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          status: { type: "string", enum: [...feedbackRequestStatuses], description: "Optional filter by request lifecycle status." },
          targetKind: feedbackRequestTargetKindSchema,
          targetId: { type: "string", description: "Optional filter by target feature, task, skill, or release rollout ID." },
          limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of requests to return." },
        },
      },
      output: {
        type: "object",
        required: ["requests"],
        properties: {
          requests: { type: "array", items: feedbackRequestSchema },
        },
      },
    }, async (input, context) => {
      await requireFeedbackAdmin(context, "Requires models.learning.manage privilege to list AI feedback requests.");
      await expireStaleRequests(context.workspace, context);
      const requests = await repository.listRequests(context.workspace, {
        ...(input.status ? { status: input.status } : {}),
        ...(input.targetKind ? { targetKind: input.targetKind } : {}),
        ...(input.targetId ? { targetId: input.targetId } : {}),
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
      });
      return { requests };
    }),

    // 9. copilot.feedbackRequest.get
    cap<{ id: string }>({
      ...adminBase,
      id: "copilot.feedbackRequest.get",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: FEEDBACK_REQUEST_RESOURCE }],
      description: "Reads one targeted Level 3 AI feedback request by ID, transitioning it to ended if its end time has elapsed.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200, description: "Feedback request identifier." },
        },
      },
      output: feedbackRequestSchema,
    }, async (input, context) => {
      await requireFeedbackAdmin(context, "Requires models.learning.manage privilege to read AI feedback requests.");
      await expireStaleRequests(context.workspace, context);
      const found = await repository.getRequest(context.workspace, input.id);
      if (!found) throw new WorkspaceError("not_found", "Feedback request not found.");
      return found;
    }),

    // 10. copilot.feedbackRequest.stop
    cap<{ id: string }>({
      ...adminBase,
      id: "copilot.feedbackRequest.stop",
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: FEEDBACK_REQUEST_RESOURCE }],
      description: "Stops an active Level 3 AI feedback request immediately so no further prompts are shown to any member, emitting copilot.feedbackRequest.ended.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["id"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 200, description: "Identifier of the feedback request to stop." },
        },
      },
      output: feedbackRequestSchema,
    }, async (input, context) => {
      await requireFeedbackAdmin(context, "Requires models.learning.manage privilege to stop AI feedback requests.");
      const existing = await repository.getRequest(context.workspace, input.id);
      if (!existing) throw new WorkspaceError("not_found", "Feedback request not found.");
      if (existing.status !== "active") return existing;
      const timestamp = now();
      const stopped: FeedbackRequest = {
        ...existing,
        status: "stopped",
        stoppedAt: timestamp,
        stoppedBy: context.actor.id,
        updatedAt: timestamp,
      };
      await repository.putRequest(stopped);
      await audit?.add({
        id: randomUUID(),
        workspace: context.workspace,
        at: timestamp,
        actor: context.actor,
        channel: context.channel,
        capability: "copilot.feedbackRequest.stop",
        outcome: "done",
        requestId: context.requestId,
        operation: { resource: { workspace: context.workspace, type: FEEDBACK_REQUEST_RESOURCE, id: stopped.id } },
      }).catch(() => undefined);
      await events?.publish(context, "copilot.feedbackRequest.ended", {
        requestId: stopped.id,
        targetKind: stopped.targetKind,
        targetId: stopped.targetId,
        reason: "stopped",
        endedAt: timestamp,
      }, { subject: stopped.id }).catch(() => undefined);
      return stopped;
    }),

    // 11. copilot.feedbackRequest.next
    cap<{
      outputId: string;
      outputKind?: FeedbackOutputKind;
      featureId?: string;
      taskId?: string;
      skillId?: string;
      releaseId?: string;
    }>({
      ...memberBase,
      id: "copilot.feedbackRequest.next",
      kind: "command",
      effect: "write",
      idempotent: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "read", resource: FEEDBACK_REQUEST_RESOURCE }],
      description: "Checks whether an active Level 3 feedback request should prompt the signed-in member for a given AI output, strictly enforcing opt-out, 1/day global cap, per-request cap, live Calendar free/busy status, cohort membership, and absence of prior explicit or implicit signals.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["outputId"],
        properties: {
          outputId: { type: "string", minLength: 1, maxLength: 200, description: "Identifier of the AI output just shown." },
          outputKind: feedbackOutputKindSchema,
          featureId: { type: "string", maxLength: 200, description: "Optional feature identifier (for example minutes, copilot, office)." },
          taskId: { type: "string", maxLength: 200, description: "Optional AI task identifier." },
          skillId: { type: "string", maxLength: 200, description: "Optional AI skill identifier." },
          releaseId: { type: "string", maxLength: 200, description: "Optional AI release or rollout identifier." },
        },
      },
      output: {
        type: "object",
        required: ["prompt"],
        properties: {
          prompt: {
            anyOf: [
              { type: "null" },
              {
                type: "object",
                required: ["requestId", "askerLabel", "targetKind", "targetId", "targetLabel", "endsAt", "question"],
                properties: {
                  requestId: { type: "string" },
                  askerLabel: { type: "string" },
                  targetKind: feedbackRequestTargetKindSchema,
                  targetId: { type: "string" },
                  targetLabel: { type: "string" },
                  endsAt: { type: "number" },
                  question: { type: "string" },
                },
              },
            ],
          },
          suppressedReason: { type: "string" },
        },
      },
    }, async (input, context) => {
      requireActivePerson(context);
      const workspace = context.workspace;
      const userId = context.actor.id;
      const outputId = input.outputId.trim();
      const timestamp = now();

      // 0. Expire any stale requests whose endsAt has passed.
      const activeRequests = await expireStaleRequests(workspace, context);
      const running = activeRequests.filter((r) => r.startsAt <= timestamp && timestamp < r.endsAt);
      if (running.length === 0) return { prompt: null, suppressedReason: "no_active_request" };

      // 1. User opt-out check (X.1 Level 3 opt-out; Level 2 stays available!).
      const prefs = await repository.getUserPreferences(workspace, userId);
      if (prefs && !prefs.requestsEnabled) {
        return { prompt: null, suppressedReason: "opted_out" };
      }

      // 2. Output must have NO existing explicit feedback AND NO existing implicit signal (in ai_feedback or BP54 captures)!
      const [hasFeedback, hasLearningSignal] = await Promise.all([
        repository.hasFeedbackForOutput(workspace, userId, outputId),
        learningCapture?.()?.hasSignalForSource?.(workspace, userId, outputId).catch(() => false) ?? Promise.resolve(false),
      ]);
      if (hasFeedback || hasLearningSignal) {
        return { prompt: null, suppressedReason: "already_signaled" };
      }

      // 3. Calendar availability check: NEVER ask during meeting, focus_time, quiet_hours, or out_of_office!
      // Fail closed if the calendar availability service errors.
      let userTimeZone: string | undefined;
      const calPort = calendarOoo?.();
      if (calPort?.availability) {
        let avail: Awaited<ReturnType<NonNullable<CalendarOooPort["availability"]>>>;
        try {
          avail = await calPort.availability(workspace, userId, timestamp);
        } catch {
          return { prompt: null, suppressedReason: "availability_unavailable" };
        }
        if (avail) {
          userTimeZone = avail.timeZone;
          if (!avail.free || avail.inMeeting || avail.inFocusTime || avail.outOfOffice || !avail.withinWorkingHours) {
            return { prompt: null, suppressedReason: avail.busyReason ?? "busy" };
          }
        }
      } else if (calPort?.isOutOfOffice) {
        let ooo: Awaited<ReturnType<CalendarOooPort["isOutOfOffice"]>>;
        try {
          ooo = await calPort.isOutOfOffice(workspace, userId, timestamp);
        } catch {
          return { prompt: null, suppressedReason: "availability_unavailable" };
        }
        if (ooo?.outOfOffice) {
          return { prompt: null, suppressedReason: "out_of_office" };
        }
      }

      // 4. Resolve output metadata & user's department set (primary + secondary + ancestor chains) and groups.
      const [registered, userDeptChain, userGroups, allDepts] = await Promise.all([
        resolveOutputMetadata(workspace, outputId, input.outputKind),
        memberships?.departmentChain ? memberships.departmentChain(workspace, { user: userId }).catch(() => []) : Promise.resolve([]),
        memberships?.groupsOf ? memberships.groupsOf(workspace, userId).catch(() => []) : Promise.resolve([]),
        memberships?.listDepartments ? memberships.listDepartments(workspace).catch(() => []) : Promise.resolve([]),
      ]);

      const userDeptSet = new Set<string>(userDeptChain);
      const userGroupSet = new Set<string>(userGroups);
      if (memberships?.listMembersForReview) {
        const roster = await memberships.listMembersForReview(workspace).catch(() => []);
        const self = roster.find((m) => m.userId === userId);
        if (self?.primaryDepartmentId) userDeptSet.add(self.primaryDepartmentId);
        for (const sec of self?.secondaryDepartmentIds ?? []) userDeptSet.add(sec);
      }

      const effectiveKind = input.outputKind ?? registered?.outputKind;
      const effectiveFeature = input.featureId ?? registered?.app;
      const effectiveTask = input.taskId ?? registered?.taskId;
      const effectiveSkill = input.skillId ?? registered?.skillId;
      const effectiveRelease = input.releaseId ?? registered?.releaseId;
      const effectiveUse = registered?.useId;

      const matchesTarget = (req: FeedbackRequest): boolean => {
        switch (req.targetKind) {
          case "feature":
            return (
              req.targetId === effectiveFeature
              || req.targetId === effectiveKind
              || req.targetId === effectiveUse
              || (req.targetId === "minutes" && (effectiveKind === "meeting_minutes" || effectiveFeature === "minutes"))
            );
          case "task":
            return req.targetId === effectiveTask || req.targetId === effectiveUse;
          case "skill":
            return req.targetId === effectiveSkill;
          case "release_rollout":
            return req.targetId === effectiveRelease;
        }
      };

      const matchesCohort = (req: FeedbackRequest): boolean => {
        // Fail closed: a targeted Level 3 request without any target department or group never matches anyone.
        if (req.targetDepartments.length === 0 && req.targetGroups.length === 0) return false;
        if (req.targetDepartments.length > 0) {
          for (const targetDeptId of req.targetDepartments) {
            const subtree = departmentSubtreeIds(allDepts, targetDeptId);
            for (const uDept of userDeptSet) {
              if (subtree.has(uDept)) return true;
            }
          }
        }
        if (req.targetGroups.some((g) => userGroupSet.has(g))) return true;
        return false;
      };

      const matchingRequests = running.filter((req) => matchesTarget(req) && matchesCohort(req));
      if (matchingRequests.length === 0) {
        return { prompt: null, suppressedReason: "no_matching_request" };
      }

      // 5. Atomically check existing prompt for output, hard 1/day global cap, and per-request maxPerPerson cap!
      const dayBounds = calendarDayBounds(timestamp, userTimeZone);
      const claim = await repository.atomically((store) => store.claimPromptAtomically(workspace, {
        promptId: randomUUID(),
        userId,
        outputId,
        dayStart: dayBounds.start,
        dayEnd: dayBounds.end,
        dailyCap: FEEDBACK_REQUEST_MAX_PER_DAY,
        candidates: matchingRequests.map((r) => ({ requestId: r.id, maxPerPerson: r.maxPerPerson })),
        now: timestamp,
      }));

      if (claim.outcome === "daily_limit") {
        return { prompt: null, suppressedReason: "daily_limit" };
      }
      if (claim.outcome === "already_prompted") {
        return { prompt: null, suppressedReason: "already_prompted_for_output" };
      }
      if (claim.outcome === "no_eligible_candidate") {
        return { prompt: null, suppressedReason: "max_per_person" };
      }
      const chosenReq = running.find((r) => r.id === claim.prompt.requestId);
      if (!chosenReq) {
        return { prompt: null, suppressedReason: "no_matching_request" };
      }
      const offer: FeedbackPromptOffer = {
        requestId: chosenReq.id,
        askerLabel: chosenReq.askerLabel,
        targetKind: chosenReq.targetKind,
        targetId: chosenReq.targetId,
        targetLabel: chosenReq.targetLabel,
        endsAt: chosenReq.endsAt,
        question: chosenReq.questionText ?? `${chosenReq.askerLabel} is asking for feedback on ${chosenReq.targetLabel}. How was this output?`,
      };
      return { prompt: offer };
    }),

    // 12. copilot.feedbackRequest.dismiss
    cap<{ requestId: string; outputId: string }>({
      ...memberBase,
      id: "copilot.feedbackRequest.dismiss",
      kind: "command",
      effect: "write",
      idempotent: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "edit", resource: FEEDBACK_REQUEST_RESOURCE }],
      description: "Dismisses a shown Level 3 AI feedback request prompt for the authenticated member and output so it is not re-shown.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["requestId", "outputId"],
        properties: {
          requestId: { type: "string", minLength: 1, maxLength: 200, description: "Feedback request identifier." },
          outputId: { type: "string", minLength: 1, maxLength: 200, description: "AI output identifier." },
        },
      },
      output: {
        type: "object",
        required: ["dismissed", "requestId", "outputId"],
        properties: {
          dismissed: { type: "boolean" },
          requestId: { type: "string" },
          outputId: { type: "string" },
        },
      },
    }, async (input, context) => {
      requireActivePerson(context);
      const req = await repository.getRequest(context.workspace, input.requestId);
      if (!req) throw new WorkspaceError("not_found", "Feedback request not found.");
      const timestamp = now();
      const existing = await repository.findPrompt(context.workspace, input.requestId, context.actor.id, input.outputId);
      if (existing) {
        await repository.putPrompt({ ...existing, status: "dismissed", resolvedAt: timestamp });
      } else {
        await repository.putPrompt({
          id: randomUUID(),
          workspace: context.workspace,
          requestId: input.requestId,
          userId: context.actor.id,
          outputId: input.outputId,
          status: "dismissed",
          promptedAt: timestamp,
          resolvedAt: timestamp,
        });
      }
      return { dismissed: true, requestId: input.requestId, outputId: input.outputId };
    }),

    // 13. copilot.feedback.stats (strictly aggregate-only, S.1 min group size + complementary suppression!)
    cap<{
      from?: number;
      to?: number;
      taskId?: string;
      releaseId?: string;
      skillId?: string;
      departmentId?: string;
      requestId?: string;
    }>({
      ...adminBase,
      id: "copilot.feedback.stats",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: FEEDBACK_RESOURCE }],
      description: "Returns strictly aggregate AI output feedback rates grouped by task, release, skill, department, and feedback request. Enforces S.1 minimum group size and complementary suppression, failing closed without memberships, and never queries or exposes individuals.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          from: { type: "number", description: "Optional inclusive start timestamp (Unix ms)." },
          to: { type: "number", description: "Optional inclusive end timestamp (Unix ms)." },
          taskId: { type: "string", description: "Optional filter by AI task identifier." },
          releaseId: { type: "string", description: "Optional filter by AI release identifier." },
          skillId: { type: "string", description: "Optional filter by skill identifier." },
          departmentId: { type: "string", description: "Optional filter by department identifier (suppressed if cohort < minimum group size)." },
          requestId: { type: "string", description: "Optional filter by Level 3 feedback request identifier." },
        },
      },
      output: {
        type: "object",
        required: ["workspace", "from", "to", "minimumGroupSize", "overall", "byTask", "byRelease", "bySkill", "byDepartment", "byFeedbackRequest"],
        properties: {
          workspace: { type: "string" },
          from: { type: "number" },
          to: { type: "number" },
          minimumGroupSize: { type: "integer", minimum: 5 },
          overall: feedbackStatsBucketSchema,
          byTask: { type: "array", items: feedbackStatsBucketSchema },
          byRelease: { type: "array", items: feedbackStatsBucketSchema },
          bySkill: { type: "array", items: feedbackStatsBucketSchema },
          byDepartment: { type: "array", items: feedbackStatsBucketSchema },
          byFeedbackRequest: { type: "array", items: feedbackStatsBucketSchema },
        },
      },
    }, async (input, context): Promise<FeedbackStats> => {
      await requireFeedbackAdmin(context, "Requires models.learning.manage privilege to view aggregate AI feedback statistics.");
      const workspace = context.workspace;
      const to = input.to ?? now();
      const from = input.from ?? (to - 30 * DAY_MS);

      const [minSize, { hasMemberships, orgPool, allDepts, deptUsers }, rows, requests] = await Promise.all([
        getMinimumGroupSize(minimumGroupSize?.(), workspace),
        loadOrgPools(workspace),
        repository.listFeedback(workspace, {
          explicitOnly: true,
          ...(input.taskId ? { taskId: input.taskId } : {}),
          ...(input.releaseId ? { releaseId: input.releaseId } : {}),
          ...(input.skillId ? { skillId: input.skillId } : {}),
          ...(input.requestId ? { requestId: input.requestId } : {}),
          from,
          to,
          limit: 5000,
        }),
        repository.listRequests(workspace, { limit: 500 }),
      ]);

      const resolveRequestCohort = async (req: FeedbackRequest | undefined): Promise<Set<string>> => {
        const cohort = new Set<string>();
        if (!hasMemberships || !req) return cohort;
        for (const deptId of req.targetDepartments) {
          const members = deptUsers.get(deptId);
          if (members) {
            for (const uid of members) if (orgPool.has(uid)) cohort.add(uid);
          }
        }
        if (req.targetGroups.length > 0 && memberships?.groupMemberUsers) {
          for (const groupId of req.targetGroups) {
            const members = await memberships.groupMemberUsers(workspace, groupId).catch(() => []);
            for (const uid of members) if (orgPool.has(uid)) cohort.add(uid);
          }
        }
        return cohort;
      };

      const requestMap = new Map(requests.map((r) => [r.id, r]));

      // Resolve effective cohort pool when filtered by departmentId and/or requestId (intersected!).
      let scopePool = new Set<string>(orgPool);
      let scopedRows = rows;
      if (input.departmentId) {
        const subIds = departmentSubtreeIds(allDepts, input.departmentId);
        const deptPool = deptUsers.get(input.departmentId) ?? new Set<string>();
        scopePool = new Set<string>([...scopePool].filter((uid) => deptPool.has(uid)));
        scopedRows = scopedRows.filter((r) => scopePool.has(r.userId) || (r.departmentId !== undefined && subIds.has(r.departmentId)));
      }
      if (input.requestId) {
        const reqCohort = await resolveRequestCohort(requestMap.get(input.requestId));
        scopePool = new Set<string>([...scopePool].filter((uid) => reqCohort.has(uid)));
        scopedRows = scopedRows.filter((r) => scopePool.has(r.userId));
      }

      let effectiveOverallHeadcount = hasMemberships ? scopePool.size : 0;
      if (input.skillId) {
        const skillCohort = await resolveSkillCohortSize(workspace, input.skillId, scopePool, scopedRows);
        effectiveOverallHeadcount = Math.min(effectiveOverallHeadcount, skillCohort);
      }
      const narrowReleaseHeadcount = (list: readonly FeedbackRecord[]): number => {
        if (list.length === 0) return effectiveOverallHeadcount;
        const contributors = new Set<string>();
        const deptUnion = new Set<string>();
        let allHaveDept = true;
        for (const r of list) {
          if (scopePool.has(r.userId)) contributors.add(r.userId);
          if (r.departmentId && deptUsers.has(r.departmentId)) {
            for (const uid of deptUsers.get(r.departmentId)!) {
              if (scopePool.has(uid)) deptUnion.add(uid);
            }
          } else {
            allHaveDept = false;
          }
        }
        if (contributors.size >= minSize) return effectiveOverallHeadcount;
        if (allHaveDept && deptUnion.size < minSize) return deptUnion.size;
        return effectiveOverallHeadcount;
      };
      if (input.releaseId) {
        effectiveOverallHeadcount = Math.min(effectiveOverallHeadcount, narrowReleaseHeadcount(scopedRows));
      }

      const overall = buildStatsBucket("overall", "Overall", effectiveOverallHeadcount, minSize, scopedRows);
      // S.1 anti-leak: when overall scope is below minimumGroupSize, suppress ALL breakdown arrays completely so bucket keys never leak!
      if (overall.suppressed) {
        return {
          workspace,
          from,
          to,
          minimumGroupSize: minSize,
          overall,
          byTask: [],
          byRelease: [],
          bySkill: [],
          byDepartment: [],
          byFeedbackRequest: [],
        };
      }

      const groupByKey = (extract: (r: FeedbackRecord) => string | undefined, labelOf?: (key: string) => string): FeedbackStatsBucket[] => {
        const map = new Map<string, FeedbackRecord[]>();
        for (const row of scopedRows) {
          const k = extract(row);
          if (!k) continue;
          const list = map.get(k) ?? [];
          list.push(row);
          map.set(k, list);
        }
        return [...map.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([k, list]) => buildStatsBucket(k, labelOf ? labelOf(k) : k, effectiveOverallHeadcount, minSize, list));
      };

      const byTask = groupByKey((r) => r.taskId ?? r.useId);
      const releaseGroups = new Map<string, FeedbackRecord[]>();
      for (const row of scopedRows) {
        if (!row.releaseId) continue;
        const list = releaseGroups.get(row.releaseId) ?? [];
        list.push(row);
        releaseGroups.set(row.releaseId, list);
      }
      const byRelease: FeedbackStatsBucket[] = [...releaseGroups.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([relId, list]) => buildStatsBucket(relId, relId, Math.min(effectiveOverallHeadcount, narrowReleaseHeadcount(list)), minSize, list));

      // `bySkill`: enforce per-skill S.1 cohort size (personal skills/Gems and narrow unregistered skills < minSize are suppressed!).
      const skillGroups = new Map<string, FeedbackRecord[]>();
      for (const row of scopedRows) {
        if (!row.skillId) continue;
        const list = skillGroups.get(row.skillId) ?? [];
        list.push(row);
        skillGroups.set(row.skillId, list);
      }
      const bySkill: FeedbackStatsBucket[] = [];
      for (const [skillId, list] of [...skillGroups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const skillHeadcount = Math.min(
          effectiveOverallHeadcount,
          await resolveSkillCohortSize(workspace, skillId, scopePool, list),
        );
        bySkill.push(buildStatsBucket(skillId, skillId, skillHeadcount, minSize, list));
      }

      // `byFeedbackRequest`: compute headcount from each request's actual target cohort intersected with `scopePool`!
      const reqGroups = new Map<string, FeedbackRecord[]>();
      for (const row of scopedRows) {
        if (!row.requestId) continue;
        const list = reqGroups.get(row.requestId) ?? [];
        list.push(row);
        reqGroups.set(row.requestId, list);
      }
      const byFeedbackRequest: FeedbackStatsBucket[] = [];
      for (const [reqId, list] of [...reqGroups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
        const req = requestMap.get(reqId);
        const reqCohort = await resolveRequestCohort(req);
        const intersectedSize = [...reqCohort].filter((uid) => scopePool.has(uid)).length;
        const label = req ? `${req.askerLabel}: ${req.targetLabel}` : reqId;
        byFeedbackRequest.push(buildStatsBucket(reqId, label, intersectedSize, minSize, list));
      }

      // Department breakdown: enforce S.1 minimum group size + complementary suppression across department tree!
      const deptEntries = allDepts
        .filter((d) => !input.departmentId || departmentSubtreeIds(allDepts, input.departmentId).has(d.id))
        .map((dept) => {
          const members = hasMemberships
            ? new Set([...(deptUsers.get(dept.id) ?? [])].filter((uid) => scopePool.has(uid)))
            : new Set<string>();
          const deptRows = scopedRows.filter((r) => members.has(r.userId));
          const row = buildStatsBucket(dept.id, dept.displayPath || dept.name, members.size, minSize, deptRows);
          return {
            row,
            userIds: members,
            suppress: (): FeedbackStatsBucket => ({
              key: dept.id,
              label: dept.displayPath || dept.name,
              suppressed: true,
              headcount: members.size,
              minimumGroupSize: minSize,
              message: smallGroupMessage(minSize),
              totalCount: null,
              goodCount: null,
              badCount: null,
              problemCount: null,
              badRate: null,
              mainReasons: [],
            }),
          };
        });

      const byDepartment = applyComplementarySuppression(scopePool, minSize, deptEntries);

      return {
        workspace,
        from,
        to,
        minimumGroupSize: minSize,
        overall,
        byTask,
        byRelease,
        bySkill,
        byDepartment,
        byFeedbackRequest,
      };
    }),

    // 14a. copilot.feedback.candidates.list
    cap<{ state?: FeedbackEvalCandidateState; taskId?: string; skillId?: string; limit?: number }>({
      ...adminBase,
      id: "copilot.feedback.candidates.list",
      kind: "query",
      effect: "none",
      idempotent: true,
      requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: FEEDBACK_RESOURCE }],
      description: "Lists evaluation candidate cases produced from Bad feedback ratings with notes. Strictly omits reporter identity and reveals output text only where BP54 content capture was enabled.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          state: { type: "string", enum: [...feedbackEvalCandidateStates], description: "Filter by candidate state (defaults to offered)." },
          taskId: { type: "string", description: "Optional filter by AI task identifier." },
          skillId: { type: "string", description: "Optional filter by skill identifier." },
          limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of candidate cases to return." },
        },
      },
      output: {
        type: "object",
        required: ["candidates"],
        properties: {
          candidates: { type: "array", items: feedbackEvalCandidateSchema },
        },
      },
    }, async (input, context) => {
      await requireFeedbackAdmin(context, "Requires models.learning.manage privilege to review feedback evaluation candidates.");
      const rows = await repository.listFeedback(context.workspace, {
        evalCandidateState: input.state ?? "offered",
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.skillId ? { skillId: input.skillId } : {}),
        limit: input.limit ?? 100,
      });
      const candidates: FeedbackEvalCandidate[] = rows.map((r) => ({
        feedbackId: r.id,
        outputId: r.outputId,
        outputKind: r.outputKind,
        ...(r.useId ? { useId: r.useId } : {}),
        ...(r.taskId ? { taskId: r.taskId } : {}),
        ...(r.modelId ? { modelId: r.modelId } : {}),
        ...(r.skillId ? { skillId: r.skillId } : {}),
        ...(r.releaseId ? { releaseId: r.releaseId } : {}),
        ...(r.processId ? { processId: r.processId } : {}),
        ...(r.processStep ? { processStep: r.processStep } : {}),
        reasons: r.reasons,
        note: r.note ?? "",
        ...(r.outputSnapshot ? { outputSnapshot: r.outputSnapshot } : {}),
        evalCandidateState: r.evalCandidateState,
        ...(r.evalCaseId ? { evalCaseId: r.evalCaseId } : {}),
        createdAt: r.createdAt,
      }));
      return { candidates };
    }),

    // 14b. copilot.feedback.candidates.decide
    cap<{ feedbackId: string; decision: "accept" | "dismiss"; expectedGuidance?: string }>({
      ...adminBase,
      id: "copilot.feedback.candidates.decide",
      kind: "command",
      effect: "write",
      idempotent: true,
      audited: true,
      requires: { scopes: ["write"] },
      acts: [{ act: "approve", resource: FEEDBACK_RESOURCE }],
      description: "Accepts or dismisses a feedback evaluation candidate case. Accepting registers the case for mandatory M.4 sandbox replay non-regression checks before future AI releases can promote.",
      input: {
        type: "object",
        additionalProperties: false,
        required: ["feedbackId", "decision"],
        properties: {
          feedbackId: { type: "string", minLength: 1, maxLength: 200, description: "Feedback record ID of the evaluation candidate." },
          decision: { type: "string", enum: ["accept", "dismiss"], description: "Whether to accept the candidate into the M.4 replay evaluation set or dismiss it." },
          expectedGuidance: { type: "string", maxLength: 1000, description: "Optional expected token or guidance that future releases must satisfy in M.4 replay." },
        },
      },
      output: feedbackEvalCandidateSchema,
    }, async (input, context) => {
      await requireFeedbackAdmin(context, "Requires models.learning.manage privilege to accept or dismiss feedback evaluation candidates.");
      const existing = await repository.getFeedback(context.workspace, input.feedbackId);
      if (!existing || existing.evalCandidateState === "none") {
        throw new WorkspaceError("not_found", "Feedback evaluation candidate not found.");
      }
      const nextState: FeedbackEvalCandidateState = input.decision === "accept" ? "accepted" : "dismissed";
      const evalCaseId = nextState === "accepted" ? (existing.evalCaseId ?? randomUUID()) : existing.evalCaseId;
      const expectedGuidance = cleanText(input.expectedGuidance, 1000) ?? existing.expectedGuidance;
      const updated: FeedbackRecord = {
        ...existing,
        evalCandidateState: nextState,
        ...(evalCaseId ? { evalCaseId } : {}),
        ...(expectedGuidance ? { expectedGuidance } : {}),
      };
      await repository.updateFeedback(updated);
      await audit?.add({
        id: randomUUID(),
        workspace: context.workspace,
        at: now(),
        actor: context.actor,
        channel: context.channel,
        capability: "copilot.feedback.candidates.decide",
        outcome: "done",
        requestId: context.requestId,
        operation: { resource: { workspace: context.workspace, type: FEEDBACK_RESOURCE, id: updated.id } },
      }).catch(() => undefined);

      const candidate: FeedbackEvalCandidate = {
        feedbackId: updated.id,
        outputId: updated.outputId,
        outputKind: updated.outputKind,
        ...(updated.useId ? { useId: updated.useId } : {}),
        ...(updated.taskId ? { taskId: updated.taskId } : {}),
        ...(updated.modelId ? { modelId: updated.modelId } : {}),
        ...(updated.skillId ? { skillId: updated.skillId } : {}),
        ...(updated.releaseId ? { releaseId: updated.releaseId } : {}),
        ...(updated.processId ? { processId: updated.processId } : {}),
        ...(updated.processStep ? { processStep: updated.processStep } : {}),
        reasons: updated.reasons,
        note: updated.note ?? "",
        ...(updated.outputSnapshot ? { outputSnapshot: updated.outputSnapshot } : {}),
        evalCandidateState: updated.evalCandidateState,
        ...(updated.evalCaseId ? { evalCaseId: updated.evalCaseId } : {}),
        createdAt: updated.createdAt,
      };
      return candidate;
    }),
  ];

  return { port, capabilities };
}
