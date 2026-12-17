import type { DecisionScope } from "@open-workspace/core/project-records";
import type {
  BriefGeneratorKind,
  ConditionWatchStatus,
  DecisionBriefContent,
  DecisionBriefsRepository,
  StoredDecisionBrief,
  StoredDecisionCondition,
  StoredDecisionRationaleVersion,
} from "@open-workspace/projects-server/brief-repository";
import { repositoryOf as pgRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP75: Decision Briefs, Bitemporal Rationale Versions, and Structured Conditions
 * (Z.4–Z.6, Z.17 E.5; DEC-BP-030 to 032, DEC-BP-105; reserved migrations 735–736).
 *
 * Strictly additive paired SQLite & PostgreSQL migrations and repository implementations:
 *   - 735: `decision_briefs` & `decision_rationale_versions`
 *   - 736: `decision_conditions`
 * Every table carries transitive ON DELETE CASCADE from `workspaces (id)`.
 */

const migration735 = (big: string) => `
  CREATE TABLE decision_briefs (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    generated_for_user_id TEXT NOT NULL,
    generated_by_kind TEXT NOT NULL CHECK (generated_by_kind IN ('model', 'outside_agent', 'person')),
    model_use TEXT,
    model_id TEXT,
    output_id TEXT NOT NULL,
    ai_labeled INTEGER NOT NULL DEFAULT 1,
    known_at ${big} NOT NULL,
    template_key TEXT NOT NULL,
    brief_json TEXT NOT NULL,
    source_access_fingerprint TEXT NOT NULL,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, decision_id, generated_for_user_id, version),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_briefs_decision_user
    ON decision_briefs (workspace_id, decision_id, generated_for_user_id, version DESC);
  CREATE INDEX decision_briefs_output
    ON decision_briefs (workspace_id, output_id);

  CREATE TABLE decision_rationale_versions (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    rationale_text TEXT NOT NULL,
    drafted_by_model INTEGER NOT NULL DEFAULT 0,
    output_id TEXT,
    edited_by_user INTEGER NOT NULL DEFAULT 0,
    author_id TEXT NOT NULL,
    valid_from ${big} NOT NULL,
    valid_to ${big},
    recorded_at ${big} NOT NULL,
    superseded_at ${big},
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, decision_id, version),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_rationale_versions_decision
    ON decision_rationale_versions (workspace_id, decision_id, version DESC);
  CREATE INDEX decision_rationale_versions_bitemporal
    ON decision_rationale_versions (workspace_id, decision_id, recorded_at ASC, valid_from ASC);
`;

const migration736 = (big: string) => `
  CREATE TABLE decision_conditions (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    option_id TEXT,
    option_version INTEGER,
    condition_text TEXT NOT NULL,
    watchable INTEGER NOT NULL DEFAULT 0,
    watch_status TEXT NOT NULL DEFAULT 'unwatched'
      CHECK (watch_status IN ('unwatched', 'watching', 'met', 'breached', 'expired')),
    source_evidence_id TEXT,
    scope TEXT NOT NULL DEFAULT 'this_case_only'
      CHECK (scope IN ('this_case_only', 'until_date', 'standing')),
    effective_until ${big},
    policy_id TEXT,
    created_at ${big} NOT NULL,
    created_by TEXT NOT NULL,
    superseded_at ${big},
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_conditions_decision
    ON decision_conditions (workspace_id, decision_id, created_at ASC);
  CREATE INDEX decision_conditions_policy
    ON decision_conditions (workspace_id, policy_id, scope);
`;

export const decisionBriefsMigrations: Migration[] = [
  {
    id: 780,
    name: "decisions_briefs_and_rationale_versions",
    sqlite: migration735("INTEGER"),
    postgres: migration735("BIGINT"),
  },
  {
    id: 781,
    name: "decisions_conditions",
    sqlite: migration736("INTEGER"),
    postgres: migration736("BIGINT"),
  },
];

export const decisionBriefsTables = [
  "decision_briefs",
  "decision_rationale_versions",
  "decision_conditions",
] as const;

interface BriefRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  version: number;
  generated_for_user_id: string;
  generated_by_kind: string;
  model_use: string | null;
  model_id: string | null;
  output_id: string;
  ai_labeled: number;
  known_at: number | string;
  template_key: string;
  brief_json: string;
  source_access_fingerprint: string;
  created_at: number | string;
  created_by: string;
}

