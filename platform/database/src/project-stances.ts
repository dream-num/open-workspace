import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { QuickStanceKind } from "@open-workspace/core/project-records";
import type {
  DecisionStancesRepository,
  StanceProposalSourceKind,
  StoredConsultedReminder,
  StoredDecisionStance,
  StoredDecisionStanceProposal,
} from "@open-workspace/projects-server/stance-repository";
import { repositoryOf as pgRepositoryOf, type PostgresDatabase } from "./postgres/database.ts";
import type { Migration } from "./schema/migration.ts";
import { repositoryOf as sqliteRepositoryOf, type SqliteDatabase } from "./sqlite/database.ts";

/*
 * BP90: Stances in One Action (Z.17 E.15, DEC-BP-115, DEC-BP-114; reserved migrations 730–731).
 * Strictly additive paired SQLite & PostgreSQL migrations and repository implementations:
 *   - 730: `decision_stance_proposals` and bitemporal `decision_stances` (assertion ALWAYS 'stated')
 *   - 731: `decision_stance_consulted_reminders` enforcing AT MOST ONE Part K attention item per
 *          `(workspace_id, decision_id, proposal_id, user_id)`.
 * Every table carries transitive ON DELETE CASCADE from `workspaces(id)`.
 */

const migration730 = (big: string) => `
  CREATE TABLE decision_stance_proposals (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    option_id TEXT NOT NULL,
    option_version INTEGER NOT NULL,
    source_kind TEXT NOT NULL CHECK (source_kind IN ('chat_message', 'office_comment', 'minutes_item', 'chat_platform')),
    source_id TEXT NOT NULL,
    anchor_json TEXT NOT NULL,
    proposed_by TEXT NOT NULL,
    proposed_at ${big} NOT NULL,
    source_platform TEXT,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, decision_id, option_id, option_version, source_kind, source_id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_stance_proposals_source ON decision_stance_proposals (workspace_id, source_kind, source_id);
  CREATE INDEX decision_stance_proposals_decision ON decision_stance_proposals (workspace_id, decision_id, proposed_at ASC);

  CREATE TABLE decision_stances (
    id TEXT NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    proposal_id TEXT,
    option_id TEXT NOT NULL,
    option_version INTEGER NOT NULL,
    user_id TEXT NOT NULL,
    stance TEXT NOT NULL CHECK (stance IN ('agree', 'disagree', 'agree_with_conditions', 'question')),
    condition_text TEXT,
    question_text TEXT,
    anchor_json TEXT NOT NULL,
    assertion TEXT NOT NULL CHECK (assertion = 'stated'),
    set_by_agent_id TEXT,
    on_behalf_of_user_id TEXT,
    source_platform TEXT,
    valid_from ${big} NOT NULL,
    valid_to ${big},
    recorded_at ${big} NOT NULL,
    superseded_at ${big},
    superseded_by_id TEXT,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE UNIQUE INDEX decision_stances_active
    ON decision_stances (workspace_id, decision_id, option_id, option_version, user_id)
    WHERE valid_to IS NULL AND superseded_at IS NULL;
  CREATE INDEX decision_stances_decision_recorded ON decision_stances (workspace_id, decision_id, recorded_at ASC);
  CREATE INDEX decision_stances_proposal ON decision_stances (workspace_id, proposal_id);
`;

const migration731 = (big: string) => `
  CREATE TABLE decision_stance_consulted_reminders (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    decision_id TEXT NOT NULL,
    proposal_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    attention_item_id TEXT NOT NULL,
    sent_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, decision_id, proposal_id, user_id),
    FOREIGN KEY (workspace_id, decision_id) REFERENCES decisions (workspace_id, id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, proposal_id) REFERENCES decision_stance_proposals (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX decision_stance_reminders_user ON decision_stance_consulted_reminders (workspace_id, user_id, sent_at DESC);
`;

export const decisionStancesMigrations: Migration[] = [
  {
    id: 730,
    name: "decisions_stance_proposals_and_stances",
    sqlite: migration730("INTEGER"),
    postgres: migration730("BIGINT"),
  },
  {
    id: 731,
    name: "decisions_stance_consulted_reminders",
    sqlite: migration731("INTEGER"),
    postgres: migration731("BIGINT"),
  },
];

