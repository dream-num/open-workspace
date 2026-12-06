import type { AttentionDecidedVia, AttentionLevel, AttentionState } from "@open-workspace/core/attention";
import type {
  AttentionMetricEventType,
  StoredAttentionHistory,
  StoredAttentionItem,
  StoredAttentionMetricEvent,
  StoredAttentionPreferences,
  StoredP0CapAlert,
} from "@open-workspace/notifications-server/repository";
import type { Migration } from "./migration.ts";

/*
 * BP62: Part K Unified Attention Pacing, Bell/Card/Detail Panel, Escalation, Digest, P0 Cap Alerts,
 * and K.9 Aggregate Attention Metrics (migrations 655–659, strictly additive).
 * Every table carries transitive ON DELETE CASCADE from `workspaces(id)`.
 */

const migration655 = (big: string) => `
  CREATE TABLE notifications_attention_items (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    app TEXT NOT NULL,
    kind TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('P0', 'P1', 'P2', 'P3')),
    base_level TEXT NOT NULL CHECK (base_level IN ('P0', 'P1', 'P2', 'P3')),
    level_reason TEXT,
    decision INTEGER NOT NULL DEFAULT 0,
    state TEXT NOT NULL CHECK (state IN ('new', 'presented', 'seen', 'decided', 'snoozed', 'dismissed', 'expired')),
    snooze_until ${big},
    deadline_at ${big},
    actions_json TEXT NOT NULL DEFAULT '[]',
    requires_detail_review INTEGER NOT NULL DEFAULT 0,
    account_text TEXT,
    facts_json TEXT,
    evidence_json TEXT,
    effect_json TEXT,
    second_level_links_json TEXT,
    can_undo INTEGER NOT NULL DEFAULT 0,
    provenance_json TEXT,
    escalated_count INTEGER NOT NULL DEFAULT 0,
    last_escalated_at ${big},
    delegate_user_id TEXT,
    on_behalf_of_user_id TEXT,
    decided_via TEXT CHECK (decided_via IS NULL OR decided_via IN ('card', 'panel', 'bell', 'push', 'app')),
    decided_action TEXT,
    decided_at ${big},
    opened_at ${big},
    presented_at ${big},
    collapsed_at ${big},
    digested_at ${big},
    popup_suppressed INTEGER NOT NULL DEFAULT 0,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX notifications_attention_user_state ON notifications_attention_items (workspace_id, user_id, state, level, created_at DESC);
  CREATE INDEX notifications_attention_escalation ON notifications_attention_items (workspace_id, level, state, last_escalated_at);
  CREATE INDEX notifications_attention_snooze ON notifications_attention_items (workspace_id, state, snooze_until);
  CREATE INDEX notifications_attention_p0_day ON notifications_attention_items (workspace_id, user_id, level, created_at);
`;

const migration656 = (big: string) => `
  CREATE TABLE notifications_attention_history (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    at ${big} NOT NULL,
    event TEXT NOT NULL,
    actor_id TEXT,
    actor_name TEXT,
    via TEXT,
    detail_json TEXT,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, item_id) REFERENCES notifications_attention_items (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX notifications_attention_history_item ON notifications_attention_history (workspace_id, item_id, at ASC);
`;

const migration657 = (big: string) => `
  CREATE TABLE notifications_attention_preferences (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    allow_p0_outside_hours INTEGER NOT NULL DEFAULT 1,
    card_collapse_seconds INTEGER NOT NULL DEFAULT 30,
    desktop_kinds_json TEXT NOT NULL DEFAULT '[]',
    digest_times_json TEXT NOT NULL DEFAULT '["09:00","17:00"]',
    digest_mail INTEGER NOT NULL DEFAULT 0,
    muted_kinds_json TEXT NOT NULL DEFAULT '[]',
    kind_adjustments_json TEXT NOT NULL DEFAULT '{}',
    delegate_user_id TEXT,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, user_id)
  );
`;

const migration658 = (big: string) => `
  CREATE TABLE notifications_attention_metrics_events (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    department_id TEXT,
    kind TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('P0', 'P1', 'P2', 'P3')),
    event_type TEXT NOT NULL CHECK (event_type IN ('created', 'presented', 'opened', 'decided', 'snoozed', 'dismissed', 'expired', 'escalated')),
    decided_via TEXT,
    opened_before_decide INTEGER NOT NULL DEFAULT 0,
    time_to_decision_ms ${big},
    day TEXT NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX notifications_attention_metrics_dept ON notifications_attention_metrics_events (workspace_id, department_id, kind, at);
  CREATE INDEX notifications_attention_metrics_day ON notifications_attention_metrics_events (workspace_id, at, kind);
`;