interface RationaleRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  version: number;
  rationale_text: string;
  drafted_by_model: number;
  output_id: string | null;
  edited_by_user: number;
  author_id: string;
  valid_from: number | string;
  valid_to: number | string | null;
  recorded_at: number | string;
  superseded_at: number | string | null;
}

interface ConditionRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  option_id: string | null;
  option_version: number | null;
  condition_text: string;
  watchable: number;
  watch_status: string;
  source_evidence_id: string | null;
  scope: string;
  effective_until: number | string | null;
  policy_id: string | null;
  created_at: number | string;
  created_by: string;
  superseded_at: number | string | null;
}

function briefFromRow(row: BriefRow): StoredDecisionBrief {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    version: Number(row.version),
    generatedForUserId: row.generated_for_user_id,
    generatedByKind: row.generated_by_kind as BriefGeneratorKind,
    modelUse: row.model_use,
    modelId: row.model_id,
    outputId: row.output_id,
    aiLabeled: Number(row.ai_labeled) === 1,
    knownAt: Number(row.known_at),
    templateKey: row.template_key,
    brief: JSON.parse(row.brief_json) as DecisionBriefContent,
    sourceAccessFingerprint: row.source_access_fingerprint,
    createdAt: Number(row.created_at),
    createdBy: row.created_by,
  };
}

function briefValues(b: StoredDecisionBrief): unknown[] {
  return [
    b.id,
    b.workspaceId,
    b.decisionId,
    b.version,
    b.generatedForUserId,
    b.generatedByKind,
    b.modelUse,
    b.modelId,
    b.outputId,
    b.aiLabeled ? 1 : 0,
    b.knownAt,
    b.templateKey,
    JSON.stringify(b.brief),
    b.sourceAccessFingerprint,
    b.createdAt,
    b.createdBy,
  ];
}

function rationaleFromRow(row: RationaleRow): StoredDecisionRationaleVersion {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    version: Number(row.version),
    rationaleText: row.rationale_text,
    draftedByModel: Number(row.drafted_by_model) === 1,
    outputId: row.output_id,
    editedByUser: Number(row.edited_by_user) === 1,
    authorId: row.author_id,
    validFrom: Number(row.valid_from),
    validTo: row.valid_to !== null ? Number(row.valid_to) : null,
    recordedAt: Number(row.recorded_at),
    supersededAt: row.superseded_at !== null ? Number(row.superseded_at) : null,
  };
}

function rationaleValues(r: StoredDecisionRationaleVersion): unknown[] {
  return [
    r.id,
    r.workspaceId,
    r.decisionId,
    r.version,
    r.rationaleText,
    r.draftedByModel ? 1 : 0,
    r.outputId,
    r.editedByUser ? 1 : 0,
    r.authorId,
    r.validFrom,
    r.validTo,
    r.recordedAt,
    r.supersededAt,
  ];
}

function conditionFromRow(row: ConditionRow): StoredDecisionCondition {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    optionId: row.option_id,
    optionVersion: row.option_version !== null ? Number(row.option_version) : null,
    conditionText: row.condition_text,
    watchable: Number(row.watchable) === 1,
    watchStatus: row.watch_status as ConditionWatchStatus,
    sourceEvidenceId: row.source_evidence_id,
    scope: row.scope as DecisionScope,
    effectiveUntil: row.effective_until !== null ? Number(row.effective_until) : null,
    policyId: row.policy_id,
    createdAt: Number(row.created_at),
    createdBy: row.created_by,
    supersededAt: row.superseded_at !== null ? Number(row.superseded_at) : null,
  };
}