export const decisionStancesTables = [
  "decision_stance_proposals",
  "decision_stances",
  "decision_stance_consulted_reminders",
] as const;

interface ProposalRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  option_id: string;
  option_version: number;
  source_kind: string;
  source_id: string;
  anchor_json: string;
  proposed_by: string;
  proposed_at: number | string;
  source_platform: string | null;
}

interface StanceRow {
  id: string;
  workspace_id: string;
  decision_id: string;
  proposal_id: string | null;
  option_id: string;
  option_version: number;
  user_id: string;
  stance: string;
  condition_text: string | null;
  question_text: string | null;
  anchor_json: string;
  assertion: string;
  set_by_agent_id: string | null;
  on_behalf_of_user_id: string | null;
  source_platform: string | null;
  valid_from: number | string;
  valid_to: number | string | null;
  recorded_at: number | string;
  superseded_at: number | string | null;
  superseded_by_id: string | null;
}

interface ReminderRow {
  workspace_id: string;
  decision_id: string;
  proposal_id: string;
  user_id: string;
  attention_item_id: string;
  sent_at: number | string;
}

function parseAnchor(raw: string): PinnedAnchor {
  return JSON.parse(raw) as PinnedAnchor;
}

function proposalFromRow(row: ProposalRow): StoredDecisionStanceProposal {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    optionId: row.option_id,
    optionVersion: Number(row.option_version),
    sourceKind: row.source_kind as StanceProposalSourceKind,
    sourceId: row.source_id,
    anchor: parseAnchor(row.anchor_json),
    proposedBy: row.proposed_by,
    proposedAt: Number(row.proposed_at),
    ...(row.source_platform ? { sourcePlatform: row.source_platform } : {}),
  };
}

function proposalValues(p: StoredDecisionStanceProposal): unknown[] {
  return [
    p.id,
    p.workspaceId,
    p.decisionId,
    p.optionId,
    p.optionVersion,
    p.sourceKind,
    p.sourceId,
    JSON.stringify(p.anchor),
    p.proposedBy,
    p.proposedAt,
    p.sourcePlatform ?? null,
  ];
}

function stanceFromRow(row: StanceRow): StoredDecisionStance {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    ...(row.proposal_id ? { proposalId: row.proposal_id } : {}),
    optionId: row.option_id,
    optionVersion: Number(row.option_version),
    userId: row.user_id,
    stance: row.stance as QuickStanceKind,
    ...(row.condition_text !== null ? { conditionText: row.condition_text } : {}),
    ...(row.question_text !== null ? { questionText: row.question_text } : {}),
    anchor: parseAnchor(row.anchor_json),
    assertion: "stated",
    ...(row.set_by_agent_id ? { setByAgentId: row.set_by_agent_id } : {}),
    ...(row.on_behalf_of_user_id ? { onBehalfOfUserId: row.on_behalf_of_user_id } : {}),
    ...(row.source_platform ? { sourcePlatform: row.source_platform } : {}),
    validFrom: Number(row.valid_from),
    ...(row.valid_to !== null ? { validTo: Number(row.valid_to) } : {}),
    recordedAt: Number(row.recorded_at),
    ...(row.superseded_at !== null ? { supersededAt: Number(row.superseded_at) } : {}),
    ...(row.superseded_by_id ? { supersededById: row.superseded_by_id } : {}),
  };
}

function stanceValues(s: StoredDecisionStance): unknown[] {
  return [
    s.id,
    s.workspaceId,
    s.decisionId,
    s.proposalId ?? null,
    s.optionId,
    s.optionVersion,
    s.userId,
    s.stance,
    s.conditionText ?? null,
    s.questionText ?? null,
    JSON.stringify(s.anchor),
    "stated",
    s.setByAgentId ?? null,
    s.onBehalfOfUserId ?? null,
    s.sourcePlatform ?? null,
    s.validFrom,
    s.validTo ?? null,
    s.recordedAt,
    s.supersededAt ?? null,
    s.supersededById ?? null,
  ];
}