const migration659 = (big: string) => `
  CREATE TABLE notifications_p0_cap_alerts (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    day TEXT NOT NULL,
    user_key TEXT NOT NULL,
    p0_count INTEGER NOT NULL,
    cap INTEGER NOT NULL,
    top_kinds_json TEXT NOT NULL DEFAULT '[]',
    created_at ${big} NOT NULL,
    acknowledged_at ${big},
    acknowledged_by TEXT,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, day, user_key)
  );
  CREATE INDEX notifications_p0_cap_alerts_ws ON notifications_p0_cap_alerts (workspace_id, created_at DESC);
`;

export const attentionMigrations: Migration[] = [
  { id: 655, name: "notifications: unified attention items table (BP62 Part K)", sqlite: migration655("INTEGER"), postgres: migration655("BIGINT") },
  { id: 656, name: "notifications: attention item history timeline (BP62 Part K)", sqlite: migration656("INTEGER"), postgres: migration656("BIGINT") },
  { id: 657, name: "notifications: personal attention preferences and reaction tuning (BP62 Part K)", sqlite: migration657("INTEGER"), postgres: migration657("BIGINT") },
  { id: 658, name: "notifications: aggregate attention metrics events (BP62 Part K.9)", sqlite: migration658("INTEGER"), postgres: migration658("BIGINT") },
  { id: 659, name: "notifications: P0 daily cap tuning alerts for administrators (BP62 Part K.3)", sqlite: migration659("INTEGER"), postgres: migration659("BIGINT") },
];

export const attentionTables = [
  "notifications_attention_items",
  "notifications_attention_history",
  "notifications_attention_preferences",
  "notifications_attention_metrics_events",
  "notifications_p0_cap_alerts",
] as const;

const num = (v: number | string | null | undefined) => (v === null || v === undefined ? undefined : Number(v));

export const attentionItemColumns = [
  "workspace_id", "id", "user_id", "app", "kind", "level", "base_level", "level_reason",
  "decision", "state", "snooze_until", "deadline_at", "actions_json", "requires_detail_review",
  "account_text", "facts_json", "evidence_json", "effect_json", "second_level_links_json",
  "can_undo", "provenance_json", "escalated_count", "last_escalated_at",
  "delegate_user_id", "on_behalf_of_user_id", "decided_via", "decided_action", "decided_at",
  "opened_at", "presented_at", "collapsed_at", "digested_at", "popup_suppressed",
  "created_at", "updated_at",
] as const;

export interface AttentionItemRow {
  workspace_id: string;
  id: string;
  user_id: string;
  app: string;
  kind: string;
  level: string;
  base_level: string;
  level_reason: string | null;
  decision: number | string | boolean;
  state: string;
  snooze_until: number | string | null;
  deadline_at: number | string | null;
  actions_json: string;
  requires_detail_review: number | string | boolean;
  account_text: string | null;
  facts_json: string | null;
  evidence_json: string | null;
  effect_json: string | null;
  second_level_links_json: string | null;
  can_undo: number | string | boolean;
  provenance_json: string | null;
  escalated_count: number | string;
  last_escalated_at: number | string | null;
  delegate_user_id: string | null;
  on_behalf_of_user_id: string | null;
  decided_via: string | null;
  decided_action: string | null;
  decided_at: number | string | null;
  opened_at: number | string | null;
  presented_at: number | string | null;
  collapsed_at: number | string | null;
  digested_at: number | string | null;
  popup_suppressed: number | string | boolean;
  created_at: number | string;
  updated_at: number | string;
}

export const attentionItemValues = (r: StoredAttentionItem): unknown[] => [
  r.workspaceId, r.id, r.userId, r.app, r.kind, r.level, r.baseLevel, r.levelReason ?? null,
  r.decision ? 1 : 0, r.state, r.snoozeUntil ?? null, r.deadlineAt ?? null, r.actionsJson, r.requiresDetailReview ? 1 : 0,
  r.accountText ?? null, r.factsJson ?? null, r.evidenceJson ?? null, r.effectJson ?? null, r.secondLevelLinksJson ?? null,
  r.canUndo ? 1 : 0, r.provenanceJson ?? null, r.escalatedCount, r.lastEscalatedAt ?? null,
  r.delegateUserId ?? null, r.onBehalfOfUserId ?? null, r.decidedVia ?? null, r.decidedAction ?? null, r.decidedAt ?? null,
  r.openedAt ?? null, r.presentedAt ?? null, r.collapsedAt ?? null, r.digestedAt ?? null, r.popupSuppressed ? 1 : 0,
  r.createdAt, r.updatedAt,
];

