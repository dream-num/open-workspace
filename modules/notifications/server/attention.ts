import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers } from "@open-workspace/core/organization";
import {
  attentionActionSchema,
  attentionBusyReasons,
  attentionDecidedVias,
  attentionEffectSchema,
  attentionEvidenceSchema,
  attentionHistoryEntrySchema,
  attentionItemViewSchema,
  attentionLevels,
  attentionSecondLevelLinkSchema,
  attentionStates,
  ATTENTION_CARDS_SETTING,
  CARD_COLLAPSE_SECONDS_SETTING,
  compareBellOrder,
  compareCardQueueOrder,
  DEFAULT_CARD_COLLAPSE_SECONDS,
  DEFAULT_DIGEST_TIMES,
  DEFAULT_P0_DAILY_CAP,
  DEFAULT_P0_ESCALATION_MINUTES,
  isAttentionTodo,
  KIND_OVERRIDES_SETTING,
  P0_DAILY_CAP_SETTING,
  P0_ESCALATION_MINUTES_SETTING,
  parseAttentionKindOverrides,
  REACTION_LOWER_THRESHOLD,
  resolveAttentionLevel,
  safeAttentionHref,
  type AttentionAction,
  type AttentionBusyReason,
  type AttentionDecidedVia,
  type AttentionEffect,
  type AttentionEvidence,
  type AttentionHistoryEntry,
  type AttentionItemView,
  type AttentionKindAdjustment,
  type AttentionKindDeclaration,
  type AttentionKindOverride,
  type AttentionLevel,
  type AttentionMetricsGroup,
  type AttentionMetricsResponse,
  type AttentionMetricsValues,
  type AttentionNextCardResponse,
  type AttentionP0CapAlertView,
  type AttentionPreferencesView,
  type AttentionSecondLevelLink,
  type AttentionState,
  type NotificationAttentionInput,
} from "@open-workspace/core/attention";
import type { NotificationRequest, NotificationView } from "@open-workspace/core/notification";
import { pendingChangeComputedFactsSchema, pendingChangeProvenanceSchema, type PendingChangeComputedFacts, type PendingChangeProvenance } from "@open-workspace/core/pending-changes";
import type { AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import type { EmergencyStopPort } from "@open-workspace/server-core/aiops";
import type { AwayDelegatePort, CalendarAvailabilitySnapshot, CalendarOooPort } from "@open-workspace/server-core/approvals";
import type { AttentionGuardrailSummary } from "@open-workspace/server-core/notifications";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Events } from "@open-workspace/server-core/events";
import { productLocalization, type LocalizationService } from "@open-workspace/server-core/localization";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { applyComplementarySuppression, getMinimumGroupSize, smallGroupMessage, suppressSmallGroup, type MinimumGroupSizeService } from "@open-workspace/server-core/privacy";
import type { Tasks } from "@open-workspace/server-core/tasks";
import type {
  NotificationsRepository,
  StoredAttentionHistory,
  StoredAttentionItem,
  StoredAttentionMetricEvent,
  StoredAttentionPreferences,
  StoredNotification,
  StoredP0CapAlert,
} from "./repository.ts";
import type { PreparedNotificationAttention } from "./service.ts";

/*
 * Part K (K.1–K.9) Unified Attention Engine:
 * - Single item owned by `notifications` with states new -> presented -> seen -> decided | snoozed | dismissed | expired
 * - Priority engine with manifest defaults, +-1 secretary adjustment, outside-content P0 prohibition (N.5), P0 daily cap
 *   with popup suppression and admin tuning alert, and reaction-based priority lowering (K.3)
 * - Free-check single-card pacing backed by Calendar meetings/focus/working hours/OOO (K.4, K.6)
 * - Unhandled P0 escalation sweeper: 30m phone re-push -> 2nd period delegate/next-holder escalation (K.6)
 * - Digest builder collecting P3s and collapsed-unseen items (K.6)
 * - Aggregate-only K.9 attention metrics strictly enforcing S.1 MINIMUM_GROUP_SIZE and L.6 no per-person queries
 */

const DAY_MS = 86_400_000;
const PUSH_SEND = "notifications.push.send";
const MAIL_SEND = "notifications.mail.send";

function parseJson<T>(raw: string | undefined, fallback: T): T {
  if (!raw) return fallback;
  try { return JSON.parse(raw) as T; } catch { return fallback; }
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

function isTerminalState(state: AttentionState): boolean {
  return state === "decided" || state === "dismissed" || state === "expired";
}

const NON_CONFIRMING_ACTIONS = new Set(["hand_over", "ask_changes", "decline", "discard"]);

function dayStringUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayBoundsUtc(ms: number): { day: string; start: number; end: number } {
  const day = dayStringUtc(ms);
  const start = Date.parse(`${day}T00:00:00.000Z`);
  return { day, start, end: start + DAY_MS };
}

function hashUserForCapAlert(workspace: string, userId: string): string {
  return createHash("sha256").update(`${workspace}:${userId}`).digest("hex").slice(0, 24);
}

function isWeekdayWorkingDefault(at: number, timeZone: string): boolean {
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(at));
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const isWeekday = ["Mon", "Tue", "Wed", "Thu", "Fri"].includes(map.weekday ?? "");
    const mins = Number(map.hour ?? 0) * 60 + Number(map.minute ?? 0);
    return isWeekday && mins >= 9 * 60 && mins < 17 * 60;
  } catch {
    return true;
  }
}

function localDateAndMinutes(at: number, timeZone: string): { date: string; minutes: number } {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    }).formatToParts(new Date(at));
    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const date = `${map.year}-${map.month}-${map.day}`;
    const hour = Number(map.hour ?? 0) % 24;
    const minute = Number(map.minute ?? 0);
    return { date, minutes: hour * 60 + minute };
  } catch {
    const d = new Date(at);
    return { date: d.toISOString().slice(0, 10), minutes: d.getUTCHours() * 60 + d.getUTCMinutes() };
  }
}

function parseSlotMinutes(slot: string): number | undefined {
  const match = /^(\d{2}):(\d{2})$/.exec(slot.trim());
  if (!match) return undefined;
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return undefined;
  return hh * 60 + mm;
}

export interface AttentionEngineOptions {
  repository: NotificationsRepository;
  configuration: ConfigurationService;
  tasks: Tasks;
  events?: Events;
  memberships?: Memberships;
  localization?: LocalizationService;
  minimumGroupSize?: () => MinimumGroupSizeService | undefined;
  calendarOoo?: () => CalendarOooPort | undefined;
  awayDelegate?: () => AwayDelegatePort | undefined;
  emergencyStop?: () => EmergencyStopPort | undefined;
  adminPrivileges?: () => AdminPrivilegeService | undefined;
  capabilities?: () => CapabilityRegistry | undefined;
  /** Returns the 32-byte server key used to HMAC-sign server-originated executable attention actions. */
  actionSigningKey?: () => Buffer;
  assertCanHandOver: (context: ExecutionContext, notification: StoredNotification, delegate: string, kind: string) => Promise<void>;
  renderNotifications: (workspace: string, stored: StoredNotification[], user: string) => Promise<Map<string, NotificationView>>;
  notifySystem: (context: ExecutionContext, request: NotificationRequest, options?: { push?: boolean }) => Promise<{ told: string[]; ids: string[] }>;
  now?: () => number;
  log?: (error: unknown) => void;
}

export interface AttentionEngine {
  registerKinds(kinds: readonly AttentionKindDeclaration[]): void;
  declaredKinds(): AttentionKindDeclaration[];
  /** Pre-resolves cross-repository inputs (P0 cap, OOO, away delegates) before opening `notifications.atomically`. */
  prepareForNotification(
    workspace: string,
    recipients: readonly string[],
    request: NotificationRequest,
    at: number,
  ): Promise<PreparedNotificationAttention>;
  /** Called inside notify() to create the paired unified attention item and apply P0 cap & OOO delegation. */
  createForNotification(
    store: NotificationsRepository,
    context: ExecutionContext,
    notification: StoredNotification,
    request: NotificationRequest,
    departmentId?: string,
    prepared?: PreparedNotificationAttention,
  ): Promise<{ item: StoredAttentionItem; suppressPush: boolean; delegatedTo?: { userId: string; onBehalfOf: string } }>;
  /** Handles post-commit side effects like creating a delegate's "on behalf of" item when recipient is OOO. */
  afterNotify(
    context: ExecutionContext,
    notification: StoredNotification,
    request: NotificationRequest,
    created: { item: StoredAttentionItem; delegatedTo?: { userId: string; onBehalfOf: string } },
  ): Promise<void>;
  /** Only the to-do queue puts priority ahead of notification time. */
  list(context: ExecutionContext, input: { status?: "todo" | "done" | "all" | "dismissed" | "unread"; kind?: string; level?: AttentionLevel; limit?: number; before?: string }): Promise<{ items: AttentionItemView[]; unread: number; next?: string }>;
  get(context: ExecutionContext, id: string): Promise<{ item: AttentionItemView; history: AttentionHistoryEntry[] }>;
  nextCard(context: ExecutionContext): Promise<AttentionNextCardResponse>;
  present(context: ExecutionContext, id: string): Promise<AttentionItemView>;
  collapse(context: ExecutionContext, id: string): Promise<AttentionItemView>;
  open(context: ExecutionContext, id: string): Promise<AttentionItemView>;
  act(context: ExecutionContext, input: { id: string; actionId: string; via: AttentionDecidedVia; note?: string; delegateUserId?: string }): Promise<{ item: AttentionItemView; result?: unknown }>;
  snooze(context: ExecutionContext, input: { id: string; until: number }): Promise<AttentionItemView>;
  dismiss(context: ExecutionContext, input: { id: string }): Promise<AttentionItemView>;
  restore(context: ExecutionContext, input: { id: string }): Promise<AttentionItemView>;
  muteKind(context: ExecutionContext, input: { kind: string; itemId?: string }): Promise<AttentionPreferencesView>;
  preferences(context: ExecutionContext): Promise<AttentionPreferencesView>;
  updatePreferences(context: ExecutionContext, patch: Partial<{
    allowP0OutsideHours: boolean;
    cardCollapseSeconds: number;
    desktopKinds: string[];
    digestTimes: string[];
    digestMail: boolean;
    mutedKinds: string[];
    delegateUserId: string | null;
  }>): Promise<AttentionPreferencesView>;
  createItem(context: ExecutionContext, input: {
    recipients?: string[];
    app?: string;
    kind: string;
    title: string;
    body?: string;
    link?: string;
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
    expiresAt?: number;
    key?: string;
    delegateUserId?: string;
    onBehalfOfUserId?: string;
  }): Promise<{ ids: string[]; items: AttentionItemView[] }>;
  sweepEscalations(workspace?: string): Promise<{ repushed: number; escalatedToDelegate: number; wokenFromSnooze: number; expired: number }>;
  sweepEscalationsForCaller(context: ExecutionContext): Promise<{ repushed: number; escalatedToDelegate: number; wokenFromSnooze: number; expired: number }>;
  sweepDigests(workspace?: string): Promise<{ created: number; itemsDigested: number; mailed: number }>;
  buildDigest(context: ExecutionContext, slotKey?: string): Promise<{ digestId?: string; itemCount: number; mailed: boolean }>;
  metrics(context: ExecutionContext, input: { from?: number; to?: number; departmentId?: string; kind?: string }): Promise<AttentionMetricsResponse>;
  /** Strictly aggregate K.9 guardrail summary (enforces S.1 minimum group size, never per-person). */
  guardrailSummary(input: { workspace: string; from: number; to: number; departmentIds?: readonly string[] }): Promise<AttentionGuardrailSummary | undefined>;
  capAlerts(context: ExecutionContext, input?: { unacknowledgedOnly?: boolean; limit?: number }): Promise<AttentionP0CapAlertView[]>;
  acknowledgeCapAlert(context: ExecutionContext, id: string): Promise<AttentionP0CapAlertView>;
  recordReaction(workspace: string, userId: string, kind: string, reaction: "ignore" | "snooze" | "quick_act"): Promise<void>;
}

const personOf = (context: ExecutionContext): string => {
  if (context.actor.kind === "system") throw new WorkspaceError("forbidden", "Attention items belong to a person.");
  return context.actor.id;
};

/** Rejects agents, service accounts, and system actors on human-decision/review endpoints. */
const humanPersonOf = (context: ExecutionContext, verb: string): string => {
  if (context.actor.kind !== "person" || context.actor.agent) {
    throw new WorkspaceError("forbidden", `Only the signed-in person may ${verb}, not an agent or service account.`);
  }
  return context.actor.id;
};

const isUnrestrictedOrgAdmin = (context: ExecutionContext): boolean => {
  if (context.delegation && !context.delegation.administer) return false;
  return administers(context.role) || context.scopes.includes("admin");
};