function reminderFromRow(row: ReminderRow): StoredConsultedReminder {
  return {
    workspaceId: row.workspace_id,
    decisionId: row.decision_id,
    proposalId: row.proposal_id,
    userId: row.user_id,
    attentionItemId: row.attention_item_id,
    sentAt: Number(row.sent_at),
  };
}

function reminderValues(r: StoredConsultedReminder): unknown[] {
  return [r.workspaceId, r.decisionId, r.proposalId, r.userId, r.attentionItemId, r.sentAt];
}

const marks = (n: number) => Array(n).fill("?").join(", ");
const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

export function sqliteDecisionStances(database: SqliteDatabase): DecisionStancesRepository {
  const sql = (text: string) => database.prepare(text);

  const putProposal = sql(`INSERT INTO decision_stance_proposals (
      id, workspace_id, decision_id, option_id, option_version, source_kind, source_id,
      anchor_json, proposed_by, proposed_at, source_platform
    ) VALUES (${marks(11)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      anchor_json = excluded.anchor_json, source_platform = excluded.source_platform`);
  const getProposal = sql("SELECT * FROM decision_stance_proposals WHERE workspace_id = ? AND id = ?");
  const listProposalsBySource = sql(
    "SELECT * FROM decision_stance_proposals WHERE workspace_id = ? AND source_kind = ? AND source_id = ? ORDER BY proposed_at ASC, id ASC",
  );
  const listProposalsBySourcePrefix = sql(
    "SELECT * FROM decision_stance_proposals WHERE workspace_id = ? AND source_kind = ? AND substr(source_id, 1, length(?)) = ? ORDER BY proposed_at ASC, id ASC",
  );
  const listProposalsForDecision = sql(
    "SELECT * FROM decision_stance_proposals WHERE workspace_id = ? AND decision_id = ? ORDER BY proposed_at ASC, id ASC",
  );

  const insertStance = sql(`INSERT INTO decision_stances (
      id, workspace_id, decision_id, proposal_id, option_id, option_version, user_id,
      stance, condition_text, question_text, anchor_json, assertion,
      set_by_agent_id, on_behalf_of_user_id, source_platform,
      valid_from, valid_to, recorded_at, superseded_at, superseded_by_id
    ) VALUES (${marks(20)})`);

  const claimReminder = sql(`INSERT INTO decision_stance_consulted_reminders (
      workspace_id, decision_id, proposal_id, user_id, attention_item_id, sent_at
    ) VALUES (${marks(6)})
    ON CONFLICT (workspace_id, decision_id, proposal_id, user_id) DO NOTHING`);

  return sqliteRepositoryOf<DecisionStancesRepository>(database, {
    putProposal: (proposal) => {
      putProposal.run(...proposalValues(proposal));
    },
    getProposal: (workspaceId, id) => {
      const row = getProposal.get(workspaceId, id) as ProposalRow | undefined;
      return row ? proposalFromRow(row) : undefined;
    },
    findProposal: (workspaceId, query) => {
      const where = ["workspace_id = ?", "source_kind = ?", "source_id = ?"];
      const params: unknown[] = [workspaceId, query.sourceKind, query.sourceId];
      if (query.decisionId !== undefined) {
        where.push("decision_id = ?");
        params.push(query.decisionId);
      }
      if (query.optionId !== undefined) {
        where.push("option_id = ?");
        params.push(query.optionId);
      }
      if (query.optionVersion !== undefined) {
        where.push("option_version = ?");
        params.push(query.optionVersion);
      }
      const row = sql(
        `SELECT * FROM decision_stance_proposals WHERE ${where.join(" AND ")} ORDER BY proposed_at ASC, id ASC LIMIT 1`,
      ).get(...params) as ProposalRow | undefined;
      return row ? proposalFromRow(row) : undefined;
    },
    listProposalsBySource: (workspaceId, sourceKind, sourceId) =>
      (listProposalsBySource.all(workspaceId, sourceKind, sourceId) as ProposalRow[]).map(proposalFromRow),
    listProposalsBySourcePrefix: (workspaceId, sourceKind, sourceIdPrefix) =>
      (listProposalsBySourcePrefix.all(workspaceId, sourceKind, sourceIdPrefix, sourceIdPrefix) as ProposalRow[]).map(proposalFromRow),
    listProposalsForDecision: (workspaceId, decisionId) =>
      (listProposalsForDecision.all(workspaceId, decisionId) as ProposalRow[]).map(proposalFromRow),
    listAllProposals: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.from !== undefined) {
        where.push("proposed_at >= ?");
        params.push(filter.from);
      }
      if (filter.to !== undefined) {
        where.push("proposed_at <= ?");
        params.push(filter.to);
      }
      return (sql(
        `SELECT * FROM decision_stance_proposals WHERE ${where.join(" AND ")} ORDER BY proposed_at ASC, id ASC`,
      ).all(...params) as ProposalRow[]).map(proposalFromRow);
    },

    insertStance: (stance) => {
      insertStance.run(...stanceValues(stance));
    },
    closeActiveStances: (workspaceId, input) => {
      const where = [
        "workspace_id = ?",
        "decision_id = ?",
        "option_id = ?",
        "user_id = ?",
        "valid_to IS NULL",
        "superseded_at IS NULL",
      ];
      const selectParams: unknown[] = [workspaceId, input.decisionId, input.optionId, input.userId];
      if (input.optionVersion !== undefined) {
        where.push("option_version = ?");
        selectParams.push(input.optionVersion);
      }
      const active = (sql(
        `SELECT * FROM decision_stances WHERE ${where.join(" AND ")} ORDER BY recorded_at ASC, id ASC`,
      ).all(...selectParams) as StanceRow[]).map(stanceFromRow);
      if (!active.length) return [];

      const updateParams: unknown[] = [input.closedAt, input.closedAt, input.supersededById ?? null, ...selectParams];
      sql(
        `UPDATE decision_stances SET valid_to = ?, superseded_at = ?, superseded_by_id = ? WHERE ${where.join(" AND ")}`,
      ).run(...updateParams);
      return active.map((row) => ({
        ...row,
        validTo: input.closedAt,
        supersededAt: input.closedAt,
        ...(input.supersededById ? { supersededById: input.supersededById } : {}),
      }));
    },
    listStancesForDecision: (workspaceId, decisionId, filter = {}) => {
      const where = ["workspace_id = ?", "decision_id = ?"];
      const params: unknown[] = [workspaceId, decisionId];
      if (filter.optionId !== undefined) {
        where.push("option_id = ?");
        params.push(filter.optionId);
      }
      if (filter.optionVersion !== undefined) {
        where.push("option_version = ?");
        params.push(filter.optionVersion);
      }
      if (filter.proposalId !== undefined) {
        where.push("proposal_id = ?");
        params.push(filter.proposalId);
      }
      if (!filter.includeHistory) {
        where.push("valid_to IS NULL AND superseded_at IS NULL");
      }
      return (sql(
        `SELECT * FROM decision_stances WHERE ${where.join(" AND ")} ORDER BY recorded_at ASC, id ASC`,
      ).all(...params) as StanceRow[]).map(stanceFromRow);
    },
    listStancesForProposal: (workspaceId, proposalId, includeHistory = false) => {
      const where = ["workspace_id = ?", "proposal_id = ?"];
      if (!includeHistory) where.push("valid_to IS NULL AND superseded_at IS NULL");
      return (sql(
        `SELECT * FROM decision_stances WHERE ${where.join(" AND ")} ORDER BY recorded_at ASC, id ASC`,
      ).all(workspaceId, proposalId) as StanceRow[]).map(stanceFromRow);
    },
    listAllStances: (workspaceId, filter = {}) => {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.from !== undefined) {
        where.push("recorded_at >= ?");
        params.push(filter.from);
      }
      if (filter.to !== undefined) {
        where.push("recorded_at <= ?");
        params.push(filter.to);
      }
      return (sql(
        `SELECT * FROM decision_stances WHERE ${where.join(" AND ")} ORDER BY recorded_at ASC, id ASC`,
      ).all(...params) as StanceRow[]).map(stanceFromRow);
    },

    claimConsultedReminder: (reminder) =>
      Number(claimReminder.run(...reminderValues(reminder)).changes) > 0,
    listConsultedReminders: (workspaceId, decisionId, proposalId) => {
      const where = ["workspace_id = ?", "decision_id = ?"];
      const params: unknown[] = [workspaceId, decisionId];
      if (proposalId !== undefined) {
        where.push("proposal_id = ?");
        params.push(proposalId);
      }
      return (sql(
        `SELECT * FROM decision_stance_consulted_reminders WHERE ${where.join(" AND ")} ORDER BY sent_at ASC, user_id ASC`,
      ).all(...params) as ReminderRow[]).map(reminderFromRow);
    },
  });
}

