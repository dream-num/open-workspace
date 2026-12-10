import type { AgentFace, AgentOwnerBadge } from "./agent-face.ts";
import type { JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import {
  capPriorityForProvenance,
  pendingChangeComputedFactsSchema,
  pendingChangeProvenanceSchema,
  type PendingChangeComputedFacts,
  type PendingChangeProvenance,
} from "./pending-changes.ts";

/*
 * Part K (K.1–K.9) — Unified Attention contracts: the Bell, the bottom-right single Card,
 * and the shared right-side Detail Panel, plus K.8 manifest kind declarations and K.9 aggregate measures.
 *
 * Pure types, constants, JSON schemas, and deterministic helpers shared by page and server.
 */

export const attentionLevels = ["P0", "P1", "P2", "P3"] as const;
export type AttentionLevel = (typeof attentionLevels)[number];

export const attentionStates = ["new", "presented", "seen", "decided", "snoozed", "dismissed", "expired"] as const;
export type AttentionState = (typeof attentionStates)[number];

export const attentionDecidedVias = ["card", "panel", "bell", "push", "app"] as const;
export type AttentionDecidedVia = (typeof attentionDecidedVias)[number];

export const attentionBusyReasons = ["meeting", "focus_time", "quiet_hours", "out_of_office", "active_card"] as const;
export type AttentionBusyReason = (typeof attentionBusyReasons)[number];

/** Published PagerDuty / alert-fatigue daily cap default: at most 5 P0 interruptions per person per day. */
export const DEFAULT_P0_DAILY_CAP = 5;
/** Published WCAG 2.2 SC 2.2.1 / Material persistent-banner default: 30s untouched before collapsing into Bell (P0 never auto-collapses). */
export const DEFAULT_CARD_COLLAPSE_SECONDS = 30;
/** Published ITIL v4 / PagerDuty escalation default: 30 minutes during working hours before phone re-push / delegate escalation. */
export const DEFAULT_P0_ESCALATION_MINUTES = 30;
/** Default digest times in the person's local time zone. */
export const DEFAULT_DIGEST_TIMES = ["09:00", "17:00"] as const;
/** Number of ignores or snoozes of a kind before automatically lowering that kind's priority for the person (K.3). */
export const REACTION_LOWER_THRESHOLD = 3;

/** Live event types published for a person's unified attention items (K2, Part K). */
export const ATTENTION_LIVE_EVENTS = [
  "notifications.attention.updated",
  "notifications.attention.escalated",
  "notifications.attention.digest.created",
] as const;

/** Common attention kind filters offered in the Bell popover and Notifications page (K.2). */
export const ATTENTION_FILTER_KINDS = [
  { id: "todos.task.due", key: "todosDue" },
  { id: "approvals.request.pending", key: "approvals" },
  { id: "copilot.pending_change", key: "pendingChanges" },
  { id: "copilot.proposal", key: "copilotProposals" },
  { id: "admin.incident", key: "incidents" },
  { id: "models.learning.proposal", key: "learningProposals" },
  { id: "notifications.request.pending", key: "requests" },
  { id: "notifications.mention", key: "mentions" },
  { id: "notifications.digest", key: "digest" },
] as const;

export const P0_DAILY_CAP_SETTING = "notifications.attention.p0DailyCap";
export const P0_ESCALATION_MINUTES_SETTING = "notifications.attention.p0EscalationMinutes";
export const CARD_COLLAPSE_SECONDS_SETTING = "notifications.attention.cardCollapseSeconds";
export const KIND_OVERRIDES_SETTING = "notifications.attention.kindOverrides";
/** The organization's switch for the card at the bottom right: off, what concerns a person is in the bell alone (MN1). */
export const ATTENTION_CARDS_SETTING = "notifications.attention.cardsEnabled";

/** Organization-level override for one attention kind's default priority and/or escalation cadence. */
export interface AttentionKindOverride {
  kind: string;
  level?: AttentionLevel;
  escalationMinutes?: number;
}

/** Parses `notifications.attention.kindOverrides` entries formatted as `<kind>:<level>[:<escalationMinutes>]`. */
export function parseAttentionKindOverrides(entries: readonly string[] | undefined): Map<string, AttentionKindOverride> {
  const result = new Map<string, AttentionKindOverride>();
  if (!Array.isArray(entries)) return result;
  for (const raw of entries) {
    if (typeof raw !== "string") continue;
    const parts = raw.trim().split(":");
    const kind = parts[0]?.trim();
    if (!kind) continue;
    const levelRaw = parts[1]?.trim();
    const level = levelRaw && (attentionLevels as readonly string[]).includes(levelRaw) ? levelRaw as AttentionLevel : undefined;
    const escRaw = parts[2]?.trim();
    const escNum = escRaw ? Number(escRaw) : NaN;
    const escalationMinutes = Number.isInteger(escNum) && escNum >= 1 && escNum <= 240 ? escNum : undefined;
    if (!level && escalationMinutes === undefined) continue;
    result.set(kind, {
      kind,
      ...(level ? { level } : {}),
      ...(escalationMinutes !== undefined ? { escalationMinutes } : {}),
    });
  }
  return result;
}

/** Serializes attention kind overrides back to the list setting format `<kind>:<level>[:<escalationMinutes>]`. */
export function formatAttentionKindOverrides(overrides: readonly AttentionKindOverride[]): string[] {
  const out: string[] = [];
  for (const entry of overrides) {
    const kind = entry.kind.trim();
    if (!kind) continue;
    const level = entry.level ?? "";
    const esc = entry.escalationMinutes !== undefined ? String(Math.max(1, Math.min(240, Math.round(entry.escalationMinutes)))) : "";
    if (!level && !esc) continue;
    out.push(esc ? `${kind}:${level}:${esc}` : `${kind}:${level}`);
  }
  return out;
}

/**
 * What every module declares in its `ModuleManifest.attentionKinds` (K.3, K.8).
 * Checked by `scripts/capabilities.mjs` in `pnpm check`: refuses any kind lacking `defaultLevel`,
 * or any `decision: true` kind lacking non-empty `defaultActions`.
 */
export interface AttentionKindDeclaration {
  /** Dotted identifier starting with the owning module's id, e.g. `approvals.request.pending`. */
  id: string;
  /** Default priority level before secretary +-1 adjustment or personal reaction tuning. */
  defaultLevel: AttentionLevel;
  /** True when the item asks for a human decision (opens the Detail Panel from Bell; requires actions). */
  decision: boolean;
  /** Default action capability ids / action ids offered for this kind. Required non-empty when `decision` is true. */
  defaultActions?: readonly string[];
  /** Explicit written criteria stating when this kind qualifies as P0 (never left solely to a model). */
  p0Criteria: string;
  /** Human- and program-readable description of the attention kind. */
  description: string;
}

/** An actionable button carried on an attention item, bound to a capability and fingerprint (K.8, AP3). */
export interface AttentionAction {
  id: string;
  label: string;
  capability: string;
  input?: Record<string, unknown>;
  fingerprint: string;
  primary?: boolean;
  destructive?: boolean;
  requiresNote?: boolean;
  style?: "primary" | "tonal" | "outlined" | "destructive";
}

/** Evidence source or policy check shown in Section 3 of the Detail Panel (K.5). */
export interface AttentionEvidence {
  label: string;
  link?: string;
  kind?: string;
  checkResult?: string;
  status?: "ok" | "warning" | "error";
}

/** Effect and risk summary shown in Section 4 of the Detail Panel (K.5). */
export interface AttentionEffect {
  summary?: string;
  affected?: string[];
  outsideOrg?: boolean;
  conflicts?: string[];
  deadlineAt?: number;
  canUndo: boolean;
  undoNote?: string;
}

/** Second-level deep link into the owning app's full page (K.5 Section 7). */
export interface AttentionSecondLevelLink {
  kind: "diff" | "approval" | "document" | "flow" | "setting" | "task" | "other";
  label: string;
  href: string;
}

/** One entry in an item's immutable audit timeline (K.5 Section 8). */
export interface AttentionHistoryEntry {
  id: string;
  itemId: string;
  at: number;
  event: string;
  actorId?: string;
  actorName?: string;
  via?: AttentionDecidedVia;
  detail?: Record<string, unknown>;
}

/** Optional structured attention metadata a module passes into `NotificationRequest.attention`. */
export interface NotificationAttentionInput {
  kind: string;
  level?: AttentionLevel;
  levelReason?: string;
  decision?: boolean;
  actions?: AttentionAction[];
  requiresDetailReview?: boolean;
  account?: string;
  facts?: PendingChangeComputedFacts;
  evidence?: AttentionEvidence[];
  effect?: AttentionEffect;
  secondLevelLinks?: AttentionSecondLevelLink[];
  canUndo?: boolean;
  provenance?: PendingChangeProvenance;
  deadlineAt?: number;
  delegateUserId?: string;
  onBehalfOfUserId?: string;
  /** Optional BP57 administrative privilege whose holders receive 2nd-step escalation for incidents (Part K.6 / O.6). */
  requiredPrivilege?: string;
}

/** Unified attention item returned to Bell, bottom-right Card, Detail Panel, MCP, CLI, and flows (K.1). */
export interface AttentionItemView {
  id: string;
  workspaceId: string;
  userId: string;
  app: string;
  category: string;
  kind: string;
  title: string;
  body?: string;
  link?: string;
  resource?: { type: string; id: string };
  actor?: { id: string; name: string; picture?: string };
  personalAgent?: { id: string; name: string; face?: AgentFace; owner?: AgentOwnerBadge; state: "waiting" | "done" | "blocked" };
  level: AttentionLevel;
  baseLevel: AttentionLevel;
  levelReason?: string;
  decision: boolean;
  state: AttentionState;
  snoozeUntil?: number;
  deadlineAt?: number;
  actions: AttentionAction[];
  requiresDetailReview: boolean;
  account?: string;
  facts?: PendingChangeComputedFacts;
  evidence: AttentionEvidence[];
  effect?: AttentionEffect;
  secondLevelLinks: AttentionSecondLevelLink[];
  canUndo: boolean;
  provenance?: PendingChangeProvenance;
  escalatedCount: number;
  lastEscalatedAt?: number;
  delegateUserId?: string;
  delegateUserName?: string;
  onBehalfOfUserId?: string;
  onBehalfOfUserName?: string;
  decidedVia?: AttentionDecidedVia;
  decidedAction?: string;
  decidedAt?: number;
  openedAt?: number;
  presentedAt?: number;
  collapsedAt?: number;
  popupSuppressed?: boolean;
  readAt?: number;
  at: number;
  updatedAt: number;
}

export interface AttentionKindAdjustment {
  levelDelta: number;
  ignoreCount: number;
  snoozeCount: number;
  quickActCount: number;
  muted?: boolean;
}

export interface AttentionPreferencesView {
  allowP0OutsideHours: boolean;
  cardCollapseSeconds: number;
  desktopKinds: string[];
  digestTimes: string[];
  digestMail: boolean;
  mutedKinds: string[];
  kindAdjustments: Record<string, AttentionKindAdjustment>;
  delegateUserId?: string;
  delegateUserName?: string;
  updatedAt?: number;
}

export interface AttentionNextCardResponse {
  item?: AttentionItemView;
  /** True when the organization turned cards off: nothing is shown as one, whatever waits. */
  cardsOff?: boolean;
  busy: boolean;
  busyReason?: AttentionBusyReason;
  waitingCount: number;
  p0DailyUsed: number;
  p0DailyCap: number;
  p0CapBreached: boolean;
  cardCollapseSeconds: number;
}

export interface AttentionMetricsValues {
  count: number;
  avgTimeToDecisionMs: number | null;
  decidedFromCardShare: number;
  openedBeforeDecideShare: number;
  ignoredSnoozedExpiredShare: number;
  p0PerPersonPerDay: number;
  escalationRate: number;
}

export interface AttentionMetricsGroup {
  departmentId?: string;
  departmentName?: string;
  kind?: string;
  headcount: number;
  suppressed: boolean;
  suppressedReason?: string;
  metrics?: AttentionMetricsValues;
}

export interface AttentionMetricsResponse {
  minimumGroupSize: number;
  from: number;
  to: number;
  groups: AttentionMetricsGroup[];
}

export interface AttentionP0CapAlertView {
  id: string;
  workspaceId: string;
  day: string;
  p0Count: number;
  cap: number;
  topKinds: string[];
  createdAt: number;
  acknowledgedAt?: number;
  acknowledgedBy?: string;
}

const LEVEL_RANK: Record<AttentionLevel, number> = { P0: 0, P1: 1, P2: 2, P3: 3 };
const RANK_LEVEL: readonly AttentionLevel[] = ["P0", "P1", "P2", "P3"];

export function attentionLevelRank(level: AttentionLevel): number {
  return LEVEL_RANK[level] ?? 3;
}

/**
 * Adjusts a base attention level by at most +-1 (K.3) and strictly enforces Part N.5:
 * content originating from outside the organization can NEVER raise an item to P0 (capped at P2).
 */
export function resolveAttentionLevel(input: {
  baseLevel: AttentionLevel;
  requestedLevel?: AttentionLevel;
  userDelta?: number;
  muted?: boolean;
  provenance?: PendingChangeProvenance;
}): AttentionLevel {
  if (input.muted) return "P3";
  let rank = attentionLevelRank(input.baseLevel);
  if (input.requestedLevel) {
    const targetRank = attentionLevelRank(input.requestedLevel);
    // Secretary may adjust by at most +-1 level relative to the kind's declared default,
    // except explicit P0 criteria items declared at P0 or elevated by explicit system policy.
    const clamped = Math.max(rank - 1, Math.min(rank + 1, targetRank));
    rank = clamped;
  }
  if (input.userDelta && rank > 0) {
    // Personal reaction tuning can lower priority (never elevates to P0 and never auto-downgrades P0).
    rank = Math.max(1, Math.min(3, rank - input.userDelta));
  }
  const candidate = RANK_LEVEL[Math.max(0, Math.min(3, rank))] ?? "P2";
  if (input.provenance) {
    return capPriorityForProvenance(candidate, input.provenance);
  }
  return candidate;
}

/** Bell list ordering (K.2): highest priority (P0..P3) first, then newest first. */
export function compareBellOrder(a: Pick<AttentionItemView, "level" | "at" | "id">, b: Pick<AttentionItemView, "level" | "at" | "id">): number {
  const levelDiff = attentionLevelRank(a.level) - attentionLevelRank(b.level);
  if (levelDiff !== 0) return levelDiff;
  const timeDiff = b.at - a.at;
  if (timeDiff !== 0) return timeDiff;
  return b.id.localeCompare(a.id);
}

/** Card queue ordering (K.4): P0 then P1 then P2; equal levels go by earliest deadline, then oldest age. */
export function compareCardQueueOrder(
  a: Pick<AttentionItemView, "level" | "deadlineAt" | "at" | "id">,
  b: Pick<AttentionItemView, "level" | "deadlineAt" | "at" | "id">,
): number {
  const levelDiff = attentionLevelRank(a.level) - attentionLevelRank(b.level);
  if (levelDiff !== 0) return levelDiff;
  const aDeadline = a.deadlineAt ?? Number.POSITIVE_INFINITY;
  const bDeadline = b.deadlineAt ?? Number.POSITIVE_INFINITY;
  if (aDeadline !== bDeadline) return aDeadline - bDeadline;
  const ageDiff = a.at - b.at;
  if (ageDiff !== 0) return ageDiff;
  return a.id.localeCompare(b.id);
}

/** True when an item is still awaiting attention ("To do" filter in Bell). */
export function isAttentionTodo(state: AttentionState): boolean {
  return state === "new" || state === "presented" || state === "seen" || state === "snoozed";
}

/**
 * Sanitizes a link target carried on an attention item, evidence entry, second-level link, or notification.
 * Allows ONLY same-origin relative paths (`/...`, excluding protocol-relative `//...` and `/\...`), hash routes
 * (`#...`), or absolute `http:` / `https:` URLs. Rejects `javascript:`, `data:`, `vbscript:`, control characters,
 * and protocol-relative URLs.
 */
export function safeAttentionHref(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) return undefined;
  if (trimmed.startsWith("#")) return trimmed;
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return undefined;
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return trimmed;
  } catch {
    return undefined;
  }
  return undefined;
}