export function createAttentionEngine(options: AttentionEngineOptions): AttentionEngine {
  const { repository, configuration, tasks, events } = options;
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => {});
  const kindMap = new Map<string, AttentionKindDeclaration>();
  let fallbackSigningKey: Buffer | undefined;
  const signingKey = () => options.actionSigningKey?.() ?? (fallbackSigningKey ??= randomBytes(32));

  /** Authorizes org admins and BP57 delegated holders of `notifications.attention.admin`. */
  async function requireAdmin(context: ExecutionContext): Promise<void> {
    if (context.delegation && !context.delegation.administer) {
      throw new WorkspaceError("forbidden", "This app was not granted permission to administer the organization.");
    }
    if (administers(context.role) || context.scopes.includes("admin")) return;
    const privs = options.adminPrivileges?.();
    if (privs) {
      const scope = await privs.scopeForPrivileges(context, ["notifications.attention.admin"]).catch(() => undefined);
      if (scope) return;
    }
    throw new WorkspaceError("forbidden", "Only organization administrators can inspect aggregate attention metrics and P0 cap alerts.");
  }

  function signAttentionAction(workspaceId: string, itemId: string, capability: string, input: Record<string, unknown> | undefined): string {
    return `v1:${createHmac("sha256", signingKey()).update(canonicalJson({ workspaceId, itemId, capability, input: input ?? {} })).digest("hex")}`;
  }

  function verifyAttentionAction(workspaceId: string, itemId: string, action: AttentionAction): boolean {
    if (typeof action.fingerprint !== "string" || !action.fingerprint.startsWith("v1:")) return false;
    const expected = signAttentionAction(workspaceId, itemId, action.capability, action.input);
    const actualBuf = Buffer.from(action.fingerprint, "utf8");
    const expectedBuf = Buffer.from(expected, "utf8");
    return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
  }

  function isDeclaredExecutableAction(kind: string, capability: string): boolean {
    const decl = kindMap.get(kind);
    return Boolean(decl?.defaultActions?.includes(capability));
  }

  function verifiedActionsForPropagation(item: StoredAttentionItem): AttentionAction[] {
    return parseJson<AttentionAction[]>(item.actionsJson, []).filter((action) => {
      if (action.capability === "notifications.attention.act") return true;
      return isDeclaredExecutableAction(item.kind, action.capability) && verifyAttentionAction(item.workspaceId, item.id, action);
    });
  }

  async function isActiveNonGuestMember(workspace: string, userId: string): Promise<boolean> {
    if (!userId) return false;
    if (!options.memberships) return true;
    if (options.memberships.roles) {
      try {
        const roleMap = await options.memberships.roles(workspace, [userId]);
        const role = roleMap.get(userId);
        return role !== undefined && role !== "guest";
      } catch (err) {
        log(err);
        return false;
      }
    }
    if (options.memberships.membership) {
      try {
        const m = await options.memberships.membership(workspace, userId);
        return Boolean(m && m.state === "active" && m.role !== "guest");
      } catch (err) {
        log(err);
        return false;
      }
    }
    return true;
  }

  async function isEligibleDelegate(workspace: string, candidateId: string | undefined, ownerId: string, excludeActorId?: string): Promise<boolean> {
    if (!candidateId) return false;
    if (candidateId === ownerId) return false;
    if (excludeActorId && candidateId === excludeActorId) return false;
    return isActiveNonGuestMember(workspace, candidateId);
  }

  const systemContext = (workspace: string, from?: ExecutionContext): ExecutionContext => ({
    workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID(),
    ...(from ? { correlationId: from.correlationId ?? from.requestId, causationId: from.requestId } : {}),
  });

  const publishInbox = async (context: ExecutionContext, type: string, userId: string, data: object) => {
    await events?.publish(context, type, data, { subject: userId });
  };

  function inferKind(request: NotificationRequest): string {
    if (request.attention?.kind) return request.attention.kind;
    if (request.app === "requests") return "notifications.request.pending";
    if (request.app === "notices") return "notifications.notice";
    if (request.category === "mention" && request.app !== "chat") return "notifications.mention";
    if (request.app === "todos") {
      if (request.category === "reminder") return "todos.task.due";
      if (request.category === "assignment") return "todos.task.assigned";
      return "todos.task.updated";
    }
    if (request.app === "approvals") return request.category === "decision" ? "approvals.request.decided" : "approvals.request.pending";
    if (request.app === "chat") return request.category === "mention" ? "chat.mention" : "chat.direct";
    if (request.app === "calendar") return request.category === "invitation" ? "calendar.invitation" : "calendar.reminder";
    if (request.app === "notifications" && request.category === "test") return "notifications.test";
    return "notifications.notice";
  }

  function defaultLevelFor(kind: string, request: NotificationRequest): { level: AttentionLevel; decision: boolean } {
    const decl = kindMap.get(kind);
    if (decl) return { level: decl.defaultLevel, decision: decl.decision };
    if (request.call?.state === "ringing") return { level: "P0", decision: true };
    if (request.urgency === "high") return { level: "P1", decision: request.app === "requests" };
    return { level: "P2", decision: false };
  }

  function defaultPrefs(workspaceId: string, userId: string, at: number): StoredAttentionPreferences {
    return {
      workspaceId,
      userId,
      // Owner Decision A2 (Part K.6): opt-in quiet-hours protection — P0s stay quiet outside working hours unless allowed.
      allowP0OutsideHours: false,
      cardCollapseSeconds: DEFAULT_CARD_COLLAPSE_SECONDS,
      desktopKindsJson: "[]",
      digestTimesJson: JSON.stringify([...DEFAULT_DIGEST_TIMES]),
      digestMail: false,
      mutedKindsJson: "[]",
      kindAdjustmentsJson: "{}",
      updatedAt: at,
    };
  }

  async function hydratePrefsView(stored: StoredAttentionPreferences): Promise<AttentionPreferencesView> {
    let delegateUserName: string | undefined;
    if (stored.delegateUserId && options.memberships) {
      try {
        const people = await options.memberships.people(stored.workspaceId, [stored.delegateUserId]);
        delegateUserName = people.find((p) => p.id === stored.delegateUserId)?.name;
      } catch (err) { log(err); }
    }
    return {
      allowP0OutsideHours: stored.allowP0OutsideHours,
      cardCollapseSeconds: stored.cardCollapseSeconds,
      desktopKinds: parseJson<string[]>(stored.desktopKindsJson, []),
      digestTimes: parseJson<string[]>(stored.digestTimesJson, [...DEFAULT_DIGEST_TIMES]),
      digestMail: stored.digestMail,
      mutedKinds: parseJson<string[]>(stored.mutedKindsJson, []),
      kindAdjustments: parseJson<Record<string, AttentionKindAdjustment>>(stored.kindAdjustmentsJson, {}),
      ...(stored.delegateUserId ? { delegateUserId: stored.delegateUserId, ...(delegateUserName ? { delegateUserName } : {}) } : {}),
      updatedAt: stored.updatedAt,
    };
  }

  async function loadPrefs(store: NotificationsRepository, workspace: string, userId: string): Promise<StoredAttentionPreferences> {
    const existing = await store.getAttentionPreferences(workspace, userId);
    if (existing) return existing;
    const orgCollapse = await configuration.value<number>(CARD_COLLAPSE_SECONDS_SETTING, placesOf(workspace)) ?? DEFAULT_CARD_COLLAPSE_SECONDS;
    return { ...defaultPrefs(workspace, userId, now()), cardCollapseSeconds: orgCollapse };
  }

  async function departmentOfUser(workspace: string, userId: string): Promise<string | undefined> {
    if (!options.memberships?.memberProfiles) return undefined;
    try {
      const profiles = await options.memberships.memberProfiles(workspace, [userId]);
      return profiles.get(userId)?.primaryDepartmentId ?? undefined;
    } catch {
      return undefined;
    }
  }

  async function resolveDelegateFor(
    store: NotificationsRepository,
    workspace: string,
    userId: string,
    at: number,
    itemDelegate?: string,
    excludeActorId?: string,
  ): Promise<string | undefined> {
    if (await isEligibleDelegate(workspace, itemDelegate, userId, excludeActorId)) return itemDelegate;
    const away = await options.awayDelegate?.()?.getActiveDelegate(workspace, userId, at).catch(() => undefined);
    if (await isEligibleDelegate(workspace, away?.delegateUserId, userId, excludeActorId)) return away!.delegateUserId;
    const prefs = await store.getAttentionPreferences(workspace, userId);
    if (await isEligibleDelegate(workspace, prefs?.delegateUserId, userId, excludeActorId)) return prefs!.delegateUserId;
    return undefined;
  }

  async function availabilityOf(workspace: string, userId: string, at: number): Promise<CalendarAvailabilitySnapshot> {
    const calPort = options.calendarOoo?.();
    if (calPort?.availability) {
      try { return await calPort.availability(workspace, userId, at); } catch (err) { log(err); }
    }
    const ooo: { outOfOffice: boolean; until?: number; summary?: string } = calPort
      ? await calPort.isOutOfOffice(workspace, userId, at).catch(() => ({ outOfOffice: false }))
      : { outOfOffice: false };
    const loc = await options.localization?.resolve({ workspace, user: userId }).catch(() => undefined) ?? productLocalization;
    const timeZone = loc.timeZone || "UTC";
    const withinWorkingHours = isWeekdayWorkingDefault(at, timeZone);
    const busyReason = ooo.outOfOffice ? "out_of_office" : !withinWorkingHours ? "quiet_hours" : undefined;
    return {
      free: !busyReason,
      ...(busyReason ? { busyReason } : {}),
      inMeeting: false,
      inFocusTime: false,
      outOfOffice: ooo.outOfOffice,
      ...(typeof ooo.until === "number" ? { oooUntil: ooo.until } : {}),
      ...(typeof ooo.summary === "string" ? { oooSummary: ooo.summary } : {}),
      withinWorkingHours,
      timeZone,
    };
  }

  async function recordMetric(
    store: NotificationsRepository,
    item: StoredAttentionItem,
    eventType: StoredAttentionMetricEvent["eventType"],
    at: number,
    extra: { departmentId?: string; decidedVia?: AttentionDecidedVia; openedBeforeDecide?: boolean; timeToDecisionMs?: number } = {},
  ) {
    // Callers inside `repository.atomically(...)` pass pre-fetched `departmentId` so no cross-repository read runs inside an open transaction.
    const departmentId = "departmentId" in extra ? extra.departmentId : await departmentOfUser(item.workspaceId, item.userId);
    await store.addAttentionMetricEvent({
      workspaceId: item.workspaceId,
      id: randomUUID(),
      itemId: item.id,
      userId: item.userId,
      ...(departmentId ? { departmentId } : {}),
      kind: item.kind,
      level: item.level,
      eventType,
      ...(extra.decidedVia ? { decidedVia: extra.decidedVia } : {}),
      openedBeforeDecide: Boolean(extra.openedBeforeDecide),
      ...(extra.timeToDecisionMs !== undefined ? { timeToDecisionMs: Math.max(0, Math.round(extra.timeToDecisionMs)) } : {}),
      day: dayStringUtc(at),
      at,
    });
  }

  async function hydrateItems(
    workspace: string, userId: string, storedItems: StoredAttentionItem[], surface: "history" | "card" | "detail" | "update" = "update",
  ): Promise<AttentionItemView[]> {
    if (!storedItems.length) return [];
    const notifications: StoredNotification[] = [];
    for (const item of storedItems) {
      const n = await repository.get(workspace, item.id);
      if (n) notifications.push(n);
    }
    const rendered = notifications.length ? await options.renderNotifications(workspace, notifications, userId) : new Map<string, NotificationView>();

    const personIds = new Set<string>();
    for (const item of storedItems) {
      if (item.delegateUserId) personIds.add(item.delegateUserId);
      if (item.onBehalfOfUserId) personIds.add(item.onBehalfOfUserId);
    }
    const nameMap = new Map<string, string>();
    if (personIds.size && options.memberships) {
      try {
        for (const p of await options.memberships.people(workspace, [...personIds])) {
          nameMap.set(p.id, p.name);
        }
      } catch (err) { log(err); }
    }

    // The notification renderer checks the current recipient, including delegates. Never add
    // the separate decision record back to a notification whose target it withheld.
    const unavailable = new Set(notifications.filter(n => n.resource && !rendered.get(n.id)?.resource).map(n => n.id));
    const activeItems = storedItems.filter(item => {
      if (surface === "history") return rendered.has(item.id);
      if (surface === "card") return rendered.has(item.id) && !unavailable.has(item.id);
      return true;
    });
    return activeItems.map((item) => {
      const n = rendered.get(item.id);
      if (!n || unavailable.has(item.id)) {
        if (!n || surface === "detail") throw new WorkspaceError("not_found", "No such attention item of yours.");
        return {
          id: item.id, workspaceId: workspace, userId, app: n.app, category: n.category, kind: item.kind,
          title: n.title, level: item.level, baseLevel: item.baseLevel, state: item.state, decision: false,
          actions: [], evidence: [], secondLevelLinks: [], requiresDetailReview: false, canUndo: false,
          escalatedCount: 0, popupSuppressed: true, at: n.at, updatedAt: item.updatedAt,
          ...(n.readAt !== undefined ? { readAt: n.readAt } : {}),
        };
      }
      const actions = parseJson<AttentionAction[]>(item.actionsJson, []);
      const facts = parseJson<PendingChangeComputedFacts | undefined>(item.factsJson, undefined);
      const evidence = parseJson<AttentionEvidence[]>(item.evidenceJson, []).map((ev) => {
        const safeLink = safeAttentionHref(ev.link);
        const { link: _dropped, ...rest } = ev;
        return safeLink ? { ...rest, link: safeLink } : rest;
      });
      const effect = parseJson<AttentionEffect | undefined>(item.effectJson, undefined);
      const secondLevelLinks = parseJson<AttentionSecondLevelLink[]>(item.secondLevelLinksJson, [])
        .map((lnk) => {
          const safeHref = safeAttentionHref(lnk.href);
          return safeHref ? { ...lnk, href: safeHref } : undefined;
        })
        .filter((lnk): lnk is AttentionSecondLevelLink => Boolean(lnk));
      const provenance = parseJson<PendingChangeProvenance | undefined>(item.provenanceJson, undefined);
      const safeLink = safeAttentionHref(n?.link);
      return {
        id: item.id,
        workspaceId: item.workspaceId,
        userId: item.userId,
        app: item.app,
        category: n?.category ?? item.kind.split(".")[1] ?? "notice",
        kind: item.kind,
        title: n?.title ?? item.accountText ?? item.kind,
        ...(n?.body ? { body: n.body } : {}),
        ...(safeLink ? { link: safeLink } : {}),
        ...(n?.resource ? { resource: n.resource } : {}),
        ...(n?.actor ? { actor: n.actor } : {}),
        ...(n?.personalAgent ? { personalAgent: n.personalAgent } : {}),
        level: item.level,
        baseLevel: item.baseLevel,
        ...(item.levelReason ? { levelReason: item.levelReason } : {}),
        decision: item.decision,
        state: item.state,
        ...(item.snoozeUntil !== undefined ? { snoozeUntil: item.snoozeUntil } : {}),
        ...(item.deadlineAt !== undefined ? { deadlineAt: item.deadlineAt } : {}),
        actions,
        requiresDetailReview: item.requiresDetailReview,
        ...(item.accountText ? { account: item.accountText } : {}),
        ...(facts ? { facts } : {}),
        evidence,
        ...(effect ? { effect } : {}),
        secondLevelLinks,
        canUndo: item.canUndo,
        ...(provenance ? { provenance } : {}),
        escalatedCount: item.escalatedCount,
        ...(item.lastEscalatedAt !== undefined ? { lastEscalatedAt: item.lastEscalatedAt } : {}),
        ...(item.delegateUserId ? { delegateUserId: item.delegateUserId, delegateUserName: nameMap.get(item.delegateUserId) ?? item.delegateUserId } : {}),
        ...(item.onBehalfOfUserId ? { onBehalfOfUserId: item.onBehalfOfUserId, onBehalfOfUserName: nameMap.get(item.onBehalfOfUserId) ?? item.onBehalfOfUserId } : {}),
        ...(item.decidedVia ? { decidedVia: item.decidedVia } : {}),
        ...(item.decidedAction ? { decidedAction: item.decidedAction } : {}),
        ...(item.decidedAt !== undefined ? { decidedAt: item.decidedAt } : {}),
        ...(item.openedAt !== undefined ? { openedAt: item.openedAt } : {}),
        ...(item.presentedAt !== undefined ? { presentedAt: item.presentedAt } : {}),
        ...(item.collapsedAt !== undefined ? { collapsedAt: item.collapsedAt } : {}),
        ...(item.popupSuppressed ? { popupSuppressed: true } : {}),
        ...(n?.readAt !== undefined ? { readAt: n.readAt } : {}),
        at: n?.at ?? item.createdAt,
        updatedAt: item.updatedAt,
      };
    });
  }

  async function adjustKindReaction(
    store: NotificationsRepository,
    workspace: string,
    userId: string,
    kind: string,
    reaction: "ignore" | "snooze" | "quick_act" | "mute",
    at: number,
  ): Promise<StoredAttentionPreferences> {
    const prefs = await loadPrefs(store, workspace, userId);
    const adjustments = parseJson<Record<string, AttentionKindAdjustment>>(prefs.kindAdjustmentsJson, {});
    const muted = new Set(parseJson<string[]>(prefs.mutedKindsJson, []));
    const cur = adjustments[kind] ?? { levelDelta: 0, ignoreCount: 0, snoozeCount: 0, quickActCount: 0 };
    if (reaction === "ignore") {
      cur.ignoreCount += 1;
      if (cur.ignoreCount + cur.snoozeCount >= REACTION_LOWER_THRESHOLD) cur.levelDelta = Math.max(-2, cur.levelDelta - 1);
    } else if (reaction === "snooze") {
      cur.snoozeCount += 1;
      if (cur.ignoreCount + cur.snoozeCount >= REACTION_LOWER_THRESHOLD) cur.levelDelta = Math.max(-2, cur.levelDelta - 1);
    } else if (reaction === "quick_act") {
      cur.quickActCount += 1;
      if (cur.levelDelta < 0 && !cur.muted) cur.levelDelta = Math.min(0, cur.levelDelta + 1);
    } else if (reaction === "mute") {
      cur.muted = true;
      cur.levelDelta = -2;
      muted.add(kind);
    }
    adjustments[kind] = cur;
    const next: StoredAttentionPreferences = {
      ...prefs,
      mutedKindsJson: JSON.stringify([...muted].sort()),
      kindAdjustmentsJson: JSON.stringify(adjustments),
      updatedAt: at,
    };
    await store.putAttentionPreferences(next);
    return next;
  }

  return {
    registerKinds(kinds) {
      for (const kind of kinds) kindMap.set(kind.id, kind);
    },
    declaredKinds() {
      return [...kindMap.values()];
    },

    async prepareForNotification(workspace, recipients, request, at) {
      const p0DailyCap = await configuration.value<number>(P0_DAILY_CAP_SETTING, placesOf(workspace)).catch(() => undefined) ?? DEFAULT_P0_DAILY_CAP;
      const rawOverrides = await configuration.value<string[]>(KIND_OVERRIDES_SETTING, placesOf(workspace)).catch(() => undefined);
      const kindOverrides = parseAttentionKindOverrides(rawOverrides);
      const meta = request.attention;
      const kind = inferKind(request);
      const delegates = new Map<string, { delegateUserId?: string; delegatedTo?: { userId: string; onBehalfOf: string } }>();
      for (const user of recipients) {
        let delegateUserId = await isEligibleDelegate(workspace, meta?.delegateUserId, user, request.actor).catch(() => false)
          ? meta?.delegateUserId
          : undefined;
        let delegatedTo: { userId: string; onBehalfOf: string } | undefined;
        if (!meta?.onBehalfOfUserId && kind !== "notifications.digest") {
          const ooo = await options.calendarOoo?.()?.isOutOfOffice(workspace, user, at).catch(() => ({ outOfOffice: false }));
          if (ooo?.outOfOffice) {
            const resolvedDelegate = await resolveDelegateFor(repository, workspace, user, at, delegateUserId, request.actor).catch(() => undefined);
            if (resolvedDelegate) {
              delegateUserId = resolvedDelegate;
              delegatedTo = { userId: resolvedDelegate, onBehalfOf: user };
            }
          }
        }
        if (delegateUserId || delegatedTo) {
          delegates.set(user, { ...(delegateUserId ? { delegateUserId } : {}), ...(delegatedTo ? { delegatedTo } : {}) });
        }
      }
      return { p0DailyCap, delegates, kindOverrides };
    },

    async createForNotification(store, context, notification, request, departmentId, prepared) {
      const at = notification.at;
      const meta = request.attention;
      const kind = inferKind(request);
      const defaults = defaultLevelFor(kind, request);
      const kindOverrides = prepared?.kindOverrides
        ?? parseAttentionKindOverrides(await configuration.value<string[]>(KIND_OVERRIDES_SETTING, placesOf(notification.workspace)).catch(() => undefined));
      const kindOverride = kindOverrides.get(kind);
      const baseLevel = kindOverride?.level ?? defaults.level;
      const prefs = await loadPrefs(store, notification.workspace, notification.user);
      const mutedKinds = parseJson<string[]>(prefs.mutedKindsJson, []);
      const adjustments = parseJson<Record<string, AttentionKindAdjustment>>(prefs.kindAdjustmentsJson, {});
      const userAdj = adjustments[kind];

      // Determine effective priority level:
      // - If explicit P0 is requested AND provenance is NOT outsideOrg (e.g. urgent deadline/incident), honor P0.
      // - Otherwise apply +-1 adjustment + reaction tuning + provenance cap (outsideOrg NEVER raised to P0; capped at P2).
      let level: AttentionLevel;
      if (meta?.level === "P0" && !meta.provenance?.outsideOrg) {
        level = "P0";
      } else {
        level = resolveAttentionLevel({
          baseLevel,
          requestedLevel: meta?.level,
          userDelta: userAdj?.levelDelta,
          muted: mutedKinds.includes(kind) || userAdj?.muted,
          provenance: meta?.provenance,
        });
      }

      // Check P0 daily cap (K.3) — excess P0s stay in Bell with level P0, suppress intrusive popups, and alert admins!
      const p0DailyCap = prepared?.p0DailyCap
        ?? await configuration.value<number>(P0_DAILY_CAP_SETTING, placesOf(notification.workspace)).catch(() => undefined)
        ?? DEFAULT_P0_DAILY_CAP;
      let popupSuppressed = false;
      if (level === "P0") {
        const { day, start, end } = dayBoundsUtc(at);
        const existing = await store.countP0ForDay(notification.workspace, notification.user, start, end);
        const nextCount = existing.count + 1;
        if (existing.count >= p0DailyCap) {
          popupSuppressed = true;
          const kindCounts = new Map<string, number>();
          for (const k of [...existing.kinds, kind]) kindCounts.set(k, (kindCounts.get(k) ?? 0) + 1);
          const topKinds = [...kindCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k);
          const alertId = randomUUID();
          const alert: StoredP0CapAlert = {
            workspaceId: notification.workspace,
            id: alertId,
            day,
            userKey: hashUserForCapAlert(notification.workspace, notification.user),
            p0Count: nextCount,
            cap: p0DailyCap,
            topKindsJson: JSON.stringify(topKinds),
            createdAt: at,
          };
          await store.upsertP0CapAlert(alert);
          await events?.publish(context, "notifications.attention.p0cap.breached", {
            alertId, day, p0Count: nextCount, cap: p0DailyCap, topKinds,
          });
        }
      }

      // Check Calendar OOO + Away Delegate (K.6) for non-delegated actionable items.
      let delegatedTo: { userId: string; onBehalfOf: string } | undefined;
      let delegateUserId: string | undefined;
      if (prepared) {
        const resolved = prepared.delegates.get(notification.user);
        delegateUserId = resolved?.delegateUserId;
        delegatedTo = resolved?.delegatedTo;
      } else {
        delegateUserId = await isEligibleDelegate(notification.workspace, meta?.delegateUserId, notification.user, notification.actor?.id).catch(() => false)
          ? meta?.delegateUserId
          : undefined;
        if (!meta?.onBehalfOfUserId && kind !== "notifications.digest") {
          const ooo = await options.calendarOoo?.()?.isOutOfOffice(notification.workspace, notification.user, at).catch(() => ({ outOfOffice: false }));
          if (ooo?.outOfOffice) {
            const resolvedDelegate = await resolveDelegateFor(store, notification.workspace, notification.user, at, delegateUserId, notification.actor?.id).catch(() => undefined);
            if (resolvedDelegate) {
              delegateUserId = resolvedDelegate;
              delegatedTo = { userId: resolvedDelegate, onBehalfOf: notification.user };
            }
          }
        }
      }

      // Server-derive HMAC-SHA256 integrity fingerprints for every stored action; drop undeclared executable capabilities.
      const actions: AttentionAction[] = [];
      for (const action of meta?.actions ?? []) {
        if (action.capability !== "notifications.attention.act" && !isDeclaredExecutableAction(kind, action.capability)) {
          continue;
        }
        actions.push({
          ...action,
          fingerprint: signAttentionAction(notification.workspace, notification.id, action.capability, action.input),
        });
      }
      const decision = meta?.decision ?? (defaults.decision || actions.length > 0);
      const requiresDetailReview = Boolean(
        meta?.requiresDetailReview
        || meta?.provenance?.outsideOrg
        || meta?.effect?.outsideOrg
        || meta?.facts?.reachesExternal
        || meta?.facts?.outsideOrg
        || (meta?.facts?.outsideRecipients && meta.facts.outsideRecipients.length > 0),
      );
      const sanitizedEvidence: AttentionEvidence[] = (meta?.evidence ?? []).map((ev) => {
        const safeLink = safeAttentionHref(ev.link);
        const { link: _dropped, ...rest } = ev;
        return safeLink ? { ...rest, link: safeLink } : rest;
      });
      const safeNotificationLink = safeAttentionHref(notification.link);
      const secondLevelLinks: AttentionSecondLevelLink[] = meta?.secondLevelLinks?.length
        ? meta.secondLevelLinks
            .map((lnk) => {
              const safeHref = safeAttentionHref(lnk.href);
              return safeHref ? { ...lnk, href: safeHref } : undefined;
            })
            .filter((lnk): lnk is AttentionSecondLevelLink => Boolean(lnk))
        : (safeNotificationLink ? [{ kind: "other", label: "Open in app", href: safeNotificationLink }] : []);

      const item: StoredAttentionItem = {
        workspaceId: notification.workspace,
        id: notification.id,
        userId: notification.user,
        app: notification.app,
        kind,
        level,
        baseLevel,
        ...(meta?.levelReason ? { levelReason: meta.levelReason } : {}),
        decision,
        state: "new",
        ...(meta?.deadlineAt !== undefined ? { deadlineAt: meta.deadlineAt } : {}),
        actionsJson: JSON.stringify(actions),
        requiresDetailReview,
        ...(meta?.account ? { accountText: meta.account } : {}),
        ...(meta?.facts ? { factsJson: JSON.stringify(meta.facts) } : {}),
        ...(sanitizedEvidence.length ? { evidenceJson: JSON.stringify(sanitizedEvidence) } : {}),
        ...(meta?.effect ? { effectJson: JSON.stringify(meta.effect) } : {}),
        ...(secondLevelLinks.length ? { secondLevelLinksJson: JSON.stringify(secondLevelLinks) } : {}),
        canUndo: meta?.canUndo ?? meta?.effect?.canUndo ?? false,
        ...(meta?.provenance ? { provenanceJson: JSON.stringify(meta.provenance) } : {}),
        escalatedCount: 0,
        ...(delegateUserId ? { delegateUserId } : {}),
        ...(meta?.onBehalfOfUserId ? { onBehalfOfUserId: meta.onBehalfOfUserId } : {}),
        popupSuppressed,
        createdAt: at,
        updatedAt: at,
      };

      await store.putAttentionItem(item);
      await store.addAttentionHistory({
        workspaceId: item.workspaceId,
        id: randomUUID(),
        itemId: item.id,
        at,
        event: "created",
        ...(notification.actor ? { actorId: notification.actor.id, actorName: notification.actor.name } : {}),
        via: "app",
        detailJson: JSON.stringify({
          level,
          baseLevel,
          ...(meta?.levelReason ? { levelReason: meta.levelReason } : {}),
          ...(popupSuppressed ? { popupSuppressed: true } : {}),
          ...(meta?.onBehalfOfUserId ? { onBehalfOfUserId: meta.onBehalfOfUserId } : {}),
        }),
      });
      await recordMetric(store, item, "created", at, { departmentId });
      await publishInbox(context, "notifications.attention.updated", item.userId, {
        itemId: item.id, state: item.state, level: item.level,
      });

      // Diagnostic push tests (`notifications.test`) remain P3 so they never pop up as attention cards,
      // while still reaching phone push providers so administrators and people can verify receipts (RAT-31).
      return { item, suppressPush: popupSuppressed || (level === "P3" && kind !== "notifications.test"), ...(delegatedTo ? { delegatedTo } : {}) };
    },

    async afterNotify(context, notification, request, created) {
      if (!created.delegatedTo) return;
      const { userId: delegateId, onBehalfOf } = created.delegatedTo;
      if (!await isEligibleDelegate(notification.workspace, delegateId, onBehalfOf, notification.actor?.id)) return;
      const trustedActions = verifiedActionsForPropagation(created.item);
      try {
        await options.notifySystem(context, {
          ...request,
          recipients: [delegateId],
          includeActor: true,
          key: `${request.key}:ooo-delegate:${delegateId}`,
          attention: {
            ...(request.attention ?? { kind: created.item.kind }),
            kind: created.item.kind,
            level: created.item.level,
            levelReason: `Delegated while colleague is out of office${request.attention?.levelReason ? ` — ${request.attention.levelReason}` : ""}`,
            actions: trustedActions,
            onBehalfOfUserId: onBehalfOf,
          },
        });
      } catch (err) { log(err); }
    },

    async list(context, input) {
      const userId = personOf(context);
      const limit = Math.min(100, Math.max(1, input.limit ?? 30));
      const status = input.status ?? "all";
      const todo: AttentionState[] = ["new", "presented", "seen", "snoozed"];
      const done: AttentionState[] = ["decided", "expired"];
      let states: AttentionState[];
      if (status === "dismissed") states = ["dismissed"];
      else if (status === "todo") states = todo;
      else if (status === "done") states = done;
      else states = [...todo, ...done];
      const stored = await repository.listAttentionItems(context.workspace, userId, {
        states,
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.level ? { level: input.level } : {}),
      });
      // Ordinary notices can be unread or dismissed, but have no work to complete.
      const selected = status === "todo" ? stored.filter(item => item.decision) : stored;
      const items = await hydrateItems(context.workspace, userId, selected, status === "todo" ? "card" : "history");
      const views = status === "unread" ? items.filter(item => item.readAt === undefined) : items;
      if (status === "todo") {
        views.sort(compareBellOrder);
      } else {
        views.sort((a, b) => b.at - a.at || b.id.localeCompare(a.id));
      }
      let slice = views;
      if (input.before) {
        const idx = views.findIndex((entry) => entry.id === input.before);
        slice = idx >= 0 ? views.slice(idx + 1) : [];
      }
      const page = slice.slice(0, limit);
      const unread = await repository.unread(context.workspace, userId);
      return {
        items: page,
        unread,
        ...(slice.length > limit && page.length ? { next: page[page.length - 1].id } : {}),
      };
    },

    async get(context, id) {
      const userId = personOf(context);
      const item = await repository.getAttentionItem(context.workspace, id);
      if (!item || item.userId !== userId) {
        throw new WorkspaceError("not_found", "No such attention item of yours.");
      }
      const [hydrated] = await hydrateItems(context.workspace, userId, [item], "detail");
      const hist = await repository.listAttentionHistory(context.workspace, id);
      return {
        item: hydrated,
        history: hist.map((h) => ({
          id: h.id,
          itemId: h.itemId,
          at: h.at,
          event: h.event,
          ...(h.actorId ? { actorId: h.actorId } : {}),
          ...(h.actorName ? { actorName: h.actorName } : {}),
          ...(h.via ? { via: h.via } : {}),
          ...(h.detailJson ? { detail: parseJson<Record<string, unknown>>(h.detailJson, {}) } : {}),
        })),
      };
    },

    async nextCard(context) {
      const userId = personOf(context);
      const at = now();
      const prefs = await loadPrefs(repository, context.workspace, userId);
      const muted = new Set(parseJson<string[]>(prefs.mutedKindsJson, []));
      const p0DailyCap = await configuration.value<number>(P0_DAILY_CAP_SETTING, placesOf(context.workspace)) ?? DEFAULT_P0_DAILY_CAP;
      const { start, end } = dayBoundsUtc(at);
      const p0Today = await repository.countP0ForDay(context.workspace, userId, start, end);
      const p0CapBreached = p0Today.count > p0DailyCap;

      // The organization turned cards off: nothing is shown as one, and everything stays in the bell (MN1).
      if (await configuration.value<boolean>(ATTENTION_CARDS_SETTING, placesOf(context.workspace)) === false) {
        return { cardsOff: true, busy: false, waitingCount: 0, p0DailyUsed: p0Today.count, p0DailyCap, p0CapBreached, cardCollapseSeconds: prefs.cardCollapseSeconds };
      }

      const avail = await availabilityOf(context.workspace, userId, at);
      const openItems = await repository.listAttentionItems(context.workspace, userId, {
        states: ["new", "presented", "seen", "snoozed"],
      });

      // Filter eligible items (unsnoozed or snooze expired, not collapsed already, not muted, not P3, not popupSuppressed).
      const activePresented = openItems.filter((item) => item.state === "presented" && !item.popupSuppressed);
      const waiting = openItems.filter((item) => {
        if (item.popupSuppressed) return false;
        if (item.level === "P3") return false;
        if (muted.has(item.kind) && item.level !== "P0") return false;
        if (item.state === "snoozed" && (item.snoozeUntil ?? Infinity) > at) return false;
        if (item.state === "new" && item.collapsedAt !== undefined && item.level !== "P0") return false;
        return item.state === "new" || (item.state === "snoozed" && (item.snoozeUntil ?? 0) <= at);
      });

      const waitingP0 = waiting.filter((item) => item.level === "P0");
      const canShowP0Now = avail.withinWorkingHours || prefs.allowP0OutsideHours;

      // 1. P0 takes immediate priority (even during meetings/focus, respecting allowP0OutsideHours outside hours).
      if (waitingP0.length > 0 && canShowP0Now) {
        const hydrated = await hydrateItems(context.workspace, userId, waitingP0, "card");
        if (hydrated.length > 0) {
          hydrated.sort(compareCardQueueOrder);
          return {
            item: hydrated[0],
            busy: !avail.free,
            ...(avail.busyReason ? { busyReason: avail.busyReason } : {}),
            waitingCount: waiting.length + activePresented.length,
            p0DailyUsed: p0Today.count,
            p0DailyCap,
            p0CapBreached,
            cardCollapseSeconds: prefs.cardCollapseSeconds,
          };
        }
      }

      // 2. Strictly ONE card at a time: if a card is currently presented, keep showing that single card (never stack!).
      if (activePresented.length > 0) {
        const hydrated = await hydrateItems(context.workspace, userId, activePresented, "card");
        if (hydrated.length > 0) {
          hydrated.sort(compareCardQueueOrder);
          return {
            item: hydrated[0],
            busy: !avail.free,
            busyReason: avail.busyReason ?? "active_card",
            waitingCount: waiting.length + activePresented.length,
            p0DailyUsed: p0Today.count,
            p0DailyCap,
            p0CapBreached,
            cardCollapseSeconds: prefs.cardCollapseSeconds,
          };
        }
      }

      // 3. When busy (meeting, focus time, quiet hours, or OOO), P1/P2 items wait.
      if (!avail.free) {
        return {
          busy: true,
          busyReason: avail.busyReason,
          waitingCount: waiting.length,
          p0DailyUsed: p0Today.count,
          p0DailyCap,
          p0CapBreached,
          cardCollapseSeconds: prefs.cardCollapseSeconds,
        };
      }

      // 4. Person is free: offer the single highest-priority waiting P1/P2 item (P1 before P2, earliest deadline, oldest age).
      const waitingP1P2 = waiting.filter((item) => item.level === "P1" || item.level === "P2");
      if (!waitingP1P2.length) {
        return {
          busy: false,
          waitingCount: 0,
          p0DailyUsed: p0Today.count,
          p0DailyCap,
          p0CapBreached,
          cardCollapseSeconds: prefs.cardCollapseSeconds,
        };
      }
      const hydrated = await hydrateItems(context.workspace, userId, waitingP1P2, "card");
      if (!hydrated.length) {
        return {
          busy: false,
          waitingCount: 0,
          p0DailyUsed: p0Today.count,
          p0DailyCap,
          p0CapBreached,
          cardCollapseSeconds: prefs.cardCollapseSeconds,
        };
      }
      hydrated.sort(compareCardQueueOrder);
      return {
        item: hydrated[0],
        busy: false,
        waitingCount: waitingP1P2.length,
        p0DailyUsed: p0Today.count,
        p0DailyCap,
        p0CapBreached,
        cardCollapseSeconds: prefs.cardCollapseSeconds,
      };
    },

    async present(context, id) {
      const userId = personOf(context);
      const at = now();
      const departmentId = await departmentOfUser(context.workspace, userId);
      const updated = await repository.atomically(async (store) => {
        const item = await store.getAttentionItem(context.workspace, id);
        if (!item || item.userId !== userId) throw new WorkspaceError("not_found", "No such attention item of yours.");
        if (item.state === "decided" || item.state === "dismissed" || item.state === "expired") return item;
        const next: StoredAttentionItem = {
          ...item,
          state: item.state === "seen" ? "seen" : "presented",
          presentedAt: item.presentedAt ?? at,
          updatedAt: at,
        };
        await store.putAttentionItem(next);
        await store.addAttentionHistory({
          workspaceId: next.workspaceId, id: randomUUID(), itemId: next.id, at, event: "presented", via: "card",
        });
        await recordMetric(store, next, "presented", at, { departmentId });
        await publishInbox(context, "notifications.attention.updated", userId, { itemId: next.id, state: next.state, level: next.level, via: "card" });
        return next;
      });
      return (await hydrateItems(context.workspace, userId, [updated]))[0];
    },

    async collapse(context, id) {
      const userId = personOf(context);
      const at = now();
      const updated = await repository.atomically(async (store) => {
        const item = await store.getAttentionItem(context.workspace, id);
        if (!item || item.userId !== userId) throw new WorkspaceError("not_found", "No such attention item of yours.");
        if (item.level === "P0") {
          throw new WorkspaceError("conflict", "P0 items stay until handled and never auto-collapse.");
        }
        if (item.state === "decided" || item.state === "dismissed" || item.state === "expired") return item;
        // Collapses back into Bell WITHOUT being marked seen (K.4)!
        const next: StoredAttentionItem = {
          ...item,
          state: "new",
          collapsedAt: at,
          updatedAt: at,
        };
        await store.putAttentionItem(next);
        await store.addAttentionHistory({
          workspaceId: next.workspaceId, id: randomUUID(), itemId: next.id, at, event: "collapsed", via: "card",
        });
        await adjustKindReaction(store, context.workspace, userId, next.kind, "ignore", at);
        await publishInbox(context, "notifications.attention.updated", userId, { itemId: next.id, state: next.state, level: next.level, via: "card" });
        return next;
      });
      return (await hydrateItems(context.workspace, userId, [updated]))[0];
    },

    async open(context, id) {
      const userId = humanPersonOf(context, "open attention details");
      const at = now();
      const departmentId = await departmentOfUser(context.workspace, userId);
      const updated = await repository.atomically(async (store) => {
        const item = await store.getAttentionItem(context.workspace, id);
        if (!item || item.userId !== userId) throw new WorkspaceError("not_found", "No such attention item of yours.");
        const nextState: AttentionState = item.state === "decided" || item.state === "dismissed" || item.state === "expired" ? item.state : "seen";
        const firstOpen = item.openedAt === undefined;
        const next: StoredAttentionItem = {
          ...item,
          state: nextState,
          openedAt: item.openedAt ?? at,
          updatedAt: at,
        };
        await store.putAttentionItem(next);
        if (firstOpen) {
          await store.addAttentionHistory({
            workspaceId: next.workspaceId, id: randomUUID(), itemId: next.id, at, event: "seen",
            actorId: context.actor.id, actorName: context.actor.name, via: "panel",
          });
          await recordMetric(store, next, "opened", at, { departmentId });
        }
        await publishInbox(context, "notifications.attention.updated", userId, { itemId: next.id, state: next.state, level: next.level, via: "panel" });
        return next;
      });
      // If backed by a pending change or AP3 request, unlock its detail-review gate too.
      const notif = await repository.get(context.workspace, id);
      const registry = options.capabilities?.();
      const childCtx = (): ExecutionContext => {
        const { idempotencyKey: _outerKey, ...restCtx } = context;
        return { ...restCtx, requestId: randomUUID(), correlationId: context.correlationId ?? context.requestId };
      };
      if (notif?.resource?.type === "copilot.pending_change" && registry?.definitions().some((d) => d.id === "copilot.pendingchange.markopened")) {
        await registry.execute("copilot.pendingchange.markopened", { id: notif.resource.id }, childCtx()).catch(() => undefined);
      } else if (notif?.resource?.type === "workspace.request" && registry?.definitions().some((d) => d.id === "workspace.request.get")) {
        await registry.execute("workspace.request.get", { id: notif.resource.id }, childCtx()).catch(() => undefined);
      }
      return (await hydrateItems(context.workspace, userId, [updated]))[0];
    },

    async act(context, input) {
      const userId = humanPersonOf(context, "decide an attention item");
      const at = now();
      const item = await repository.getAttentionItem(context.workspace, input.id);
      if (!item || item.userId !== userId) throw new WorkspaceError("not_found", "No such attention item of yours.");
      await hydrateItems(context.workspace, userId, [item], "detail");
      if (isTerminalState(item.state)) {
        throw new WorkspaceError("conflict", `Attention item is already ${item.state}.`);
      }

      const actions = parseJson<AttentionAction[]>(item.actionsJson, []);
      const chosen = actions.find((a) => a.id === input.actionId);
      if (actions.length > 0 && input.actionId !== "hand_over" && input.actionId !== "ask_changes" && !chosen) {
        throw new WorkspaceError("invalid_input", `Unknown attention action '${input.actionId}'.`);
      }

      // Enforce N.4 / K.4 mandatory detail review gate across ALL surfaces (card, panel, bell, push, app).
      const isActionRequiringReview = !NON_CONFIRMING_ACTIONS.has(input.actionId);
      if (item.requiresDetailReview && !item.openedAt && isActionRequiringReview) {
        throw new WorkspaceError("precondition_failed", "Open the details panel before confirming this high-impact or external-content item.");
      }

      // Special built-in panel action: hand_over.
      if (input.actionId === "hand_over") {
        if (context.role === "guest") {
          throw new WorkspaceError("forbidden", "Guests may not hand over attention items.");
        }
        const origNotif = await repository.get(context.workspace, item.id);
        if (!await isEligibleDelegate(context.workspace, input.delegateUserId, userId, origNotif?.actor?.id)) {
          throw new WorkspaceError("forbidden", "Choose an active non-guest colleague who did not originate this item to hand it over to.");
        }
        const delegateUserId = input.delegateUserId!;
        if (!origNotif) throw new WorkspaceError("not_found", "No such attention item of yours.");
        await options.assertCanHandOver(context, origNotif, delegateUserId, item.kind);
        const trustedActions = verifiedActionsForPropagation(item);

        // Atomically claim the transition before creating the delegated notification so concurrent calls cannot double-hand-over.
        const claimed = await repository.atomically(async (store) => {
          const cur = await store.getAttentionItem(context.workspace, item.id);
          if (!cur || cur.userId !== userId) throw new WorkspaceError("not_found", "No such attention item of yours.");
          if (isTerminalState(cur.state)) throw new WorkspaceError("conflict", `Attention item is already ${cur.state}.`);
          const next: StoredAttentionItem = {
            ...cur,
            state: "decided",
            delegateUserId,
            decidedVia: input.via,
            decidedAction: "hand_over",
            decidedAt: at,
            updatedAt: at,
          };
          await store.putAttentionItem(next);
          return { previous: cur, next };
        });

        try {
          await options.notifySystem(context, {
            recipients: [delegateUserId],
            includeActor: true,
            app: item.app,
            category: origNotif?.category ?? "request",
            key: `handover:${item.id}:${delegateUserId}:${at}`,
            title: origNotif?.title ?? { id: "notifications.attention.handover.title", params: { title: item.accountText ?? item.kind } },
            ...(origNotif?.body ? { body: origNotif.body } : {}),
            ...(origNotif?.link ? { link: origNotif.link } : {}),
            ...(origNotif?.resource ? { resource: origNotif.resource } : {}),
            actor: userId,
            urgency: item.level === "P0" ? "high" : "normal",
            attention: {
              kind: item.kind,
              level: item.level,
              levelReason: `Handed over by ${context.actor.name}${input.note ? `: ${input.note}` : ""}`,
              decision: item.decision,
              actions: trustedActions,
              requiresDetailReview: item.requiresDetailReview,
              ...(item.accountText ? { account: item.accountText } : {}),
              ...(item.factsJson ? { facts: parseJson<PendingChangeComputedFacts | undefined>(item.factsJson, undefined) } : {}),
              evidence: parseJson<AttentionEvidence[]>(item.evidenceJson, []),
              ...(item.effectJson ? { effect: parseJson<AttentionEffect | undefined>(item.effectJson, undefined) } : {}),
              secondLevelLinks: parseJson<AttentionSecondLevelLink[]>(item.secondLevelLinksJson, []),
              canUndo: item.canUndo,
              ...(item.provenanceJson ? { provenance: parseJson<PendingChangeProvenance | undefined>(item.provenanceJson, undefined) } : {}),
              ...(item.deadlineAt !== undefined ? { deadlineAt: item.deadlineAt } : {}),
              onBehalfOfUserId: userId,
            },
          });
        } catch (err) {
          await repository.atomically(async (store) => {
            const cur = await store.getAttentionItem(context.workspace, item.id);
            if (cur && cur.decidedAt === at && cur.decidedAction === "hand_over") {
              await store.putAttentionItem(claimed.previous);
            }
          }).catch(() => undefined);
          throw err;
        }

        const departmentId = await departmentOfUser(context.workspace, userId);
        const updated = await repository.atomically(async (store) => {
          const next = claimed.next;
          await store.mark(context.workspace, userId, [item.id], at);
          await store.addAttentionHistory({
            workspaceId: next.workspaceId, id: randomUUID(), itemId: next.id, at, event: "handed_over",
            actorId: context.actor.id, actorName: context.actor.name, via: input.via,
            detailJson: JSON.stringify({ delegateUserId, ...(input.note ? { note: input.note } : {}) }),
          });
          await recordMetric(store, next, "decided", at, {
            departmentId, decidedVia: input.via, openedBeforeDecide: Boolean(claimed.previous.openedAt), timeToDecisionMs: at - claimed.previous.createdAt,
          });
          await publishInbox(context, "notifications.attention.updated", userId, { itemId: next.id, state: next.state, level: next.level, via: input.via, action: "hand_over" });
          await publishInbox(context, "notifications.notification.read", userId, { notifications: [item.id], state: "read" });
          return next;
        });
        return { item: (await hydrateItems(context.workspace, userId, [updated]))[0], result: { handedOverTo: delegateUserId } };
      }

      // Verify server-derived HMAC fingerprint and kind declaration BEFORE executing any underlying capability.
      const registry = options.capabilities?.();
      const willExecuteChosen = Boolean(chosen?.capability && chosen.capability !== "notifications.attention.act");
      if (willExecuteChosen && chosen) {
        if (!isDeclaredExecutableAction(item.kind, chosen.capability)) {
          throw new WorkspaceError("forbidden", "Action capability is not declared for this attention kind.");
        }
        if (!verifyAttentionAction(context.workspace, item.id, chosen)) {
          throw new WorkspaceError("forbidden", "Action integrity verification failed.");
        }
      }

      // Atomically claim transition to "decided" BEFORE executing underlying capability so concurrent calls cannot double-execute!
      const claimed = await repository.atomically(async (store) => {
        const cur = await store.getAttentionItem(context.workspace, item.id);
        if (!cur || cur.userId !== userId) throw new WorkspaceError("not_found", "No such attention item of yours.");
        if (isTerminalState(cur.state)) {
          throw new WorkspaceError("conflict", `Attention item is already ${cur.state}.`);
        }
        if (cur.requiresDetailReview && !cur.openedAt && isActionRequiringReview) {
          throw new WorkspaceError("precondition_failed", "Open the details panel before confirming this high-impact or external-content item.");
        }
        const next: StoredAttentionItem = {
          ...cur,
          state: "decided",
          // openedAt is strictly recorded by notifications.attention.open, never synthesized from input.via.
          openedAt: cur.openedAt,
          decidedVia: input.via,
          decidedAction: input.actionId,
          decidedAt: at,
          updatedAt: at,
        };
        await store.putAttentionItem(next);
        return { previous: cur, next };
      });

      let executionResult: unknown;
      const childCtx = (): ExecutionContext => {
        const { idempotencyKey: _outerKey, ...restCtx } = context;
        return { ...restCtx, requestId: randomUUID(), correlationId: context.correlationId ?? context.requestId };
      };
      try {
        if (willExecuteChosen && chosen && registry?.definitions().some((d) => d.id === chosen.capability)) {
          const capInput: Record<string, unknown> = { ...(chosen.input ?? {}) };
          if (chosen.capability === "copilot.pendingchange.confirm" && capInput.fromCard === undefined) {
            capInput.fromCard = input.via === "card";
          }
          if (input.note) {
            if (chosen.capability === "copilot.pendingchange.requestchanges") capInput.note = input.note;
            else if (!("note" in capInput) && !("reason" in capInput) && chosen.requiresNote) capInput.note = input.note;
          }
          executionResult = await registry.execute(chosen.capability, capInput, childCtx());
        } else if (input.actionId === "ask_changes") {
          const origNotif = await repository.get(context.workspace, item.id);
          if (origNotif?.resource?.type === "copilot.pending_change" && registry?.definitions().some((d) => d.id === "copilot.pendingchange.requestchanges")) {
            executionResult = await registry.execute("copilot.pendingchange.requestchanges", {
              id: origNotif.resource.id,
              note: input.note?.trim() || "Please revise this draft.",
            }, childCtx());
          }
        }
      } catch (err) {
        // Downstream capability failed — restore previous open state so the caller can retry or inspect.
        await repository.atomically(async (store) => {
          const cur = await store.getAttentionItem(context.workspace, item.id);
          if (cur && cur.decidedAt === at && cur.decidedAction === input.actionId) {
            await store.putAttentionItem(claimed.previous);
          }
        }).catch(() => undefined);
        throw err;
      }

      const departmentId = await departmentOfUser(context.workspace, userId);
      const updated = await repository.atomically(async (store) => {
        const next = claimed.next;
        const openedBeforeDecide = Boolean(claimed.previous.openedAt);
        await store.mark(context.workspace, userId, [item.id], at);
        await store.addAttentionHistory({
          workspaceId: next.workspaceId, id: randomUUID(), itemId: next.id, at,
          event: input.actionId === "ask_changes" ? "ask_changes" : "decided",
          actorId: context.actor.id, actorName: context.actor.name, via: input.via,
          detailJson: JSON.stringify({
            actionId: input.actionId,
            ...(chosen ? { capability: chosen.capability, fingerprint: chosen.fingerprint } : {}),
            ...(input.note ? { note: input.note } : {}),
          }),
        });
        await recordMetric(store, next, "decided", at, {
          departmentId, decidedVia: input.via, openedBeforeDecide, timeToDecisionMs: at - claimed.previous.createdAt,
        });
        await adjustKindReaction(store, context.workspace, userId, next.kind, "quick_act", at);
        await publishInbox(context, "notifications.attention.updated", userId, {
          itemId: next.id, state: next.state, level: next.level, via: input.via, action: input.actionId,
        });
        await publishInbox(context, "notifications.notification.read", userId, { notifications: [item.id], state: "read" });
        return next;
      });
      return { item: (await hydrateItems(context.workspace, userId, [updated]))[0], ...(executionResult !== undefined ? { result: executionResult } : {}) };
    },

    async snooze(context, input) {
      const userId = humanPersonOf(context, "snooze an attention item");
      const at = now();
      if (input.until <= at) throw new WorkspaceError("invalid_input", "Choose a snooze time in the future.");
      const departmentId = await departmentOfUser(context.workspace, userId);
      const updated = await repository.atomically(async (store) => {
        const item = await store.getAttentionItem(context.workspace, input.id);
        if (!item || item.userId !== userId) throw new WorkspaceError("not_found", "No such attention item of yours.");
        if (isTerminalState(item.state)) {
          throw new WorkspaceError("conflict", `Cannot snooze an attention item that is already ${item.state}.`);
        }
        const next: StoredAttentionItem = {
          ...item,
          state: "snoozed",
          snoozeUntil: input.until,
          updatedAt: at,
        };
        await store.putAttentionItem(next);
        await store.addAttentionHistory({
          workspaceId: next.workspaceId, id: randomUUID(), itemId: next.id, at, event: "snoozed",
          actorId: context.actor.id, actorName: context.actor.name, via: "card",
          detailJson: JSON.stringify({ until: input.until }),
        });
        await recordMetric(store, next, "snoozed", at, { departmentId });
        await adjustKindReaction(store, context.workspace, userId, next.kind, "snooze", at);
        await publishInbox(context, "notifications.attention.updated", userId, { itemId: next.id, state: next.state, level: next.level });
        return next;
      });
      return (await hydrateItems(context.workspace, userId, [updated]))[0];
    },

    async dismiss(context, input) {
      const userId = humanPersonOf(context, "dismiss an attention item");
      const at = now();
      const departmentId = await departmentOfUser(context.workspace, userId);
      const updated = await repository.atomically(async (store) => {
        const item = await store.getAttentionItem(context.workspace, input.id);
        if (!item || item.userId !== userId) throw new WorkspaceError("not_found", "No such attention item of yours.");
        if (isTerminalState(item.state)) {
          throw new WorkspaceError("conflict", `Cannot dismiss an attention item that is already ${item.state}.`);
        }
        const next: StoredAttentionItem = {
          ...item,
          state: "dismissed",
          updatedAt: at,
        };
        await store.putAttentionItem(next);
        await store.mark(context.workspace, userId, [item.id], at);
        await store.addAttentionHistory({
          workspaceId: next.workspaceId, id: randomUUID(), itemId: next.id, at, event: "dismissed",
          actorId: context.actor.id, actorName: context.actor.name,
        });
        await recordMetric(store, next, "dismissed", at, { departmentId });
        await adjustKindReaction(store, context.workspace, userId, next.kind, "ignore", at);
        await publishInbox(context, "notifications.attention.updated", userId, { itemId: next.id, state: next.state, level: next.level });
        await publishInbox(context, "notifications.notification.read", userId, { notifications: [item.id], state: "read" });
        return next;
      });
      return (await hydrateItems(context.workspace, userId, [updated]))[0];
    },

    async restore(context, input) {
      const userId = humanPersonOf(context, "restore a dismissed attention item");
      const at = now();
      const updated = await repository.atomically(async (store) => {
        const item = await store.getAttentionItem(context.workspace, input.id);
        if (!item || item.userId !== userId) throw new WorkspaceError("not_found", "No such attention item of yours.");
        const notification = await store.get(context.workspace, item.id);
        if (!notification || notification.listed === false) throw new WorkspaceError("not_found", "No such notification.");
        if (item.state !== "dismissed") throw new WorkspaceError("conflict", "Only dismissed items can be restored.");
        // Return to the inbox without presenting the card again or reopening an expired decision.
        const expired = notification.expiresAt !== undefined && notification.expiresAt <= at;
        const next: StoredAttentionItem = { ...item, state: expired ? "expired" : "seen", snoozeUntil: undefined, updatedAt: at };
        await store.putAttentionItem(next);
        await store.addAttentionHistory({
          workspaceId: next.workspaceId, id: randomUUID(), itemId: next.id, at, event: "restored",
          actorId: context.actor.id, actorName: context.actor.name,
        });
        await publishInbox(context, "notifications.attention.updated", userId, { itemId: next.id, state: next.state, level: next.level });
        return next;
      });
      return (await hydrateItems(context.workspace, userId, [updated]))[0];
    },

    async muteKind(context, input) {
      const userId = humanPersonOf(context, "mute an attention kind");
      const at = now();
      const departmentId = await departmentOfUser(context.workspace, userId);
      const saved = await repository.atomically(async (store) => {
        const nextPrefs = await adjustKindReaction(store, context.workspace, userId, input.kind, "mute", at);
        if (input.itemId) {
          const item = await store.getAttentionItem(context.workspace, input.itemId);
          if (item && item.userId === userId && isAttentionTodo(item.state)) {
            const dismissed: StoredAttentionItem = { ...item, state: "dismissed", updatedAt: at };
            await store.putAttentionItem(dismissed);
            await store.mark(context.workspace, userId, [item.id], at);
            await store.addAttentionHistory({
              workspaceId: item.workspaceId, id: randomUUID(), itemId: item.id, at, event: "dismissed",
              actorId: context.actor.id, actorName: context.actor.name, detailJson: JSON.stringify({ mutedKind: input.kind }),
            });
            await recordMetric(store, dismissed, "dismissed", at, { departmentId });
            await publishInbox(context, "notifications.attention.updated", userId, { itemId: item.id, state: "dismissed", level: item.level });
            await publishInbox(context, "notifications.notification.read", userId, { notifications: [item.id], state: "read" });
          }
        }
        return nextPrefs;
      });
      return hydratePrefsView(saved);
    },

    async preferences(context) {
      const userId = personOf(context);
      return hydratePrefsView(await loadPrefs(repository, context.workspace, userId));
    },

    async updatePreferences(context, patch) {
      const userId = personOf(context);
      const at = now();
      if (typeof patch.delegateUserId === "string") {
        if (!await isEligibleDelegate(context.workspace, patch.delegateUserId, userId)) {
          throw new WorkspaceError("invalid_input", "Delegate must be another active non-guest member of this workspace.");
        }
      }
      const saved = await repository.atomically(async (store) => {
        const cur = await loadPrefs(store, context.workspace, userId);
        const muted = patch.mutedKinds ? [...new Set(patch.mutedKinds)].sort() : parseJson<string[]>(cur.mutedKindsJson, []);
        const adjustments = parseJson<Record<string, AttentionKindAdjustment>>(cur.kindAdjustmentsJson, {});
        if (patch.mutedKinds) {
          for (const [k, adj] of Object.entries(adjustments)) {
            if (!muted.includes(k) && adj.muted) {
              adj.muted = false;
              adj.levelDelta = 0;
            }
          }
        }
        const next: StoredAttentionPreferences = {
          ...cur,
          ...(patch.allowP0OutsideHours !== undefined ? { allowP0OutsideHours: patch.allowP0OutsideHours } : {}),
          ...(patch.cardCollapseSeconds !== undefined ? { cardCollapseSeconds: Math.max(5, Math.min(300, Math.round(patch.cardCollapseSeconds))) } : {}),
          ...(patch.desktopKinds !== undefined ? { desktopKindsJson: JSON.stringify([...new Set(patch.desktopKinds)]) } : {}),
          ...(patch.digestTimes !== undefined ? { digestTimesJson: JSON.stringify([...new Set(patch.digestTimes)]) } : {}),
          ...(patch.digestMail !== undefined ? { digestMail: patch.digestMail } : {}),
          mutedKindsJson: JSON.stringify(muted),
          kindAdjustmentsJson: JSON.stringify(adjustments),
          ...(patch.delegateUserId === null ? { delegateUserId: undefined } : patch.delegateUserId !== undefined ? { delegateUserId: patch.delegateUserId } : {}),
          updatedAt: at,
        };
        await store.putAttentionPreferences(next);
        return next;
      });
      return hydratePrefsView(saved);
    },

    async createItem(context, input) {
      const caller = humanPersonOf(context, "create an attention item");
      if (context.role === "guest") {
        throw new WorkspaceError("forbidden", "Guests may not create attention items.");
      }
      const admin = isUnrestrictedOrgAdmin(context);
      const recipients = input.recipients?.length ? input.recipients : [caller];
      // Non-admin callers (and delegated apps without administer) may only create attention items for themselves.
      if (recipients.some((r) => r !== caller) && !admin) {
        throw new WorkspaceError("forbidden", "Only organization administrators may create attention items for other members.");
      }
      if (input.kind.startsWith("admin.") && !admin) {
        throw new WorkspaceError("forbidden", "Only organization administrators may create administrative attention items.");
      }
      if (input.onBehalfOfUserId) {
        if (!admin) {
          throw new WorkspaceError("forbidden", "Only organization administrators may set onBehalfOfUserId.");
        }
        if (!await isActiveNonGuestMember(context.workspace, input.onBehalfOfUserId)) {
          throw new WorkspaceError("invalid_input", "onBehalfOfUserId must be an active non-guest member of this workspace.");
        }
      }
      if (input.delegateUserId) {
        for (const recipient of recipients) {
          if (!await isEligibleDelegate(context.workspace, input.delegateUserId, recipient, caller)) {
            throw new WorkspaceError("invalid_input", "delegateUserId must be another active non-guest member of this workspace.");
          }
        }
      }
      if (input.actions?.length) {
        for (const action of input.actions) {
          if (action.capability !== "notifications.attention.act") {
            if (!admin) {
              throw new WorkspaceError("forbidden", "Only organization administrators or workspace services may attach executable capability actions.");
            }
            if (!isDeclaredExecutableAction(input.kind, action.capability)) {
              throw new WorkspaceError("forbidden", "Action capability is not declared for this attention kind.");
            }
          }
        }
      }
      // Reject unsafe URL schemes (javascript:, data:, vbscript:, protocol-relative //) server-side.
      const safeLink = input.link !== undefined ? safeAttentionHref(input.link) : undefined;
      if (input.link !== undefined && !safeLink) {
        throw new WorkspaceError("invalid_input", "Link must be a relative path, hash route, or http(s) URL.");
      }
      let safeEvidence: AttentionEvidence[] | undefined;
      if (input.evidence) {
        safeEvidence = input.evidence.map((ev) => {
          if (ev.link !== undefined) {
            const cleaned = safeAttentionHref(ev.link);
            if (!cleaned) throw new WorkspaceError("invalid_input", "Evidence link must be a relative path, hash route, or http(s) URL.");
            return { ...ev, link: cleaned };
          }
          return ev;
        });
      }
      let safeSecondLevelLinks: AttentionSecondLevelLink[] | undefined;
      if (input.secondLevelLinks) {
        safeSecondLevelLinks = input.secondLevelLinks.map((lnk) => {
          const cleaned = safeAttentionHref(lnk.href);
          if (!cleaned) throw new WorkspaceError("invalid_input", "Second-level link href must be a relative path, hash route, or http(s) URL.");
          return { ...lnk, href: cleaned };
        });
      }
      const key = input.key ?? `attention:${input.kind}:${randomUUID()}`;
      const app = input.app ?? input.kind.split(".")[0] ?? "notifications";
      const { ids } = await options.notifySystem(context, {
        recipients,
        includeActor: true,
        app,
        category: input.kind.split(".")[1] ?? "notice",
        key,
        title: { id: "notifications.attention.custom", params: { text: input.title } },
        ...(input.body ? { body: { id: "notifications.attention.custom", params: { text: input.body } } } : {}),
        ...(safeLink ? { link: safeLink } : {}),
        urgency: input.level === "P0" || input.level === "P1" ? "high" : "normal",
        ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
        attention: {
          kind: input.kind,
          ...(input.level ? { level: input.level } : {}),
          ...(input.levelReason ? { levelReason: input.levelReason } : {}),
          ...(input.decision !== undefined ? { decision: input.decision } : {}),
          ...(input.actions ? { actions: input.actions } : {}),
          ...(input.requiresDetailReview !== undefined ? { requiresDetailReview: input.requiresDetailReview } : {}),
          ...(input.account ? { account: input.account } : {}),
          ...(input.facts ? { facts: input.facts } : {}),
          ...(safeEvidence ? { evidence: safeEvidence } : {}),
          ...(input.effect ? { effect: input.effect } : {}),
          ...(safeSecondLevelLinks ? { secondLevelLinks: safeSecondLevelLinks } : {}),
          ...(input.canUndo !== undefined ? { canUndo: input.canUndo } : {}),
          ...(input.provenance ? { provenance: input.provenance } : {}),
          ...(input.deadlineAt !== undefined ? { deadlineAt: input.deadlineAt } : {}),
          ...(input.delegateUserId ? { delegateUserId: input.delegateUserId } : {}),
          ...(input.onBehalfOfUserId ? { onBehalfOfUserId: input.onBehalfOfUserId } : {}),
        },
      });
      const items: AttentionItemView[] = [];
      for (const id of ids) {
        const stored = await repository.getAttentionItem(context.workspace, id);
        if (stored) {
          const [view] = await hydrateItems(context.workspace, stored.userId, [stored]);
          if (view) items.push(view);
        }
      }
      return { ids, items };
    },

    async sweepEscalations(workspace) {
      const at = now();
      const candidates = await repository.listEscalationCandidates(workspace, at, 500);
      let repushed = 0;
      let escalatedToDelegate = 0;
      let wokenFromSnooze = 0;
      let expired = 0;
      const stopCache = new Map<string, boolean>();
      const isEmergencyStopped = async (ws: string): Promise<boolean> => {
        const cached = stopCache.get(ws);
        if (cached !== undefined) return cached;
        const active = await options.emergencyStop?.()?.isActive(ws).catch(() => false) ?? false;
        stopCache.set(ws, active);
        return active;
      };

      for (const item of candidates) {
        const ctx = systemContext(item.workspaceId);
        const itemDeptId = await departmentOfUser(item.workspaceId, item.userId);

        // 1. Check expiry on underlying notification first so expired snoozed items don't briefly wake up.
        const notif = await repository.get(item.workspaceId, item.id);
        if (notif?.expiresAt !== undefined && notif.expiresAt <= at) {
          const claimed = await repository.atomically(async (store) => {
            const current = await store.getAttentionItem(item.workspaceId, item.id);
            if (!current || !isAttentionTodo(current.state)) return false;
            const exp: StoredAttentionItem = { ...current, state: "expired", updatedAt: at };
            await store.putAttentionItem(exp);
            await store.addAttentionHistory({
              workspaceId: item.workspaceId, id: randomUUID(), itemId: item.id, at, event: "expired",
            });
            await adjustKindReaction(store, item.workspaceId, item.userId, item.kind, "ignore", at);
            await recordMetric(store, exp, "expired", at, { departmentId: itemDeptId });
            await publishInbox(ctx, "notifications.attention.updated", item.userId, { itemId: item.id, state: "expired", level: item.level });
            return true;
          });
          if (claimed) expired += 1;
          continue;
        }

        // 2. Wake snoozed items whose snoozeUntil elapsed.
        if (item.state === "snoozed" && item.snoozeUntil !== undefined && item.snoozeUntil <= at) {
          const claimed = await repository.atomically(async (store) => {
            const current = await store.getAttentionItem(item.workspaceId, item.id);
            if (!current || current.state !== "snoozed" || current.snoozeUntil === undefined || current.snoozeUntil > at) return false;
            const woken: StoredAttentionItem = { ...current, state: "new", snoozeUntil: undefined, updatedAt: at };
            await store.putAttentionItem(woken);
            await store.addAttentionHistory({
              workspaceId: item.workspaceId, id: randomUUID(), itemId: item.id, at, event: "snooze_ended",
            });
            await publishInbox(ctx, "notifications.attention.updated", item.userId, { itemId: item.id, state: "new", level: item.level });
            return true;
          });
          if (claimed) wokenFromSnooze += 1;
          continue;
        }

        // 3. Escalate unhandled P0s (K.6): 1st period -> phone re-push; 2nd period -> delegate / next holder.
        // Never re-escalate already-delegated ("on behalf of") items to prevent infinite ping-pong loops!
        // Part O.6: pause automated background escalations while organization-wide Emergency Stop is active.
        if (item.level !== "P0" || !isAttentionTodo(item.state) || item.onBehalfOfUserId) continue;
        if (await isEmergencyStopped(item.workspaceId)) continue;
        const kindOverrides = parseAttentionKindOverrides(
          await configuration.value<string[]>(KIND_OVERRIDES_SETTING, placesOf(item.workspaceId)).catch(() => undefined),
        );
        const periodMinutes = kindOverrides.get(item.kind)?.escalationMinutes
          ?? await configuration.value<number>(P0_ESCALATION_MINUTES_SETTING, placesOf(item.workspaceId))
          ?? DEFAULT_P0_ESCALATION_MINUTES;
        const periodMs = Math.max(1, periodMinutes) * 60_000;
        const prefs = await loadPrefs(repository, item.workspaceId, item.userId);
        const avail = await availabilityOf(item.workspaceId, item.userId, at);
        if (!avail.withinWorkingHours && !prefs.allowP0OutsideHours) continue;

        if (item.escalatedCount === 0 && at - item.createdAt >= periodMs) {
          const claimed = await repository.atomically(async (store) => {
            const current = await store.getAttentionItem(item.workspaceId, item.id);
            if (!current || current.escalatedCount !== 0 || !isAttentionTodo(current.state) || current.onBehalfOfUserId) return false;
            const next: StoredAttentionItem = { ...current, escalatedCount: 1, lastEscalatedAt: at, updatedAt: at };
            await store.putAttentionItem(next);
            await store.addAttentionHistory({
              workspaceId: item.workspaceId, id: randomUUID(), itemId: item.id, at, event: "escalated_push", via: "push",
              detailJson: JSON.stringify({ periodMinutes }),
            });
            await recordMetric(store, next, "escalated", at, { departmentId: itemDeptId });
            await tasks.enqueue(PUSH_SEND, { notification: item.id, escalation: 1 }, ctx, {
              priority: "interactive",
              idempotencyKey: `${PUSH_SEND}:escalate:${item.id}:1`,
            });
            await publishInbox(ctx, "notifications.attention.escalated", item.userId, {
              itemId: item.id, step: "phone_repush", escalatedCount: 1,
            });
            await publishInbox(ctx, "notifications.attention.updated", item.userId, {
              itemId: item.id, state: next.state, level: next.level,
            });
            return true;
          });
          if (claimed) repushed += 1;
        } else if (item.escalatedCount === 1 && item.lastEscalatedAt !== undefined && at - item.lastEscalatedAt >= periodMs) {
          let delegateId = await resolveDelegateFor(repository, item.workspaceId, item.userId, at, item.delegateUserId, notif?.actor?.id);
          // Fallback to next holder ONLY for system-originated incident/approval notifications (never user-created custom items!).
          // For admin.* incidents, consult ADMIN_PRIVILEGES.whoCan(workspace, requiredPrivilege) first per Part K.6 / O.6.
          const isSystemOriginated = Boolean(notif && !notif.actor && notif.title.id !== "notifications.attention.custom");
          if (!delegateId && isSystemOriginated && item.kind.startsWith("admin.")) {
            const adminPrivs = options.adminPrivileges?.();
            if (adminPrivs) {
              const requiredPrivilege = typeof notif?.body?.params?.privilege === "string" && notif.body.params.privilege.trim()
                ? notif.body.params.privilege.trim()
                : "admin.incidents.manage";
              const who = await adminPrivs.whoCan(item.workspaceId, requiredPrivilege).catch(() => undefined);
              for (const holder of who?.holders ?? []) {
                if (holder.scopeKind !== "organization") continue;
                if (await isEligibleDelegate(item.workspaceId, holder.userId, item.userId, notif?.actor?.id)) {
                  delegateId = holder.userId;
                  break;
                }
              }
            }
          }
          if (!delegateId && isSystemOriginated && (item.kind.startsWith("admin.") || item.kind.startsWith("approvals."))) {
            const admins = await options.memberships?.administrators?.(item.workspaceId).catch(() => []) ?? [];
            for (const candidate of admins) {
              if (await isEligibleDelegate(item.workspaceId, candidate, item.userId, notif?.actor?.id)) {
                delegateId = candidate;
                break;
              }
            }
          }
          if (!delegateId) continue;

          const trustedActions = verifiedActionsForPropagation(item);
          const claimed = await repository.atomically(async (store) => {
            const current = await store.getAttentionItem(item.workspaceId, item.id);
            if (!current || current.escalatedCount !== 1 || !isAttentionTodo(current.state) || current.onBehalfOfUserId) return false;
            const next: StoredAttentionItem = { ...current, escalatedCount: 2, lastEscalatedAt: at, delegateUserId: delegateId, updatedAt: at };
            await store.putAttentionItem(next);
            await store.addAttentionHistory({
              workspaceId: item.workspaceId, id: randomUUID(), itemId: item.id, at, event: "escalated_delegate",
              detailJson: JSON.stringify({ delegateUserId: delegateId, periodMinutes }),
            });
            await recordMetric(store, next, "escalated", at, { departmentId: itemDeptId });
            await publishInbox(ctx, "notifications.attention.escalated", item.userId, {
              itemId: item.id, step: "delegate", escalatedCount: 2, delegateUserId: delegateId,
            });
            await publishInbox(ctx, "notifications.attention.updated", item.userId, {
              itemId: item.id, state: next.state, level: next.level,
            });
            return true;
          });
          if (!claimed) continue;

          // Deliver escalated item to delegate marked "on behalf of" original person (only once claimed!).
          await options.notifySystem(ctx, {
            recipients: [delegateId],
            includeActor: true,
            app: item.app,
            category: notif?.category ?? "request",
            key: `escalate:${item.id}:delegate:${delegateId}`,
            title: notif?.title ?? { id: "notifications.attention.custom", params: { text: item.accountText ?? item.kind } },
            ...(notif?.body ? { body: notif.body } : {}),
            ...(notif?.link ? { link: notif.link } : {}),
            ...(notif?.resource ? { resource: notif.resource } : {}),
            urgency: "high",
            attention: {
              kind: item.kind,
              level: "P0",
              levelReason: `Escalated after ${periodMinutes * 2} minutes unhandled`,
              decision: item.decision,
              actions: trustedActions,
              requiresDetailReview: item.requiresDetailReview,
              ...(item.accountText ? { account: item.accountText } : {}),
              ...(item.factsJson ? { facts: parseJson<PendingChangeComputedFacts | undefined>(item.factsJson, undefined) } : {}),
              evidence: parseJson<AttentionEvidence[]>(item.evidenceJson, []),
              ...(item.effectJson ? { effect: parseJson<AttentionEffect | undefined>(item.effectJson, undefined) } : {}),
              secondLevelLinks: parseJson<AttentionSecondLevelLink[]>(item.secondLevelLinksJson, []),
              canUndo: item.canUndo,
              ...(item.provenanceJson ? { provenance: parseJson<PendingChangeProvenance | undefined>(item.provenanceJson, undefined) } : {}),
              ...(item.deadlineAt !== undefined ? { deadlineAt: item.deadlineAt } : {}),
              onBehalfOfUserId: item.userId,
            },
          });
          escalatedToDelegate += 1;
        }
      }

      return { repushed, escalatedToDelegate, wokenFromSnooze, expired };
    },

    async sweepEscalationsForCaller(context) {
      await requireAdmin(context);
      return this.sweepEscalations(context.workspace);
    },

    async sweepDigests(workspace) {
      if (!repository.listDigestPendingUsers) return { created: 0, itemsDigested: 0, mailed: 0 };
      const at = now();
      const pending = await repository.listDigestPendingUsers(workspace, 500);
      let created = 0;
      let itemsDigested = 0;
      let mailed = 0;
      const stopCache = new Map<string, boolean>();
      const isStopped = async (ws: string): Promise<boolean> => {
        const cached = stopCache.get(ws);
        if (cached !== undefined) return cached;
        const active = await options.emergencyStop?.()?.isActive(ws).catch(() => false) ?? false;
        stopCache.set(ws, active);
        return active;
      };

      for (const { workspaceId, userId } of pending) {
        if (await isStopped(workspaceId)) continue;
        const prefs = await loadPrefs(repository, workspaceId, userId);
        const digestTimes = parseJson<string[]>(prefs.digestTimesJson, [...DEFAULT_DIGEST_TIMES]);
        if (!digestTimes.length) continue;
        const avail = await availabilityOf(workspaceId, userId, at);
        const { date: localDate, minutes: nowMins } = localDateAndMinutes(at, avail.timeZone || "UTC");
        for (const rawSlot of digestTimes) {
          const slot = rawSlot.trim();
          const slotMins = parseSlotMinutes(slot);
          if (slotMins === undefined) continue;
          // 5-minute window paired with per-(user, localDate, slot) idempotency key ensures resilience against timer jitter without duplicates.
          if (nowMins < slotMins || nowMins >= slotMins + 5) continue;
          const slotKey = `digest:${userId}:${localDate}:${slot}`;
          const res = await this.buildDigest({
            ...systemContext(workspaceId),
            actor: { id: userId, name: userId, kind: "person" },
          }, slotKey);
          if (res.digestId && res.itemCount > 0) {
            created += 1;
            itemsDigested += res.itemCount;
            if (res.mailed) mailed += 1;
            break;
          }
        }
      }
      return { created, itemsDigested, mailed };
    },

    async buildDigest(context, slotKey?: string) {
      const userId = personOf(context);
      const at = now();
      const candidates = await repository.listDigestCandidates(context.workspace, userId);
      if (!candidates.length) return { itemCount: 0, mailed: false };
      const prefs = await loadPrefs(repository, context.workspace, userId);
      const hydrated = await hydrateItems(context.workspace, userId, candidates, "history");
      const summaryLines = hydrated.slice(0, 10).map((item) => `[${item.level}] ${item.title}`);

      const { told, ids } = await options.notifySystem(context, {
        recipients: [userId],
        includeActor: true,
        app: "notifications",
        category: "digest",
        key: slotKey ?? `digest:${userId}:${at}`,
        title: { id: "notifications.digest.title", params: { count: candidates.length } },
        body: { id: "notifications.digest.body", params: { summary: summaryLines.join(" · ") } },
        link: "/#/notifications",
        ...(prefs.digestMail ? { mail: {} } : {}),
        attention: {
          kind: "notifications.digest",
          level: "P3",
          decision: false,
          account: `Collected ${candidates.length} informational or collapsed items.`,
          evidence: hydrated.map((item) => ({ label: item.title, ...(item.link ? { link: item.link } : {}), status: "ok" as const })),
          canUndo: false,
        },
      }, { push: false });

      if (told.length === 0 || !ids[0]) {
        return { itemCount: 0, mailed: false };
      }

      await repository.atomically(async (store) => {
        for (const item of candidates) {
          await store.putAttentionItem({ ...item, digestedAt: at, updatedAt: at });
          await store.addAttentionHistory({
            workspaceId: item.workspaceId, id: randomUUID(), itemId: item.id, at, event: "digested",
            detailJson: JSON.stringify({ digestId: ids[0] }),
          });
        }
        await publishInbox(context, "notifications.attention.digest.created", userId, {
          digestId: ids[0], itemCount: candidates.length, mailed: prefs.digestMail,
        });
      });

      if (prefs.digestMail) {
        await tasks.enqueue(MAIL_SEND, { notification: ids[0] }, systemContext(context.workspace, context), {
          priority: "batch", idempotencyKey: `${MAIL_SEND}:digest:${ids[0]}`,
        }).catch(() => undefined);
      }

      return { digestId: ids[0], itemCount: candidates.length, mailed: prefs.digestMail };
    },

    async metrics(context, input) {
      await requireAdmin(context);
      const to = input.to ?? now();
      const from = input.from ?? (to - 30 * DAY_MS);
      const minGroupSize = await getMinimumGroupSize(options.minimumGroupSize?.(), context.workspace);
      const eventsList = await repository.listAttentionMetricEvents(context.workspace, {
        from, to, ...(input.departmentId ? { departmentId: input.departmentId } : {}), ...(input.kind ? { kind: input.kind } : {}),
      });

      const deptNames = new Map<string, string>();
      if (options.memberships?.listDepartments) {
        try {
          for (const d of await options.memberships.listDepartments(context.workspace)) deptNames.set(d.id, d.name);
        } catch (err) { log(err); }
      }

      // Group strictly by (departmentId, kind) — NEVER per-person (L.6 + S.1)!
      const buckets = new Map<string, { departmentId?: string; kind?: string; events: StoredAttentionMetricEvent[] }>();
      for (const ev of eventsList) {
        const deptKey = ev.departmentId ?? "__unassigned__";
        const key = `${deptKey}\0${ev.kind}`;
        const bucket = buckets.get(key) ?? {
          ...(ev.departmentId ? { departmentId: ev.departmentId } : {}),
          kind: ev.kind,
          events: [],
        };
        bucket.events.push(ev);
        buckets.set(key, bucket);
      }

      // Compute raw groups with S.1 suppression check + complementary suppression across sibling groups.
      const daySpan = Math.max(1, Math.ceil((to - from) / DAY_MS));
      const overallUserIds = new Set<string>(eventsList.map((e) => e.userId));
      const rawGroups: {
        departmentId?: string;
        departmentName?: string;
        kind?: string;
        userIds: Set<string>;
        headcount: number;
        values: AttentionMetricsValues;
      }[] = [];

      for (const bucket of buckets.values()) {
        const distinctUsers = new Set(bucket.events.map((e) => e.userId));
        const headcount = distinctUsers.size;
        const created = bucket.events.filter((e) => e.eventType === "created");
        const decided = bucket.events.filter((e) => e.eventType === "decided");
        const ignoredOrSnoozed = bucket.events.filter((e) => e.eventType === "snoozed" || e.eventType === "dismissed" || e.eventType === "expired");
        const escalated = bucket.events.filter((e) => e.eventType === "escalated");
        const p0Created = created.filter((e) => e.level === "P0");

        const decisionTimes = decided.map((e) => e.timeToDecisionMs).filter((t): t is number => typeof t === "number");
        const avgTimeToDecisionMs = decisionTimes.length
          ? Math.round(decisionTimes.reduce((s, v) => s + v, 0) / decisionTimes.length)
          : null;
        const decidedFromCardShare = decided.length
          ? Number((decided.filter((e) => e.decidedVia === "card").length / decided.length).toFixed(4))
          : 0;
        const openedBeforeDecideShare = decided.length
          ? Number((decided.filter((e) => e.openedBeforeDecide).length / decided.length).toFixed(4))
          : 0;
        const totalOutcomes = Math.max(1, created.length || (decided.length + ignoredOrSnoozed.length));
        const ignoredSnoozedExpiredShare = Number(Math.min(1, ignoredOrSnoozed.length / totalOutcomes).toFixed(4));
        const p0PerPersonPerDay = headcount > 0 ? Number((p0Created.length / (headcount * daySpan)).toFixed(4)) : 0;
        const escalationRate = p0Created.length > 0 ? Number(Math.min(1, escalated.length / p0Created.length).toFixed(4)) : 0;

        rawGroups.push({
          ...(bucket.departmentId ? { departmentId: bucket.departmentId, departmentName: deptNames.get(bucket.departmentId) ?? bucket.departmentId } : {}),
          ...(bucket.kind ? { kind: bucket.kind } : {}),
          userIds: distinctUsers,
          headcount,
          values: {
            count: created.length || bucket.events.length,
            avgTimeToDecisionMs,
            decidedFromCardShare,
            openedBeforeDecideShare,
            ignoredSnoozedExpiredShare,
            p0PerPersonPerDay,
            escalationRate,
          },
        });
      }

      // Apply S.1 suppression and complementary suppression so subtracting groups cannot reveal small cohorts.
      const suppressedRows = applyComplementarySuppression<AttentionMetricsGroup>(
        overallUserIds,
        minGroupSize,
        rawGroups.map((g) => {
          const checked = suppressSmallGroup(g.headcount, minGroupSize, { metrics: g.values });
          const base = {
            ...(g.departmentId ? { departmentId: g.departmentId, departmentName: g.departmentName } : {}),
            ...(g.kind ? { kind: g.kind } : {}),
            headcount: checked.headcount,
          };
          const row: AttentionMetricsGroup = checked.suppressed
            ? { ...base, suppressed: true, suppressedReason: checked.message }
            : { ...base, suppressed: false, metrics: checked.metrics };
          return {
            row,
            userIds: g.userIds,
            suppress: (): AttentionMetricsGroup => ({
              ...base,
              suppressed: true,
              suppressedReason: smallGroupMessage(minGroupSize),
            }),
          };
        }),
      );

      return { minimumGroupSize: minGroupSize, from, to, groups: suppressedRows };
    },

    async guardrailSummary(input) {
      const to = input.to ?? now();
      const from = Math.min(input.from, to);
      const minGroupSize = await getMinimumGroupSize(options.minimumGroupSize?.(), input.workspace);
      const rawEvents = await repository.listAttentionMetricEvents(input.workspace, { from, to });
      const deptFilter = input.departmentIds && input.departmentIds.length > 0 ? new Set(input.departmentIds) : undefined;
      const scoped = deptFilter
        ? rawEvents.filter((ev) => ev.departmentId !== undefined && deptFilter.has(ev.departmentId))
        : rawEvents;
      if (scoped.length === 0) return undefined;
      const distinctUsers = new Set(scoped.map((ev) => ev.userId));
      // S.1 cohort floor: never expose aggregate attention metrics below the minimum group size.
      if (distinctUsers.size < minGroupSize) return undefined;
      const daySpan = Math.max(1, (to - from) / DAY_MS);
      const created = scoped.filter((ev) => ev.eventType === "created");
      const decided = scoped.filter((ev) => ev.eventType === "decided");
      const ignoredOrSnoozed = scoped.filter((ev) => ev.eventType === "snoozed" || ev.eventType === "dismissed" || ev.eventType === "expired");
      const escalated = scoped.filter((ev) => ev.eventType === "escalated");
      const p0Created = created.filter((ev) => ev.level === "P0");
      const decisionTimes = decided.map((ev) => ev.timeToDecisionMs).filter((t): t is number => typeof t === "number");
      const avgTimeToDecisionMs = decisionTimes.length
        ? Math.round(decisionTimes.reduce((s, v) => s + v, 0) / decisionTimes.length)
        : null;
      const cardConfirmRate = decided.length
        ? Number((decided.filter((ev) => ev.decidedVia === "card").length / decided.length).toFixed(4))
        : null;
      const detailOpenRate = decided.length
        ? Number((decided.filter((ev) => ev.openedBeforeDecide).length / decided.length).toFixed(4))
        : null;
      const escalationRate = p0Created.length > 0
        ? Number(Math.min(1, escalated.length / p0Created.length).toFixed(4))
        : 0;
      const totalOutcomes = Math.max(1, created.length || (decided.length + ignoredOrSnoozed.length));
      return {
        p0PerPersonPerDay: Number((p0Created.length / (distinctUsers.size * daySpan)).toFixed(4)),
        discardRate: Number(Math.min(1, ignoredOrSnoozed.length / totalOutcomes).toFixed(4)),
        avgTimeToDecisionMs,
        cardConfirmRate,
        escalationRate,
        detailOpenRate,
        sampleCount: created.length || scoped.length,
      };
    },

    async capAlerts(context, input = {}) {
      await requireAdmin(context);
      const rows = await repository.listP0CapAlerts(context.workspace, input);
      return rows.map((row) => ({
        id: row.id,
        workspaceId: row.workspaceId,
        day: row.day,
        p0Count: row.p0Count,
        cap: row.cap,
        topKinds: parseJson<string[]>(row.topKindsJson, []),
        createdAt: row.createdAt,
        ...(row.acknowledgedAt !== undefined ? { acknowledgedAt: row.acknowledgedAt } : {}),
        ...(row.acknowledgedBy ? { acknowledgedBy: row.acknowledgedBy } : {}),
      }));
    },

    async acknowledgeCapAlert(context, id) {
      await requireAdmin(context);
      const updated = await repository.acknowledgeP0CapAlert(context.workspace, id, context.actor.id, now());
      if (!updated) throw new WorkspaceError("not_found", "No such P0 cap alert.");
      return {
        id: updated.id,
        workspaceId: updated.workspaceId,
        day: updated.day,
        p0Count: updated.p0Count,
        cap: updated.cap,
        topKinds: parseJson<string[]>(updated.topKindsJson, []),
        createdAt: updated.createdAt,
        ...(updated.acknowledgedAt !== undefined ? { acknowledgedAt: updated.acknowledgedAt } : {}),
        ...(updated.acknowledgedBy ? { acknowledgedBy: updated.acknowledgedBy } : {}),
      };
    },

    async recordReaction(workspace, userId, kind, reaction) {
      const at = now();
      await repository.atomically(async (store) => {
        await adjustKindReaction(store, workspace, userId, kind, reaction, at);
      });
    },
  };
}

