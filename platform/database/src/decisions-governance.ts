import type { OutcomeStepDefinition } from "@open-workspace/core/decisions";
import type {
  DecisionReviewStatus,
  DecisionReviewVerdict,
  DecisionsGovernanceRepository,
  GovernanceExecutionTargetKind,
  PinnedMaterialVersion,
  ReviewMaterialChange,
  ReviewOutcomeSnapshot,
  StoredDecisionRetentionHold,
  StoredDecisionReview,
  StoredDecisionReviewFilter,
  StoredDecisionType,
  StoredDecisionTypeFilter,
  StoredRetentionHoldFilter,
} from "@open-workspace/decisions-server/governance-repository";
import { repositoryOf as pgRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP76 — Decisions Governance: Decision Types, Post-Decision Reviews & Retention Legal Holds
 * (Part Z.7–Z.11; DEC-BP-040 to DEC-BP-045; strictly additive paired SQLite & PostgreSQL migrations 740–742).
 *
 * Every table carries `workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE`
 * so workspace removal cascades cleanly.
 */

const migration740 = (big: string) => `
  CREATE TABLE decision_types (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    slug TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    examples_json TEXT NOT NULL DEFAULT '[]',
    required_materials_json TEXT NOT NULL DEFAULT '[]',
    form_template_id TEXT,
    brief_template TEXT,
    rationale_required INTEGER NOT NULL DEFAULT 0,
    review_period_days INTEGER,
    default_sensitivity_label_id TEXT,
    retention_rule_id TEXT,
    execution_target_kind TEXT NOT NULL DEFAULT 'none' CHECK (execution_target_kind IN ('flow', 'approval_template', 'task_list', 'none')),
    execution_target_id TEXT,
    outcome_steps_json TEXT NOT NULL DEFAULT '[]',
    approval_template_id TEXT,
    starter_key TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, slug)
  );
  CREATE INDEX decision_types_enabled_slug ON decision_types (workspace_id, enabled, slug);
  CREATE INDEX decision_types_approval_template ON decision_types (workspace_id, approval_template_id);
  CREATE INDEX decision_types_starter_key ON decision_types (workspace_id, starter_key);
`;

const migration741 = (big: string) => `
  CREATE TABLE decision_reviews (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    due_at ${big} NOT NULL,
    brought_forward_reason TEXT,
    status TEXT NOT NULL CHECK (status IN ('scheduled', 'due', 'completed', 'skipped')),
    verdict TEXT CHECK (verdict IS NULL OR verdict IN ('kept', 'adjusted', 'reversed')),
    expected_summary TEXT,
    actual_summary TEXT,
    outcome_snapshot_json TEXT,
    material_changes_json TEXT NOT NULL DEFAULT '[]',
    lessons_learned TEXT,
    attention_item_id TEXT,
    reviewed_by TEXT,
    reviewed_at ${big},
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_reviews_decision ON decision_reviews (workspace_id, decision_id, created_at DESC);
  CREATE INDEX decision_reviews_status_due ON decision_reviews (workspace_id, status, due_at ASC);
`;

const migration742 = (big: string) => `
  CREATE TABLE decision_retention_holds (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT,
    project_id TEXT,
    hold_id TEXT,
    retention_rule_id TEXT,
    pinned_material_versions_json TEXT NOT NULL DEFAULT '[]',
    reason TEXT NOT NULL,
    placed_by TEXT NOT NULL,
    placed_at ${big} NOT NULL,
    released_at ${big},
    released_by TEXT,
    PRIMARY KEY (workspace_id, id),
    CHECK (decision_id IS NOT NULL OR project_id IS NOT NULL)
  );
  CREATE INDEX decision_retention_holds_decision ON decision_retention_holds (workspace_id, decision_id, released_at);
  CREATE INDEX decision_retention_holds_project ON decision_retention_holds (workspace_id, project_id, released_at);
  CREATE INDEX decision_retention_holds_hold ON decision_retention_holds (workspace_id, hold_id);
`;

export const decisionsGovernanceMigrations: Migration[] = [
  {
    id: 785,
    name: "decisions_types_catalog",
    sqlite: migration740("INTEGER"),
    postgres: migration740("BIGINT"),
  },
  {
    id: 786,
    name: "decisions_post_reviews",
    sqlite: migration741("INTEGER"),
    postgres: migration741("BIGINT"),
  },
  {
    id: 787,
    name: "decisions_retention_holds",
    sqlite: migration742("INTEGER"),
    postgres: migration742("BIGINT"),
  },
];

export const decisionsGovernanceTables = [
  "decision_types",
  "decision_reviews",
  "decision_retention_holds",
] as const;

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface DecisionTypeRow {
  id: string;
  workspace_id: string;
  slug: string;
  name: string;
  description: string;
  examples_json: string;
  required_materials_json: string;
  form_template_id: string | null;
  brief_template: string | null;
  rationale_required: number;
  review_period_days: number | null;
  default_sensitivity_label_id: string | null;
  retention_rule_id: string | null;
  execution_target_kind: string;
  execution_target_id: string | null;
  outcome_steps_json: string;
  approval_template_id: string | null;
  starter_key: string | null;
  enabled: number;
  created_at: number | string;
  updated_at: number | string;
  updated_by: string;
}

interface DecisionReviewRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  due_at: number | string;
  brought_forward_reason: string | null;
  status: string;
  verdict: string | null;
  expected_summary: string | null;
  actual_summary: string | null;
  outcome_snapshot_json: string | null;
  material_changes_json: string;
  lessons_learned: string | null;
  attention_item_id: string | null;
  reviewed_by: string | null;
  reviewed_at: number | string | null;
  created_at: number | string;
  updated_at: number | string;
}

