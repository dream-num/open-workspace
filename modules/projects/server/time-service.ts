import type { ExecutionContext } from "@open-workspace/core/context";
import type { DecisionAction, DecisionState, DecisionTimeFields } from "@open-workspace/core/project-records";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import {
  fingerprintOf,
  type CapabilityRegistry,
} from "@open-workspace/server-core/capabilities";
import type { ProjectRecordsPort } from "@open-workspace/server-core/projects";
import type { Events } from "@open-workspace/server-core/events";
import { token } from "@open-workspace/server-core/module";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type {
  ProjectRecordsRepository,
  StoredDecision,
  StoredDecisionOption,
  StoredDecisionOptionVersion,
} from "./repository.ts";
import { DECISION_RESOURCE } from "./service.ts";

/*
 * BP83-Lite — Lightweight Time in Decisions (DEC-BP-060, DEC-BP-062, DEC-BP-AT-21, DEC-BP-AT-22):
 *   1. Deadline & earliest option closing time (`min(deadlineAt, ...options.closesAt)`) with
 *      atomic pre-deadline P0 Part K attention elevation (`projects.deadline.imminent`).
 *   2. Validity windows (`effectiveFrom`, `effectiveUntil`), advance P2 renewal notice
 *      (`projects.validity.lapsing`), and cycle-safe `supersedesDecisionId` / `supersededByDecisionId`
 *      chains for bitemporal precedent search.
 *   3. Clean `modules/todos` task linking via `projects.time.linkTask` with live ACL verification
 *      and fail-closed redaction for unreadable private tasks.
 *
 * Works 100% with ZERO model configured (P.3).
 */

export const DEFAULT_ELEVATE_TO_P0_HOURS = 12;
export const DEFAULT_RENEWAL_LEAD_DAYS = 14;

export const DEADLINE_IMMINENT_ATTENTION_KIND = "projects.deadline.imminent";
export const VALIDITY_LAPSING_ATTENTION_KIND = "projects.validity.lapsing";

export const DECISION_TIME_EVENTS = {
  updated: "projects.time.updated",
  deadlineElevated: "projects.deadline.elevated",
  validityLapsing: "projects.validity.lapsing",
} as const;

export type DecisionValidityStatus =
  | "unspecified"
  | "upcoming"
  | "in_force"
  | "lapsing_soon"
  | "expired"
  | "superseded";

export interface StoredDecisionTimeMetadata {
  workspaceId: string;
  decisionId: string;
  deadlineAt: number | null;
  earliestOptionClosesAt: number | null;
  elevateToP0Hours: number;
  effectiveFrom: number | null;
  effectiveUntil: number | null;
  renewalLeadDays: number;
  supersedesDecisionId: string | null;
  supersededByDecisionId: string | null;
  deadlineAlertSentAt: number | null;
  renewalAlertSentAt: number | null;
  updatedAt: number;
  updatedBy: string;
}

export interface DecisionTimeRepository {
  atomically<T>(work: (repository: DecisionTimeRepository) => Promise<T>): Promise<T>;
  get(workspaceId: string, decisionId: string): Promise<StoredDecisionTimeMetadata | undefined>;
  listAll(workspaceId: string): Promise<StoredDecisionTimeMetadata[]>;
  upsert(record: StoredDecisionTimeMetadata): Promise<void>;
  ensureRow(record: StoredDecisionTimeMetadata): Promise<void>;
  claimDeadlineAlert(workspaceId: string, decisionId: string, sentAt: number): Promise<boolean>;
  claimRenewalAlert(workspaceId: string, decisionId: string, sentAt: number): Promise<boolean>;
  setSupersededBy(
    workspaceId: string,
    decisionId: string,
    supersededByDecisionId: string | null,
    updatedAt: number,
    updatedBy: string,
  ): Promise<void>;
  findBySupersedes(workspaceId: string, supersedesDecisionId: string): Promise<StoredDecisionTimeMetadata[]>;
}

export const DECISION_TIME_REPOSITORY = token<DecisionTimeRepository>(
  "workspace.projects.time.repository",
  "storage for decision deadlines, option closing windows, validity periods, supersession links, and atomic alert state (BP83-Lite, migration 815)",
);

export function memoryDecisionTimeRepository(): DecisionTimeRepository {
  const rows = new Map<string, StoredDecisionTimeMetadata>();
  const key = (workspaceId: string, decisionId: string) => `${workspaceId}::${decisionId}`;

  const repo: DecisionTimeRepository = {
    async atomically(work) {
      return work(repo);
    },
    async get(workspaceId, decisionId) {
      const found = rows.get(key(workspaceId, decisionId));
      return found ? { ...found } : undefined;
    },
    async listAll(workspaceId) {
      const out: StoredDecisionTimeMetadata[] = [];
      for (const row of rows.values()) {
        if (row.workspaceId === workspaceId) out.push({ ...row });
      }
      return out;
    },
    async upsert(record) {
      rows.set(key(record.workspaceId, record.decisionId), { ...record });
    },
    async ensureRow(record) {
      const k = key(record.workspaceId, record.decisionId);
      if (!rows.has(k)) {
        rows.set(k, { ...record });
      }
    },
    async claimDeadlineAlert(workspaceId, decisionId, sentAt) {
      const k = key(workspaceId, decisionId);
      const found = rows.get(k);
      if (!found || found.deadlineAlertSentAt !== null) return false;
      rows.set(k, { ...found, deadlineAlertSentAt: sentAt, updatedAt: sentAt });
      return true;
    },
    async claimRenewalAlert(workspaceId, decisionId, sentAt) {
      const k = key(workspaceId, decisionId);
      const found = rows.get(k);
      if (!found || found.renewalAlertSentAt !== null) return false;
      rows.set(k, { ...found, renewalAlertSentAt: sentAt, updatedAt: sentAt });
      return true;
    },
    async setSupersededBy(workspaceId, decisionId, supersededByDecisionId, updatedAt, updatedBy) {
      const k = key(workspaceId, decisionId);
      const found = rows.get(k);
      if (found) {
        rows.set(k, { ...found, supersededByDecisionId, updatedAt, updatedBy });
      } else {
        rows.set(k, {
          workspaceId,
          decisionId,
          deadlineAt: null,
          earliestOptionClosesAt: null,
          elevateToP0Hours: DEFAULT_ELEVATE_TO_P0_HOURS,
          effectiveFrom: null,
          effectiveUntil: null,
          renewalLeadDays: DEFAULT_RENEWAL_LEAD_DAYS,
          supersedesDecisionId: null,
          supersededByDecisionId,
          deadlineAlertSentAt: null,
          renewalAlertSentAt: null,
          updatedAt,
          updatedBy,
        });
      }
    },
    async findBySupersedes(workspaceId, supersedesDecisionId) {
      const out: StoredDecisionTimeMetadata[] = [];
      for (const row of rows.values()) {
        if (row.workspaceId === workspaceId && row.supersedesDecisionId === supersedesDecisionId) {
          out.push({ ...row });
        }
      }
      return out;
    },
  };
  return repo;
}

export interface LinkedDecisionTaskView {
  actionId: string;
  taskId: string;
  title: string;
  state: "pending" | "open" | "done" | "dismissed" | "unknown";
  completed: boolean;
  overdue: boolean;
  dueDate?: string;
  dueAt?: string;
  actionStatus: DecisionAction["status"];
  linkedAt: string;
  linkedBy: string;
  readable: boolean;
}

export interface DecisionTimeView {
  decisionId: string;
  workspaceId: string;
  state: DecisionState;
  deadlineAt?: string;
  earliestOptionClosesAt?: string;
  earliestClosingOptionId?: string;
  earliestClosingOptionTitle?: string;
  effectiveDeadlineAt?: string;
  effectiveDeadlineSource?: "decision" | "option";
  elevateToP0Hours: number;
  deadlineImminent: boolean;
  effectiveFrom?: string;
  effectiveUntil?: string;
  renewalLeadDays: number;
  supersedesDecisionId?: string;
  supersedesDecisionQuestion?: string;
  supersededByDecisionId?: string;
  supersededByDecisionQuestion?: string;
  inForce: boolean;
  validityStatus: DecisionValidityStatus;
  deadlineAlertSentAt?: string;
  renewalAlertSentAt?: string;
  linkedTasks: LinkedDecisionTaskView[];
  updatedAt?: string;
  updatedBy?: string;
}