export const attentionActionSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "label", "capability", "fingerprint"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 64 },
    label: { type: "string", minLength: 1, maxLength: 120 },
    capability: { type: "string", minLength: 1, maxLength: 120 },
    input: { type: "object", additionalProperties: true },
    fingerprint: { type: "string", minLength: 1, maxLength: 128 },
    primary: { type: "boolean" },
    destructive: { type: "boolean" },
    requiresNote: { type: "boolean" },
    style: { type: "string", enum: ["primary", "tonal", "outlined", "destructive"] },
  },
};

export const attentionEvidenceSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["label"],
  properties: {
    label: { type: "string", minLength: 1, maxLength: 500 },
    link: { type: "string", maxLength: 500 },
    kind: { type: "string", maxLength: 64 },
    checkResult: { type: "string", maxLength: 500 },
    status: { type: "string", enum: ["ok", "warning", "error"] },
  },
};

export const attentionEffectSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["canUndo"],
  properties: {
    summary: { type: "string", maxLength: 500 },
    affected: { type: "array", items: { type: "string" } },
    outsideOrg: { type: "boolean" },
    conflicts: { type: "array", items: { type: "string" } },
    deadlineAt: { type: "number" },
    canUndo: { type: "boolean" },
    undoNote: { type: "string", maxLength: 300 },
  },
};

export const attentionSecondLevelLinkSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "label", "href"],
  properties: {
    kind: { type: "string", enum: ["diff", "approval", "document", "flow", "setting", "task", "other"] },
    label: { type: "string", minLength: 1, maxLength: 120 },
    href: { type: "string", minLength: 1, maxLength: 500 },
  },
};

export const attentionHistoryEntrySchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "itemId", "at", "event"],
  properties: {
    id: { type: "string" },
    itemId: { type: "string" },
    at: { type: "number" },
    event: { type: "string" },
    actorId: { type: "string" },
    actorName: { type: "string" },
    via: { type: "string", enum: [...attentionDecidedVias] },
    detail: { type: "object", additionalProperties: true },
  },
};

export const attentionItemViewSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id", "workspaceId", "userId", "app", "category", "kind", "title",
    "level", "baseLevel", "decision", "state", "actions", "requiresDetailReview",
    "evidence", "secondLevelLinks", "canUndo", "escalatedCount", "at", "updatedAt",
  ],
  properties: {
    id: { type: "string" },
    workspaceId: { type: "string" },
    userId: { type: "string" },
    app: { type: "string" },
    category: { type: "string" },
    kind: { type: "string" },
    title: { type: "string" },
    body: { type: "string" },
    link: { type: "string" },
    resource: { type: "object", required: ["type", "id"], properties: { type: { type: "string" }, id: { type: "string" } } },
    actor: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" }, picture: { type: "string" } } },
    personalAgent: {
      type: "object",
      required: ["id", "name", "state"],
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        face: { type: "object", properties: { shape: { type: "string" }, color: { type: "string" }, eyes: { type: "string" } } },
        state: { type: "string", enum: ["waiting", "done", "blocked"] },
      },
    },
    level: { type: "string", enum: [...attentionLevels] },
    baseLevel: { type: "string", enum: [...attentionLevels] },
    levelReason: { type: "string" },
    decision: { type: "boolean" },
    state: { type: "string", enum: [...attentionStates] },
    snoozeUntil: { type: "number" },
    deadlineAt: { type: "number" },
    actions: { type: "array", items: attentionActionSchema },
    requiresDetailReview: { type: "boolean" },
    account: { type: "string" },
    facts: pendingChangeComputedFactsSchema,
    evidence: { type: "array", items: attentionEvidenceSchema },
    effect: attentionEffectSchema,
    secondLevelLinks: { type: "array", items: attentionSecondLevelLinkSchema },
    canUndo: { type: "boolean" },
    provenance: pendingChangeProvenanceSchema,
    escalatedCount: { type: "integer", minimum: 0 },
    lastEscalatedAt: { type: "number" },
    delegateUserId: { type: "string" },
    delegateUserName: { type: "string" },
    onBehalfOfUserId: { type: "string" },
    onBehalfOfUserName: { type: "string" },
    decidedVia: { type: "string", enum: [...attentionDecidedVias] },
    decidedAction: { type: "string" },
    decidedAt: { type: "number" },
    openedAt: { type: "number" },
    presentedAt: { type: "number" },
    collapsedAt: { type: "number" },
    popupSuppressed: { type: "boolean" },
    readAt: { type: "number" },
    at: { type: "number" },
    updatedAt: { type: "number" },
  },
};