interface DecisionRetentionHoldRow {
  id: string;
  workspace_id: string;
  decision_id: string | null;
  project_id: string | null;
  hold_id: string | null;
  retention_rule_id: string | null;
  pinned_material_versions_json: string;
  reason: string;
  placed_by: string;
  placed_at: number | string;
  released_at: number | string | null;
  released_by: string | null;
}

function typeFromRow(row: DecisionTypeRow): StoredDecisionType {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    examples: parseJson<string[]>(row.examples_json, []),
    requiredMaterials: parseJson<string[]>(row.required_materials_json, []),
    formTemplateId: row.form_template_id,
    briefTemplate: row.brief_template,
    rationaleRequired: Number(row.rationale_required) !== 0,
    reviewPeriodDays: row.review_period_days === null ? null : Number(row.review_period_days),
    defaultSensitivityLabelId: row.default_sensitivity_label_id,
    retentionRuleId: row.retention_rule_id,
    executionTargetKind: row.execution_target_kind as GovernanceExecutionTargetKind,
    executionTargetId: row.execution_target_id,
    outcomeSteps: parseJson<OutcomeStepDefinition[]>(row.outcome_steps_json, []),
    approvalTemplateId: row.approval_template_id,
    starterKey: row.starter_key,
    enabled: Number(row.enabled) !== 0,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    updatedBy: row.updated_by,
  };
}

function typeValues(t: StoredDecisionType): unknown[] {
  return [
    t.id,
    t.workspaceId,
    t.slug,
    t.name,
    t.description,
    JSON.stringify(t.examples),
    JSON.stringify(t.requiredMaterials),
    t.formTemplateId,
    t.briefTemplate,
    t.rationaleRequired ? 1 : 0,
    t.reviewPeriodDays,
    t.defaultSensitivityLabelId,
    t.retentionRuleId,
    t.executionTargetKind,
    t.executionTargetId,
    JSON.stringify(t.outcomeSteps),
    t.approvalTemplateId,
    t.starterKey,
    t.enabled ? 1 : 0,
    t.createdAt,
    t.updatedAt,
    t.updatedBy,
  ];
}

