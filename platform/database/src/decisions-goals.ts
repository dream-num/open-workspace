import type {
  DecisionGoalRole,
  DecisionGoalState,
  GoalAdvisorFindingKind,
  GoalAdvisorSeverity,
  GoalAdvisorStatus,
  GoalBindingRole,
  GoalReportFormat,
  GoalReportGeneratorKind,
  GoalWatchKind,
  GoalWatchStatus,
} from "@open-workspace/core/decision-goals";
import type {
  DecisionGoalsRepository,
  StoredDecisionGoal,
  StoredGoalAdvisorFinding,
  StoredGoalBinding,
  StoredGoalParticipant,
  StoredGoalReport,
  StoredGoalWatch,
} from "@open-workspace/decisions-server/goal-repository";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as pgRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * ADR 0117: Decision Goals, Participants, Resource Bindings, Advisor Findings,
 * Post-Decision Watches, and Flexible Goal Reports (migrations 854–855).
 * Strictly additive; paired SQLite and PostgreSQL DDL.
 */

const migration854 = (big: string) => `
  CREATE TABLE decision_goals (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    summary TEXT,
    state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived', 'cancelled')),
    owner_id TEXT NOT NULL,
    deadline_at ${big},
    primary_decision_id TEXT,
    archive_snapshot_json TEXT,
    archived_by TEXT,
    archived_at ${big},
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX decision_goals_state
    ON decision_goals (workspace_id, state, updated_at DESC);

  CREATE TABLE decision_goal_participants (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    goal_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('owner', 'decider', 'contributor', 'observer')),
    added_by TEXT NOT NULL,
    added_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, goal_id, user_id),
    FOREIGN KEY (workspace_id, goal_id) REFERENCES decision_goals (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_goal_participants_user
    ON decision_goal_participants (workspace_id, user_id, role);

  CREATE TABLE decision_goal_bindings (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    goal_id TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    binding_role TEXT NOT NULL CHECK (binding_role IN ('primary_artifact', 'meeting', 'chat_space', 'folder', 'policy', 'supporting', 'approval')),
    title TEXT,
    pinned_revision TEXT,
    pinned_native_revision INTEGER,
    added_by TEXT NOT NULL,
    added_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, goal_id, resource_type, resource_id),
    FOREIGN KEY (workspace_id, goal_id) REFERENCES decision_goals (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_goal_bindings_resource
    ON decision_goal_bindings (workspace_id, resource_type, resource_id);
`;

const migration855 = (big: string) => `
  ALTER TABLE decisions ADD COLUMN goal_id TEXT;
  CREATE INDEX decisions_goal_id
    ON decisions (workspace_id, goal_id);

  CREATE TABLE decision_goal_advisor_findings (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    goal_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('consistency_mismatch', 'policy_breach', 'missing_input', 'counter_argument', 'attending_agent_recap', 'watch_triggered')),
    severity TEXT NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'high')),
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    anchors_json TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
    source_path TEXT NOT NULL DEFAULT 'rule' CHECK (source_path IN ('rule', 'model', 'attending_agent')),
    resolved_by TEXT,
    resolved_at ${big},
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, goal_id) REFERENCES decision_goals (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_goal_findings_goal
    ON decision_goal_advisor_findings (workspace_id, goal_id, status, created_at DESC);

  CREATE TABLE decision_goal_watches (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    goal_id TEXT NOT NULL,
    decision_id TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('date', 'file_change', 'smart_table_field', 'outside_record_field', 'review_due')),
    target_json TEXT NOT NULL DEFAULT '{}',
    condition_summary TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'watching' CHECK (status IN ('watching', 'triggered', 'satisfied', 'dismissed')),
    triggered_at ${big},
    trigger_detail_json TEXT,
    linked_review_id TEXT,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, goal_id) REFERENCES decision_goals (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_goal_watches_goal
    ON decision_goal_watches (workspace_id, goal_id, status);

  CREATE TABLE decision_goal_reports (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    goal_id TEXT NOT NULL,
    format TEXT NOT NULL CHECK (format IN ('site', 'smartdoc', 'doc', 'slide')),
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    title TEXT NOT NULL,
    audience TEXT,
    prompt TEXT,
    companion_report_ids_json TEXT NOT NULL DEFAULT '[]',
    evidence_refs_json TEXT NOT NULL DEFAULT '[]',
    generated_by_kind TEXT NOT NULL DEFAULT 'template' CHECK (generated_by_kind IN ('template', 'model', 'secretary')),
    href TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, goal_id) REFERENCES decision_goals (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_goal_reports_goal
    ON decision_goal_reports (workspace_id, goal_id, created_at DESC);
  CREATE INDEX decision_goal_reports_resource
    ON decision_goal_reports (workspace_id, resource_type, resource_id);
`;