/* ---- Attention capabilities (HTTP, MCP, CLI, and Flows) ---- */

const all = { version: 1, module: "notifications", channels: ["http", "mcp", "cli", "automation"], execution: "inline" } as const;
const query = { ...all, kind: "query", effect: "none", idempotent: true, openWorld: false, requires: { scopes: ["read"] } } as const;
const command = { ...all, kind: "command", effect: "write", openWorld: false, requires: { scopes: ["write"] } } as const;
const obj = (properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema & { type: "object" } => ({
  type: "object", additionalProperties: false, required, properties,
});

const preferencesSchema: JsonSchema = {
  type: "object",
  required: ["allowP0OutsideHours", "cardCollapseSeconds", "desktopKinds", "digestTimes", "digestMail", "mutedKinds", "kindAdjustments"],
  properties: {
    allowP0OutsideHours: { type: "boolean" },
    cardCollapseSeconds: { type: "integer" },
    desktopKinds: { type: "array", items: { type: "string" } },
    digestTimes: { type: "array", items: { type: "string" } },
    digestMail: { type: "boolean" },
    mutedKinds: { type: "array", items: { type: "string" } },
    kindAdjustments: { type: "object", additionalProperties: true },
    delegateUserId: { type: "string" },
    delegateUserName: { type: "string" },
    updatedAt: { type: "number" },
  },
};

const p0CapAlertSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspaceId", "day", "p0Count", "cap", "topKinds", "createdAt"],
  properties: {
    id: { type: "string" },
    workspaceId: { type: "string" },
    day: { type: "string" },
    p0Count: { type: "integer" },
    cap: { type: "integer" },
    topKinds: { type: "array", items: { type: "string" } },
    createdAt: { type: "number" },
    acknowledgedAt: { type: "number" },
    acknowledgedBy: { type: "string" },
  },
};