function reviewFromRow(row: DecisionReviewRow): StoredDecisionReview {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    dueAt: Number(row.due_at),
    broughtForwardReason: row.brought_forward_reason,
    status: row.status as DecisionReviewStatus,
    verdict: row.verdict as DecisionReviewVerdict | null,
    expectedSummary: row.expected_summary,
    actualSummary: row.actual_summary,
    outcomeSnapshot: parseJson<ReviewOutcomeSnapshot | null>(row.outcome_snapshot_json, null),
    materialChanges: parseJson<ReviewMaterialChange[]>(row.material_changes_json, []),
    lessonsLearned: row.lessons_learned,
    attentionItemId: row.attention_item_id,
    reviewedBy: row.reviewed_by,
    reviewedAt: row.reviewed_at === null ? null : Number(row.reviewed_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

function reviewValues(r: StoredDecisionReview): unknown[] {
  return [
    r.id,
    r.workspaceId,
    r.decisionId,
    r.dueAt,
    r.broughtForwardReason,
    r.status,
    r.verdict,
    r.expectedSummary,
    r.actualSummary,
    r.outcomeSnapshot ? JSON.stringify(r.outcomeSnapshot) : null,
    JSON.stringify(r.materialChanges),
    r.lessonsLearned,
    r.attentionItemId,
    r.reviewedBy,
    r.reviewedAt,
    r.createdAt,
    r.updatedAt,
  ];
}

function holdFromRow(row: DecisionRetentionHoldRow): StoredDecisionRetentionHold {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    projectId: row.project_id,
    holdId: row.hold_id,
    retentionRuleId: row.retention_rule_id,
    pinnedMaterialVersions: parseJson<PinnedMaterialVersion[]>(row.pinned_material_versions_json, []),
    reason: row.reason,
    placedBy: row.placed_by,
    placedAt: Number(row.placed_at),
    releasedAt: row.released_at === null ? null : Number(row.released_at),
    releasedBy: row.released_by,
  };
}

function holdValues(h: StoredDecisionRetentionHold): unknown[] {
  return [
    h.id,
    h.workspaceId,
    h.decisionId,
    h.projectId,
    h.holdId,
    h.retentionRuleId,
    JSON.stringify(h.pinnedMaterialVersions),
    h.reason,
    h.placedBy,
    h.placedAt,
    h.releasedAt,
    h.releasedBy,
  ];
}

const sqliteMarks = (n: number) => Array(n).fill("?").join(", ");
const pgMarks = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

const TYPE_COLS = `
  id, workspace_id, slug, name, description, examples_json, required_materials_json,
  form_template_id, brief_template, rationale_required, review_period_days,
  default_sensitivity_label_id, retention_rule_id, execution_target_kind, execution_target_id,
  outcome_steps_json, approval_template_id, starter_key, enabled, created_at, updated_at, updated_by
`;

const REVIEW_COLS = `
  id, workspace_id, decision_id, due_at, brought_forward_reason, status, verdict,
  expected_summary, actual_summary, outcome_snapshot_json, material_changes_json,
  lessons_learned, attention_item_id, reviewed_by, reviewed_at, created_at, updated_at
`;

const HOLD_COLS = `
  id, workspace_id, decision_id, project_id, hold_id, retention_rule_id,
  pinned_material_versions_json, reason, placed_by, placed_at, released_at, released_by
`;

function buildListTypesSql(
  dialect: "sqlite" | "postgres",
  workspaceId: string,
  filter: StoredDecisionTypeFilter = {},
): { query: string; params: unknown[] } {
  const params: unknown[] = [workspaceId];
  const where: string[] = [dialect === "sqlite" ? "workspace_id = ?" : "workspace_id = $1"];
  if (filter.enabledOnly) where.push("enabled = 1");
  if (filter.starterOnly) where.push("starter_key IS NOT NULL");
  const orderBy = dialect === "postgres"
    ? 'ORDER BY slug COLLATE "C" ASC, id COLLATE "C" ASC'
    : "ORDER BY slug ASC, id ASC";
  return {
    query: `SELECT ${TYPE_COLS} FROM decision_types WHERE ${where.join(" AND ")} ${orderBy}`,
    params,
  };
}

function buildListReviewsSql(
  dialect: "sqlite" | "postgres",
  workspaceId: string,
  filter: StoredDecisionReviewFilter = {},
): { query: string; params: unknown[] } {
  const params: unknown[] = [workspaceId];
  const add = (value: unknown) => {
    params.push(value);
    return dialect === "sqlite" ? "?" : `$${params.length}`;
  };
  const where: string[] = [dialect === "sqlite" ? "workspace_id = ?" : "workspace_id = $1"];
  if (filter.decisionId) where.push(`decision_id = ${add(filter.decisionId)}`);
  if (filter.status) {
    const list = Array.isArray(filter.status) ? filter.status : [filter.status];
    if (list.length) {
      where.push(`status IN (${list.map((s) => add(s)).join(", ")})`);
    }
  }
  if (filter.dueBeforeMs !== undefined) where.push(`due_at <= ${add(filter.dueBeforeMs)}`);
  const limitMark = add(filter.limit ?? 200);
  const orderBy = dialect === "postgres"
    ? 'ORDER BY due_at ASC, id COLLATE "C" ASC'
    : "ORDER BY due_at ASC, id ASC";
  return {
    query: `SELECT ${REVIEW_COLS} FROM decision_reviews WHERE ${where.join(" AND ")} ${orderBy} LIMIT ${limitMark}`,
    params,
  };
}

function buildListHoldsSql(
  dialect: "sqlite" | "postgres",
  workspaceId: string,
  filter: StoredRetentionHoldFilter = {},
): { query: string; params: unknown[] } {
  const params: unknown[] = [workspaceId];
  const add = (value: unknown) => {
    params.push(value);
    return dialect === "sqlite" ? "?" : `$${params.length}`;
  };
  const where: string[] = [dialect === "sqlite" ? "workspace_id = ?" : "workspace_id = $1"];
  if (filter.decisionId) where.push(`decision_id = ${add(filter.decisionId)}`);
  if (filter.projectId) where.push(`project_id = ${add(filter.projectId)}`);
  if (filter.holdId) where.push(`hold_id = ${add(filter.holdId)}`);
  if (filter.activeOnly) where.push("released_at IS NULL");
  const orderBy = dialect === "postgres"
    ? 'ORDER BY placed_at DESC, id COLLATE "C" ASC'
    : "ORDER BY placed_at DESC, id ASC";
  return {
    query: `SELECT ${HOLD_COLS} FROM decision_retention_holds WHERE ${where.join(" AND ")} ${orderBy}`,
    params,
  };
}

export function sqliteDecisionsGovernance(database: SqliteDatabase): DecisionsGovernanceRepository {
  const sql = (text: string) => database.prepare(text);

  const upsertType = sql(
    `INSERT INTO decision_types (${TYPE_COLS}) VALUES (${sqliteMarks(22)})
     ON CONFLICT (workspace_id, id) DO UPDATE SET
       slug = excluded.slug,
       name = excluded.name,
       description = excluded.description,
       examples_json = excluded.examples_json,
       required_materials_json = excluded.required_materials_json,
       form_template_id = excluded.form_template_id,
       brief_template = excluded.brief_template,
       rationale_required = excluded.rationale_required,
       review_period_days = excluded.review_period_days,
       default_sensitivity_label_id = excluded.default_sensitivity_label_id,
       retention_rule_id = excluded.retention_rule_id,
       execution_target_kind = excluded.execution_target_kind,
       execution_target_id = excluded.execution_target_id,
       outcome_steps_json = excluded.outcome_steps_json,
       approval_template_id = excluded.approval_template_id,
       starter_key = excluded.starter_key,
       enabled = excluded.enabled,
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by`,
  );
  const getType = sql(`SELECT ${TYPE_COLS} FROM decision_types WHERE workspace_id = ? AND id = ?`);
  const getTypeBySlug = sql(`SELECT ${TYPE_COLS} FROM decision_types WHERE workspace_id = ? AND slug = ?`);
  const getTypeByApprovalTemplateId = sql(
    `SELECT ${TYPE_COLS} FROM decision_types WHERE workspace_id = ? AND approval_template_id = ? LIMIT 1`,
  );
  const deleteType = sql("DELETE FROM decision_types WHERE workspace_id = ? AND id = ?");

  const putReview = sql(
    `INSERT INTO decision_reviews (${REVIEW_COLS}) VALUES (${sqliteMarks(17)})
     ON CONFLICT (workspace_id, id) DO UPDATE SET
       due_at = excluded.due_at,
       brought_forward_reason = excluded.brought_forward_reason,
       status = excluded.status,
       verdict = excluded.verdict,
       expected_summary = excluded.expected_summary,
       actual_summary = excluded.actual_summary,
       outcome_snapshot_json = excluded.outcome_snapshot_json,
       material_changes_json = excluded.material_changes_json,
       lessons_learned = excluded.lessons_learned,
       attention_item_id = excluded.attention_item_id,
       reviewed_by = excluded.reviewed_by,
       reviewed_at = excluded.reviewed_at,
       updated_at = excluded.updated_at`,
  );
  const getReview = sql(`SELECT ${REVIEW_COLS} FROM decision_reviews WHERE workspace_id = ? AND id = ?`);
  const getLatestReviewForDecision = sql(
    `SELECT ${REVIEW_COLS} FROM decision_reviews WHERE workspace_id = ? AND decision_id = ? ORDER BY created_at DESC, id DESC LIMIT 1`,
  );

  const putHold = sql(
    `INSERT INTO decision_retention_holds (${HOLD_COLS}) VALUES (${sqliteMarks(12)})
     ON CONFLICT (workspace_id, id) DO UPDATE SET
       decision_id = excluded.decision_id,
       project_id = excluded.project_id,
       hold_id = excluded.hold_id,
       retention_rule_id = excluded.retention_rule_id,
       pinned_material_versions_json = excluded.pinned_material_versions_json,
       reason = excluded.reason,
       released_at = excluded.released_at,
       released_by = excluded.released_by`,
  );
  const getHold = sql(`SELECT ${HOLD_COLS} FROM decision_retention_holds WHERE workspace_id = ? AND id = ?`);
  const listActiveForDecision = sql(
    `SELECT ${HOLD_COLS} FROM decision_retention_holds
     WHERE workspace_id = ? AND released_at IS NULL AND decision_id = ?
     ORDER BY placed_at ASC, id ASC`,
  );
  const listActiveForDecisionOrProject = sql(
    `SELECT ${HOLD_COLS} FROM decision_retention_holds
     WHERE workspace_id = ? AND released_at IS NULL AND (decision_id = ? OR project_id = ?)
     ORDER BY placed_at ASC, id ASC`,
  );

  return sqliteRepositoryOf<DecisionsGovernanceRepository>(database, {
    upsertType: (record) => { upsertType.run(...typeValues(record)); },
    getType: (workspaceId, id) => {
      const row = getType.get(workspaceId, id) as DecisionTypeRow | undefined;
      return row ? typeFromRow(row) : undefined;
    },
    getTypeBySlug: (workspaceId, slug) => {
      const row = getTypeBySlug.get(workspaceId, slug) as DecisionTypeRow | undefined;
      return row ? typeFromRow(row) : undefined;
    },
    getTypeByApprovalTemplateId: (workspaceId, approvalTemplateId) => {
      const row = getTypeByApprovalTemplateId.get(workspaceId, approvalTemplateId) as DecisionTypeRow | undefined;
      return row ? typeFromRow(row) : undefined;
    },
    listTypes: (workspaceId, filter = {}) => {
      const { query, params } = buildListTypesSql("sqlite", workspaceId, filter);
      return (sql(query).all(...params) as DecisionTypeRow[]).map(typeFromRow);
    },
    deleteType: (workspaceId, id) => Number(deleteType.run(workspaceId, id).changes) > 0,

    putReview: (review) => { putReview.run(...reviewValues(review)); },
    getReview: (workspaceId, id) => {
      const row = getReview.get(workspaceId, id) as DecisionReviewRow | undefined;
      return row ? reviewFromRow(row) : undefined;
    },
    getLatestReviewForDecision: (workspaceId, decisionId) => {
      const row = getLatestReviewForDecision.get(workspaceId, decisionId) as DecisionReviewRow | undefined;
      return row ? reviewFromRow(row) : undefined;
    },
    listReviews: (workspaceId, filter = {}) => {
      const { query, params } = buildListReviewsSql("sqlite", workspaceId, filter);
      return (sql(query).all(...params) as DecisionReviewRow[]).map(reviewFromRow);
    },

    putRetentionHold: (hold) => { putHold.run(...holdValues(hold)); },
    getRetentionHold: (workspaceId, id) => {
      const row = getHold.get(workspaceId, id) as DecisionRetentionHoldRow | undefined;
      return row ? holdFromRow(row) : undefined;
    },
    listRetentionHolds: (workspaceId, filter = {}) => {
      const { query, params } = buildListHoldsSql("sqlite", workspaceId, filter);
      return (sql(query).all(...params) as DecisionRetentionHoldRow[]).map(holdFromRow);
    },
    listActiveHoldsForDecisionOrProject: (workspaceId, decisionId, projectId) => {
      const rows = projectId
        ? listActiveForDecisionOrProject.all(workspaceId, decisionId, projectId)
        : listActiveForDecision.all(workspaceId, decisionId);
      return (rows as DecisionRetentionHoldRow[]).map(holdFromRow);
    },
  }, {
    joinMethods: [
      "upsertType",
      "getType",
      "getTypeBySlug",
      "getTypeByApprovalTemplateId",
      "putReview",
      "getReview",
      "getLatestReviewForDecision",
      "listReviews",
      "putRetentionHold",
      "listActiveHoldsForDecisionOrProject",
    ],
  });
}

export function postgresDecisionsGovernance(database: PostgresDatabase): DecisionsGovernanceRepository {
  return pgRepositoryOf<DecisionsGovernanceRepository>(database, {
    upsertType: async (on, record) => {
      await on.query(
        `INSERT INTO decision_types (${TYPE_COLS}) VALUES (${pgMarks(22)})
         ON CONFLICT (workspace_id, id) DO UPDATE SET
           slug = excluded.slug,
           name = excluded.name,
           description = excluded.description,
           examples_json = excluded.examples_json,
           required_materials_json = excluded.required_materials_json,
           form_template_id = excluded.form_template_id,
           brief_template = excluded.brief_template,
           rationale_required = excluded.rationale_required,
           review_period_days = excluded.review_period_days,
           default_sensitivity_label_id = excluded.default_sensitivity_label_id,
           retention_rule_id = excluded.retention_rule_id,
           execution_target_kind = excluded.execution_target_kind,
           execution_target_id = excluded.execution_target_id,
           outcome_steps_json = excluded.outcome_steps_json,
           approval_template_id = excluded.approval_template_id,
           starter_key = excluded.starter_key,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at,
           updated_by = excluded.updated_by`,
        typeValues(record),
      );
    },
    getType: async (on, workspaceId, id) => {
      const row = (await on.query<DecisionTypeRow>(
        `SELECT ${TYPE_COLS} FROM decision_types WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, id],
      )).rows[0];
      return row ? typeFromRow(row) : undefined;
    },
    getTypeBySlug: async (on, workspaceId, slug) => {
      const row = (await on.query<DecisionTypeRow>(
        `SELECT ${TYPE_COLS} FROM decision_types WHERE workspace_id = $1 AND slug = $2`,
        [workspaceId, slug],
      )).rows[0];
      return row ? typeFromRow(row) : undefined;
    },
    getTypeByApprovalTemplateId: async (on, workspaceId, approvalTemplateId) => {
      const row = (await on.query<DecisionTypeRow>(
        `SELECT ${TYPE_COLS} FROM decision_types WHERE workspace_id = $1 AND approval_template_id = $2 LIMIT 1`,
        [workspaceId, approvalTemplateId],
      )).rows[0];
      return row ? typeFromRow(row) : undefined;
    },
    listTypes: async (on, workspaceId, filter = {}) => {
      const { query, params } = buildListTypesSql("postgres", workspaceId, filter);
      return (await on.query<DecisionTypeRow>(query, params)).rows.map(typeFromRow);
    },
    deleteType: async (on, workspaceId, id) => {
      const res = await on.query(
        "DELETE FROM decision_types WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      );
      return (res.rowCount ?? 0) > 0;
    },

    putReview: async (on, review) => {
      await on.query(
        `INSERT INTO decision_reviews (${REVIEW_COLS}) VALUES (${pgMarks(17)})
         ON CONFLICT (workspace_id, id) DO UPDATE SET
           due_at = excluded.due_at,
           brought_forward_reason = excluded.brought_forward_reason,
           status = excluded.status,
           verdict = excluded.verdict,
           expected_summary = excluded.expected_summary,
           actual_summary = excluded.actual_summary,
           outcome_snapshot_json = excluded.outcome_snapshot_json,
           material_changes_json = excluded.material_changes_json,
           lessons_learned = excluded.lessons_learned,
           attention_item_id = excluded.attention_item_id,
           reviewed_by = excluded.reviewed_by,
           reviewed_at = excluded.reviewed_at,
           updated_at = excluded.updated_at`,
        reviewValues(review),
      );
    },
    getReview: async (on, workspaceId, id) => {
      const row = (await on.query<DecisionReviewRow>(
        `SELECT ${REVIEW_COLS} FROM decision_reviews WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, id],
      )).rows[0];
      return row ? reviewFromRow(row) : undefined;
    },
    getLatestReviewForDecision: async (on, workspaceId, decisionId) => {
      const row = (await on.query<DecisionReviewRow>(
        `SELECT ${REVIEW_COLS} FROM decision_reviews WHERE workspace_id = $1 AND decision_id = $2 ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT 1`,
        [workspaceId, decisionId],
      )).rows[0];
      return row ? reviewFromRow(row) : undefined;
    },
    listReviews: async (on, workspaceId, filter = {}) => {
      const { query, params } = buildListReviewsSql("postgres", workspaceId, filter);
      return (await on.query<DecisionReviewRow>(query, params)).rows.map(reviewFromRow);
    },

    putRetentionHold: async (on, hold) => {
      await on.query(
        `INSERT INTO decision_retention_holds (${HOLD_COLS}) VALUES (${pgMarks(12)})
         ON CONFLICT (workspace_id, id) DO UPDATE SET
           decision_id = excluded.decision_id,
           project_id = excluded.project_id,
           hold_id = excluded.hold_id,
           retention_rule_id = excluded.retention_rule_id,
           pinned_material_versions_json = excluded.pinned_material_versions_json,
           reason = excluded.reason,
           released_at = excluded.released_at,
           released_by = excluded.released_by`,
        holdValues(hold),
      );
    },
    getRetentionHold: async (on, workspaceId, id) => {
      const row = (await on.query<DecisionRetentionHoldRow>(
        `SELECT ${HOLD_COLS} FROM decision_retention_holds WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, id],
      )).rows[0];
      return row ? holdFromRow(row) : undefined;
    },
    listRetentionHolds: async (on, workspaceId, filter = {}) => {
      const { query, params } = buildListHoldsSql("postgres", workspaceId, filter);
      return (await on.query<DecisionRetentionHoldRow>(query, params)).rows.map(holdFromRow);
    },
    listActiveHoldsForDecisionOrProject: async (on, workspaceId, decisionId, projectId) => {
      const rows = projectId
        ? (await on.query<DecisionRetentionHoldRow>(
            `SELECT ${HOLD_COLS} FROM decision_retention_holds
             WHERE workspace_id = $1 AND released_at IS NULL AND (decision_id = $2 OR project_id = $3)
             ORDER BY placed_at ASC, id COLLATE "C" ASC`,
            [workspaceId, decisionId, projectId],
          )).rows
        : (await on.query<DecisionRetentionHoldRow>(
            `SELECT ${HOLD_COLS} FROM decision_retention_holds
             WHERE workspace_id = $1 AND released_at IS NULL AND decision_id = $2
             ORDER BY placed_at ASC, id COLLATE "C" ASC`,
            [workspaceId, decisionId],
          )).rows;
      return rows.map(holdFromRow);
    },
  }, {
    joinMethods: [
      "upsertType",
      "getType",
      "getTypeBySlug",
      "getTypeByApprovalTemplateId",
      "putReview",
      "getReview",
      "getLatestReviewForDecision",
      "listReviews",
      "putRetentionHold",
      "listActiveHoldsForDecisionOrProject",
    ],
  });
}