export const decisionGoalsMigrations: Migration[] = [
  {
    id: 854,
    name: "decisions: decision goals, participants, and resource bindings (ADR 0117)",
    sqlite: migration854("INTEGER"),
    postgres: migration854("BIGINT"),
  },
  {
    id: 855,
    name: "decisions: goal link on decisions, advisor findings, post-decision watches, and goal reports (ADR 0117)",
    sqlite: migration855("INTEGER"),
    postgres: migration855("BIGINT"),
  },
];

export const decisionGoalsTables = [
  "decision_goals",
  "decision_goal_participants",
  "decision_goal_bindings",
  "decision_goal_advisor_findings",
  "decision_goal_watches",
  "decision_goal_reports",
] as const;

interface GoalRow {
  id: string;
  workspace_id: string;
  title: string;
  summary: string | null;
  state: string;
  owner_id: string;
  deadline_at: number | string | null;
  primary_decision_id: string | null;
  archive_snapshot_json: string | null;
  archived_by: string | null;
  archived_at: number | string | null;
  created_by: string;
  created_at: number | string;
  updated_at: number | string;
  version: number | string;
}

interface ParticipantRow {
  workspace_id: string;
  goal_id: string;
  user_id: string;
  role: string;
  added_by: string;
  added_at: number | string;
}

interface BindingRow {
  id: string;
  workspace_id: string;
  goal_id: string;
  resource_type: string;
  resource_id: string;
  binding_role: string;
  title: string | null;
  pinned_revision: string | null;
  pinned_native_revision: number | string | null;
  added_by: string;
  added_at: number | string;
}

interface FindingRow {
  id: string;
  workspace_id: string;
  goal_id: string;
  kind: string;
  severity: string;
  title: string;
  summary: string;
  anchors_json: string;
  status: string;
  source_path: string;
  resolved_by: string | null;
  resolved_at: number | string | null;
  created_at: number | string;
  updated_at: number | string;
}

interface WatchRow {
  id: string;
  workspace_id: string;
  goal_id: string;
  decision_id: string | null;
  kind: string;
  target_json: string;
  condition_summary: string;
  status: string;
  triggered_at: number | string | null;
  trigger_detail_json: string | null;
  linked_review_id: string | null;
  created_by: string;
  created_at: number | string;
  updated_at: number | string;
}

interface ReportRow {
  id: string;
  workspace_id: string;
  goal_id: string;
  format: string;
  resource_type: string;
  resource_id: string;
  title: string;
  audience: string | null;
  prompt: string | null;
  companion_report_ids_json: string;
  evidence_refs_json: string;
  generated_by_kind: string;
  href: string;
  created_by: string;
  created_at: number | string;
}

const toGoal = (r: GoalRow): StoredDecisionGoal => ({
  id: r.id,
  workspaceId: r.workspace_id,
  title: r.title,
  summary: r.summary,
  state: r.state as DecisionGoalState,
  ownerId: r.owner_id,
  deadlineAt: r.deadline_at === null ? null : Number(r.deadline_at),
  primaryDecisionId: r.primary_decision_id,
  archiveSnapshotJson: r.archive_snapshot_json,
  archivedBy: r.archived_by,
  archivedAt: r.archived_at === null ? null : Number(r.archived_at),
  createdBy: r.created_by,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
  version: Number(r.version),
});

const toParticipant = (r: ParticipantRow): StoredGoalParticipant => ({
  workspaceId: r.workspace_id,
  goalId: r.goal_id,
  userId: r.user_id,
  role: r.role as DecisionGoalRole,
  addedBy: r.added_by,
  addedAt: Number(r.added_at),
});

const toBinding = (r: BindingRow): StoredGoalBinding => ({
  id: r.id,
  workspaceId: r.workspace_id,
  goalId: r.goal_id,
  resourceType: r.resource_type,
  resourceId: r.resource_id,
  bindingRole: r.binding_role as GoalBindingRole,
  title: r.title,
  pinnedRevision: r.pinned_revision,
  pinnedNativeRevision: r.pinned_native_revision === null ? null : Number(r.pinned_native_revision),
  addedBy: r.added_by,
  addedAt: Number(r.added_at),
});