const eventObj = (properties: Record<string, JsonSchema>, required: string[]): JsonSchema & { type: "object" } => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});

/** Attention lifecycle, escalation, P0 cap alert, and digest events (Part K). */
export const attentionEvents: EventDefinition[] = [
  {
    type: "notifications.attention.updated",
    version: 1,
    resource: "notifications.inbox",
    description: "An attention item changed state (presented, seen, decided, snoozed, dismissed, expired, or collapsed) so Bell, Card, and Detail Panel stay synchronized live.",
    data: eventObj({
      itemId: { type: "string", description: "Attention item id (matches notification id)." },
      state: { type: "string", enum: [...attentionStates] },
      level: { type: "string", enum: [...attentionLevels] },
      via: { type: "string", enum: [...attentionDecidedVias] },
      action: { type: "string" },
    }, ["itemId", "state", "level"]),
  },
  {
    type: "notifications.attention.escalated",
    version: 1,
    resource: "notifications.inbox",
    description: "An unhandled P0 attention item passed its escalation timeout and either re-pushed to phones or escalated to a delegate.",
    data: eventObj({
      itemId: { type: "string" },
      step: { type: "string", enum: ["phone_repush", "delegate"] },
      escalatedCount: { type: "integer", minimum: 1 },
      delegateUserId: { type: "string" },
    }, ["itemId", "step", "escalatedCount"]),
  },
  {
    type: "notifications.attention.p0cap.breached",
    version: 1,
    description: "An organization member exceeded the daily P0 interruption cap; intrusive popups were suppressed and administrators are alerted to tune P0 criteria.",
    data: eventObj({
      alertId: { type: "string" },
      day: { type: "string" },
      p0Count: { type: "integer", minimum: 1 },
      cap: { type: "integer", minimum: 1 },
      topKinds: { type: "array", items: { type: "string" } },
    }, ["alertId", "day", "p0Count", "cap"]),
  },
  {
    type: "notifications.attention.digest.created",
    version: 1,
    resource: "notifications.inbox",
    description: "P3 informational items and collapsed unseen attention items were collected into a scheduled digest for the person.",
    data: eventObj({
      digestId: { type: "string" },
      itemCount: { type: "integer", minimum: 1 },
      mailed: { type: "boolean" },
    }, ["digestId", "itemCount", "mailed"]),
  },
];
