import type {
  DecisionEvidenceRepository,
  StoredEvidenceFilter,
} from "@open-workspace/projects-server/evidence-repository";
import { repositoryOf as postgresRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import {
  decisionEvidenceFromRow,
  decisionEvidenceValues,
  recommendationLabelFromRow,
  recommendationLabelValues,
  type DecisionEvidenceRow,
  type DecisionRecommendationLabelRow,
} from "./schema/project-evidence.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * Paired SQLite & PostgreSQL implementations of `DecisionEvidenceRepository`
 * (BP89; Z.17 E.1–E.4, E.11, E.14; migrations 715–717).
 *
 * Strictly append-only for evidence versions: `insertEvidence` inserts a new row, and
 * `closeEvidenceRecord` ONLY closes `superseded_at` + `superseded_by_id` where `superseded_at IS NULL`.
 */

const sqliteMarks = (n: number) => Array(n).fill("?").join(", ");
const pgMarks = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

const EVIDENCE_COLUMNS = `
  id, workspace_id, decision_id, kind, stance, option_id, option_version,
  anchor_json, quote_json, author_id, author_kind,
  valid_from, valid_to, recorded_at, superseded_at, superseded_by_id,
  assertion, confirmed_by, confirmed_at, rejected_by, rejected_at,
  conditions_json, scope, outcome_step_key, graded_outcome,
  provenance_json, summary, basis_json, metadata_json
`;

const LABEL_COLUMNS = `
  id, workspace_id, decision_id, recommendation_id, option_id, recommended_version,
  chosen_option_id, chosen_version, adoption_label, preference_pair_json,
  by_id, by_kind, on_behalf_of, decided_at, recorded_at
`;

function buildListEvidenceSql(
  dialect: "sqlite" | "postgres",
  workspaceId: string,
  decisionId: string,
  filter: StoredEvidenceFilter = {},
): { query: string; params: unknown[] } {
  const params: unknown[] = [workspaceId, decisionId];
  const ph = () => (dialect === "sqlite" ? "?" : `$${params.length}`);
  const add = (value: unknown) => {
    params.push(value);
    return ph();
  };

  const where: string[] = [
    dialect === "sqlite" ? "workspace_id = ?" : "workspace_id = $1",
    dialect === "sqlite" ? "decision_id = ?" : "decision_id = $2",
  ];

  if (filter.knownAtMs !== undefined) {
    const k1 = add(filter.knownAtMs);
    const k2 = add(filter.knownAtMs);
    where.push(`recorded_at <= ${k1} AND (superseded_at IS NULL OR superseded_at > ${k2})`);
  } else if (!filter.includeSuperseded) {
    where.push("superseded_at IS NULL");
  }

  if (filter.asOfMs !== undefined) {
    const a1 = add(filter.asOfMs);
    const a2 = add(filter.asOfMs);
    where.push(`valid_from <= ${a1} AND (valid_to IS NULL OR valid_to > ${a2})`);
  }

  if (filter.kinds?.length) {
    const marks = filter.kinds.map((k) => add(k));
    where.push(`kind IN (${marks.join(", ")})`);
  }

  if (filter.optionId) {
    where.push(`option_id = ${add(filter.optionId)}`);
  }

  if (filter.optionVersion !== undefined) {
    where.push(`option_version = ${add(filter.optionVersion)}`);
  }

  if (filter.assertions?.length) {
    const marks = filter.assertions.map((a) => add(a));
    where.push(`assertion IN (${marks.join(", ")})`);
  }

  const limitMark = add(filter.limit ?? 500);
  const orderBy = dialect === "postgres"
    ? 'ORDER BY recorded_at ASC, id COLLATE "C" ASC'
    : "ORDER BY recorded_at ASC, id ASC";

  return {
    query: `SELECT ${EVIDENCE_COLUMNS} FROM decision_evidence WHERE ${where.join(" AND ")} ${orderBy} LIMIT ${limitMark}`,
    params,
  };
}

export function sqliteDecisionEvidence(database: SqliteDatabase): DecisionEvidenceRepository {
  const sql = (text: string) => database.prepare(text);

  const insertEvidence = sql(
    `INSERT INTO decision_evidence (${EVIDENCE_COLUMNS}) VALUES (${sqliteMarks(29)})`,
  );
  const closeEvidenceRecord = sql(
    "UPDATE decision_evidence SET superseded_at = ?, superseded_by_id = ? WHERE workspace_id = ? AND id = ? AND superseded_at IS NULL",
  );
  const getEvidence = sql(
    `SELECT ${EVIDENCE_COLUMNS} FROM decision_evidence WHERE workspace_id = ? AND id = ?`,
  );
  const listInferredForAuthor = sql(
    `SELECT ${EVIDENCE_COLUMNS} FROM decision_evidence
     WHERE workspace_id = ? AND author_id = ? AND assertion = 'inferred' AND superseded_at IS NULL
     ORDER BY recorded_at DESC, id ASC LIMIT ?`,
  );
  const putRecommendationLabel = sql(
    `INSERT INTO decision_recommendation_labels (${LABEL_COLUMNS}) VALUES (${sqliteMarks(15)})
     ON CONFLICT (workspace_id, decision_id, recommendation_id) DO UPDATE SET
       option_id = excluded.option_id,
       recommended_version = excluded.recommended_version,
       chosen_option_id = excluded.chosen_option_id,
       chosen_version = excluded.chosen_version,
       adoption_label = excluded.adoption_label,
       preference_pair_json = excluded.preference_pair_json,
       by_id = excluded.by_id,
       by_kind = excluded.by_kind,
       on_behalf_of = excluded.on_behalf_of,
       decided_at = excluded.decided_at,
       recorded_at = excluded.recorded_at`,
  );
  const listRecommendationLabels = sql(
    `SELECT ${LABEL_COLUMNS} FROM decision_recommendation_labels
     WHERE workspace_id = ? AND decision_id = ?
     ORDER BY decided_at ASC, id ASC`,
  );
  const deleteRecommendationLabels = sql(
    "DELETE FROM decision_recommendation_labels WHERE workspace_id = ? AND decision_id = ?",
  );

  return sqliteRepositoryOf<DecisionEvidenceRepository>(database, {
    insertEvidence: (item) => {
      insertEvidence.run(...decisionEvidenceValues(item));
    },
    closeEvidenceRecord: (workspaceId, id, supersededAt, supersededById) =>
      Number(closeEvidenceRecord.run(supersededAt, supersededById, workspaceId, id).changes) > 0,
    getEvidence: (workspaceId, id) => {
      const row = getEvidence.get(workspaceId, id) as DecisionEvidenceRow | undefined;
      return row ? decisionEvidenceFromRow(row) : undefined;
    },
    listEvidence: (workspaceId, decisionId, filter = {}) => {
      const { query, params } = buildListEvidenceSql("sqlite", workspaceId, decisionId, filter);
      return (sql(query).all(...params) as DecisionEvidenceRow[]).map(decisionEvidenceFromRow);
    },
    listInferredForAuthor: (workspaceId, authorId, limit = 100) =>
      (listInferredForAuthor.all(workspaceId, authorId, limit) as DecisionEvidenceRow[]).map(decisionEvidenceFromRow),
    putRecommendationLabel: (label) => {
      putRecommendationLabel.run(...recommendationLabelValues(label));
    },
    listRecommendationLabels: (workspaceId, decisionId) =>
      (listRecommendationLabels.all(workspaceId, decisionId) as DecisionRecommendationLabelRow[]).map(recommendationLabelFromRow),
    deleteRecommendationLabels: (workspaceId, decisionId) => {
      deleteRecommendationLabels.run(workspaceId, decisionId);
    },
  }, {
    // Allow ProjectRecordsService transactions (`decide`, `syncResolution`, `reopen`) to persist or clear labels atomically.
    joinMethods: ["putRecommendationLabel", "deleteRecommendationLabels"],
  });
}

export function postgresDecisionEvidence(database: PostgresDatabase): DecisionEvidenceRepository {
  return postgresRepositoryOf<DecisionEvidenceRepository>(database, {
    insertEvidence: async (on, item) => {
      await on.query(
        `INSERT INTO decision_evidence (${EVIDENCE_COLUMNS}) VALUES (${pgMarks(29)})`,
        decisionEvidenceValues(item),
      );
    },
    closeEvidenceRecord: async (on, workspaceId, id, supersededAt, supersededById) => {
      const res = await on.query(
        "UPDATE decision_evidence SET superseded_at = $1, superseded_by_id = $2 WHERE workspace_id = $3 AND id = $4 AND superseded_at IS NULL",
        [supersededAt, supersededById, workspaceId, id],
      );
      return (res.rowCount ?? 0) > 0;
    },
    getEvidence: async (on, workspaceId, id) => {
      const row = (await on.query<DecisionEvidenceRow>(
        `SELECT ${EVIDENCE_COLUMNS} FROM decision_evidence WHERE workspace_id = $1 AND id = $2`,
        [workspaceId, id],
      )).rows[0];
      return row ? decisionEvidenceFromRow(row) : undefined;
    },
    listEvidence: async (on, workspaceId, decisionId, filter = {}) => {
      const { query, params } = buildListEvidenceSql("postgres", workspaceId, decisionId, filter);
      return (await on.query<DecisionEvidenceRow>(query, params)).rows.map(decisionEvidenceFromRow);
    },
    listInferredForAuthor: async (on, workspaceId, authorId, limit = 100) =>
      (await on.query<DecisionEvidenceRow>(
        `SELECT ${EVIDENCE_COLUMNS} FROM decision_evidence
         WHERE workspace_id = $1 AND author_id = $2 AND assertion = 'inferred' AND superseded_at IS NULL
         ORDER BY recorded_at DESC, id COLLATE "C" ASC LIMIT $3`,
        [workspaceId, authorId, limit],
      )).rows.map(decisionEvidenceFromRow),
    putRecommendationLabel: async (on, label) => {
      await on.query(
        `INSERT INTO decision_recommendation_labels (${LABEL_COLUMNS}) VALUES (${pgMarks(15)})
         ON CONFLICT (workspace_id, decision_id, recommendation_id) DO UPDATE SET
           option_id = excluded.option_id,
           recommended_version = excluded.recommended_version,
           chosen_option_id = excluded.chosen_option_id,
           chosen_version = excluded.chosen_version,
           adoption_label = excluded.adoption_label,
           preference_pair_json = excluded.preference_pair_json,
           by_id = excluded.by_id,
           by_kind = excluded.by_kind,
           on_behalf_of = excluded.on_behalf_of,
           decided_at = excluded.decided_at,
           recorded_at = excluded.recorded_at`,
        recommendationLabelValues(label),
      );
    },
    listRecommendationLabels: async (on, workspaceId, decisionId) =>
      (await on.query<DecisionRecommendationLabelRow>(
        `SELECT ${LABEL_COLUMNS} FROM decision_recommendation_labels
         WHERE workspace_id = $1 AND decision_id = $2
         ORDER BY decided_at ASC, id COLLATE "C" ASC`,
        [workspaceId, decisionId],
      )).rows.map(recommendationLabelFromRow),
    deleteRecommendationLabels: async (on, workspaceId, decisionId) => {
      await on.query(
        "DELETE FROM decision_recommendation_labels WHERE workspace_id = $1 AND decision_id = $2",
        [workspaceId, decisionId],
      );
    },
  }, {
    // Allow ProjectRecordsService transactions (`decide`, `syncResolution`, `reopen`) to persist or clear labels atomically.
    joinMethods: ["putRecommendationLabel", "deleteRecommendationLabels"],
  });
}
