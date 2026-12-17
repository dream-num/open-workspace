import type { PinnedAnchor } from "@open-workspace/core/anchors";
import type { QuickStanceKind } from "@open-workspace/core/project-records";
import { token } from "@open-workspace/server-core/module";

/*
 * Repository contract for BP90 (Stances in One Action — Z.17 E.15, DEC-BP-115, DEC-BP-114;
 * migrations 730–731).
 *
 * Stores:
 *   - `decision_stance_proposals`: explicitly linked proposals ("Propose for decision …") across
 *     Chat messages, Office comments, Minutes items, and external chat platforms.
 *   - `decision_stances`: strictly bitemporal stated stances (`valid_from`, `valid_to`, `recorded_at`,
 *     `superseded_at`, `superseded_by_id`) — changing or withdrawing a stance NEVER overwrites history.
 *   - `decision_stance_consulted_reminders`: deduplicated consulted-only Part K attention tracking
 *     enforcing AT MOST ONE reminder per `(workspace_id, decision_id, proposal_id, user_id)`.
 */

export const STANCE_PROPOSAL_SOURCE_KINDS = [
  "chat_message",
  "office_comment",
  "minutes_item",
  "chat_platform",
] as const;
export type StanceProposalSourceKind = (typeof STANCE_PROPOSAL_SOURCE_KINDS)[number];

export interface StoredDecisionStanceProposal {
  id: string;
  workspaceId: string;
  decisionId: string;
  optionId: string;
  optionVersion: number;
  sourceKind: StanceProposalSourceKind;
  sourceId: string;
  anchor: PinnedAnchor;
  proposedBy: string;
  proposedAt: number;
  sourcePlatform?: string;
}

export interface StoredDecisionStance {
  id: string;
  workspaceId: string;
  decisionId: string;
  proposalId?: string;
  optionId: string;
  optionVersion: number;
  userId: string;
  stance: QuickStanceKind;
  conditionText?: string;
  questionText?: string;
  anchor: PinnedAnchor;
  assertion: "stated";
  setByAgentId?: string;
  onBehalfOfUserId?: string;
  sourcePlatform?: string;
  validFrom: number;
  validTo?: number;
  recordedAt: number;
  supersededAt?: number;
  supersededById?: string;
}

export interface StoredConsultedReminder {
  workspaceId: string;
  decisionId: string;
  proposalId: string;
  userId: string;
  attentionItemId: string;
  sentAt: number;
}

export interface StoredStanceListFilter {
  optionId?: string;
  optionVersion?: number;
  proposalId?: string;
  includeHistory?: boolean;
}

export interface DecisionStancesRepository {
  atomically<T>(work: (repository: DecisionStancesRepository) => Promise<T>): Promise<T>;

  putProposal(proposal: StoredDecisionStanceProposal): Promise<void>;
  getProposal(workspaceId: string, id: string): Promise<StoredDecisionStanceProposal | undefined>;
  findProposal(
    workspaceId: string,
    query: {
      sourceKind: StanceProposalSourceKind;
      sourceId: string;
      decisionId?: string;
      optionId?: string;
      optionVersion?: number;
    },
  ): Promise<StoredDecisionStanceProposal | undefined>;
  listProposalsBySource(
    workspaceId: string,
    sourceKind: StanceProposalSourceKind,
    sourceId: string,
  ): Promise<StoredDecisionStanceProposal[]>;
  listProposalsBySourcePrefix(
    workspaceId: string,
    sourceKind: StanceProposalSourceKind,
    sourceIdPrefix: string,
  ): Promise<StoredDecisionStanceProposal[]>;
  listProposalsForDecision(workspaceId: string, decisionId: string): Promise<StoredDecisionStanceProposal[]>;
  listAllProposals(workspaceId: string, filter?: { from?: number; to?: number }): Promise<StoredDecisionStanceProposal[]>;

  insertStance(stance: StoredDecisionStance): Promise<void>;
  /**
   * Bitemporally closes every currently active stance (`valid_to IS NULL AND superseded_at IS NULL`)
   * for `userId` on `(decisionId, optionId[, optionVersion])` and returns the closed rows.
   */
  closeActiveStances(
    workspaceId: string,
    input: {
      decisionId: string;
      optionId: string;
      optionVersion?: number;
      userId: string;
      closedAt: number;
      supersededById?: string;
    },
  ): Promise<StoredDecisionStance[]>;
  listStancesForDecision(
    workspaceId: string,
    decisionId: string,
    filter?: StoredStanceListFilter,
  ): Promise<StoredDecisionStance[]>;
  listStancesForProposal(
    workspaceId: string,
    proposalId: string,
    includeHistory?: boolean,
  ): Promise<StoredDecisionStance[]>;
  /** Strictly internal read for S.1 aggregate measures; never returned per person. */
  listAllStances(workspaceId: string, filter?: { from?: number; to?: number }): Promise<StoredDecisionStance[]>;

