import type { PendingChangesRepository } from "@open-workspace/server-core/pending-changes";
import {
  directSecretaryEditColumns, directSecretaryEditFromRow, directSecretaryEditValues,
  pendingChangeColumns, pendingChangeFromRow, pendingChangeValues,
  promptInjectionFlagColumns, promptInjectionFlagFromRow, promptInjectionFlagValues,
  type DirectSecretaryEditRow, type PendingChangeRow, type PromptInjectionFlagRow,
} from "../schema/pending-changes.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresPendingChanges(database: PostgresDatabase): PendingChangesRepository {
  return repositoryOf<PendingChangesRepository>(database, {
    async getPendingChange(on, workspaceId, id) {
      const row = (await on.query<PendingChangeRow>("SELECT * FROM pending_changes WHERE workspace_id = $1 AND id = $2", [workspaceId, id])).rows[0];
      return row && pendingChangeFromRow(row);
    },
    async getPendingChangeByWorktree(on, workspaceId, worktreeId) {
      const row = (await on.query<PendingChangeRow>(
        "SELECT * FROM pending_changes WHERE workspace_id = $1 AND worktree_id = $2 ORDER BY updated_at DESC, id COLLATE \"C\" DESC LIMIT 1",
        [workspaceId, worktreeId],
      )).rows[0];
      return row && pendingChangeFromRow(row);
    },
    async getPendingChangeByRequest(on, workspaceId, requestId) {
      const row = (await on.query<PendingChangeRow>(
        "SELECT * FROM pending_changes WHERE workspace_id = $1 AND request_id = $2 ORDER BY updated_at DESC, id COLLATE \"C\" DESC LIMIT 1",
        [workspaceId, requestId],
      )).rows[0];
      return row && pendingChangeFromRow(row);
    },
    async listPendingChanges(on, workspaceId, filter = {}) {
      const clauses = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.ownerUserId) { params.push(filter.ownerUserId); clauses.push(`owner_user_id = $${params.length}`); }
      if (filter.statuses && filter.statuses.length > 0) {
        params.push([...filter.statuses]);
        clauses.push(`status = ANY($${params.length})`);
      }
      if (filter.targetKind) { params.push(filter.targetKind); clauses.push(`target_kind = $${params.length}`); }
      if (filter.targetId) { params.push(filter.targetId); clauses.push(`target_id = $${params.length}`); }
      const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
      params.push(limit);
      const rows = (await on.query<PendingChangeRow>(
        `SELECT * FROM pending_changes WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, id COLLATE "C" DESC LIMIT $${params.length}`,
        params,
      )).rows;
      return rows.map(pendingChangeFromRow);
    },
    async savePendingChange(on, record) {
      await on.query(
        `INSERT INTO pending_changes (${pendingChangeColumns.join(", ")})
         VALUES (${pendingChangeColumns.map((_, i) => `$${i + 1}`).join(", ")})
         ON CONFLICT (workspace_id, id) DO UPDATE SET
           owner_user_id = EXCLUDED.owner_user_id,
           worktree_id = EXCLUDED.worktree_id,
           request_id = EXCLUDED.request_id,
           target_kind = EXCLUDED.target_kind,
           target_id = EXCLUDED.target_id,
           target_label = EXCLUDED.target_label,
           summary = EXCLUDED.summary,
           priority = EXCLUDED.priority,
           computed_facts_json = EXCLUDED.computed_facts_json,
           provenance_json = EXCLUDED.provenance_json,
           requires_detail_review = EXCLUDED.requires_detail_review,
           require_detail_reasons_json = EXCLUDED.require_detail_reasons_json,
           detail_opened_at = EXCLUDED.detail_opened_at,
           comparison_opened_at = EXCLUDED.comparison_opened_at,
           can_undo = EXCLUDED.can_undo,
           status = EXCLUDED.status,
           shown_snapshot_json = EXCLUDED.shown_snapshot_json,
           fingerprint = EXCLUDED.fingerprint,
           decision_label_json = EXCLUDED.decision_label_json,
           storage_bytes = EXCLUDED.storage_bytes,
           last_synced_at = EXCLUDED.last_synced_at,
           reminded_at = EXCLUDED.reminded_at,
           discarded_at = EXCLUDED.discarded_at,
           confirmed_at = EXCLUDED.confirmed_at,
           undone_at = EXCLUDED.undone_at,
           undo_payload_json = EXCLUDED.undo_payload_json,
           changes_requested_note = EXCLUDED.changes_requested_note,
           changes_requested_count = EXCLUDED.changes_requested_count,
           edited_before_confirm = EXCLUDED.edited_before_confirm,
           conflict_message = EXCLUDED.conflict_message,
           known_at = EXCLUDED.known_at,
           updated_at = EXCLUDED.updated_at`,
        pendingChangeValues(record),
      );
    },

    async getInjectionFlag(on, workspaceId, id) {
      const row = (await on.query<PromptInjectionFlagRow>(
        "SELECT * FROM prompt_injection_flags WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row && promptInjectionFlagFromRow(row);
    },
    async getInjectionFlagBySource(on, workspaceId, sourceKind, sourceId) {
      const row = (await on.query<PromptInjectionFlagRow>(
        "SELECT * FROM prompt_injection_flags WHERE workspace_id = $1 AND source_kind = $2 AND source_id = $3 ORDER BY flagged_at DESC, id COLLATE \"C\" DESC LIMIT 1",
        [workspaceId, sourceKind, sourceId],
      )).rows[0];
      return row && promptInjectionFlagFromRow(row);
    },
    async listInjectionFlags(on, workspaceId, status) {
      if (status) {
        return (await on.query<PromptInjectionFlagRow>(
          "SELECT * FROM prompt_injection_flags WHERE workspace_id = $1 AND status = $2 ORDER BY flagged_at DESC, id COLLATE \"C\" DESC",
          [workspaceId, status],
        )).rows.map(promptInjectionFlagFromRow);
      }
      return (await on.query<PromptInjectionFlagRow>(
        "SELECT * FROM prompt_injection_flags WHERE workspace_id = $1 ORDER BY flagged_at DESC, id COLLATE \"C\" DESC",
        [workspaceId],
      )).rows.map(promptInjectionFlagFromRow);
    },
    async saveInjectionFlag(on, record) {
      await on.query(
        `INSERT INTO prompt_injection_flags (${promptInjectionFlagColumns.join(", ")})
         VALUES (${promptInjectionFlagColumns.map((_, i) => `$${i + 1}`).join(", ")})
         ON CONFLICT (workspace_id, id) DO UPDATE SET
           outside_org = EXCLUDED.outside_org,
           matched_rules_json = EXCLUDED.matched_rules_json,
           excerpt_redacted = EXCLUDED.excerpt_redacted,
           content_hash = EXCLUDED.content_hash,
           status = EXCLUDED.status,
           flagged_at = EXCLUDED.flagged_at,
           cleared_by = EXCLUDED.cleared_by,
           cleared_at = EXCLUDED.cleared_at,
           clear_reason = EXCLUDED.clear_reason`,
        promptInjectionFlagValues(record),
      );
    },

    async getDirectSecretaryEdit(on, workspaceId, id) {
      const row = (await on.query<DirectSecretaryEditRow>(
        "SELECT * FROM office_direct_secretary_edits WHERE workspace_id = $1 AND id = $2",
        [workspaceId, id],
      )).rows[0];
      return row && directSecretaryEditFromRow(row);
    },
    async listDirectSecretaryEdits(on, workspaceId, userId, options = {}) {
      const clauses = ["workspace_id = $1", "user_id = $2"];
      const params: unknown[] = [workspaceId, userId];
      if (options.fileId) { params.push(options.fileId); clauses.push(`file_id = $${params.length}`); }
      const limit = Math.max(1, Math.min(200, options.limit ?? 50));
      params.push(limit);
      return (await on.query<DirectSecretaryEditRow>(
        `SELECT * FROM office_direct_secretary_edits WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" DESC LIMIT $${params.length}`,
        params,
      )).rows.map(directSecretaryEditFromRow);
    },
    async saveDirectSecretaryEdit(on, record) {
      await on.query(
        `INSERT INTO office_direct_secretary_edits (${directSecretaryEditColumns.join(", ")})
         VALUES (${directSecretaryEditColumns.map((_, i) => `$${i + 1}`).join(", ")})
         ON CONFLICT (workspace_id, id) DO UPDATE SET undone_at = EXCLUDED.undone_at`,
        directSecretaryEditValues(record),
      );
    },
    async markDirectSecretaryEditUndone(on, workspaceId, id, undoneAt) {
      const result = await on.query(
        "UPDATE office_direct_secretary_edits SET undone_at = $1 WHERE workspace_id = $2 AND id = $3 AND undone_at IS NULL",
        [undoneAt, workspaceId, id],
      );
      return (result.rowCount ?? 0) > 0;
    },
  }, { lock: "pending-changes" });
}