export interface SetDecisionTimeInput {
  decisionId: string;
  deadlineAt?: string | null;
  elevateToP0Hours?: number;
  effectiveFrom?: string | null;
  effectiveUntil?: string | null;
  renewalLeadDays?: number;
  supersedesDecisionId?: string | null;
}

export interface GetDecisionTimeInput {
  decisionId: string;
  asOf?: string;
}

export interface CheckDueInput {
  decisionId?: string;
  asOf?: string;
}

export interface DeadlineElevatedEntry {
  decisionId: string;
  question: string;
  effectiveDeadlineAt: string;
  effectiveDeadlineSource: "decision" | "option";
  earliestClosingOptionId?: string;
  earliestClosingOptionTitle?: string;
  deadlineAt?: string;
  earliestOptionClosesAt?: string;
  elevateToP0Hours: number;
  recipientIds: string[];
  attentionLevel: "P0";
  attentionItemId: string;
}

export interface ValidityLapsingEntry {
  decisionId: string;
  question: string;
  ownerId: string;
  effectiveUntil: string;
  renewalLeadDays: number;
  attentionLevel: "P2";
  attentionItemId: string;
}

export interface CheckDueResult {
  asOf: string;
  evaluatedCount: number;
  deadlineElevated: DeadlineElevatedEntry[];
  validityLapsing: ValidityLapsingEntry[];
  skippedCount: number;
}

export interface LinkTaskInput {
  decisionId: string;
  taskId: string;
}

export interface LinkTaskResult {
  decisionId: string;
  action: DecisionAction;
  task: LinkedDecisionTaskView;
  alreadyLinked: boolean;
}

interface TodoCapabilityItem {
  id: string;
  title: string;
  state: "pending" | "open" | "done" | "dismissed";
  due?: {
    date?: string;
    time?: string;
    timeZone?: string;
    at?: string;
  };
  overdue?: boolean;
}

const ACTIVE_UNDECIDED_STATES = new Set<DecisionState>(["open", "preparing", "ready"]);
const DECIDED_OR_LATER_STATES = new Set<DecisionState>(["decided", "carrying_out", "done", "reviewed"]);

function parseOptionalIsoMs(raw: string | null | undefined, fieldName: string): number | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "") return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) {
    throw new WorkspaceError("invalid_input", `${fieldName} must be a valid ISO-8601 timestamp.`);
  }
  return parsed;
}