export function attentionCapabilities(engine: AttentionEngine): Capability[] {
  const define = <Input>(definition: CapabilityDefinition, run: Capability<Input>["run"]): Capability => ({ definition, run }) as Capability;
  return [
    define<Parameters<AttentionEngine["list"]>[1]>({
      ...query,
      id: "notifications.attention.list",
      acts: [{ act: "read", resource: "notifications.attention" }],
      description: "Lists the caller's attention items newest first. To do includes only pending decisions and tasks, ordered by priority (P0 to P3) then newest first. Supports status, kind and level filters.",
      input: obj({
        status: { type: "string", enum: ["todo", "done", "all", "unread", "dismissed"], description: "All (default), unread, to-do and done omit dismissed items. Use dismissed to list them separately." },
        kind: { type: "string", description: "Filter by declared attention kind id." },
        level: { type: "string", enum: [...attentionLevels], description: "Filter by priority level P0 through P3." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Page size (default 30)." },
        before: { type: "string", description: "Cursor item id returned as next from a previous call." },
      }),
      output: {
        type: "object",
        required: ["items", "unread"],
        properties: {
          items: { type: "array", items: attentionItemViewSchema },
          unread: { type: "integer" },
          next: { type: "string" },
        },
      },
    }, (input, ctx) => engine.list(ctx, input)),

    define<{ id: string }>({
      ...query,
      id: "notifications.attention.get",
      acts: [{ act: "read", resource: "notifications.attention" }],
      description: "Reads one full attention item with its computed facts, evidence, effect, provenance, actions, second-level links, and immutable item history for the shared Detail Panel.",
      input: obj({ id: { type: "string", minLength: 1, description: "Attention item id." } }, ["id"]),
      output: {
        type: "object",
        required: ["item", "history"],
        properties: {
          item: attentionItemViewSchema,
          history: { type: "array", items: attentionHistoryEntrySchema },
        },
      },
    }, (input, ctx) => engine.get(ctx, input.id)),

    define({
      ...query,
      id: "notifications.attention.nextcard",
      acts: [{ act: "read", resource: "notifications.attention" }],
      description: "Evaluates Calendar working hours, active meetings, focus time, OOO status, and the single-card pacing invariant to return at most ONE attention card (P0 immediately, or highest-priority P1/P2 only when free).",
      input: obj({}),
      output: {
        type: "object",
        required: ["busy", "waitingCount", "p0DailyUsed", "p0DailyCap", "p0CapBreached", "cardCollapseSeconds"],
        properties: {
          item: attentionItemViewSchema,
          cardsOff: { type: "boolean", description: "True when the organization turned cards off: nothing is shown as one." },
          busy: { type: "boolean" },
          busyReason: { type: "string", enum: [...attentionBusyReasons] },
          waitingCount: { type: "integer" },
          p0DailyUsed: { type: "integer" },
          p0DailyCap: { type: "integer" },
          p0CapBreached: { type: "boolean" },
          cardCollapseSeconds: { type: "integer" },
        },
      },
    }, (_input, ctx) => engine.nextCard(ctx)),

    define<{ id: string }>({
      ...command,
      id: "notifications.attention.present",
      idempotent: true,
      acts: [{ act: "edit", resource: "notifications.attention" }],
      description: "Marks an attention item as currently presented on the bottom-right single card so pacing knows a card is active and records the presentation timestamp in item history.",
      input: obj({ id: { type: "string", minLength: 1, description: "Attention item id." } }, ["id"]),
      output: attentionItemViewSchema,
    }, (input, ctx) => engine.present(ctx, input.id)),

    define<{ id: string }>({
      ...command,
      id: "notifications.attention.collapse",
      idempotent: true,
      acts: [{ act: "edit", resource: "notifications.attention" }],
      description: "Collapses an untouched P1 or P2 attention card back into the Bell without marking it seen after the collapse timeout; refuses P0 items which stay until handled.",
      input: obj({ id: { type: "string", minLength: 1, description: "Attention item id." } }, ["id"]),
      output: attentionItemViewSchema,
    }, (input, ctx) => engine.collapse(ctx, input.id)),

    define<{ id: string }>({
      ...command,
      id: "notifications.attention.open",
      idempotent: true,
      acts: [{ act: "edit", resource: "notifications.attention" }],
      description: "Records that the caller opened the shared Detail Panel for an attention item, transitioning it to seen and unlocking any high-impact detail-review confirmation gate.",
      input: obj({ id: { type: "string", minLength: 1, description: "Attention item id." } }, ["id"]),
      output: attentionItemViewSchema,
    }, (input, ctx) => engine.open(ctx, input.id)),

    define<{ id: string; actionId: string; via: AttentionDecidedVia; note?: string; delegateUserId?: string }>({
      ...command,
      id: "notifications.attention.act",
      idempotent: false,
      acts: [{ act: "respond", resource: "notifications.attention" }],
      description: "Executes an action on an attention item (confirm, approve, decline, discard, ask_changes, hand_over, or declared capability action), enforces the detail-review gate on card actions, syncs Bell/Card/Panel live, and records decision metrics.",
      input: obj({
        id: { type: "string", minLength: 1, description: "Attention item id." },
        actionId: { type: "string", minLength: 1, maxLength: 64, description: "Action id from item.actions, or built-in ask_changes / hand_over." },
        via: { type: "string", enum: [...attentionDecidedVias], description: "Surface where the decision was made: card, panel, bell, push, or app." },
        note: { type: "string", maxLength: 2000, description: "Optional revision note for ask_changes or hand-over context." },
        delegateUserId: { type: "string", maxLength: 128, description: "Target user id when handing over an item." },
      }, ["id", "actionId", "via"]),
      output: {
        type: "object",
        required: ["item"],
        properties: {
          item: attentionItemViewSchema,
          result: { description: "Optional answer returned by the underlying executed capability." },
        },
      },
    }, (input, ctx) => engine.act(ctx, input)),

    define<{ id: string; until: number }>({
      ...command,
      id: "notifications.attention.snooze",
      idempotent: true,
      acts: [{ act: "edit", resource: "notifications.attention" }],
      description: "Snoozes an attention item until a future epoch millisecond timestamp, updating the active Card and Bell immediately and feeding personal reaction-based priority tuning.",
      input: obj({
        id: { type: "string", minLength: 1, description: "Attention item id." },
        until: { type: "integer", minimum: 1, description: "Future instant in Unix milliseconds when the item should return." },
      }, ["id", "until"]),
      output: attentionItemViewSchema,
    }, (input, ctx) => engine.snooze(ctx, input)),

    define<{ id: string }>({
      ...command,
      id: "notifications.attention.dismiss",
      idempotent: true,
      acts: [{ act: "edit", resource: "notifications.attention" }],
      description: "Dismisses an attention item, marks its notification read, removes it from the active card and to-do list, and records the reaction for personal priority tuning.",
      input: obj({ id: { type: "string", minLength: 1, description: "Attention item id." } }, ["id"]),
      output: attentionItemViewSchema,
    }, (input, ctx) => engine.dismiss(ctx, input)),

    define<{ id: string }>({
      ...command,
      id: "notifications.attention.restore",
      idempotent: true,
      acts: [{ act: "edit", resource: "notifications.attention" }],
      description: "Restores a dismissed item to the caller's inbox as read without presenting its card again. Expired items return to Done.",
      input: obj({ id: { type: "string", minLength: 1, description: "Dismissed attention item id." } }, ["id"]),
      output: attentionItemViewSchema,
    }, (input, ctx) => engine.restore(ctx, input)),

    define<{ kind: string; itemId?: string }>({
      ...command,
      id: "notifications.attention.mutekind",
      idempotent: true,
      acts: [{ act: "edit", resource: "notifications.attention" }],
      description: "Implements 'Stop suggesting this kind': lowers the named attention kind to P3/digest-only for the caller, optionally dismisses the triggering item, and returns updated attention preferences.",
      input: obj({
        kind: { type: "string", minLength: 1, maxLength: 128, description: "Declared attention kind id to mute." },
        itemId: { type: "string", minLength: 1, description: "Optional current item id to dismiss simultaneously." },
      }, ["kind"]),
      output: preferencesSchema,
    }, (input, ctx) => engine.muteKind(ctx, input)),

    define({
      ...query,
      id: "notifications.attention.preferences.get",
      acts: [{ act: "read", resource: "notifications.preference" }],
      description: "Reads the caller's Part K attention preferences: P0 outside working hours switch, card collapse timeout, desktop kinds, digest schedule and mail switch, muted kinds, reaction adjustments, and personal away delegate.",
      input: obj({}),
      output: preferencesSchema,
    }, (_input, ctx) => engine.preferences(ctx)),

    define<{
      allowP0OutsideHours?: boolean;
      cardCollapseSeconds?: number;
      desktopKinds?: string[];
      digestTimes?: string[];
      digestMail?: boolean;
      mutedKinds?: string[];
      delegateUserId?: string | null;
    }>({
      ...command,
      id: "notifications.attention.preferences.update",
      idempotent: true,
      acts: [{ act: "edit", resource: "notifications.preference" }],
      description: "Updates the caller's Part K attention preferences including P0 outside-hours permission, card collapse seconds, digest schedule, muted kinds, and personal away delegate.",
      input: obj({
        allowP0OutsideHours: { type: "boolean", description: "Whether P0 items may interrupt outside working hours." },
        cardCollapseSeconds: { type: "integer", minimum: 5, maximum: 300, description: "Seconds before an untouched P1/P2 card collapses into Bell (default 30)." },
        desktopKinds: { type: "array", items: { type: "string" }, description: "Extra kinds beyond P0 that send desktop notifications." },
        digestTimes: { type: "array", items: { type: "string" }, description: "Local HH:MM times to assemble digests." },
        digestMail: { type: "boolean", description: "Whether digests are also delivered by mail." },
        mutedKinds: { type: "array", items: { type: "string" }, description: "Attention kinds downgraded to digest-only." },
        delegateUserId: { type: ["string", "null"], description: "Member user id who receives escalated or OOO items on your behalf, or null to clear." },
      }),
      output: preferencesSchema,
    }, (input, ctx) => engine.updatePreferences(ctx, input)),

    define({
      ...command,
      id: "notifications.attention.create",
      idempotent: false,
      acts: [{ act: "create", resource: "notifications.attention" }],
      description: "Creates a structured Part K attention item with declared kind, priority level (enforcing outside-content provenance caps and P0 daily cap), computed facts, evidence, provenance, and actions.",
      input: obj({
        recipients: { type: "array", items: { type: "string" }, description: "Recipient user ids (defaults to caller; other recipients require administrator role)." },
        app: { type: "string", description: "Owning app name (defaults to kind prefix)." },
        kind: { type: "string", minLength: 1, maxLength: 128, description: "Declared attention kind id." },
        title: { type: "string", minLength: 1, maxLength: 500, description: "One-line summary shown in Bell, Card, and Detail Panel." },
        body: { type: "string", maxLength: 2000, description: "Optional second-line detail." },
        link: { type: "string", maxLength: 500, description: "Optional destination route." },
        level: { type: "string", enum: [...attentionLevels], description: "Requested priority level (clamped +-1 and provenance-capped)." },
        levelReason: { type: "string", maxLength: 500, description: "Reason explaining the priority level." },
        decision: { type: "boolean", description: "Whether clicking the item opens the Detail Panel for a decision." },
        actions: { type: "array", items: attentionActionSchema, description: "Action buttons bound to capabilities and fingerprints." },
        requiresDetailReview: { type: "boolean", description: "When true, card confirmation is refused until details are opened." },
        account: { type: "string", maxLength: 4000, description: "Secretary's account shown in the Detail Panel." },
        facts: pendingChangeComputedFactsSchema,
        evidence: { type: "array", items: attentionEvidenceSchema },
        effect: attentionEffectSchema,
        secondLevelLinks: { type: "array", items: attentionSecondLevelLinkSchema },
        canUndo: { type: "boolean", description: "Whether the action offers Undo in the confirmation snackbar." },
        provenance: pendingChangeProvenanceSchema,
        deadlineAt: { type: "integer", description: "Optional deadline timestamp in Unix milliseconds." },
        expiresAt: { type: "integer", description: "Optional expiration timestamp in Unix milliseconds." },
        key: { type: "string", maxLength: 200, description: "Optional idempotent deduplication key." },
        delegateUserId: { type: "string", description: "Optional explicit delegate user id for escalation." },
        onBehalfOfUserId: { type: "string", description: "Optional original owner user id when acting on behalf of someone." },
      }, ["kind", "title"]),
      output: {
        type: "object",
        required: ["ids", "items"],
        properties: {
          ids: { type: "array", items: { type: "string" } },
          items: { type: "array", items: attentionItemViewSchema },
        },
      },
    }, (input, ctx) => engine.createItem(ctx, input as Parameters<AttentionEngine["createItem"]>[1])),

    define({
      ...command,
      id: "notifications.attention.digest",
      idempotent: false,
      acts: [{ act: "notify", resource: "notifications.attention" }],
      description: "Collects the caller's undigested P3 informational items and collapsed-unseen items into a single digest entry in the Bell and optionally sends it by mail.",
      input: obj({}),
      output: {
        type: "object",
        required: ["itemCount", "mailed"],
        properties: {
          digestId: { type: "string" },
          itemCount: { type: "integer" },
          mailed: { type: "boolean" },
        },
      },
    }, (_input, ctx) => engine.buildDigest(ctx)),

    define({
      ...query,
      id: "notifications.attention.kinds",
      acts: [{ act: "read", resource: "notifications.attention" }],
      description: "Lists every module-declared attention kind with its default priority level, decision flag, P0 criteria, and description for personal desktop settings and organization attention tuning.",
      input: obj({}),
      output: {
        type: "object",
        required: ["kinds"],
        properties: {
          kinds: {
            type: "array",
            items: {
              type: "object",
              required: ["id", "defaultLevel", "decision", "p0Criteria", "description"],
              properties: {
                id: { type: "string" },
                defaultLevel: { type: "string", enum: [...attentionLevels] },
                decision: { type: "boolean" },
                defaultActions: { type: "array", items: { type: "string" } },
                p0Criteria: { type: "string" },
                description: { type: "string" },
              },
            },
          },
        },
      },
    }, async () => ({
      kinds: engine.declaredKinds().sort((a, b) => a.id.localeCompare(b.id)),
    })),

    define({
      ...command,
      id: "notifications.attention.sweep",
      idempotent: true,
      administrative: true,
      channels: ["http", "cli"],
      leftOut: administrationLeftOut,
      acts: [{ act: "edit", resource: "notifications.attention" }],
      description: "Runs the P0 escalation and snooze sweeper for the caller's organization: wakes elapsed snoozes, expires lapsed items, re-pushes unhandled P0s after the first period, and escalates to delegates after the second period.",
      input: obj({}),
      output: {
        type: "object",
        required: ["repushed", "escalatedToDelegate", "wokenFromSnooze", "expired"],
        properties: {
          repushed: { type: "integer" },
          escalatedToDelegate: { type: "integer" },
          wokenFromSnooze: { type: "integer" },
          expired: { type: "integer" },
        },
      },
    }, (_input, ctx) => engine.sweepEscalationsForCaller(ctx)),

    define<{ from?: number; to?: number; departmentId?: string; kind?: string }>({
      ...query,
      id: "notifications.attention.metrics",
      administrative: true,
      channels: ["http", "cli"],
      leftOut: administrationLeftOut,
      acts: [{ act: "read", resource: "notifications.attention" }],
      description: "Returns aggregate-only K.9 attention measures per department and kind (time to decision, card decision share, opened-before-deciding share, ignored/snoozed/expired share, P0s per person per day, escalation rate). Strictly enforces S.1 minimum group size and L.6 (never queries by individual person).",
      input: obj({
        from: { type: "integer", description: "Window start in Unix milliseconds (defaults to 30 days ago)." },
        to: { type: "integer", description: "Window end in Unix milliseconds (defaults to now)." },
        departmentId: { type: "string", description: "Optional department filter (subject to minimum group size suppression)." },
        kind: { type: "string", description: "Optional attention kind filter (subject to minimum group size suppression)." },
      }),
      output: {
        type: "object",
        required: ["minimumGroupSize", "from", "to", "groups"],
        properties: {
          minimumGroupSize: { type: "integer" },
          from: { type: "integer" },
          to: { type: "integer" },
          groups: {
            type: "array",
            items: {
              type: "object",
              required: ["headcount", "suppressed"],
              properties: {
                departmentId: { type: "string" },
                departmentName: { type: "string" },
                kind: { type: "string" },
                headcount: { type: "integer" },
                suppressed: { type: "boolean" },
                suppressedReason: { type: "string" },
                metrics: {
                  type: "object",
                  required: ["count", "avgTimeToDecisionMs", "decidedFromCardShare", "openedBeforeDecideShare", "ignoredSnoozedExpiredShare", "p0PerPersonPerDay", "escalationRate"],
                  properties: {
                    count: { type: "integer" },
                    avgTimeToDecisionMs: { type: ["integer", "null"] },
                    decidedFromCardShare: { type: "number" },
                    openedBeforeDecideShare: { type: "number" },
                    ignoredSnoozedExpiredShare: { type: "number" },
                    p0PerPersonPerDay: { type: "number" },
                    escalationRate: { type: "number" },
                  },
                },
              },
            },
          },
        },
      },
    }, (input, ctx) => engine.metrics(ctx, input)),

    define<{ unacknowledgedOnly?: boolean; limit?: number }>({
      ...query,
      id: "notifications.attention.capalerts",
      administrative: true,
      channels: ["http", "cli"],
      leftOut: administrationLeftOut,
      acts: [{ act: "read", resource: "notifications.attention" }],
      description: "Lists P0 daily cap breach tuning alerts for organization administrators so they can see which attention kinds are causing interruption fatigue and tighten P0 criteria.",
      input: obj({
        unacknowledgedOnly: { type: "boolean", description: "Only show unacknowledged P0 cap alerts." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of alerts to return." },
      }),
      output: { type: "array", items: p0CapAlertSchema },
    }, (input, ctx) => engine.capAlerts(ctx, input)),

    define<{ id: string }>({
      ...command,
      id: "notifications.attention.capalert.ack",
      idempotent: true,
      administrative: true,
      channels: ["http", "cli"],
      leftOut: administrationLeftOut,
      acts: [{ act: "edit", resource: "notifications.attention" }],
      description: "Acknowledges a P0 daily cap tuning alert as an organization administrator after reviewing or tightening P0 criteria.",
      input: obj({ id: { type: "string", minLength: 1, description: "P0 cap alert id." } }, ["id"]),
      output: p0CapAlertSchema,
    }, (input, ctx) => engine.acknowledgeCapAlert(ctx, input.id)),
  ];
}

export { attentionStates, administrationLeftOut };