function conditionValues(c: StoredDecisionCondition): unknown[] {
  return [
    c.id,
    c.workspaceId,
    c.decisionId,
    c.optionId,
    c.optionVersion,
    c.conditionText,
    c.watchable ? 1 : 0,
    c.watchStatus,
    c.sourceEvidenceId,
    c.scope,
    c.effectiveUntil,
    c.policyId,
    c.createdAt,
    c.createdBy,
    c.supersededAt,
  ];
}

const marks = (n: number) => Array(n).fill("?").join(", ");
const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

export function sqliteDecisionBriefs(database: SqliteDatabase): DecisionBriefsRepository {
  const sql = (text: string) => database.prepare(text);

  const putBrief = sql(`INSERT INTO decision_briefs (
      id, workspace_id, decision_id, version, generated_for_user_id, generated_by_kind,
      model_use, model_id, output_id, ai_labeled, known_at, template_key,
      brief_json, source_access_fingerprint, created_at, created_by
    ) VALUES (${marks(16)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      brief_json = excluded.brief_json,
      source_access_fingerprint = excluded.source_access_fingerprint`);

  const getBrief = sql("SELECT * FROM decision_briefs WHERE workspace_id = ? AND id = ?");
  const getLatestBriefForUser = sql(
    `SELECT * FROM decision_briefs
      WHERE workspace_id = ? AND decision_id = ? AND generated_for_user_id = ?
      ORDER BY version DESC, created_at DESC LIMIT 1`,
  );
  const maxBriefVersion = sql(
    `SELECT COALESCE(MAX(version), 0) AS max_ver FROM decision_briefs
      WHERE workspace_id = ? AND decision_id = ? AND generated_for_user_id = ?`,
  );
  const briefedDecisions = sql("SELECT DISTINCT decision_id FROM decision_briefs WHERE workspace_id = ?");
  const listBriefsForUser = sql(
    `SELECT * FROM decision_briefs
      WHERE workspace_id = ? AND decision_id = ? AND generated_for_user_id = ?
      ORDER BY version DESC, created_at DESC LIMIT ?`,
  );

  const insertRationale = sql(`INSERT INTO decision_rationale_versions (
      id, workspace_id, decision_id, version, rationale_text, drafted_by_model,
      output_id, edited_by_user, author_id, valid_from, valid_to, recorded_at, superseded_at
    ) VALUES (${marks(13)})`);
  const closeRationales = sql(
    `UPDATE decision_rationale_versions
        SET valid_to = COALESCE(valid_to, ?), superseded_at = ?
      WHERE workspace_id = ? AND decision_id = ? AND superseded_at IS NULL`,
  );
  const maxRationaleVersion = sql(
    `SELECT COALESCE(MAX(version), 0) AS max_ver FROM decision_rationale_versions
      WHERE workspace_id = ? AND decision_id = ?`,
  );

  const putCondition = sql(`INSERT INTO decision_conditions (
      id, workspace_id, decision_id, option_id, option_version, condition_text,
      watchable, watch_status, source_evidence_id, scope, effective_until,
      policy_id, created_at, created_by, superseded_at
    ) VALUES (${marks(15)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      watchable = excluded.watchable,
      watch_status = excluded.watch_status,
      scope = excluded.scope,
      effective_until = excluded.effective_until,
      policy_id = excluded.policy_id,
      superseded_at = excluded.superseded_at`);

  return sqliteRepositoryOf<DecisionBriefsRepository>(database, {
    putBrief: (brief) => {
      putBrief.run(...briefValues(brief));
    },
    getBrief: (workspaceId, briefId) => {
      const row = getBrief.get(workspaceId, briefId) as BriefRow | undefined;
      return row ? briefFromRow(row) : undefined;
    },
    getLatestBriefForUser: (workspaceId, decisionId, generatedForUserId) => {
      const row = getLatestBriefForUser.get(workspaceId, decisionId, generatedForUserId) as BriefRow | undefined;
      return row ? briefFromRow(row) : undefined;
    },
    nextBriefVersion: (workspaceId, decisionId, generatedForUserId) => {
      const row = maxBriefVersion.get(workspaceId, decisionId, generatedForUserId) as { max_ver: number } | undefined;
      return Number(row?.max_ver ?? 0) + 1;
    },
    listBriefedDecisionIds: (workspaceId) => (briefedDecisions.all(workspaceId) as { decision_id: string }[]).map((row) => row.decision_id),
    listBriefsForUser: (workspaceId, decisionId, generatedForUserId, limit = 50) => {
      const clamped = Math.min(Math.max(limit, 1), 200);
      return (listBriefsForUser.all(workspaceId, decisionId, generatedForUserId, clamped) as BriefRow[]).map(briefFromRow);
    },

    insertRationaleVersion: (version) => {
      insertRationale.run(...rationaleValues(version));
    },
    closeActiveRationaleVersions: (workspaceId, decisionId, closedAt) => {
      closeRationales.run(closedAt, closedAt, workspaceId, decisionId);
    },
    nextRationaleVersion: (workspaceId, decisionId) => {
      const row = maxRationaleVersion.get(workspaceId, decisionId) as { max_ver: number } | undefined;
      return Number(row?.max_ver ?? 0) + 1;
    },
    listRationaleVersions: (workspaceId, decisionId, filter = {}) => {
      const where = ["workspace_id = ?", "decision_id = ?"];
      const params: unknown[] = [workspaceId, decisionId];
      if (filter.knownAt !== undefined) {
        where.push("recorded_at <= ?", "(superseded_at IS NULL OR superseded_at > ?)");
        params.push(filter.knownAt, filter.knownAt);
      } else if (!filter.includeSuperseded) {
        where.push("superseded_at IS NULL");
      }
      if (filter.asOf !== undefined) {
        where.push("valid_from <= ?", "(valid_to IS NULL OR valid_to > ?)");
        params.push(filter.asOf, filter.asOf);
      }
      const rows = sql(
        `SELECT * FROM decision_rationale_versions WHERE ${where.join(" AND ")} ORDER BY version DESC, recorded_at DESC`,
      ).all(...params) as RationaleRow[];
      return rows.map(rationaleFromRow);
    },

    putCondition: (condition) => {
      putCondition.run(...conditionValues(condition));
    },
    listConditions: (workspaceId, decisionId, filter = {}) => {
      const where = ["workspace_id = ?", "decision_id = ?"];
      const params: unknown[] = [workspaceId, decisionId];
      if (filter.optionId) {
        where.push("option_id = ?");
        params.push(filter.optionId);
      }
      if (filter.optionVersion !== undefined) {
        where.push("option_version = ?");
        params.push(filter.optionVersion);
      }
      if (!filter.includeSuperseded) {
        where.push("superseded_at IS NULL");
      }
      if (filter.watchableOnly) {
        where.push("watchable = 1");
      }
      const rows = sql(
        `SELECT * FROM decision_conditions WHERE ${where.join(" AND ")} ORDER BY created_at ASC, id ASC`,
      ).all(...params) as ConditionRow[];
      return rows.map(conditionFromRow);
    },
    listConditionsByPolicy: (workspaceId, policyId, filter = {}) => {
      const where = ["workspace_id = ?", "policy_id = ?"];
      const params: unknown[] = [workspaceId, policyId];
      if (filter.scope) {
        where.push("scope = ?");
        params.push(filter.scope);
      }
      if (filter.sinceMs !== undefined) {
        where.push("created_at >= ?");
        params.push(filter.sinceMs);
      }
      if (!filter.includeSuperseded) {
        where.push("superseded_at IS NULL");
      }
      const rows = sql(
        `SELECT * FROM decision_conditions WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC`,
      ).all(...params) as ConditionRow[];
      return rows.map(conditionFromRow);
    },
  });
}