export const attentionItemFromRow = (row: AttentionItemRow): StoredAttentionItem => ({
  workspaceId: row.workspace_id,
  id: row.id,
  userId: row.user_id,
  app: row.app,
  kind: row.kind,
  level: row.level as AttentionLevel,
  baseLevel: row.base_level as AttentionLevel,
  ...(row.level_reason !== null ? { levelReason: row.level_reason } : {}),
  decision: Number(row.decision) === 1 || row.decision === true,
  state: row.state as AttentionState,
  ...(row.snooze_until !== null ? { snoozeUntil: num(row.snooze_until)! } : {}),
  ...(row.deadline_at !== null ? { deadlineAt: num(row.deadline_at)! } : {}),
  actionsJson: row.actions_json,
  requiresDetailReview: Number(row.requires_detail_review) === 1 || row.requires_detail_review === true,
  ...(row.account_text !== null ? { accountText: row.account_text } : {}),
  ...(row.facts_json !== null ? { factsJson: row.facts_json } : {}),
  ...(row.evidence_json !== null ? { evidenceJson: row.evidence_json } : {}),
  ...(row.effect_json !== null ? { effectJson: row.effect_json } : {}),
  ...(row.second_level_links_json !== null ? { secondLevelLinksJson: row.second_level_links_json } : {}),
  canUndo: Number(row.can_undo) === 1 || row.can_undo === true,
  ...(row.provenance_json !== null ? { provenanceJson: row.provenance_json } : {}),
  escalatedCount: Number(row.escalated_count),
  ...(row.last_escalated_at !== null ? { lastEscalatedAt: num(row.last_escalated_at)! } : {}),
  ...(row.delegate_user_id !== null ? { delegateUserId: row.delegate_user_id } : {}),
  ...(row.on_behalf_of_user_id !== null ? { onBehalfOfUserId: row.on_behalf_of_user_id } : {}),
  ...(row.decided_via !== null ? { decidedVia: row.decided_via as AttentionDecidedVia } : {}),
  ...(row.decided_action !== null ? { decidedAction: row.decided_action } : {}),
  ...(row.decided_at !== null ? { decidedAt: num(row.decided_at)! } : {}),
  ...(row.opened_at !== null ? { openedAt: num(row.opened_at)! } : {}),
  ...(row.presented_at !== null ? { presentedAt: num(row.presented_at)! } : {}),
  ...(row.collapsed_at !== null ? { collapsedAt: num(row.collapsed_at)! } : {}),
  ...(row.digested_at !== null ? { digestedAt: num(row.digested_at)! } : {}),
  popupSuppressed: Number(row.popup_suppressed) === 1 || row.popup_suppressed === true,
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
});

export const attentionHistoryColumns = [
  "workspace_id", "id", "item_id", "at", "event", "actor_id", "actor_name", "via", "detail_json",
] as const;

export interface AttentionHistoryRow {
  workspace_id: string;
  id: string;
  item_id: string;
  at: number | string;
  event: string;
  actor_id: string | null;
  actor_name: string | null;
  via: string | null;
  detail_json: string | null;
}

export const attentionHistoryValues = (r: StoredAttentionHistory): unknown[] => [
  r.workspaceId, r.id, r.itemId, r.at, r.event, r.actorId ?? null, r.actorName ?? null, r.via ?? null, r.detailJson ?? null,
];

export const attentionHistoryFromRow = (row: AttentionHistoryRow): StoredAttentionHistory => ({
  workspaceId: row.workspace_id,
  id: row.id,
  itemId: row.item_id,
  at: Number(row.at),
  event: row.event,
  ...(row.actor_id !== null ? { actorId: row.actor_id } : {}),
  ...(row.actor_name !== null ? { actorName: row.actor_name } : {}),
  ...(row.via !== null ? { via: row.via as AttentionDecidedVia } : {}),
  ...(row.detail_json !== null ? { detailJson: row.detail_json } : {}),
});

export const attentionPreferencesColumns = [
  "workspace_id", "user_id", "allow_p0_outside_hours", "card_collapse_seconds",
  "desktop_kinds_json", "digest_times_json", "digest_mail", "muted_kinds_json",
  "kind_adjustments_json", "delegate_user_id", "updated_at",
] as const;

export interface AttentionPreferencesRow {
  workspace_id: string;
  user_id: string;
  allow_p0_outside_hours: number | string | boolean;
  card_collapse_seconds: number | string;
  desktop_kinds_json: string;
  digest_times_json: string;
  digest_mail: number | string | boolean;
  muted_kinds_json: string;
  kind_adjustments_json: string;
  delegate_user_id: string | null;
  updated_at: number | string;
}