function parseIsoOrNull(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function computeEarliestOptionClose(
  options: readonly StoredDecisionOption[],
  versions: readonly StoredDecisionOptionVersion[],
): { ms: number | null; optionId?: string; optionTitle?: string } {
  const byOption = new Map<string, StoredDecisionOptionVersion[]>();
  for (const v of versions) {
    const arr = byOption.get(v.optionId) ?? [];
    arr.push(v);
    byOption.set(v.optionId, arr);
  }
  let earliestMs: number | null = null;
  let optionId: string | undefined;
  let optionTitle: string | undefined;
  for (const opt of options) {
    const optVersions = byOption.get(opt.id) ?? [];
    const current =
      optVersions.find((v) => v.version === opt.currentVersion) ??
      optVersions[optVersions.length - 1];
    const closesMs = parseIsoOrNull(current?.closesAt);
    if (closesMs !== null && (earliestMs === null || closesMs < earliestMs)) {
      earliestMs = closesMs;
      optionId = opt.id;
      optionTitle = opt.title;
    }
  }
  return { ms: earliestMs, optionId, optionTitle };
}

function resolveEffectiveDeadline(
  deadlineMs: number | null,
  optionClose: { ms: number | null; optionId?: string; optionTitle?: string },
): {
  effectiveMs: number | null;
  source?: "decision" | "option";
} {
  if (deadlineMs !== null && optionClose.ms !== null) {
    if (optionClose.ms < deadlineMs) {
      return { effectiveMs: optionClose.ms, source: "option" };
    }
    return { effectiveMs: deadlineMs, source: "decision" };
  }
  if (optionClose.ms !== null) {
    return { effectiveMs: optionClose.ms, source: "option" };
  }
  if (deadlineMs !== null) {
    return { effectiveMs: deadlineMs, source: "decision" };
  }
  return { effectiveMs: null };
}

export function evaluateValidityAt(params: {
  state: DecisionState;
  decidedAt?: string | null;
  effectiveFromMs: number | null;
  effectiveUntilMs: number | null;
  supersededByDecisionId: string | null;
  supersededEffectiveFromMs?: number | null;
  renewalLeadDays: number;
  atMs: number;
}): { inForce: boolean; status: DecisionValidityStatus } {
  const {
    state,
    decidedAt,
    effectiveFromMs,
    effectiveUntilMs,
    supersededByDecisionId,
    supersededEffectiveFromMs,
    renewalLeadDays,
    atMs,
  } = params;

  if (state === "withdrawn" || ACTIVE_UNDECIDED_STATES.has(state)) {
    return {
      inForce: false,
      status: effectiveFromMs !== null || effectiveUntilMs !== null ? "upcoming" : "unspecified",
    };
  }

  const startMs = effectiveFromMs ?? parseIsoOrNull(decidedAt);

  // If superseded, check whether the superseding decision is already in effect at `atMs`.
  const supersededAtQuery =
    supersededByDecisionId !== null &&
    (supersededEffectiveFromMs === undefined ||
      supersededEffectiveFromMs === null ||
      supersededEffectiveFromMs <= atMs);

  if (supersededAtQuery) {
    return { inForce: false, status: "superseded" };
  }

  if (startMs !== null && atMs < startMs) {
    return { inForce: false, status: "upcoming" };
  }

  // Half-open upper bound `[effectiveFrom, effectiveUntil)`: at exact `effectiveUntilMs`, the decision has expired.
  if (effectiveUntilMs !== null && atMs >= effectiveUntilMs) {
    return { inForce: false, status: "expired" };
  }

  if (effectiveUntilMs !== null && effectiveUntilMs - atMs <= renewalLeadDays * 86_400_000) {
    return { inForce: true, status: "lapsing_soon" };
  }

  if (effectiveFromMs !== null || effectiveUntilMs !== null || DECIDED_OR_LATER_STATES.has(state)) {
    return { inForce: true, status: "in_force" };
  }

  return { inForce: false, status: "unspecified" };
}

function mapTodoStateToAction(todo: TodoCapabilityItem): {
  status: DecisionAction["status"];
  gradedOutcome: DecisionAction["gradedOutcome"];
} {
  switch (todo.state) {
    case "done":
      return { status: "done", gradedOutcome: "completed_in_business_terms" };
    case "dismissed":
      return { status: "cancelled", gradedOutcome: "unknown" };
    case "open":
      return { status: "running", gradedOutcome: "accepted" };
    case "pending":
    default:
      return { status: "pending", gradedOutcome: "unknown" };
  }
}

export interface DecisionTimeServiceOptions {
  timeRepository: DecisionTimeRepository;
  projectRecordsRepository: ProjectRecordsRepository;
  projectRecordsPort: () => ProjectRecordsPort;
  events: Events;
  notifications?: Notifications;
  capabilities: () => CapabilityRegistry | undefined;
  canReadDecision: (context: ExecutionContext, decision: StoredDecision) => Promise<boolean>;
  canEditDecision: (context: ExecutionContext, decision: StoredDecision) => Promise<boolean>;
  requireReadableDecision: (context: ExecutionContext, decisionId: string) => Promise<StoredDecision>;
  requireEditableDecision: (context: ExecutionContext, decisionId: string) => Promise<StoredDecision>;
  requireGovernanceDecision: (context: ExecutionContext, decisionId: string, action: string) => Promise<StoredDecision>;
  assertNotUnderLegalHold?: (context: ExecutionContext, decision: StoredDecision, action: string) => Promise<void>;
  now?: () => number;
}

export interface DecisionTimeService {
  setTime(context: ExecutionContext, input: SetDecisionTimeInput): Promise<DecisionTimeView>;
  getTime(context: ExecutionContext, input: GetDecisionTimeInput): Promise<DecisionTimeView>;
  checkDue(context: ExecutionContext, input: CheckDueInput): Promise<CheckDueResult>;
  linkTask(context: ExecutionContext, input: LinkTaskInput): Promise<LinkTaskResult>;
  validateTimeFields(
    context: ExecutionContext,
    decisionId: string,
    time: DecisionTimeFields,
    existing?: StoredDecision,
  ): Promise<void>;
  validateBeforeDecide(context: ExecutionContext, decision: StoredDecision): Promise<void>;
  syncFromOptions(context: ExecutionContext, decision: StoredDecision): Promise<void>;
  syncFromDecisionUpdate(
    context: ExecutionContext,
    decision: StoredDecision,
    previous?: StoredDecision,
  ): Promise<void>;
  onDecisionDecided(workspaceId: string, decision: StoredDecision, decidedAtMs: number): Promise<void>;
  onDecisionReopened(workspaceId: string, decisionId: string, reopenedAtMs: number): Promise<void>;
  onDecisionWithdrawn(workspaceId: string, decisionId: string, withdrawnAtMs: number): Promise<void>;
  syncPriorDecisionRecordAfterTransition(workspaceId: string, decision: StoredDecision): Promise<void>;
}

export function createDecisionTimeService(options: DecisionTimeServiceOptions): DecisionTimeService {
  const {
    timeRepository,
    projectRecordsRepository,
    projectRecordsPort,
    events,
    notifications,
    capabilities,
    canReadDecision,
    canEditDecision,
    requireReadableDecision,
    requireEditableDecision,
    requireGovernanceDecision,
    assertNotUnderLegalHold,
  } = options;
  const now = options.now ?? (() => Date.now());

  function assertMemberAccess(context: ExecutionContext) {
    if (context.actor.kind === "system") return;
    if (context.role === "guest") {
      throw new WorkspaceError("forbidden", "Guests cannot access workspace decisions.");
    }
    if (context.actor.kind === "service") {
      throw new WorkspaceError("forbidden", "Service accounts cannot access member decision workflows.");
    }
  }

  function isOwnerOrDecider(context: ExecutionContext, decision: StoredDecision): boolean {
    if (context.actor.kind === "system") return true;
    const uid = context.actor.id;
    return decision.ownerId === uid || decision.deciderIds.includes(uid);
  }

  async function resolveSupersededEffectiveFrom(
    workspaceId: string,
    supersededByDecisionId: string | null,
  ): Promise<number | null> {
    if (!supersededByDecisionId) return null;
    const [nextMeta, nextDec] = await Promise.all([
      timeRepository.get(workspaceId, supersededByDecisionId),
      projectRecordsRepository.getDecision(workspaceId, supersededByDecisionId),
    ]);
    const effFrom = nextMeta ? nextMeta.effectiveFrom : parseIsoOrNull(nextDec?.time.effectiveFrom);
    return effFrom ?? parseIsoOrNull(nextDec?.decidedAt);
  }

  async function loadLinkedTasks(
    context: ExecutionContext,
    decision: StoredDecision,
  ): Promise<LinkedDecisionTaskView[]> {
    const actions = await projectRecordsRepository.listActions(decision.workspaceId, decision.id);
    const taskActions = actions.filter((a) => a.kind === "task");
    if (taskActions.length === 0) return [];
    const registry = capabilities();

    const out: LinkedDecisionTaskView[] = [];
    for (const action of taskActions) {
      const isTodoResource =
        action.resource?.type === "todos.todo" || action.resource?.type === "todos.item";
      const taskId = isTodoResource && action.resource ? action.resource.id : action.id;
      let liveTodo: TodoCapabilityItem | undefined;
      let readable = false;
      if (isTodoResource && action.resource) {
        if (registry) {
          try {
            liveTodo = (await registry.execute(
              "todos.item.get",
              { item: action.resource.id },
              context,
            )) as TodoCapabilityItem;
            readable = true;
          } catch {
            // Fail closed: private/deleted task must NEVER leak title, status, or due date.
            liveTodo = undefined;
            readable = false;
          }
        }
        if (!readable || !liveTodo) {
          out.push({
            actionId: action.id,
            taskId,
            title: "Restricted task",
            state: "unknown",
            completed: false,
            overdue: false,
            actionStatus: "unknown",
            linkedAt: new Date(action.linkedAt).toISOString(),
            linkedBy: action.linkedBy,
            readable: false,
          });
          continue;
        }
        out.push({
          actionId: action.id,
          taskId,
          title: liveTodo.title,
          state: liveTodo.state,
          completed: liveTodo.state === "done",
          overdue: Boolean(liveTodo.overdue),
          ...(liveTodo.due?.date ? { dueDate: liveTodo.due.date } : {}),
          ...(liveTodo.due?.at ? { dueAt: liveTodo.due.at } : {}),
          actionStatus: mapTodoStateToAction(liveTodo).status,
          linkedAt: new Date(action.linkedAt).toISOString(),
          linkedBy: action.linkedBy,
          readable: true,
        });
        continue;
      }

      // Non-todo generic task action (no private todo resource backing it).
      const state: LinkedDecisionTaskView["state"] =
        action.status === "done"
          ? "done"
          : action.status === "cancelled"
            ? "dismissed"
            : action.status === "running"
              ? "open"
              : action.status === "pending"
                ? "pending"
                : "unknown";
      out.push({
        actionId: action.id,
        taskId,
        title: action.title,
        state,
        completed: state === "done",
        overdue: false,
        actionStatus: action.status,
        linkedAt: new Date(action.linkedAt).toISOString(),
        linkedBy: action.linkedBy,
        readable: true,
      });
    }
    return out;
  }

  async function buildTimeView(
    context: ExecutionContext,
    decision: StoredDecision,
    meta: StoredDecisionTimeMetadata | undefined,
    asOfMs: number,
  ): Promise<DecisionTimeView> {
    const [opts, versions, linkedTasks] = await Promise.all([
      projectRecordsRepository.listOptions(decision.workspaceId, decision.id),
      projectRecordsRepository.listOptionVersions(decision.workspaceId, decision.id),
      loadLinkedTasks(context, decision),
    ]);

    // Live option closing times are ALWAYS authoritative (deleting an option clears earliestOptionClosesAt).
    const optionClose = computeEarliestOptionClose(opts, versions);
    const deadlineMs = meta
      ? meta.deadlineAt
      : (parseIsoOrNull(decision.deadlineAt) ?? parseIsoOrNull(decision.time.deadlineAt));
    const earliestOptMs = optionClose.ms;
    const effective = resolveEffectiveDeadline(deadlineMs, optionClose);

    const elevateToP0Hours = meta?.elevateToP0Hours ?? DEFAULT_ELEVATE_TO_P0_HOURS;
    const renewalLeadDays = meta?.renewalLeadDays ?? decision.time.reDecisionLeadDays ?? DEFAULT_RENEWAL_LEAD_DAYS;
    const effectiveFromMs = meta ? meta.effectiveFrom : parseIsoOrNull(decision.time.effectiveFrom);
    const effectiveUntilMs = meta ? meta.effectiveUntil : parseIsoOrNull(decision.time.effectiveUntil);
    const supersedesDecisionId = meta ? meta.supersedesDecisionId : (decision.time.supersedesDecisionId ?? null);
    const supersededByDecisionId = meta ? meta.supersededByDecisionId : (decision.time.supersededByDecisionId ?? null);

    const deadlineImminent =
      ACTIVE_UNDECIDED_STATES.has(decision.state) &&
      effective.effectiveMs !== null &&
      effective.effectiveMs - asOfMs <= elevateToP0Hours * 3_600_000;

    const supersededEffectiveFromMs = await resolveSupersededEffectiveFrom(
      decision.workspaceId,
      supersededByDecisionId,
    );
    const validity = evaluateValidityAt({
      state: decision.state,
      decidedAt: decision.decidedAt,
      effectiveFromMs,
      effectiveUntilMs,
      supersededByDecisionId,
      supersededEffectiveFromMs,
      renewalLeadDays,
      atMs: asOfMs,
    });

    // Include related decision questions ONLY if caller has live read access to them.
    let supersedesDecisionQuestion: string | undefined;
    if (supersedesDecisionId) {
      const prior = await projectRecordsRepository.getDecision(decision.workspaceId, supersedesDecisionId);
      if (prior && (await canReadDecision(context, prior))) {
        supersedesDecisionQuestion = prior.question;
      }
    }
    let supersededByDecisionQuestion: string | undefined;
    if (supersededByDecisionId) {
      const next = await projectRecordsRepository.getDecision(decision.workspaceId, supersededByDecisionId);
      if (next && (await canReadDecision(context, next))) {
        supersededByDecisionQuestion = next.question;
      }
    }

    return {
      decisionId: decision.id,
      workspaceId: decision.workspaceId,
      state: decision.state,
      ...(deadlineMs !== null ? { deadlineAt: new Date(deadlineMs).toISOString() } : {}),
      ...(earliestOptMs !== null ? { earliestOptionClosesAt: new Date(earliestOptMs).toISOString() } : {}),
      ...(optionClose.optionId ? { earliestClosingOptionId: optionClose.optionId } : {}),
      ...(optionClose.optionTitle ? { earliestClosingOptionTitle: optionClose.optionTitle } : {}),
      ...(effective.effectiveMs !== null ? { effectiveDeadlineAt: new Date(effective.effectiveMs).toISOString() } : {}),
      ...(effective.source ? { effectiveDeadlineSource: effective.source } : {}),
      elevateToP0Hours,
      deadlineImminent,
      ...(effectiveFromMs !== null ? { effectiveFrom: new Date(effectiveFromMs).toISOString() } : {}),
      ...(effectiveUntilMs !== null ? { effectiveUntil: new Date(effectiveUntilMs).toISOString() } : {}),
      renewalLeadDays,
      ...(supersedesDecisionId ? { supersedesDecisionId } : {}),
      ...(supersedesDecisionQuestion ? { supersedesDecisionQuestion } : {}),
      ...(supersededByDecisionId ? { supersededByDecisionId } : {}),
      ...(supersededByDecisionQuestion ? { supersededByDecisionQuestion } : {}),
      inForce: validity.inForce,
      validityStatus: validity.status,
      ...(meta?.deadlineAlertSentAt != null ? { deadlineAlertSentAt: new Date(meta.deadlineAlertSentAt).toISOString() } : {}),
      ...(meta?.renewalAlertSentAt != null ? { renewalAlertSentAt: new Date(meta.renewalAlertSentAt).toISOString() } : {}),
      linkedTasks,
      ...(meta ? { updatedAt: new Date(meta.updatedAt).toISOString(), updatedBy: meta.updatedBy } : {}),
    };
  }

  async function detectSupersedesCycle(
    workspaceId: string,
    decisionId: string,
    targetSupersedesId: string,
  ): Promise<void> {
    if (targetSupersedesId === decisionId) {
      throw new WorkspaceError("invalid_input", "A decision cannot supersede itself.");
    }
    const visited = new Set<string>([decisionId]);
    let cursor: string | null = targetSupersedesId;
    for (let depth = 0; depth < 100 && cursor; depth++) {
      if (visited.has(cursor)) {
        throw new WorkspaceError("invalid_input", "Supersession cycle detected across decisions.");
      }
      visited.add(cursor);
      const meta: StoredDecisionTimeMetadata | undefined = await timeRepository.get(workspaceId, cursor);
      const dec: StoredDecision | undefined = await projectRecordsRepository.getDecision(workspaceId, cursor);
      const next: string | null = meta ? meta.supersedesDecisionId : (dec?.time.supersedesDecisionId ?? null);
      if (next === decisionId) {
        throw new WorkspaceError("invalid_input", "Supersession cycle detected across decisions.");
      }
      cursor = next;
    }
  }

  async function validateSupersedesTarget(
    context: ExecutionContext,
    decisionId: string,
    targetSupersedesId: string,
  ): Promise<StoredDecision> {
    const trimmed = targetSupersedesId.trim();
    if (!trimmed) {
      throw new WorkspaceError("invalid_input", "supersedesDecisionId must not be empty.");
    }
    if (trimmed === decisionId) {
      throw new WorkspaceError("invalid_input", "A decision cannot supersede itself.");
    }
    // Require governance (owner/decider) rights on the prior decision in the same workspace —
    // never allow a viewer or consulted participant to mark another owner's decision superseded.
    const prior = await requireGovernanceDecision(context, trimmed, "supersede this decision");
    await detectSupersedesCycle(context.workspace, decisionId, prior.id);

    // Reject competing supersession: if the prior decision is already superseded by a different active decision.
    const priorMeta = await timeRepository.get(context.workspace, prior.id);
    const currentSupersederId = priorMeta
      ? priorMeta.supersededByDecisionId
      : (prior.time.supersededByDecisionId ?? null);
    if (currentSupersederId && currentSupersederId !== decisionId) {
      const competing = await projectRecordsRepository.getDecision(context.workspace, currentSupersederId);
      if (competing && DECIDED_OR_LATER_STATES.has(competing.state)) {
        throw new WorkspaceError(
          "conflict",
          "Prior decision is already superseded by another active decision.",
        );
      }
    }
    return prior;
  }

  async function validateTimeFields(
    context: ExecutionContext,
    decisionId: string,
    time: DecisionTimeFields,
    existing?: StoredDecision,
  ): Promise<void> {
    const effFrom = parseOptionalIsoMs(time.effectiveFrom, "effectiveFrom") ?? null;
    const effUntil = parseOptionalIsoMs(time.effectiveUntil, "effectiveUntil") ?? null;
    if (effFrom !== null && effUntil !== null && effUntil <= effFrom) {
      throw new WorkspaceError("invalid_input", "effectiveUntil must be strictly after effectiveFrom.");
    }
    const nextSupersedes = time.supersedesDecisionId?.trim() || null;
    const existingMeta = existing ? await timeRepository.get(context.workspace, existing.id) : undefined;
    const prevSupersedes = existingMeta
      ? existingMeta.supersedesDecisionId
      : (existing?.time.supersedesDecisionId ?? null);
    if (nextSupersedes && (!existing || nextSupersedes !== prevSupersedes)) {
      await validateSupersedesTarget(context, decisionId, nextSupersedes);
    }
  }

  async function validateBeforeDecide(context: ExecutionContext, decision: StoredDecision): Promise<void> {
    const meta = await timeRepository.get(context.workspace, decision.id);
    const supersedesId = meta ? meta.supersedesDecisionId : (decision.time.supersedesDecisionId ?? null);
    if (!supersedesId) return;
    await validateSupersedesTarget(context, decision.id, supersedesId);
  }

  async function syncPriorDecisionRecord(
    workspaceId: string,
    priorDecisionId: string,
    supersededByDecisionId: string | null,
    at: number,
  ): Promise<void> {
    await projectRecordsRepository.atomically(async (store) => {
      const fresh = await store.getDecision(workspaceId, priorDecisionId);
      if (!fresh) return;
      const current = fresh.time.supersededByDecisionId ?? null;
      if (current === supersededByDecisionId) return;
      const nextTime = { ...fresh.time };
      if (supersededByDecisionId) {
        nextTime.supersededByDecisionId = supersededByDecisionId;
      } else {
        delete nextTime.supersededByDecisionId;
      }
      await store.putDecision({
        ...fresh,
        time: nextTime,
        version: fresh.version + 1,
        updatedAt: at,
      });
    });
  }

  async function syncPriorSupersededBy(
    workspaceId: string,
    priorDecisionId: string,
    supersededByDecisionId: string | null,
    at: number,
    actorId: string,
  ): Promise<void> {
    const prior = await projectRecordsRepository.getDecision(workspaceId, priorDecisionId);
    if (!prior) return;
    await timeRepository.setSupersededBy(workspaceId, priorDecisionId, supersededByDecisionId, at, actorId);
    await syncPriorDecisionRecord(workspaceId, priorDecisionId, supersededByDecisionId, at);
  }

  async function setTime(context: ExecutionContext, input: SetDecisionTimeInput): Promise<DecisionTimeView> {
    assertMemberAccess(context);
    const decision = await requireEditableDecision(context, input.decisionId);
    if (decision.state === "withdrawn") {
      throw new WorkspaceError("conflict", "Reopen a withdrawn decision before editing its time metadata.");
    }
    if (DECIDED_OR_LATER_STATES.has(decision.state)) {
      await requireGovernanceDecision(context, decision.id, "edit post-decision validity or supersession");
    }
    if (assertNotUnderLegalHold) {
      await assertNotUnderLegalHold(context, decision, "edit decision time metadata");
    }

    const at = now();
    const parsedDeadline = parseOptionalIsoMs(input.deadlineAt, "deadlineAt");
    const parsedEffectiveFrom = parseOptionalIsoMs(input.effectiveFrom, "effectiveFrom");
    const parsedEffectiveUntil = parseOptionalIsoMs(input.effectiveUntil, "effectiveUntil");

    if (
      input.elevateToP0Hours !== undefined &&
      (!Number.isInteger(input.elevateToP0Hours) || input.elevateToP0Hours < 0 || input.elevateToP0Hours > 720)
    ) {
      throw new WorkspaceError("invalid_input", "elevateToP0Hours must be an integer between 0 and 720.");
    }
    if (
      input.renewalLeadDays !== undefined &&
      (!Number.isInteger(input.renewalLeadDays) || input.renewalLeadDays < 0 || input.renewalLeadDays > 365)
    ) {
      throw new WorkspaceError("invalid_input", "renewalLeadDays must be an integer between 0 and 365.");
    }

    const existing = await timeRepository.get(context.workspace, decision.id);
    const [opts, versions] = await Promise.all([
      projectRecordsRepository.listOptions(context.workspace, decision.id),
      projectRecordsRepository.listOptionVersions(context.workspace, decision.id),
    ]);
    const optionClose = computeEarliestOptionClose(opts, versions);

    const prevDeadline = existing
      ? existing.deadlineAt
      : (parseIsoOrNull(decision.deadlineAt) ?? parseIsoOrNull(decision.time.deadlineAt));
    const prevEffectiveFrom = existing ? existing.effectiveFrom : parseIsoOrNull(decision.time.effectiveFrom);
    const prevEffectiveUntil = existing ? existing.effectiveUntil : parseIsoOrNull(decision.time.effectiveUntil);
    const prevElevateHours = existing?.elevateToP0Hours ?? DEFAULT_ELEVATE_TO_P0_HOURS;
    const prevRenewalLeadDays =
      existing?.renewalLeadDays ?? decision.time.reDecisionLeadDays ?? DEFAULT_RENEWAL_LEAD_DAYS;

    const nextDeadline = parsedDeadline !== undefined ? parsedDeadline : prevDeadline;
    const nextEffectiveFrom = parsedEffectiveFrom !== undefined ? parsedEffectiveFrom : prevEffectiveFrom;
    const nextEffectiveUntil = parsedEffectiveUntil !== undefined ? parsedEffectiveUntil : prevEffectiveUntil;
    const nextElevateHours = input.elevateToP0Hours ?? prevElevateHours;
    const nextRenewalLeadDays = input.renewalLeadDays ?? prevRenewalLeadDays;

    if (nextEffectiveFrom !== null && nextEffectiveUntil !== null && nextEffectiveUntil <= nextEffectiveFrom) {
      throw new WorkspaceError("invalid_input", "effectiveUntil must be strictly after effectiveFrom.");
    }

    const prevSupersedes = existing ? existing.supersedesDecisionId : (decision.time.supersedesDecisionId ?? null);
    let nextSupersedes = prevSupersedes;
    if (input.supersedesDecisionId !== undefined) {
      const trimmed = input.supersedesDecisionId === null ? null : input.supersedesDecisionId.trim() || null;
      if (trimmed !== null) {
        await validateSupersedesTarget(context, decision.id, trimmed);
      }
      nextSupersedes = trimmed;
    }

    const deadlineWindowChanged =
      nextDeadline !== prevDeadline ||
      optionClose.ms !== (existing?.earliestOptionClosesAt ?? null) ||
      nextElevateHours !== prevElevateHours;
    const renewalWindowChanged =
      nextEffectiveUntil !== prevEffectiveUntil || nextRenewalLeadDays !== prevRenewalLeadDays;

    const saved: StoredDecisionTimeMetadata = {
      workspaceId: context.workspace,
      decisionId: decision.id,
      deadlineAt: nextDeadline,
      earliestOptionClosesAt: optionClose.ms,
      elevateToP0Hours: nextElevateHours,
      effectiveFrom: nextEffectiveFrom,
      effectiveUntil: nextEffectiveUntil,
      renewalLeadDays: nextRenewalLeadDays,
      supersedesDecisionId: nextSupersedes,
      supersededByDecisionId: existing ? existing.supersededByDecisionId : (decision.time.supersededByDecisionId ?? null),
      deadlineAlertSentAt: deadlineWindowChanged ? null : existing?.deadlineAlertSentAt ?? null,
      renewalAlertSentAt: renewalWindowChanged ? null : existing?.renewalAlertSentAt ?? null,
      updatedAt: at,
      updatedBy: context.actor.id,
    };

    await timeRepository.upsert(saved);

    // Keep StoredDecision.deadlineAt and StoredDecision.time synchronized.
    const nextDecisionTime = { ...decision.time };
    if (saved.deadlineAt !== null) nextDecisionTime.deadlineAt = new Date(saved.deadlineAt).toISOString();
    else delete nextDecisionTime.deadlineAt;
    if (saved.effectiveFrom !== null) nextDecisionTime.effectiveFrom = new Date(saved.effectiveFrom).toISOString();
    else delete nextDecisionTime.effectiveFrom;
    if (saved.effectiveUntil !== null) nextDecisionTime.effectiveUntil = new Date(saved.effectiveUntil).toISOString();
    else delete nextDecisionTime.effectiveUntil;
    nextDecisionTime.reDecisionLeadDays = saved.renewalLeadDays;
    if (saved.supersedesDecisionId) nextDecisionTime.supersedesDecisionId = saved.supersedesDecisionId;
    else delete nextDecisionTime.supersedesDecisionId;

    let updatedDecision = decision;
    await projectRecordsRepository.atomically(async (store) => {
      const fresh = await store.getDecision(context.workspace, decision.id);
      if (!fresh) return;
      updatedDecision = {
        ...fresh,
        deadlineAt: saved.deadlineAt !== null ? new Date(saved.deadlineAt).toISOString() : null,
        time: nextDecisionTime,
        version: fresh.version + 1,
        updatedAt: at,
      };
      await store.putDecision(updatedDecision);
    });

    // If this decision is already decided, propagate `superseded_by_decision_id` on the prior decision immediately.
    if (DECIDED_OR_LATER_STATES.has(updatedDecision.state)) {
      if (prevSupersedes && prevSupersedes !== nextSupersedes) {
        const oldPriorMeta = await timeRepository.get(context.workspace, prevSupersedes);
        if (oldPriorMeta?.supersededByDecisionId === decision.id) {
          await syncPriorSupersededBy(context.workspace, prevSupersedes, null, at, context.actor.id);
        }
      }
      if (nextSupersedes) {
        await syncPriorSupersededBy(context.workspace, nextSupersedes, decision.id, at, context.actor.id);
      }
    }

    const view = await buildTimeView(context, updatedDecision, saved, at);

    await events.publish(
      context,
      DECISION_TIME_EVENTS.updated,
      {
        decisionId: decision.id,
        ...(view.deadlineAt ? { deadlineAt: view.deadlineAt } : {}),
        ...(view.earliestOptionClosesAt ? { earliestOptionClosesAt: view.earliestOptionClosesAt } : {}),
        ...(view.effectiveDeadlineAt ? { effectiveDeadlineAt: view.effectiveDeadlineAt } : {}),
        ...(view.effectiveDeadlineSource ? { effectiveDeadlineSource: view.effectiveDeadlineSource } : {}),
        elevateToP0Hours: view.elevateToP0Hours,
        ...(view.effectiveFrom ? { effectiveFrom: view.effectiveFrom } : {}),
        ...(view.effectiveUntil ? { effectiveUntil: view.effectiveUntil } : {}),
        renewalLeadDays: view.renewalLeadDays,
        ...(view.supersedesDecisionId ? { supersedesDecisionId: view.supersedesDecisionId } : {}),
      },
      { subject: decision.id },
    );

    return view;
  }

  async function getTime(context: ExecutionContext, input: GetDecisionTimeInput): Promise<DecisionTimeView> {
    assertMemberAccess(context);
    const decision = await requireReadableDecision(context, input.decisionId);
    const asOfMs = parseOptionalIsoMs(input.asOf, "asOf") ?? now();
    const meta = await timeRepository.get(context.workspace, decision.id);
    return buildTimeView(context, decision, meta, asOfMs);
  }

  async function checkDue(context: ExecutionContext, input: CheckDueInput): Promise<CheckDueResult> {
    assertMemberAccess(context);
    const at = now();
    const asOfMs = parseOptionalIsoMs(input.asOf, "asOf") ?? at;
    const isFutureAsOf = asOfMs > at;

    const candidates: StoredDecision[] = [];
    if (input.decisionId) {
      // Require live edit access (never allow read-only `informed` viewers to trigger checkDue mutations!).
      const dec = await requireEditableDecision(context, input.decisionId);
      if (isFutureAsOf && !isOwnerOrDecider(context, dec)) {
        throw new WorkspaceError(
          "forbidden",
          "Only the decision owner or named deciders can evaluate future asOf timestamps.",
        );
      }
      if (dec.state !== "withdrawn") {
        candidates.push(dec);
      }
    } else {
      let cursorUpdatedAt: number | undefined;
      let cursorId: string | undefined;
      for (let page = 0; page < 20; page++) {
        const batch = await projectRecordsRepository.listDecisions(context.workspace, {
          ...(cursorUpdatedAt !== undefined && cursorId !== undefined
            ? { beforeUpdatedAt: cursorUpdatedAt, beforeId: cursorId }
            : {}),
          limit: 200,
        });
        if (batch.length === 0) break;
        for (const d of batch) {
          if (d.state === "withdrawn") continue;
          if (context.actor.kind !== "system") {
            if (!(await canEditDecision(context, d))) continue;
            if (isFutureAsOf && !isOwnerOrDecider(context, d)) continue;
          }
          candidates.push(d);
        }
        if (batch.length < 200) break;
        const last = batch[batch.length - 1]!;
        cursorUpdatedAt = last.updatedAt;
        cursorId = last.id;
      }
    }

    const deadlineElevated: DeadlineElevatedEntry[] = [];
    const validityLapsing: ValidityLapsingEntry[] = [];
    let skippedCount = 0;

    for (const decision of candidates) {
      const [meta, opts, versions] = await Promise.all([
        timeRepository.get(context.workspace, decision.id),
        projectRecordsRepository.listOptions(context.workspace, decision.id),
        projectRecordsRepository.listOptionVersions(context.workspace, decision.id),
      ]);

      // Live option closing times are strictly authoritative (never fall back to stale stored earliestOptionClosesAt).
      const optionClose = computeEarliestOptionClose(opts, versions);
      const deadlineMs = meta
        ? meta.deadlineAt
        : (parseIsoOrNull(decision.deadlineAt) ?? parseIsoOrNull(decision.time.deadlineAt));
      const earliestOptMs = optionClose.ms;
      const elevateToP0Hours = meta?.elevateToP0Hours ?? DEFAULT_ELEVATE_TO_P0_HOURS;
      const effectiveFromMs = meta ? meta.effectiveFrom : parseIsoOrNull(decision.time.effectiveFrom);
      const effectiveUntilMs = meta ? meta.effectiveUntil : parseIsoOrNull(decision.time.effectiveUntil);
      const renewalLeadDays = meta?.renewalLeadDays ?? decision.time.reDecisionLeadDays ?? DEFAULT_RENEWAL_LEAD_DAYS;
      const supersedesDecisionId = meta ? meta.supersedesDecisionId : (decision.time.supersedesDecisionId ?? null);
      const supersededByDecisionId = meta ? meta.supersededByDecisionId : (decision.time.supersededByDecisionId ?? null);

      // Branch A: Open/preparing/ready decision approaching effective deadline -> elevate to P0!
      if (ACTIVE_UNDECIDED_STATES.has(decision.state)) {
        const effective = resolveEffectiveDeadline(deadlineMs, optionClose);
        if (effective.effectiveMs !== null && effective.effectiveMs - asOfMs <= elevateToP0Hours * 3_600_000) {
          await timeRepository.ensureRow({
            workspaceId: context.workspace,
            decisionId: decision.id,
            deadlineAt: deadlineMs,
            earliestOptionClosesAt: earliestOptMs,
            elevateToP0Hours,
            effectiveFrom: effectiveFromMs,
            effectiveUntil: effectiveUntilMs,
            renewalLeadDays,
            supersedesDecisionId,
            supersededByDecisionId,
            deadlineAlertSentAt: null,
            renewalAlertSentAt: null,
            updatedAt: at,
            updatedBy: context.actor.id,
          });
          // Record real server time `at` (never caller-supplied future `asOfMs`) for auditability.
          const claimed = await timeRepository.claimDeadlineAlert(context.workspace, decision.id, at);
          if (!claimed) {
            skippedCount += 1;
            continue;
          }

          const recipients = [...new Set((decision.deciderIds.length > 0 ? decision.deciderIds : [decision.ownerId]).filter(Boolean))];
          const attentionItemId = `${DEADLINE_IMMINENT_ATTENTION_KIND}:${decision.id}:${effective.effectiveMs}`;
          const firstOption = opts[0];
          const decideInput = {
            decisionId: decision.id,
            optionId: firstOption?.id ?? "none",
            ...(firstOption ? { optionVersion: firstOption.currentVersion } : {}),
          };
          const sourceLabel =
            effective.source === "option" && optionClose.optionTitle
              ? `option "${optionClose.optionTitle}" closes`
              : "decision deadline";

          if (notifications && recipients.length > 0) {
            await notifications
              .notify(context, {
                recipients,
                includeActor: true,
                app: "projects",
                category: "decision",
                urgency: "high",
                key: attentionItemId,
                title: {
                  id: "projects.notify.deadlineImminent",
                  params: { question: decision.question },
                },
                body: {
                  id: "projects.notify.deadlineImminentBody",
                  params: {
                    source: sourceLabel,
                    when: { instant: new Date(effective.effectiveMs).toISOString(), style: "dateTime" },
                  },
                },
                link: `/#/projects/${encodeURIComponent(decision.id)}`,
                resource: { type: DECISION_RESOURCE, id: decision.id },
                actor: context.actor.id,
                attention: {
                  kind: DEADLINE_IMMINENT_ATTENTION_KIND,
                  level: "P0",
                  levelReason:
                    effective.source === "option" && optionClose.optionTitle
                      ? `Option "${optionClose.optionTitle}" closes within ${elevateToP0Hours}h (earlier than decision deadline).`
                      : `Decision deadline is within ${elevateToP0Hours}h.`,
                  decision: true,
                  deadlineAt: effective.effectiveMs,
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
                },
              })
              .catch(() => undefined);
          }

          const entry: DeadlineElevatedEntry = {
            decisionId: decision.id,
            question: decision.question,
            effectiveDeadlineAt: new Date(effective.effectiveMs).toISOString(),
            effectiveDeadlineSource: effective.source ?? "decision",
            ...(optionClose.optionId ? { earliestClosingOptionId: optionClose.optionId } : {}),
            ...(optionClose.optionTitle ? { earliestClosingOptionTitle: optionClose.optionTitle } : {}),
            ...(deadlineMs !== null ? { deadlineAt: new Date(deadlineMs).toISOString() } : {}),
            ...(earliestOptMs !== null ? { earliestOptionClosesAt: new Date(earliestOptMs).toISOString() } : {}),
            elevateToP0Hours,
            recipientIds: recipients,
            attentionLevel: "P0",
            attentionItemId,
          };
          deadlineElevated.push(entry);

          await events.publish(
            context,
            DECISION_TIME_EVENTS.deadlineElevated,
            {
              decisionId: entry.decisionId,
              effectiveDeadlineAt: entry.effectiveDeadlineAt,
              effectiveDeadlineSource: entry.effectiveDeadlineSource,
              ...(entry.earliestClosingOptionId ? { earliestClosingOptionId: entry.earliestClosingOptionId } : {}),
              ...(entry.earliestClosingOptionTitle ? { earliestClosingOptionTitle: entry.earliestClosingOptionTitle } : {}),
              ...(entry.deadlineAt ? { deadlineAt: entry.deadlineAt } : {}),
              ...(entry.earliestOptionClosesAt ? { earliestOptionClosesAt: entry.earliestOptionClosesAt } : {}),
              elevateToP0Hours: entry.elevateToP0Hours,
              recipientIds: entry.recipientIds,
              attentionLevel: "P0",
              attentionItemId: entry.attentionItemId,
            },
            { subject: decision.id },
          );
        }
        continue;
      }

      // Branch B: Decided decision approaching effectiveUntil without supersession -> P2 renewal notice!
      if (
        DECIDED_OR_LATER_STATES.has(decision.state) &&
        effectiveUntilMs !== null &&
        !supersededByDecisionId &&
        effectiveUntilMs - asOfMs <= renewalLeadDays * 86_400_000
      ) {
        await timeRepository.ensureRow({
          workspaceId: context.workspace,
          decisionId: decision.id,
          deadlineAt: deadlineMs,
          earliestOptionClosesAt: earliestOptMs,
          elevateToP0Hours,
          effectiveFrom: effectiveFromMs,
          effectiveUntil: effectiveUntilMs,
          renewalLeadDays,
          supersedesDecisionId,
          supersededByDecisionId: null,
          deadlineAlertSentAt: null,
          renewalAlertSentAt: null,
          updatedAt: at,
          updatedBy: context.actor.id,
        });
        const claimed = await timeRepository.claimRenewalAlert(context.workspace, decision.id, at);
        if (!claimed) {
          skippedCount += 1;
          continue;
        }

        const attentionItemId = `${VALIDITY_LAPSING_ATTENTION_KIND}:${decision.id}:${effectiveUntilMs}`;
        const renewInput = {
          question: `Renew: ${decision.question}`.slice(0, 900),
          ...(decision.typeId ? { typeId: decision.typeId } : {}),
          time: { supersedesDecisionId: decision.id },
        };

        if (notifications && decision.ownerId) {
          await notifications
            .notify(context, {
              recipients: [decision.ownerId],
              includeActor: true,
              app: "projects",
              category: "decision",
              key: attentionItemId,
              title: {
                id: "projects.notify.validityLapsing",
                params: { question: decision.question },
              },
              body: {
                id: "projects.notify.validityLapsingBody",
                params: {
                  until: { instant: new Date(effectiveUntilMs).toISOString(), style: "date" },
                },
              },
              link: `/#/projects/${encodeURIComponent(decision.id)}`,
              resource: { type: DECISION_RESOURCE, id: decision.id },
              actor: context.actor.id,
              attention: {
                kind: VALIDITY_LAPSING_ATTENTION_KIND,
                level: "P2",
                levelReason: `Decision validity expires within ${renewalLeadDays} days with no superseding decision.`,
                decision: true,
                deadlineAt: effectiveUntilMs,
                actions: [
                  {
                    id: "open-renewal",
                    label: "Open renewal decision",
                    capability: "projects.decision.create",
                    input: renewInput,
                    fingerprint: fingerprintOf("projects.decision.create", renewInput),
                    primary: true,
                    style: "primary",
                  },
                ],
                secondLevelLinks: [
                  { kind: "other", label: "Open decision", href: `/#/projects/${encodeURIComponent(decision.id)}` },
                ],
              },
            })
            .catch(() => undefined);
        }

        const entry: ValidityLapsingEntry = {
          decisionId: decision.id,
          question: decision.question,
          ownerId: decision.ownerId,
          effectiveUntil: new Date(effectiveUntilMs).toISOString(),
          renewalLeadDays,
          attentionLevel: "P2",
          attentionItemId,
        };
        validityLapsing.push(entry);

        await events.publish(
          context,
          DECISION_TIME_EVENTS.validityLapsing,
          {
            decisionId: entry.decisionId,
            ownerId: entry.ownerId,
            effectiveUntil: entry.effectiveUntil,
            renewalLeadDays: entry.renewalLeadDays,
            attentionLevel: "P2",
            attentionItemId: entry.attentionItemId,
          },
          { subject: decision.id },
        );
      }
    }

    return {
      asOf: new Date(asOfMs).toISOString(),
      evaluatedCount: candidates.length,
      deadlineElevated,
      validityLapsing,
      skippedCount,
    };
  }

  async function linkTask(context: ExecutionContext, input: LinkTaskInput): Promise<LinkTaskResult> {
    assertMemberAccess(context);
    const taskId = input.taskId.trim();
    if (!taskId) {
      throw new WorkspaceError("invalid_input", "taskId is required.");
    }
    const decision = await requireEditableDecision(context, input.decisionId);

    const registry = capabilities();
    if (!registry) {
      throw new WorkspaceError("unavailable", "Capability registry is not available to verify task access.");
    }

    // Enforce live caller read rights on `modules/todos` — fail closed if missing, cross-workspace, or forbidden.
    let todo: TodoCapabilityItem;
    try {
      todo = (await registry.execute("todos.item.get", { item: taskId }, context)) as TodoCapabilityItem;
    } catch (error) {
      if (isWorkspaceError(error)) throw error;
      throw new WorkspaceError("forbidden", "You do not have read access to the referenced task.");
    }

    const mapped = mapTodoStateToAction(todo);
    const existingActions = await projectRecordsRepository.listActions(context.workspace, decision.id);
    const existing = existingActions.find(
      (a) => a.kind === "task" && a.resource?.type === "todos.todo" && a.resource.id === todo.id,
    );

    const at = now();
    let action: DecisionAction;
    let alreadyLinked = false;
    if (existing) {
      alreadyLinked = true;
      action = {
        id: existing.id,
        decisionId: existing.decisionId,
        kind: existing.kind,
        title: todo.title,
        ...(existing.resource ? { resource: existing.resource } : {}),
        driver: existing.driver,
        ...(existing.driverName ? { driverName: existing.driverName } : {}),
        status: mapped.status,
        gradedOutcome: mapped.gradedOutcome,
        linkedBy: existing.linkedBy,
        linkedAt: new Date(existing.linkedAt).toISOString(),
        ...(existing.completedAt ? { completedAt: new Date(existing.completedAt).toISOString() } : {}),
      };
    } else {
      action = await projectRecordsPort().linkAction(context, decision.id, {
        kind: "task",
        title: todo.title,
        resource: { workspace: context.workspace, type: "todos.todo", id: todo.id },
        driver: "workspace",
        driverName: "todos",
        status: mapped.status,
        gradedOutcome: mapped.gradedOutcome,
        ...(todo.state === "done" ? { completedAt: new Date(at).toISOString() } : {}),
      });
    }

    const taskView: LinkedDecisionTaskView = {
      actionId: action.id,
      taskId: todo.id,
      title: todo.title,
      state: todo.state,
      completed: todo.state === "done",
      overdue: Boolean(todo.overdue),
      ...(todo.due?.date ? { dueDate: todo.due.date } : {}),
      ...(todo.due?.at ? { dueAt: todo.due.at } : {}),
      actionStatus: action.status,
      linkedAt: action.linkedAt,
      linkedBy: action.linkedBy,
      readable: true,
    };

    return {
      decisionId: decision.id,
      action,
      task: taskView,
      alreadyLinked,
    };
  }

  async function syncFromOptions(context: ExecutionContext, decision: StoredDecision): Promise<void> {
    const [existing, opts, versions] = await Promise.all([
      timeRepository.get(decision.workspaceId, decision.id),
      projectRecordsRepository.listOptions(decision.workspaceId, decision.id),
      projectRecordsRepository.listOptionVersions(decision.workspaceId, decision.id),
    ]);
    const optionClose = computeEarliestOptionClose(opts, versions);
    if (!existing && optionClose.ms === null) return;
    const at = now();
    const prevOptMs = existing?.earliestOptionClosesAt ?? null;
    if (existing && prevOptMs === optionClose.ms) return;
    await timeRepository.upsert({
      workspaceId: decision.workspaceId,
      decisionId: decision.id,
      deadlineAt: existing
        ? existing.deadlineAt
        : (parseIsoOrNull(decision.deadlineAt) ?? parseIsoOrNull(decision.time.deadlineAt)),
      earliestOptionClosesAt: optionClose.ms,
      elevateToP0Hours: existing?.elevateToP0Hours ?? DEFAULT_ELEVATE_TO_P0_HOURS,
      effectiveFrom: existing ? existing.effectiveFrom : parseIsoOrNull(decision.time.effectiveFrom),
      effectiveUntil: existing ? existing.effectiveUntil : parseIsoOrNull(decision.time.effectiveUntil),
      renewalLeadDays: existing?.renewalLeadDays ?? decision.time.reDecisionLeadDays ?? DEFAULT_RENEWAL_LEAD_DAYS,
      supersedesDecisionId: existing ? existing.supersedesDecisionId : (decision.time.supersedesDecisionId ?? null),
      supersededByDecisionId: existing ? existing.supersededByDecisionId : (decision.time.supersededByDecisionId ?? null),
      // Reset deadline alert deduplication whenever option closing time changes!
      deadlineAlertSentAt: null,
      renewalAlertSentAt: existing?.renewalAlertSentAt ?? null,
      updatedAt: at,
      updatedBy: context.actor.id,
    });
  }

  async function syncFromDecisionUpdate(
    context: ExecutionContext,
    decision: StoredDecision,
    previous?: StoredDecision,
  ): Promise<void> {
    const [existing, opts, versions] = await Promise.all([
      timeRepository.get(decision.workspaceId, decision.id),
      projectRecordsRepository.listOptions(decision.workspaceId, decision.id),
      projectRecordsRepository.listOptionVersions(decision.workspaceId, decision.id),
    ]);
    const optionClose = computeEarliestOptionClose(opts, versions);
    const nextDeadline = parseIsoOrNull(decision.deadlineAt) ?? parseIsoOrNull(decision.time.deadlineAt);
    const nextEffFrom = parseIsoOrNull(decision.time.effectiveFrom);
    const nextEffUntil = parseIsoOrNull(decision.time.effectiveUntil);
    const nextRenewalDays =
      decision.time.reDecisionLeadDays ?? existing?.renewalLeadDays ?? DEFAULT_RENEWAL_LEAD_DAYS;
    const nextSupersedes = decision.time.supersedesDecisionId?.trim() || null;

    const prevDeadline = existing
      ? existing.deadlineAt
      : (parseIsoOrNull(previous?.deadlineAt) ?? parseIsoOrNull(previous?.time.deadlineAt));
    const prevEffUntil = existing ? existing.effectiveUntil : parseIsoOrNull(previous?.time.effectiveUntil);
    const prevRenewalDays = existing?.renewalLeadDays ?? previous?.time.reDecisionLeadDays ?? DEFAULT_RENEWAL_LEAD_DAYS;
    const prevSupersedes = existing ? existing.supersedesDecisionId : (previous?.time.supersedesDecisionId ?? null);

    const deadlineChanged = nextDeadline !== prevDeadline || optionClose.ms !== (existing?.earliestOptionClosesAt ?? null);
    const renewalChanged = nextEffUntil !== prevEffUntil || nextRenewalDays !== prevRenewalDays;
    const at = now();

    await timeRepository.upsert({
      workspaceId: decision.workspaceId,
      decisionId: decision.id,
      deadlineAt: nextDeadline,
      earliestOptionClosesAt: optionClose.ms,
      elevateToP0Hours: existing?.elevateToP0Hours ?? DEFAULT_ELEVATE_TO_P0_HOURS,
      effectiveFrom: nextEffFrom,
      effectiveUntil: nextEffUntil,
      renewalLeadDays: nextRenewalDays,
      supersedesDecisionId: nextSupersedes,
      supersededByDecisionId: existing ? existing.supersededByDecisionId : (decision.time.supersededByDecisionId ?? null),
      deadlineAlertSentAt: deadlineChanged ? null : existing?.deadlineAlertSentAt ?? null,
      renewalAlertSentAt: renewalChanged ? null : existing?.renewalAlertSentAt ?? null,
      updatedAt: at,
      updatedBy: context.actor.id,
    });

    if (DECIDED_OR_LATER_STATES.has(decision.state)) {
      if (prevSupersedes && prevSupersedes !== nextSupersedes) {
        const oldPriorMeta = await timeRepository.get(decision.workspaceId, prevSupersedes);
        if (oldPriorMeta?.supersededByDecisionId === decision.id) {
          await syncPriorSupersededBy(decision.workspaceId, prevSupersedes, null, at, context.actor.id);
        }
      }
      if (nextSupersedes && nextSupersedes !== prevSupersedes) {
        await syncPriorSupersededBy(decision.workspaceId, nextSupersedes, decision.id, at, context.actor.id);
      }
    }
  }

  async function onDecisionDecided(
    workspaceId: string,
    decision: StoredDecision,
    decidedAtMs: number,
  ): Promise<void> {
    const meta = await timeRepository.get(workspaceId, decision.id);
    const supersedesId = meta ? meta.supersedesDecisionId : (decision.time.supersedesDecisionId ?? null);
    if (!supersedesId) return;
    // Runs inside ProjectRecordsService's `atomically(...)` transaction via `joinMethods` on `decision_time_metadata`.
    await timeRepository.setSupersededBy(
      workspaceId,
      supersedesId,
      decision.id,
      decidedAtMs,
      decision.decidedBy ?? decision.ownerId,
    );
  }

  async function clearSupersededOnPrior(
    workspaceId: string,
    decisionId: string,
    atMs: number,
  ): Promise<void> {
    const meta = await timeRepository.get(workspaceId, decisionId);
    const supersedesId = meta?.supersedesDecisionId ?? null;
    if (!supersedesId) return;
    const priorMeta = await timeRepository.get(workspaceId, supersedesId);
    if (priorMeta?.supersededByDecisionId === decisionId) {
      await timeRepository.setSupersededBy(workspaceId, supersedesId, null, atMs, "system");
    }
  }

  async function onDecisionReopened(
    workspaceId: string,
    decisionId: string,
    reopenedAtMs: number,
  ): Promise<void> {
    await clearSupersededOnPrior(workspaceId, decisionId, reopenedAtMs);
  }

  async function onDecisionWithdrawn(
    workspaceId: string,
    decisionId: string,
    withdrawnAtMs: number,
  ): Promise<void> {
    await clearSupersededOnPrior(workspaceId, decisionId, withdrawnAtMs);
  }

  async function syncPriorDecisionRecordAfterTransition(
    workspaceId: string,
    decision: StoredDecision,
  ): Promise<void> {
    const meta = await timeRepository.get(workspaceId, decision.id);
    const supersedesId = meta ? meta.supersedesDecisionId : (decision.time.supersedesDecisionId ?? null);
    if (!supersedesId) return;
    const priorMeta = await timeRepository.get(workspaceId, supersedesId);
    const expected = priorMeta ? priorMeta.supersededByDecisionId : null;
    await syncPriorDecisionRecord(workspaceId, supersedesId, expected, now());
  }

  return {
    setTime,
    getTime,
    checkDue,
    linkTask,
    validateTimeFields,
    validateBeforeDecide,
    syncFromOptions,
    syncFromDecisionUpdate,
    onDecisionDecided,
    onDecisionReopened,
    onDecisionWithdrawn,
    syncPriorDecisionRecordAfterTransition,
  };
}