export function postgresDecisionBriefs(database: PostgresDatabase): DecisionBriefsRepository {
  return pgRepositoryOf<DecisionBriefsRepository>(database, {
    putBrief: async (on, brief) => {
      await on.query(
        `INSERT INTO decision_briefs (
          id, workspace_id, decision_id, version, generated_for_user_id, generated_by_kind,
          model_use, model_id, output_id, ai_labeled, known_at, template_key,
          brief_json, source_access_fingerprint, created_at, created_by
        ) VALUES (${ph(16)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          brief_json = EXCLUDED.brief_json,
          source_access_fingerprint = EXCLUDED.source_access_fingerprint`,
        briefValues(brief),
      );
    },
    getBrief: async (on, workspaceId, briefId) => {
      const { rows } = await on.query<BriefRow>(
        "SELECT * FROM decision_briefs WHERE workspace_id = $1 AND id = $2",
        [workspaceId, briefId],
      );
      return rows[0] ? briefFromRow(rows[0]) : undefined;
    },
    getLatestBriefForUser: async (on, workspaceId, decisionId, generatedForUserId) => {
      const { rows } = await on.query<BriefRow>(
        `SELECT * FROM decision_briefs
          WHERE workspace_id = $1 AND decision_id = $2 AND generated_for_user_id = $3
          ORDER BY version DESC, created_at DESC LIMIT 1`,
        [workspaceId, decisionId, generatedForUserId],
      );
      return rows[0] ? briefFromRow(rows[0]) : undefined;
    },
    nextBriefVersion: async (on, workspaceId, decisionId, generatedForUserId) => {
      const { rows } = await on.query<{ max_ver: number | string }>(
        `SELECT COALESCE(MAX(version), 0) AS max_ver FROM decision_briefs
          WHERE workspace_id = $1 AND decision_id = $2 AND generated_for_user_id = $3`,
        [workspaceId, decisionId, generatedForUserId],
      );
      return Number(rows[0]?.max_ver ?? 0) + 1;
    },
    listBriefedDecisionIds: async (on, workspaceId) => {
      const { rows } = await on.query<{ decision_id: string }>("SELECT DISTINCT decision_id FROM decision_briefs WHERE workspace_id = $1", [workspaceId]);
      return rows.map((row) => row.decision_id);
    },
    listBriefsForUser: async (on, workspaceId, decisionId, generatedForUserId, limit = 50) => {
      const clamped = Math.min(Math.max(limit, 1), 200);
      const { rows } = await on.query<BriefRow>(
        `SELECT * FROM decision_briefs
          WHERE workspace_id = $1 AND decision_id = $2 AND generated_for_user_id = $3
          ORDER BY version DESC, created_at DESC LIMIT $4`,
        [workspaceId, decisionId, generatedForUserId, clamped],
      );
      return rows.map(briefFromRow);
    },

    insertRationaleVersion: async (on, version) => {
      await on.query(
        `INSERT INTO decision_rationale_versions (
          id, workspace_id, decision_id, version, rationale_text, drafted_by_model,
          output_id, edited_by_user, author_id, valid_from, valid_to, recorded_at, superseded_at
        ) VALUES (${ph(13)})`,
        rationaleValues(version),
      );
    },
    closeActiveRationaleVersions: async (on, workspaceId, decisionId, closedAt) => {
      await on.query(
        `UPDATE decision_rationale_versions
            SET valid_to = COALESCE(valid_to, $1), superseded_at = $2
          WHERE workspace_id = $3 AND decision_id = $4 AND superseded_at IS NULL`,
        [closedAt, closedAt, workspaceId, decisionId],
      );
    },
    nextRationaleVersion: async (on, workspaceId, decisionId) => {
      const { rows } = await on.query<{ max_ver: number | string }>(
        `SELECT COALESCE(MAX(version), 0) AS max_ver FROM decision_rationale_versions
          WHERE workspace_id = $1 AND decision_id = $2`,
        [workspaceId, decisionId],
      );
      return Number(rows[0]?.max_ver ?? 0) + 1;
    },
    listRationaleVersions: async (on, workspaceId, decisionId, filter = {}) => {
      const where = ["workspace_id = $1", "decision_id = $2"];
      const params: unknown[] = [workspaceId, decisionId];
      const next = (val: unknown) => {
        params.push(val);
        return `$${params.length}`;
      };
      if (filter.knownAt !== undefined) {
        const p1 = next(filter.knownAt);
        const p2 = next(filter.knownAt);
        where.push(`recorded_at <= ${p1}`, `(superseded_at IS NULL OR superseded_at > ${p2})`);
      } else if (!filter.includeSuperseded) {
        where.push("superseded_at IS NULL");
      }
      if (filter.asOf !== undefined) {
        const p1 = next(filter.asOf);
        const p2 = next(filter.asOf);
        where.push(`valid_from <= ${p1}`, `(valid_to IS NULL OR valid_to > ${p2})`);
      }
      const { rows } = await on.query<RationaleRow>(
        `SELECT * FROM decision_rationale_versions WHERE ${where.join(" AND ")} ORDER BY version DESC, recorded_at DESC`,
        params,
      );
      return rows.map(rationaleFromRow);
    },

    putCondition: async (on, condition) => {
      await on.query(
        `INSERT INTO decision_conditions (
          id, workspace_id, decision_id, option_id, option_version, condition_text,
          watchable, watch_status, source_evidence_id, scope, effective_until,
          policy_id, created_at, created_by, superseded_at
        ) VALUES (${ph(15)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          watchable = EXCLUDED.watchable,
          watch_status = EXCLUDED.watch_status,
          scope = EXCLUDED.scope,
          effective_until = EXCLUDED.effective_until,
          policy_id = EXCLUDED.policy_id,
          superseded_at = EXCLUDED.superseded_at`,
        conditionValues(condition),
      );
    },
    listConditions: async (on, workspaceId, decisionId, filter = {}) => {
      const where = ["workspace_id = $1", "decision_id = $2"];
      const params: unknown[] = [workspaceId, decisionId];
      const next = (val: unknown) => {
        params.push(val);
        return `$${params.length}`;
      };
      if (filter.optionId) {
        where.push(`option_id = ${next(filter.optionId)}`);
      }
      if (filter.optionVersion !== undefined) {
        where.push(`option_version = ${next(filter.optionVersion)}`);
      }
      if (!filter.includeSuperseded) {
        where.push("superseded_at IS NULL");
      }
      if (filter.watchableOnly) {
        where.push("watchable = 1");
      }
      const { rows } = await on.query<ConditionRow>(
        `SELECT * FROM decision_conditions WHERE ${where.join(" AND ")} ORDER BY created_at ASC, id COLLATE "C" ASC`,
        params,
      );
      return rows.map(conditionFromRow);
    },
    listConditionsByPolicy: async (on, workspaceId, policyId, filter = {}) => {
      const where = ["workspace_id = $1", "policy_id = $2"];
      const params: unknown[] = [workspaceId, policyId];
      const next = (val: unknown) => {
        params.push(val);
        return `$${params.length}`;
      };
      if (filter.scope) {
        where.push(`scope = ${next(filter.scope)}`);
      }
      if (filter.sinceMs !== undefined) {
        where.push(`created_at >= ${next(filter.sinceMs)}`);
      }
      if (!filter.includeSuperseded) {
        where.push("superseded_at IS NULL");
      }
      const { rows } = await on.query<ConditionRow>(
        `SELECT * FROM decision_conditions WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" ASC`,
        params,
      );
      return rows.map(conditionFromRow);
    },
  });
}