export const attentionPreferencesValues = (r: StoredAttentionPreferences): unknown[] => [
  r.workspaceId, r.userId, r.allowP0OutsideHours ? 1 : 0, r.cardCollapseSeconds,
  r.desktopKindsJson, r.digestTimesJson, r.digestMail ? 1 : 0, r.mutedKindsJson,
  r.kindAdjustmentsJson, r.delegateUserId ?? null, r.updatedAt,
];

export const attentionPreferencesFromRow = (row: AttentionPreferencesRow): StoredAttentionPreferences => ({
  workspaceId: row.workspace_id,
  userId: row.user_id,
  allowP0OutsideHours: Number(row.allow_p0_outside_hours) === 1 || row.allow_p0_outside_hours === true,
  cardCollapseSeconds: Number(row.card_collapse_seconds),
  desktopKindsJson: row.desktop_kinds_json,
  digestTimesJson: row.digest_times_json,
  digestMail: Number(row.digest_mail) === 1 || row.digest_mail === true,
  mutedKindsJson: row.muted_kinds_json,
  kindAdjustmentsJson: row.kind_adjustments_json,
  ...(row.delegate_user_id !== null ? { delegateUserId: row.delegate_user_id } : {}),
  updatedAt: Number(row.updated_at),
});

export const attentionMetricEventColumns = [
  "workspace_id", "id", "item_id", "user_id", "department_id", "kind", "level",
  "event_type", "decided_via", "opened_before_decide", "time_to_decision_ms", "day", "at",
] as const;

export interface AttentionMetricEventRow {
  workspace_id: string;
  id: string;
  item_id: string;
  user_id: string;
  department_id: string | null;
  kind: string;
  level: string;
  event_type: string;
  decided_via: string | null;
  opened_before_decide: number | string | boolean;
  time_to_decision_ms: number | string | null;
  day: string;
  at: number | string;
}

export const attentionMetricEventValues = (r: StoredAttentionMetricEvent): unknown[] => [
  r.workspaceId, r.id, r.itemId, r.userId, r.departmentId ?? null, r.kind, r.level,
  r.eventType, r.decidedVia ?? null, r.openedBeforeDecide ? 1 : 0, r.timeToDecisionMs ?? null, r.day, r.at,
];

export const attentionMetricEventFromRow = (row: AttentionMetricEventRow): StoredAttentionMetricEvent => ({
  workspaceId: row.workspace_id,
  id: row.id,
  itemId: row.item_id,
  userId: row.user_id,
  ...(row.department_id !== null ? { departmentId: row.department_id } : {}),
  kind: row.kind,
  level: row.level as AttentionLevel,
  eventType: row.event_type as AttentionMetricEventType,
  ...(row.decided_via !== null ? { decidedVia: row.decided_via as AttentionDecidedVia } : {}),
  openedBeforeDecide: Number(row.opened_before_decide) === 1 || row.opened_before_decide === true,
  ...(row.time_to_decision_ms !== null ? { timeToDecisionMs: num(row.time_to_decision_ms)! } : {}),
  day: row.day,
  at: Number(row.at),
});

export const p0CapAlertColumns = [
  "workspace_id", "id", "day", "user_key", "p0_count", "cap", "top_kinds_json",
  "created_at", "acknowledged_at", "acknowledged_by",
] as const;

export interface P0CapAlertRow {
  workspace_id: string;
  id: string;
  day: string;
  user_key: string;
  p0_count: number | string;
  cap: number | string;
  top_kinds_json: string;
  created_at: number | string;
  acknowledged_at: number | string | null;
  acknowledged_by: string | null;
}

export const p0CapAlertValues = (r: StoredP0CapAlert): unknown[] => [
  r.workspaceId, r.id, r.day, r.userKey, r.p0Count, r.cap, r.topKindsJson,
  r.createdAt, r.acknowledgedAt ?? null, r.acknowledgedBy ?? null,
];

export const p0CapAlertFromRow = (row: P0CapAlertRow): StoredP0CapAlert => ({
  workspaceId: row.workspace_id,
  id: row.id,
  day: row.day,
  userKey: row.user_key,
  p0Count: Number(row.p0_count),
  cap: Number(row.cap),
  topKindsJson: row.top_kinds_json,
  createdAt: Number(row.created_at),
  ...(row.acknowledged_at !== null ? { acknowledgedAt: num(row.acknowledged_at)! } : {}),
  ...(row.acknowledged_by !== null ? { acknowledgedBy: row.acknowledged_by } : {}),
});