const toFinding = (r: FindingRow): StoredGoalAdvisorFinding => ({
  id: r.id,
  workspaceId: r.workspace_id,
  goalId: r.goal_id,
  kind: r.kind as GoalAdvisorFindingKind,
  severity: r.severity as GoalAdvisorSeverity,
  title: r.title,
  summary: r.summary,
  anchorsJson: r.anchors_json,
  status: r.status as GoalAdvisorStatus,
  sourcePath: r.source_path as "rule" | "model" | "attending_agent",
  resolvedBy: r.resolved_by,
  resolvedAt: r.resolved_at === null ? null : Number(r.resolved_at),
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

const toWatch = (r: WatchRow): StoredGoalWatch => ({
  id: r.id,
  workspaceId: r.workspace_id,
  goalId: r.goal_id,
  decisionId: r.decision_id,
  kind: r.kind as GoalWatchKind,
  targetJson: r.target_json,
  conditionSummary: r.condition_summary,
  status: r.status as GoalWatchStatus,
  triggeredAt: r.triggered_at === null ? null : Number(r.triggered_at),
  triggerDetailJson: r.trigger_detail_json,
  linkedReviewId: r.linked_review_id,
  createdBy: r.created_by,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at),
});

const toReport = (r: ReportRow): StoredGoalReport => ({
  id: r.id,
  workspaceId: r.workspace_id,
  goalId: r.goal_id,
  format: r.format as GoalReportFormat,
  resourceType: r.resource_type,
  resourceId: r.resource_id,
  title: r.title,
  audience: r.audience,
  prompt: r.prompt,
  companionReportIdsJson: r.companion_report_ids_json,
  evidenceRefsJson: r.evidence_refs_json,
  generatedByKind: r.generated_by_kind as GoalReportGeneratorKind,
  href: r.href,
  createdBy: r.created_by,
  createdAt: Number(r.created_at),
});

export function sqliteDecisionGoals(database: SqliteDatabase): DecisionGoalsRepository {
  const sql = (text: string) => database.prepare(text);

  const insertGoalStmt = sql(
    `INSERT INTO decision_goals
      (id, workspace_id, title, summary, state, owner_id, deadline_at, primary_decision_id,
       archive_snapshot_json, archived_by, archived_at, created_by, created_at, updated_at, version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const getGoalStmt = sql("SELECT * FROM decision_goals WHERE workspace_id = ? AND id = ?");
  const updateGoalStmt = sql(
    `UPDATE decision_goals
     SET title = ?, summary = ?, state = ?, deadline_at = ?, primary_decision_id = ?,
         archive_snapshot_json = ?, archived_by = ?, archived_at = ?, updated_at = ?, version = ?
     WHERE workspace_id = ? AND id = ?`,
  );
  const insertPartStmt = sql(
    `INSERT INTO decision_goal_participants (workspace_id, goal_id, user_id, role, added_by, added_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const deletePartsStmt = sql("DELETE FROM decision_goal_participants WHERE workspace_id = ? AND goal_id = ?");
  const listPartsStmt = sql(
    "SELECT * FROM decision_goal_participants WHERE workspace_id = ? AND goal_id = ? ORDER BY added_at ASC",
  );
  const listPartsByUserStmt = sql(
    "SELECT * FROM decision_goal_participants WHERE workspace_id = ? AND user_id = ?",
  );
  const upsertBindStmt = sql(
    `INSERT INTO decision_goal_bindings
      (id, workspace_id, goal_id, resource_type, resource_id, binding_role, title, pinned_revision, pinned_native_revision, added_by, added_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id, goal_id, resource_type, resource_id) DO UPDATE SET
      binding_role = excluded.binding_role,
      title = COALESCE(excluded.title, decision_goal_bindings.title),
      pinned_revision = COALESCE(excluded.pinned_revision, decision_goal_bindings.pinned_revision),
      pinned_native_revision = COALESCE(excluded.pinned_native_revision, decision_goal_bindings.pinned_native_revision),
      added_by = excluded.added_by,
      added_at = excluded.added_at`,
  );
  const deleteBindStmt = sql(
    "DELETE FROM decision_goal_bindings WHERE workspace_id = ? AND goal_id = ? AND resource_type = ? AND resource_id = ?",
  );
  const listBindsStmt = sql(
    "SELECT * FROM decision_goal_bindings WHERE workspace_id = ? AND goal_id = ? ORDER BY added_at ASC",
  );
  const findBindsByResStmt = sql(
    "SELECT * FROM decision_goal_bindings WHERE workspace_id = ? AND resource_type = ? AND resource_id = ?",
  );
  const linkDecisionStmt = sql("UPDATE decisions SET goal_id = ? WHERE workspace_id = ? AND id = ?");
  const listLinkedDecsStmt = sql("SELECT id FROM decisions WHERE workspace_id = ? AND goal_id = ?");
  const findGoalForDecStmt = sql("SELECT goal_id FROM decisions WHERE workspace_id = ? AND id = ?");
  const insertFindingStmt = sql(
    `INSERT INTO decision_goal_advisor_findings
      (id, workspace_id, goal_id, kind, severity, title, summary, anchors_json, status, source_path, resolved_by, resolved_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const listFindingsAllStmt = sql(
    "SELECT * FROM decision_goal_advisor_findings WHERE workspace_id = ? AND goal_id = ? ORDER BY created_at DESC",
  );
  const listFindingsByStatusStmt = sql(
    "SELECT * FROM decision_goal_advisor_findings WHERE workspace_id = ? AND goal_id = ? AND status = ? ORDER BY created_at DESC",
  );
  const updateFindingStmt = sql(
    "UPDATE decision_goal_advisor_findings SET status = ?, resolved_by = ?, resolved_at = ?, updated_at = ? WHERE workspace_id = ? AND id = ?",
  );
  const getFindingStmt = sql("SELECT * FROM decision_goal_advisor_findings WHERE workspace_id = ? AND id = ?");
  const insertWatchStmt = sql(
    `INSERT INTO decision_goal_watches
      (id, workspace_id, goal_id, decision_id, kind, target_json, condition_summary, status, triggered_at, trigger_detail_json, linked_review_id, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const getWatchStmt = sql("SELECT * FROM decision_goal_watches WHERE workspace_id = ? AND id = ?");
  const updateWatchStmt = sql(
    `UPDATE decision_goal_watches
     SET status = ?, triggered_at = ?, trigger_detail_json = ?, linked_review_id = ?, updated_at = ?
     WHERE workspace_id = ? AND id = ?`,
  );
  const insertReportStmt = sql(
    `INSERT INTO decision_goal_reports
      (id, workspace_id, goal_id, format, resource_type, resource_id, title, audience, prompt, companion_report_ids_json, evidence_refs_json, generated_by_kind, href, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const listReportsStmt = sql(
    "SELECT * FROM decision_goal_reports WHERE workspace_id = ? AND goal_id = ? ORDER BY created_at DESC",
  );
  const findReportByResStmt = sql(
    "SELECT * FROM decision_goal_reports WHERE workspace_id = ? AND resource_type = ? AND resource_id = ? ORDER BY created_at DESC LIMIT 1",
  );

  return sqliteRepositoryOf<DecisionGoalsRepository>(database, {
    insertGoal: (goal, participants, bindings = []) => {
      insertGoalStmt.run(
        goal.id, goal.workspaceId, goal.title, goal.summary, goal.state, goal.ownerId, goal.deadlineAt,
        goal.primaryDecisionId, goal.archiveSnapshotJson, goal.archivedBy, goal.archivedAt,
        goal.createdBy, goal.createdAt, goal.updatedAt, goal.version,
      );
      for (const p of participants) {
        insertPartStmt.run(p.workspaceId, p.goalId, p.userId, p.role, p.addedBy, p.addedAt);
      }
      for (const b of bindings) {
        upsertBindStmt.run(
          b.id, b.workspaceId, b.goalId, b.resourceType, b.resourceId, b.bindingRole,
          b.title, b.pinnedRevision, b.pinnedNativeRevision, b.addedBy, b.addedAt,
        );
      }
      if (goal.primaryDecisionId) {
        linkDecisionStmt.run(goal.id, goal.workspaceId, goal.primaryDecisionId);
      }
    },
    getGoal: (workspaceId, goalId) => {
      const row = getGoalStmt.get(workspaceId, goalId) as GoalRow | undefined;
      return row ? toGoal(row) : undefined;
    },
    updateGoal: (goal, expectedVersion) => {
      const current = getGoalStmt.get(goal.workspaceId, goal.id) as GoalRow | undefined;
      if (!current) throw new Error("GOAL_NOT_FOUND");
      const currentVer = Number(current.version);
      if (expectedVersion !== undefined && currentVer !== expectedVersion) {
        throw new Error(`GOAL_VERSION_CONFLICT:${currentVer}`);
      }
      const nextVersion = currentVer + 1;
      updateGoalStmt.run(
        goal.title, goal.summary, goal.state, goal.deadlineAt, goal.primaryDecisionId,
        goal.archiveSnapshotJson, goal.archivedBy, goal.archivedAt, goal.updatedAt, nextVersion,
        goal.workspaceId, goal.id,
      );
      return { ...goal, version: nextVersion };
    },
    listGoals: (workspaceId, filter) => {
      const params: unknown[] = [workspaceId];
      let query = "SELECT DISTINCT g.* FROM decision_goals g";
      if (filter?.userId) {
        query += " LEFT JOIN decision_goal_participants p ON p.workspace_id = g.workspace_id AND p.goal_id = g.id";
      }
      query += " WHERE g.workspace_id = ?";
      if (filter?.state) {
        query += " AND g.state = ?";
        params.push(filter.state);
      }
      if (filter?.userId) {
        query += " AND (g.owner_id = ? OR p.user_id = ?)";
        params.push(filter.userId, filter.userId);
      }
      query += " ORDER BY g.updated_at DESC LIMIT ?";
      params.push(filter?.limit ?? 100);
      return (database.prepare(query).all(...params) as GoalRow[]).map(toGoal);
    },
    listParticipants: (workspaceId, goalId) =>
      (listPartsStmt.all(workspaceId, goalId) as ParticipantRow[]).map(toParticipant),
    listParticipantsByUser: (workspaceId, userId) =>
      (listPartsByUserStmt.all(workspaceId, userId) as ParticipantRow[]).map(toParticipant),
    replaceParticipants: (workspaceId, goalId, participants) => {
      deletePartsStmt.run(workspaceId, goalId);
      for (const p of participants) {
        insertPartStmt.run(p.workspaceId, p.goalId, p.userId, p.role, p.addedBy, p.addedAt);
      }
    },
    listBindings: (workspaceId, goalId) =>
      (listBindsStmt.all(workspaceId, goalId) as BindingRow[]).map(toBinding),
    findBindingsByResource: (workspaceId, resourceType, resourceId) =>
      (findBindsByResStmt.all(workspaceId, resourceType, resourceId) as BindingRow[]).map(toBinding),
    upsertBinding: (b) => {
      upsertBindStmt.run(
        b.id, b.workspaceId, b.goalId, b.resourceType, b.resourceId, b.bindingRole,
        b.title, b.pinnedRevision, b.pinnedNativeRevision, b.addedBy, b.addedAt,
      );
    },
    deleteBinding: (workspaceId, goalId, resourceType, resourceId) =>
      deleteBindStmt.run(workspaceId, goalId, resourceType, resourceId).changes > 0,
    linkDecision: (workspaceId, goalId, decisionId) => {
      linkDecisionStmt.run(goalId, workspaceId, decisionId);
    },
    listLinkedDecisionIds: (workspaceId, goalId) =>
      (listLinkedDecsStmt.all(workspaceId, goalId) as Array<{ id: string }>).map((r) => r.id),
    findGoalIdForDecision: (workspaceId, decisionId) => {
      const row = findGoalForDecStmt.get(workspaceId, decisionId) as { goal_id: string | null } | undefined;
      return row?.goal_id ?? undefined;
    },
    insertFinding: (f) => {
      insertFindingStmt.run(
        f.id, f.workspaceId, f.goalId, f.kind, f.severity, f.title, f.summary,
        f.anchorsJson, f.status, f.sourcePath, f.resolvedBy, f.resolvedAt, f.createdAt, f.updatedAt,
      );
    },
    listFindings: (workspaceId, goalId, status) =>
      (status
        ? (listFindingsByStatusStmt.all(workspaceId, goalId, status) as FindingRow[])
        : (listFindingsAllStmt.all(workspaceId, goalId) as FindingRow[])
      ).map(toFinding),
    updateFindingStatus: (workspaceId, findingId, status, actorId, at) => {
      const resolvedBy = status === "open" ? null : actorId;
      const resolvedAt = status === "open" ? null : at;
      updateFindingStmt.run(status, resolvedBy, resolvedAt, at, workspaceId, findingId);
      const row = getFindingStmt.get(workspaceId, findingId) as FindingRow | undefined;
      return row ? toFinding(row) : undefined;
    },
    insertWatch: (w) => {
      insertWatchStmt.run(
        w.id, w.workspaceId, w.goalId, w.decisionId, w.kind, w.targetJson, w.conditionSummary,
        w.status, w.triggeredAt, w.triggerDetailJson, w.linkedReviewId, w.createdBy, w.createdAt, w.updatedAt,
      );
    },
    getWatch: (workspaceId, watchId) => {
      const row = getWatchStmt.get(workspaceId, watchId) as WatchRow | undefined;
      return row ? toWatch(row) : undefined;
    },
    listWatches: (workspaceId, filter) => {
      const params: unknown[] = [workspaceId];
      let query = "SELECT * FROM decision_goal_watches WHERE workspace_id = ?";
      if (filter?.goalId) {
        query += " AND goal_id = ?";
        params.push(filter.goalId);
      }
      if (filter?.status) {
        query += " AND status = ?";
        params.push(filter.status);
      }
      query += " ORDER BY created_at DESC";
      return (database.prepare(query).all(...params) as WatchRow[]).map(toWatch);
    },
    updateWatch: (w) => {
      updateWatchStmt.run(
        w.status, w.triggeredAt, w.triggerDetailJson, w.linkedReviewId, w.updatedAt, w.workspaceId, w.id,
      );
    },
    insertReport: (r) => {
      insertReportStmt.run(
        r.id, r.workspaceId, r.goalId, r.format, r.resourceType, r.resourceId, r.title,
        r.audience, r.prompt, r.companionReportIdsJson, r.evidenceRefsJson, r.generatedByKind,
        r.href, r.createdBy, r.createdAt,
      );
    },
    listReports: (workspaceId, goalId) =>
      (listReportsStmt.all(workspaceId, goalId) as ReportRow[]).map(toReport),
    findReportByResource: (workspaceId, resourceType, resourceId) => {
      const row = findReportByResStmt.get(workspaceId, resourceType, resourceId) as ReportRow | undefined;
      return row ? toReport(row) : undefined;
    },
  }, { joins: true });
}

export function postgresDecisionGoals(database: PostgresDatabase): DecisionGoalsRepository {
  return pgRepositoryOf<DecisionGoalsRepository>(database, {
    insertGoal: async (on, goal, participants, bindings = []) => {
      await on.query(
        `INSERT INTO decision_goals
          (id, workspace_id, title, summary, state, owner_id, deadline_at, primary_decision_id,
           archive_snapshot_json, archived_by, archived_at, created_by, created_at, updated_at, version)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          goal.id, goal.workspaceId, goal.title, goal.summary, goal.state, goal.ownerId, goal.deadlineAt,
          goal.primaryDecisionId, goal.archiveSnapshotJson, goal.archivedBy, goal.archivedAt,
          goal.createdBy, goal.createdAt, goal.updatedAt, goal.version,
        ],
      );
      for (const p of participants) {
        await on.query(
          `INSERT INTO decision_goal_participants (workspace_id, goal_id, user_id, role, added_by, added_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [p.workspaceId, p.goalId, p.userId, p.role, p.addedBy, p.addedAt],
        );
      }
      for (const b of bindings) {
        await on.query(
          `INSERT INTO decision_goal_bindings
            (id, workspace_id, goal_id, resource_type, resource_id, binding_role, title, pinned_revision, pinned_native_revision, added_by, added_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (workspace_id, goal_id, resource_type, resource_id) DO UPDATE SET
            binding_role = EXCLUDED.binding_role,
            title = COALESCE(EXCLUDED.title, decision_goal_bindings.title),
            pinned_revision = COALESCE(EXCLUDED.pinned_revision, decision_goal_bindings.pinned_revision),
            pinned_native_revision = COALESCE(EXCLUDED.pinned_native_revision, decision_goal_bindings.pinned_native_revision)`,
          [
            b.id, b.workspaceId, b.goalId, b.resourceType, b.resourceId, b.bindingRole,
            b.title, b.pinnedRevision, b.pinnedNativeRevision, b.addedBy, b.addedAt,
          ],
        );
      }
      if (goal.primaryDecisionId) {
        await on.query(
          "UPDATE decisions SET goal_id = $1 WHERE workspace_id = $2 AND id = $3",
          [goal.id, goal.workspaceId, goal.primaryDecisionId],
        );
      }
    },
    getGoal: async (on, workspaceId, goalId) => {
      const res = await on.query<GoalRow>(
        "SELECT * FROM decision_goals WHERE workspace_id = $1 AND id = $2",
        [workspaceId, goalId],
      );
      return res.rows[0] ? toGoal(res.rows[0]) : undefined;
    },
    updateGoal: async (on, goal, expectedVersion) => {
      const currentRes = await on.query<GoalRow>(
        "SELECT * FROM decision_goals WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
        [goal.workspaceId, goal.id],
      );
      const current = currentRes.rows[0];
      if (!current) throw new Error("GOAL_NOT_FOUND");
      const currentVer = Number(current.version);
      if (expectedVersion !== undefined && currentVer !== expectedVersion) {
        throw new Error(`GOAL_VERSION_CONFLICT:${currentVer}`);
      }
      const nextVersion = currentVer + 1;
      await on.query(
        `UPDATE decision_goals
         SET title = $1, summary = $2, state = $3, deadline_at = $4, primary_decision_id = $5,
             archive_snapshot_json = $6, archived_by = $7, archived_at = $8, updated_at = $9, version = $10
         WHERE workspace_id = $11 AND id = $12`,
        [
          goal.title, goal.summary, goal.state, goal.deadlineAt, goal.primaryDecisionId,
          goal.archiveSnapshotJson, goal.archivedBy, goal.archivedAt, goal.updatedAt, nextVersion,
          goal.workspaceId, goal.id,
        ],
      );
      return { ...goal, version: nextVersion };
    },
    listGoals: async (on, workspaceId, filter) => {
      const params: unknown[] = [workspaceId];
      let idx = 2;
      let query = "SELECT DISTINCT g.* FROM decision_goals g";
      if (filter?.userId) {
        query += " LEFT JOIN decision_goal_participants p ON p.workspace_id = g.workspace_id AND p.goal_id = g.id";
      }
      query += " WHERE g.workspace_id = $1";
      if (filter?.state) {
        query += ` AND g.state = $${idx++}`;
        params.push(filter.state);
      }
      if (filter?.userId) {
        query += ` AND (g.owner_id = $${idx++} OR p.user_id = $${idx++})`;
        params.push(filter.userId, filter.userId);
      }
      query += ` ORDER BY g.updated_at DESC LIMIT $${idx}`;
      params.push(filter?.limit ?? 100);
      const res = await on.query<GoalRow>(query, params);
      return res.rows.map(toGoal);
    },
    listParticipants: async (on, workspaceId, goalId) => {
      const res = await on.query<ParticipantRow>(
        "SELECT * FROM decision_goal_participants WHERE workspace_id = $1 AND goal_id = $2 ORDER BY added_at ASC",
        [workspaceId, goalId],
      );
      return res.rows.map(toParticipant);
    },
    listParticipantsByUser: async (on, workspaceId, userId) => {
      const res = await on.query<ParticipantRow>(
        "SELECT * FROM decision_goal_participants WHERE workspace_id = $1 AND user_id = $2",
        [workspaceId, userId],
      );
      return res.rows.map(toParticipant);
    },
    replaceParticipants: async (on, workspaceId, goalId, participants) => {
      await on.query(
        "DELETE FROM decision_goal_participants WHERE workspace_id = $1 AND goal_id = $2",
        [workspaceId, goalId],
      );
      for (const p of participants) {
        await on.query(
          `INSERT INTO decision_goal_participants (workspace_id, goal_id, user_id, role, added_by, added_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [p.workspaceId, p.goalId, p.userId, p.role, p.addedBy, p.addedAt],
        );
      }
    },
    listBindings: async (on, workspaceId, goalId) => {
      const res = await on.query<BindingRow>(
        "SELECT * FROM decision_goal_bindings WHERE workspace_id = $1 AND goal_id = $2 ORDER BY added_at ASC",
        [workspaceId, goalId],
      );
      return res.rows.map(toBinding);
    },
    findBindingsByResource: async (on, workspaceId, resourceType, resourceId) => {
      const res = await on.query<BindingRow>(
        "SELECT * FROM decision_goal_bindings WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = $3",
        [workspaceId, resourceType, resourceId],
      );
      return res.rows.map(toBinding);
    },
    upsertBinding: async (on, b) => {
      await on.query(
        `INSERT INTO decision_goal_bindings
          (id, workspace_id, goal_id, resource_type, resource_id, binding_role, title, pinned_revision, pinned_native_revision, added_by, added_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (workspace_id, goal_id, resource_type, resource_id) DO UPDATE SET
          binding_role = EXCLUDED.binding_role,
          title = COALESCE(EXCLUDED.title, decision_goal_bindings.title),
          pinned_revision = COALESCE(EXCLUDED.pinned_revision, decision_goal_bindings.pinned_revision),
          pinned_native_revision = COALESCE(EXCLUDED.pinned_native_revision, decision_goal_bindings.pinned_native_revision),
          added_by = EXCLUDED.added_by,
          added_at = EXCLUDED.added_at`,
        [
          b.id, b.workspaceId, b.goalId, b.resourceType, b.resourceId, b.bindingRole,
          b.title, b.pinnedRevision, b.pinnedNativeRevision, b.addedBy, b.addedAt,
        ],
      );
    },
    deleteBinding: async (on, workspaceId, goalId, resourceType, resourceId) => {
      const res = await on.query(
        "DELETE FROM decision_goal_bindings WHERE workspace_id = $1 AND goal_id = $2 AND resource_type = $3 AND resource_id = $4",
        [workspaceId, goalId, resourceType, resourceId],
      );
      return (res.rowCount ?? 0) > 0;
    },
    linkDecision: async (on, workspaceId, goalId, decisionId) => {
      await on.query(
        "UPDATE decisions SET goal_id = $1 WHERE workspace_id = $2 AND id = $3",
        [goalId, workspaceId, decisionId],
      );
    },
    listLinkedDecisionIds: async (on, workspaceId, goalId) => {
      const res = await on.query<{ id: string }>(
        "SELECT id FROM decisions WHERE workspace_id = $1 AND goal_id = $2",
        [workspaceId, goalId],
      );
      return res.rows.map((r) => r.id);
    },
    findGoalIdForDecision: async (on, workspaceId, decisionId) => {
      const res = await on.query<{ goal_id: string | null }>(
        "SELECT goal_id FROM decisions WHERE workspace_id = $1 AND id = $2",
        [workspaceId, decisionId],
      );
      return res.rows[0]?.goal_id ?? undefined;
    },
    insertFinding: async (on, f) => {
      await on.query(
        `INSERT INTO decision_goal_advisor_findings
          (id, workspace_id, goal_id, kind, severity, title, summary, anchors_json, status, source_path, resolved_by, resolved_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          f.id, f.workspaceId, f.goalId, f.kind, f.severity, f.title, f.summary,
          f.anchorsJson, f.status, f.sourcePath, f.resolvedBy, f.resolvedAt, f.createdAt, f.updatedAt,
        ],
      );
    },
    listFindings: async (on, workspaceId, goalId, status) => {
      const res = status
        ? await on.query<FindingRow>(
            "SELECT * FROM decision_goal_advisor_findings WHERE workspace_id = $1 AND goal_id = $2 AND status = $3 ORDER BY created_at DESC",
            [workspaceId, goalId, status],
          )
        : await on.query<FindingRow>(
            "SELECT * FROM decision_goal_advisor_findings WHERE workspace_id = $1 AND goal_id = $2 ORDER BY created_at DESC",
            [workspaceId, goalId],
          );
      return res.rows.map(toFinding);
    },
    updateFindingStatus: async (on, workspaceId, findingId, status, actorId, at) => {
      const resolvedBy = status === "open" ? null : actorId;
      const resolvedAt = status === "open" ? null : at;
      await on.query(
        "UPDATE decision_goal_advisor_findings SET status = $1, resolved_by = $2, resolved_at = $3, updated_at = $4 WHERE workspace_id = $5 AND id = $6",
        [status, resolvedBy, resolvedAt, at, workspaceId, findingId],
      );
      const res = await on.query<FindingRow>(
        "SELECT * FROM decision_goal_advisor_findings WHERE workspace_id = $1 AND id = $2",
        [workspaceId, findingId],
      );
      return res.rows[0] ? toFinding(res.rows[0]) : undefined;
    },
    insertWatch: async (on, w) => {
      await on.query(
        `INSERT INTO decision_goal_watches
          (id, workspace_id, goal_id, decision_id, kind, target_json, condition_summary, status, triggered_at, trigger_detail_json, linked_review_id, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
        [
          w.id, w.workspaceId, w.goalId, w.decisionId, w.kind, w.targetJson, w.conditionSummary,
          w.status, w.triggeredAt, w.triggerDetailJson, w.linkedReviewId, w.createdBy, w.createdAt, w.updatedAt,
        ],
      );
    },
    getWatch: async (on, workspaceId, watchId) => {
      const res = await on.query<WatchRow>(
        "SELECT * FROM decision_goal_watches WHERE workspace_id = $1 AND id = $2",
        [workspaceId, watchId],
      );
      return res.rows[0] ? toWatch(res.rows[0]) : undefined;
    },
    listWatches: async (on, workspaceId, filter) => {
      const params: unknown[] = [workspaceId];
      let idx = 2;
      let query = "SELECT * FROM decision_goal_watches WHERE workspace_id = $1";
      if (filter?.goalId) {
        query += ` AND goal_id = $${idx++}`;
        params.push(filter.goalId);
      }
      if (filter?.status) {
        query += ` AND status = $${idx++}`;
        params.push(filter.status);
      }
      query += " ORDER BY created_at DESC";
      const res = await on.query<WatchRow>(query, params);
      return res.rows.map(toWatch);
    },
    updateWatch: async (on, w) => {
      await on.query(
        `UPDATE decision_goal_watches
         SET status = $1, triggered_at = $2, trigger_detail_json = $3, linked_review_id = $4, updated_at = $5
         WHERE workspace_id = $6 AND id = $7`,
        [w.status, w.triggeredAt, w.triggerDetailJson, w.linkedReviewId, w.updatedAt, w.workspaceId, w.id],
      );
    },
    insertReport: async (on, r) => {
      await on.query(
        `INSERT INTO decision_goal_reports
          (id, workspace_id, goal_id, format, resource_type, resource_id, title, audience, prompt, companion_report_ids_json, evidence_refs_json, generated_by_kind, href, created_by, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [
          r.id, r.workspaceId, r.goalId, r.format, r.resourceType, r.resourceId, r.title,
          r.audience, r.prompt, r.companionReportIdsJson, r.evidenceRefsJson, r.generatedByKind,
          r.href, r.createdBy, r.createdAt,
        ],
      );
    },
    listReports: async (on, workspaceId, goalId) => {
      const res = await on.query<ReportRow>(
        "SELECT * FROM decision_goal_reports WHERE workspace_id = $1 AND goal_id = $2 ORDER BY created_at DESC",
        [workspaceId, goalId],
      );
      return res.rows.map(toReport);
    },
    findReportByResource: async (on, workspaceId, resourceType, resourceId) => {
      const res = await on.query<ReportRow>(
        "SELECT * FROM decision_goal_reports WHERE workspace_id = $1 AND resource_type = $2 AND resource_id = $3 ORDER BY created_at DESC LIMIT 1",
        [workspaceId, resourceType, resourceId],
      );
      return res.rows[0] ? toReport(res.rows[0]) : undefined;
    },
  }, { joins: true });
}
