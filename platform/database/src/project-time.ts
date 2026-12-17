import type {
  DecisionTimeRepository,
  StoredDecisionTimeMetadata,
} from "@open-workspace/projects-server/time-service";
import { repositoryOf as pgRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP83-Lite: Lightweight Time in Decisions (DEC-BP-060, DEC-BP-062, DEC-BP-AT-21, DEC-BP-AT-22;
 * strictly additive paired SQLite & PostgreSQL migration 815).
 *
 * Stores per-decision deadline, earliest option closing time, P0 pre-deadline elevation window,
 * validity window (`effective_from`, `effective_until`), renewal lead days, supersession chain
 * (`supersedes_decision_id`, `superseded_by_decision_id`), and atomic alert deduplication
 * timestamps (`deadline_alert_sent_at`, `renewal_alert_sent_at`).
 *
 * Carries transitive `ON DELETE CASCADE` from both `workspaces (id)` and `decisions (workspace_id, id)`.
 */

const migration815 = (big: string) => `
  CREATE TABLE decision_time_metadata (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    deadline_at ${big},
    earliest_option_closes_at ${big},
    elevate_to_p0_hours INTEGER NOT NULL DEFAULT 12 CHECK (elevate_to_p0_hours >= 0),
    effective_from ${big},
    effective_until ${big},
    renewal_lead_days INTEGER NOT NULL DEFAULT 14 CHECK (renewal_lead_days >= 0),
    supersedes_decision_id TEXT,
    superseded_by_decision_id TEXT,
    deadline_alert_sent_at ${big},
    renewal_alert_sent_at ${big},
    updated_at ${big} NOT NULL,
    updated_by TEXT NOT NULL,
    PRIMARY KEY (workspace_id, decision_id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_time_metadata_deadline
    ON decision_time_metadata (workspace_id, deadline_at);
  CREATE INDEX decision_time_metadata_effective_until
    ON decision_time_metadata (workspace_id, effective_until);
  CREATE INDEX decision_time_metadata_supersedes
    ON decision_time_metadata (workspace_id, supersedes_decision_id);
`;

export const decisionTimeMigrations: Migration[] = [
  {
    id: 815,
    name: "decisions_time_metadata",
    sqlite: migration815("INTEGER"),
    postgres: migration815("BIGINT"),
  },
];

export const decisionTimeTables = ["decision_time_metadata"] as const;

interface DecisionTimeRow {
  workspace_id: string;
  decision_id: string;
  deadline_at: number | string | null;
  earliest_option_closes_at: number | string | null;
  elevate_to_p0_hours: number;
  effective_from: number | string | null;
  effective_until: number | string | null;
  renewal_lead_days: number;
  supersedes_decision_id: string | null;
  superseded_by_decision_id: string | null;
  deadline_alert_sent_at: number | string | null;
  renewal_alert_sent_at: number | string | null;
  updated_at: number | string;
  updated_by: string;
}

function fromRow(row: DecisionTimeRow): StoredDecisionTimeMetadata {
  return {
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    deadlineAt: row.deadline_at === null ? null : Number(row.deadline_at),
    earliestOptionClosesAt: row.earliest_option_closes_at === null ? null : Number(row.earliest_option_closes_at),
    elevateToP0Hours: Number(row.elevate_to_p0_hours),
    effectiveFrom: row.effective_from === null ? null : Number(row.effective_from),
    effectiveUntil: row.effective_until === null ? null : Number(row.effective_until),
    renewalLeadDays: Number(row.renewal_lead_days),
    supersedesDecisionId: row.supersedes_decision_id,
    supersededByDecisionId: row.superseded_by_decision_id,
    deadlineAlertSentAt: row.deadline_alert_sent_at === null ? null : Number(row.deadline_alert_sent_at),
    renewalAlertSentAt: row.renewal_alert_sent_at === null ? null : Number(row.renewal_alert_sent_at),
    updatedAt: Number(row.updated_at),
    updatedBy: row.updated_by,
  };
}

function toValues(r: StoredDecisionTimeMetadata): unknown[] {
  return [
    r.workspaceId,
    r.decisionId,
    r.deadlineAt,
    r.earliestOptionClosesAt,
    r.elevateToP0Hours,
    r.effectiveFrom,
    r.effectiveUntil,
    r.renewalLeadDays,
    r.supersedesDecisionId,
    r.supersededByDecisionId,
    r.deadlineAlertSentAt,
    r.renewalAlertSentAt,
    r.updatedAt,
    r.updatedBy,
  ];
}

const COLUMNS = `
  workspace_id, decision_id, deadline_at, earliest_option_closes_at, elevate_to_p0_hours,
  effective_from, effective_until, renewal_lead_days, supersedes_decision_id, superseded_by_decision_id,
  deadline_alert_sent_at, renewal_alert_sent_at, updated_at, updated_by
`;

export function sqliteDecisionTime(database: SqliteDatabase): DecisionTimeRepository {
  const sql = (text: string) => database.prepare(text);

  const getStmt = sql(`SELECT ${COLUMNS} FROM decision_time_metadata WHERE workspace_id = ? AND decision_id = ?`);
  const listAllStmt = sql(`SELECT ${COLUMNS} FROM decision_time_metadata WHERE workspace_id = ?`);
  const upsertStmt = sql(
    `INSERT INTO decision_time_metadata (${COLUMNS})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id, decision_id) DO UPDATE SET
       deadline_at = excluded.deadline_at,
       earliest_option_closes_at = excluded.earliest_option_closes_at,
       elevate_to_p0_hours = excluded.elevate_to_p0_hours,
       effective_from = excluded.effective_from,
       effective_until = excluded.effective_until,
       renewal_lead_days = excluded.renewal_lead_days,
       supersedes_decision_id = excluded.supersedes_decision_id,
       superseded_by_decision_id = excluded.superseded_by_decision_id,
       deadline_alert_sent_at = excluded.deadline_alert_sent_at,
       renewal_alert_sent_at = excluded.renewal_alert_sent_at,
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by`,
  );
  const ensureStmt = sql(
    `INSERT INTO decision_time_metadata (${COLUMNS})
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id, decision_id) DO NOTHING`,
  );
  const claimDeadlineStmt = sql(
    `UPDATE decision_time_metadata
     SET deadline_alert_sent_at = ?, updated_at = ?
     WHERE workspace_id = ? AND decision_id = ? AND deadline_alert_sent_at IS NULL`,
  );
  const claimRenewalStmt = sql(
    `UPDATE decision_time_metadata
     SET renewal_alert_sent_at = ?, updated_at = ?
     WHERE workspace_id = ? AND decision_id = ? AND renewal_alert_sent_at IS NULL`,
  );
  const setSupersededByStmt = sql(
    `INSERT INTO decision_time_metadata (
       workspace_id, decision_id, superseded_by_decision_id, updated_at, updated_by
     ) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (workspace_id, decision_id) DO UPDATE SET
       superseded_by_decision_id = excluded.superseded_by_decision_id,
       updated_at = excluded.updated_at,
       updated_by = excluded.updated_by`,
  );
  const findBySupersedesStmt = sql(
    `SELECT ${COLUMNS} FROM decision_time_metadata
     WHERE workspace_id = ? AND supersedes_decision_id = ?`,
  );

  return sqliteRepositoryOf<DecisionTimeRepository>(database, {
    get: (workspaceId, decisionId) => {
      const row = getStmt.get(workspaceId, decisionId) as DecisionTimeRow | undefined;
      return row ? fromRow(row) : undefined;
    },
    listAll: (workspaceId) => {
      const rows = listAllStmt.all(workspaceId) as DecisionTimeRow[];
      return rows.map(fromRow);
    },
    upsert: (record) => {
      upsertStmt.run(...toValues(record));
    },
    ensureRow: (record) => {
      ensureStmt.run(...toValues(record));
    },
    claimDeadlineAlert: (workspaceId, decisionId, sentAt) => {
      const info = claimDeadlineStmt.run(sentAt, sentAt, workspaceId, decisionId);
      return Number(info.changes) > 0;
    },
    claimRenewalAlert: (workspaceId, decisionId, sentAt) => {
      const info = claimRenewalStmt.run(sentAt, sentAt, workspaceId, decisionId);
      return Number(info.changes) > 0;
    },
    setSupersededBy: (workspaceId, decisionId, supersededByDecisionId, updatedAt, updatedBy) => {
      setSupersededByStmt.run(workspaceId, decisionId, supersededByDecisionId, updatedAt, updatedBy);
    },
    findBySupersedes: (workspaceId, supersedesDecisionId) => {
      const rows = findBySupersedesStmt.all(workspaceId, supersedesDecisionId) as DecisionTimeRow[];
      return rows.map(fromRow);
    },
  }, {
    // Allow ProjectRecordsService transactions (`decide`, `reopen`) to record/clear `superseded_by_decision_id` atomically.
    joinMethods: ["get", "setSupersededBy"],
  });
}

export function postgresDecisionTime(database: PostgresDatabase): DecisionTimeRepository {
  return pgRepositoryOf<DecisionTimeRepository>(database, {
    get: async (on, workspaceId, decisionId) => {
      const { rows } = await on.query<DecisionTimeRow>(
        `SELECT ${COLUMNS} FROM decision_time_metadata WHERE workspace_id = $1 AND decision_id = $2`,
        [workspaceId, decisionId],
      );
      return rows[0] ? fromRow(rows[0]) : undefined;
    },
    listAll: async (on, workspaceId) => {
      const { rows } = await on.query<DecisionTimeRow>(
        `SELECT ${COLUMNS} FROM decision_time_metadata WHERE workspace_id = $1`,
        [workspaceId],
      );
      return rows.map(fromRow);
    },
    upsert: async (on, record) => {
      await on.query(
        `INSERT INTO decision_time_metadata (${COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (workspace_id, decision_id) DO UPDATE SET
           deadline_at = EXCLUDED.deadline_at,
           earliest_option_closes_at = EXCLUDED.earliest_option_closes_at,
           elevate_to_p0_hours = EXCLUDED.elevate_to_p0_hours,
           effective_from = EXCLUDED.effective_from,
           effective_until = EXCLUDED.effective_until,
           renewal_lead_days = EXCLUDED.renewal_lead_days,
           supersedes_decision_id = EXCLUDED.supersedes_decision_id,
           superseded_by_decision_id = EXCLUDED.superseded_by_decision_id,
           deadline_alert_sent_at = EXCLUDED.deadline_alert_sent_at,
           renewal_alert_sent_at = EXCLUDED.renewal_alert_sent_at,
           updated_at = EXCLUDED.updated_at,
           updated_by = EXCLUDED.updated_by`,
        toValues(record),
      );
    },
    ensureRow: async (on, record) => {
      await on.query(
        `INSERT INTO decision_time_metadata (${COLUMNS})
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (workspace_id, decision_id) DO NOTHING`,
        toValues(record),
      );
    },
    claimDeadlineAlert: async (on, workspaceId, decisionId, sentAt) => {
      const res = await on.query(
        `UPDATE decision_time_metadata
         SET deadline_alert_sent_at = $1, updated_at = $1
         WHERE workspace_id = $2 AND decision_id = $3 AND deadline_alert_sent_at IS NULL`,
        [sentAt, workspaceId, decisionId],
      );
      return (res.rowCount ?? 0) > 0;
    },
    claimRenewalAlert: async (on, workspaceId, decisionId, sentAt) => {
      const res = await on.query(
        `UPDATE decision_time_metadata
         SET renewal_alert_sent_at = $1, updated_at = $1
         WHERE workspace_id = $2 AND decision_id = $3 AND renewal_alert_sent_at IS NULL`,
        [sentAt, workspaceId, decisionId],
      );
      return (res.rowCount ?? 0) > 0;
    },
    setSupersededBy: async (on, workspaceId, decisionId, supersededByDecisionId, updatedAt, updatedBy) => {
      await on.query(
        `INSERT INTO decision_time_metadata (
           workspace_id, decision_id, superseded_by_decision_id, updated_at, updated_by
         ) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (workspace_id, decision_id) DO UPDATE SET
           superseded_by_decision_id = EXCLUDED.superseded_by_decision_id,
           updated_at = EXCLUDED.updated_at,
           updated_by = EXCLUDED.updated_by`,
        [workspaceId, decisionId, supersededByDecisionId, updatedAt, updatedBy],
      );
    },
    findBySupersedes: async (on, workspaceId, supersedesDecisionId) => {
      const { rows } = await on.query<DecisionTimeRow>(
        `SELECT ${COLUMNS} FROM decision_time_metadata
         WHERE workspace_id = $1 AND supersedes_decision_id = $2`,
        [workspaceId, supersedesDecisionId],
      );
      return rows.map(fromRow);
    },
  }, {
    // Allow ProjectRecordsService transactions (`decide`, `reopen`) to record/clear `superseded_by_decision_id` atomically.
    joinMethods: ["get", "setSupersededBy"],
  });
}