export function postgresDecisionStances(database: PostgresDatabase): DecisionStancesRepository {
  return pgRepositoryOf<DecisionStancesRepository>(database, {
    putProposal: async (on, proposal) => {
      await on.query(
        `INSERT INTO decision_stance_proposals (
          id, workspace_id, decision_id, option_id, option_version, source_kind, source_id,
          anchor_json, proposed_by, proposed_at, source_platform
        ) VALUES (${ph(11)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          anchor_json = excluded.anchor_json, source_platform = excluded.source_platform`,
        proposalValues(proposal),
      );
    },
    getProposal: async (on, workspaceId, id) => {
      const row = (await on.query<ProposalRow>(
        "SELECT * FROM decision_stance_proposals WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row ? proposalFromRow(row) : undefined;
    },
    findProposal: async (on, workspaceId, query) => {
      const where = ["workspace_id = $1", "source_kind = $2", "source_id = $3"];
      const params: unknown[] = [workspaceId, query.sourceKind, query.sourceId];
      if (query.decisionId !== undefined) {
        params.push(query.decisionId);
        where.push(`decision_id = $${params.length}`);
      }
      if (query.optionId !== undefined) {
        params.push(query.optionId);
        where.push(`option_id = $${params.length}`);
      }
      if (query.optionVersion !== undefined) {
        params.push(query.optionVersion);
        where.push(`option_version = $${params.length}`);
      }
      const row = (await on.query<ProposalRow>(
        `SELECT * FROM decision_stance_proposals WHERE ${where.join(" AND ")} ORDER BY proposed_at ASC, id COLLATE "C" ASC LIMIT 1`,
        params,
      )).rows[0];
      return row ? proposalFromRow(row) : undefined;
    },
    listProposalsBySource: async (on, workspaceId, sourceKind, sourceId) =>
      (await on.query<ProposalRow>(
        'SELECT * FROM decision_stance_proposals WHERE workspace_id = $1 AND source_kind = $2 AND source_id = $3 ORDER BY proposed_at ASC, id COLLATE "C" ASC',
        [workspaceId, sourceKind, sourceId],
      )).rows.map(proposalFromRow),
    listProposalsBySourcePrefix: async (on, workspaceId, sourceKind, sourceIdPrefix) =>
      (await on.query<ProposalRow>(
        'SELECT * FROM decision_stance_proposals WHERE workspace_id = $1 AND source_kind = $2 AND left(source_id, length($3)) = $3 ORDER BY proposed_at ASC, id COLLATE "C" ASC',
        [workspaceId, sourceKind, sourceIdPrefix],
      )).rows.map(proposalFromRow),
    listProposalsForDecision: async (on, workspaceId, decisionId) =>
      (await on.query<ProposalRow>(
        'SELECT * FROM decision_stance_proposals WHERE workspace_id = $1 AND decision_id = $2 ORDER BY proposed_at ASC, id COLLATE "C" ASC',
        [workspaceId, decisionId],
      )).rows.map(proposalFromRow),
    listAllProposals: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.from !== undefined) {
        params.push(filter.from);
        where.push(`proposed_at >= $${params.length}`);
      }
      if (filter.to !== undefined) {
        params.push(filter.to);
        where.push(`proposed_at <= $${params.length}`);
      }
      return (await on.query<ProposalRow>(
        `SELECT * FROM decision_stance_proposals WHERE ${where.join(" AND ")} ORDER BY proposed_at ASC, id COLLATE "C" ASC`,
        params,
      )).rows.map(proposalFromRow);
    },

    insertStance: async (on, stance) => {
      await on.query(
        `INSERT INTO decision_stances (
          id, workspace_id, decision_id, proposal_id, option_id, option_version, user_id,
          stance, condition_text, question_text, anchor_json, assertion,
          set_by_agent_id, on_behalf_of_user_id, source_platform,
          valid_from, valid_to, recorded_at, superseded_at, superseded_by_id
        ) VALUES (${ph(20)})`,
        stanceValues(stance),
      );
    },
    closeActiveStances: async (on, workspaceId, input) => {
      const params: unknown[] = [input.closedAt, input.supersededById ?? null, workspaceId, input.decisionId, input.optionId, input.userId];
      const where = [
        "workspace_id = $3",
        "decision_id = $4",
        "option_id = $5",
        "user_id = $6",
        "valid_to IS NULL",
        "superseded_at IS NULL",
      ];
      if (input.optionVersion !== undefined) {
        params.push(input.optionVersion);
        where.push(`option_version = $${params.length}`);
      }
      const rows = (await on.query<StanceRow>(
        `UPDATE decision_stances
         SET valid_to = $1, superseded_at = $1, superseded_by_id = $2
         WHERE ${where.join(" AND ")}
         RETURNING *`,
        params,
      )).rows;
      return rows
        .map(stanceFromRow)
        .sort((a, b) => a.recordedAt - b.recordedAt || a.id.localeCompare(b.id));
    },
    listStancesForDecision: async (on, workspaceId, decisionId, filter = {}) => {
      const where = ["workspace_id = $1", "decision_id = $2"];
      const params: unknown[] = [workspaceId, decisionId];
      if (filter.optionId !== undefined) {
        params.push(filter.optionId);
        where.push(`option_id = $${params.length}`);
      }
      if (filter.optionVersion !== undefined) {
        params.push(filter.optionVersion);
        where.push(`option_version = $${params.length}`);
      }
      if (filter.proposalId !== undefined) {
        params.push(filter.proposalId);
        where.push(`proposal_id = $${params.length}`);
      }
      if (!filter.includeHistory) {
        where.push("valid_to IS NULL AND superseded_at IS NULL");
      }
      return (await on.query<StanceRow>(
        `SELECT * FROM decision_stances WHERE ${where.join(" AND ")} ORDER BY recorded_at ASC, id COLLATE "C" ASC`,
        params,
      )).rows.map(stanceFromRow);
    },
    listStancesForProposal: async (on, workspaceId, proposalId, includeHistory = false) => {
      const where = ["workspace_id = $1", "proposal_id = $2"];
      if (!includeHistory) where.push("valid_to IS NULL AND superseded_at IS NULL");
      return (await on.query<StanceRow>(
        `SELECT * FROM decision_stances WHERE ${where.join(" AND ")} ORDER BY recorded_at ASC, id COLLATE "C" ASC`,
        [workspaceId, proposalId],
      )).rows.map(stanceFromRow);
    },
    listAllStances: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.from !== undefined) {
        params.push(filter.from);
        where.push(`recorded_at >= $${params.length}`);
      }
      if (filter.to !== undefined) {
        params.push(filter.to);
        where.push(`recorded_at <= $${params.length}`);
      }
      return (await on.query<StanceRow>(
        `SELECT * FROM decision_stances WHERE ${where.join(" AND ")} ORDER BY recorded_at ASC, id COLLATE "C" ASC`,
        params,
      )).rows.map(stanceFromRow);
    },

    claimConsultedReminder: async (on, reminder) => {
      const res = await on.query(
        `INSERT INTO decision_stance_consulted_reminders (
          workspace_id, decision_id, proposal_id, user_id, attention_item_id, sent_at
        ) VALUES (${ph(6)})
        ON CONFLICT (workspace_id, decision_id, proposal_id, user_id) DO NOTHING`,
        reminderValues(reminder),
      );
      return (res.rowCount ?? 0) > 0;
    },
    listConsultedReminders: async (on, workspaceId, decisionId, proposalId) => {
      const where = ["workspace_id = $1", "decision_id = $2"];
      const params: unknown[] = [workspaceId, decisionId];
      if (proposalId !== undefined) {
        params.push(proposalId);
        where.push(`proposal_id = $${params.length}`);
      }
      return (await on.query<ReminderRow>(
        `SELECT * FROM decision_stance_consulted_reminders WHERE ${where.join(" AND ")} ORDER BY sent_at ASC, user_id COLLATE "C" ASC`,
        params,
      )).rows.map(reminderFromRow);
    },
  });
}