  /**
   * Claims a consulted reminder row atomically under unique key `(workspace_id, decision_id, proposal_id, user_id)`.
   * Returns `true` iff this call inserted the row (guarantees at most ONE Part K attention item per consulted user).
   */
  claimConsultedReminder(reminder: StoredConsultedReminder): Promise<boolean>;
  listConsultedReminders(
    workspaceId: string,
    decisionId: string,
    proposalId?: string,
  ): Promise<StoredConsultedReminder[]>;
}

export const DECISION_STANCES_REPOSITORY = token<DecisionStancesRepository>(
  "projects.stances.repository",
  "stores proposal links, bitemporal stated stances, and deduplicated consulted-only attention reminders (BP90)",
);

export function memoryDecisionStancesRepository(): DecisionStancesRepository {
  const proposals = new Map<string, StoredDecisionStanceProposal>();
  const stances = new Map<string, StoredDecisionStance>();
  const reminders = new Map<string, StoredConsultedReminder>();

  const pKey = (ws: string, id: string) => `${ws}\u0000${id}`;
  const rKey = (ws: string, decId: string, propId: string, userId: string) =>
    `${ws}\u0000${decId}\u0000${propId}\u0000${userId}`;

  let lock: Promise<void> = Promise.resolve();

  const repo: DecisionStancesRepository = {
    async atomically<T>(work: (r: DecisionStancesRepository) => Promise<T>): Promise<T> {
      const prior = lock;
      let release!: () => void;
      lock = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prior;
      try {
        return await work(repo);
      } finally {
        release();
      }
    },

    async putProposal(proposal) {
      for (const existing of proposals.values()) {
        if (
          existing.workspaceId === proposal.workspaceId &&
          existing.decisionId === proposal.decisionId &&
          existing.optionId === proposal.optionId &&
          existing.optionVersion === proposal.optionVersion &&
          existing.sourceKind === proposal.sourceKind &&
          existing.sourceId === proposal.sourceId &&
          existing.id !== proposal.id
        ) {
          throw new Error("UNIQUE constraint failed: decision_stance_proposals");
        }
      }
      proposals.set(pKey(proposal.workspaceId, proposal.id), structuredClone(proposal));
    },

    async getProposal(workspaceId, id) {
      const found = proposals.get(pKey(workspaceId, id));
      return found ? structuredClone(found) : undefined;
    },

    async findProposal(workspaceId, query) {
      const rows = [...proposals.values()]
        .filter((p) => {
          if (p.workspaceId !== workspaceId) return false;
          if (p.sourceKind !== query.sourceKind || p.sourceId !== query.sourceId) return false;
          if (query.decisionId !== undefined && p.decisionId !== query.decisionId) return false;
          if (query.optionId !== undefined && p.optionId !== query.optionId) return false;
          if (query.optionVersion !== undefined && p.optionVersion !== query.optionVersion) return false;
          return true;
        })
        .sort((a, b) => a.proposedAt - b.proposedAt || a.id.localeCompare(b.id));
      return rows[0] ? structuredClone(rows[0]) : undefined;
    },

    async listProposalsBySource(workspaceId, sourceKind, sourceId) {
      return [...proposals.values()]
        .filter((p) => p.workspaceId === workspaceId && p.sourceKind === sourceKind && p.sourceId === sourceId)
        .sort((a, b) => a.proposedAt - b.proposedAt || a.id.localeCompare(b.id))
        .map((p) => structuredClone(p));
    },

    async listProposalsBySourcePrefix(workspaceId, sourceKind, sourceIdPrefix) {
      return [...proposals.values()]
        .filter((p) => p.workspaceId === workspaceId && p.sourceKind === sourceKind && p.sourceId.startsWith(sourceIdPrefix))
        .sort((a, b) => a.proposedAt - b.proposedAt || a.id.localeCompare(b.id))
        .map((p) => structuredClone(p));
    },

    async listProposalsForDecision(workspaceId, decisionId) {
      return [...proposals.values()]
        .filter((p) => p.workspaceId === workspaceId && p.decisionId === decisionId)
        .sort((a, b) => a.proposedAt - b.proposedAt || a.id.localeCompare(b.id))
        .map((p) => structuredClone(p));
    },

    async listAllProposals(workspaceId, filter = {}) {
      return [...proposals.values()]
        .filter((p) => {
          if (p.workspaceId !== workspaceId) return false;
          if (filter.from !== undefined && p.proposedAt < filter.from) return false;
          if (filter.to !== undefined && p.proposedAt > filter.to) return false;
          return true;
        })
        .sort((a, b) => a.proposedAt - b.proposedAt || a.id.localeCompare(b.id))
        .map((p) => structuredClone(p));
    },

    async insertStance(stance) {
      if (stance.validTo === undefined && stance.supersededAt === undefined) {
        for (const existing of stances.values()) {
          if (
            existing.workspaceId === stance.workspaceId &&
            existing.decisionId === stance.decisionId &&
            existing.optionId === stance.optionId &&
            existing.optionVersion === stance.optionVersion &&
            existing.userId === stance.userId &&
            existing.validTo === undefined &&
            existing.supersededAt === undefined &&
            existing.id !== stance.id
          ) {
            throw new Error("UNIQUE constraint failed: decision_stances_active");
          }
        }
      }
      stances.set(pKey(stance.workspaceId, stance.id), structuredClone(stance));
    },

    async closeActiveStances(workspaceId, input) {
      const closed: StoredDecisionStance[] = [];
      for (const [k, row] of stances) {
        if (
          row.workspaceId === workspaceId &&
          row.decisionId === input.decisionId &&
          row.optionId === input.optionId &&
          (input.optionVersion === undefined || row.optionVersion === input.optionVersion) &&
          row.userId === input.userId &&
          row.validTo === undefined &&
          row.supersededAt === undefined
        ) {
          const updated: StoredDecisionStance = {
            ...row,
            validTo: input.closedAt,
            supersededAt: input.closedAt,
            ...(input.supersededById ? { supersededById: input.supersededById } : {}),
          };
          stances.set(k, updated);
          closed.push(structuredClone(updated));
        }
      }
      return closed.sort((a, b) => a.recordedAt - b.recordedAt || a.id.localeCompare(b.id));
    },

    async listStancesForDecision(workspaceId, decisionId, filter = {}) {
      return [...stances.values()]
        .filter((s) => {
          if (s.workspaceId !== workspaceId || s.decisionId !== decisionId) return false;
          if (filter.optionId !== undefined && s.optionId !== filter.optionId) return false;
          if (filter.optionVersion !== undefined && s.optionVersion !== filter.optionVersion) return false;
          if (filter.proposalId !== undefined && s.proposalId !== filter.proposalId) return false;
          if (!filter.includeHistory && (s.validTo !== undefined || s.supersededAt !== undefined)) return false;
          return true;
        })
        .sort((a, b) => a.recordedAt - b.recordedAt || a.id.localeCompare(b.id))
        .map((s) => structuredClone(s));
    },

    async listStancesForProposal(workspaceId, proposalId, includeHistory = false) {
      return [...stances.values()]
        .filter((s) => {
          if (s.workspaceId !== workspaceId || s.proposalId !== proposalId) return false;
          if (!includeHistory && (s.validTo !== undefined || s.supersededAt !== undefined)) return false;
          return true;
        })
        .sort((a, b) => a.recordedAt - b.recordedAt || a.id.localeCompare(b.id))
        .map((s) => structuredClone(s));
    },

    async listAllStances(workspaceId, filter = {}) {
      return [...stances.values()]
        .filter((s) => {
          if (s.workspaceId !== workspaceId) return false;
          if (filter.from !== undefined && s.recordedAt < filter.from) return false;
          if (filter.to !== undefined && s.recordedAt > filter.to) return false;
          return true;
        })
        .sort((a, b) => a.recordedAt - b.recordedAt || a.id.localeCompare(b.id))
        .map((s) => structuredClone(s));
    },

    async claimConsultedReminder(reminder) {
      const k = rKey(reminder.workspaceId, reminder.decisionId, reminder.proposalId, reminder.userId);
      if (reminders.has(k)) return false;
      reminders.set(k, structuredClone(reminder));
      return true;
    },

    async listConsultedReminders(workspaceId, decisionId, proposalId) {
      return [...reminders.values()]
        .filter((r) => {
          if (r.workspaceId !== workspaceId || r.decisionId !== decisionId) return false;
          if (proposalId !== undefined && r.proposalId !== proposalId) return false;
          return true;
        })
        .sort((a, b) => a.sentAt - b.sentAt || a.userId.localeCompare(b.userId))
        .map((r) => structuredClone(r));
    },
  };

  return repo;
}
