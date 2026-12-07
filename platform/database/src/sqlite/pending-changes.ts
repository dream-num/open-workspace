import type { PendingChangesRepository } from "@open-workspace/server-core/pending-changes";
import {
  directSecretaryEditColumns, directSecretaryEditFromRow, directSecretaryEditValues,
  pendingChangeColumns, pendingChangeFromRow, pendingChangeValues,
  promptInjectionFlagColumns, promptInjectionFlagFromRow, promptInjectionFlagValues,
  type DirectSecretaryEditRow, type PendingChangeRow, type PromptInjectionFlagRow,
} from "../schema/pending-changes.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqlitePendingChanges(database: SqliteDatabase): PendingChangesRepository {
  const sql = (text: string) => database.prepare(text);
  const getPending = sql("SELECT * FROM pending_changes WHERE workspace_id = ? AND id = ?");
  const getByWorktree = sql("SELECT * FROM pending_changes WHERE workspace_id = ? AND worktree_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1");
  const getByRequest = sql("SELECT * FROM pending_changes WHERE workspace_id = ? AND request_id = ? ORDER BY updated_at DESC, id DESC LIMIT 1");
  const upsertPending = sql(`INSERT INTO pending_changes (${pendingChangeColumns.join(", ")})
    VALUES (${pendingChangeColumns.map(() => "?").join(", ")})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      owner_user_id = excluded.owner_user_id,
      worktree_id = excluded.worktree_id,
      request_id = excluded.request_id,
      target_kind = excluded.target_kind,
      target_id = excluded.target_id,
      target_label = excluded.target_label,
      summary = excluded.summary,
      priority = excluded.priority,
      computed_facts_json = excluded.computed_facts_json,
      provenance_json = excluded.provenance_json,
      requires_detail_review = excluded.requires_detail_review,
      require_detail_reasons_json = excluded.require_detail_reasons_json,
      detail_opened_at = excluded.detail_opened_at,
      comparison_opened_at = excluded.comparison_opened_at,
      can_undo = excluded.can_undo,
      status = excluded.status,
      shown_snapshot_json = excluded.shown_snapshot_json,
      fingerprint = excluded.fingerprint,
      decision_label_json = excluded.decision_label_json,
      storage_bytes = excluded.storage_bytes,
      last_synced_at = excluded.last_synced_at,
      reminded_at = excluded.reminded_at,
      discarded_at = excluded.discarded_at,
      confirmed_at = excluded.confirmed_at,
      undone_at = excluded.undone_at,
      undo_payload_json = excluded.undo_payload_json,
      changes_requested_note = excluded.changes_requested_note,
      changes_requested_count = excluded.changes_requested_count,
      edited_before_confirm = excluded.edited_before_confirm,
      conflict_message = excluded.conflict_message,
      known_at = excluded.known_at,
      updated_at = excluded.updated_at`);

  const getFlag = sql("SELECT * FROM prompt_injection_flags WHERE workspace_id = ? AND id = ?");
  const getFlagBySource = sql("SELECT * FROM prompt_injection_flags WHERE workspace_id = ? AND source_kind = ? AND source_id = ? ORDER BY flagged_at DESC, id DESC LIMIT 1");
  const upsertFlag = sql(`INSERT INTO prompt_injection_flags (${promptInjectionFlagColumns.join(", ")})
    VALUES (${promptInjectionFlagColumns.map(() => "?").join(", ")})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      outside_org = excluded.outside_org,
      matched_rules_json = excluded.matched_rules_json,
      excerpt_redacted = excluded.excerpt_redacted,
      content_hash = excluded.content_hash,
      status = excluded.status,
      flagged_at = excluded.flagged_at,
      cleared_by = excluded.cleared_by,
      cleared_at = excluded.cleared_at,
      clear_reason = excluded.clear_reason`);

  const getDirectEdit = sql("SELECT * FROM office_direct_secretary_edits WHERE workspace_id = ? AND id = ?");
  const insertDirectEdit = sql(`INSERT INTO office_direct_secretary_edits (${directSecretaryEditColumns.join(", ")})
    VALUES (${directSecretaryEditColumns.map(() => "?").join(", ")})
    ON CONFLICT (workspace_id, id) DO UPDATE SET undone_at = excluded.undone_at`);
  const markDirectUndone = sql("UPDATE office_direct_secretary_edits SET undone_at = ? WHERE workspace_id = ? AND id = ? AND undone_at IS NULL");

  return repositoryOf<PendingChangesRepository>(database, {
    getPendingChange: (workspaceId, id) => {
      const row = getPending.get(workspaceId, id) as PendingChangeRow | undefined;
      return row && pendingChangeFromRow(row);
    },
    getPendingChangeByWorktree: (workspaceId, worktreeId) => {
      const row = getByWorktree.get(workspaceId, worktreeId) as PendingChangeRow | undefined;
      return row && pendingChangeFromRow(row);
    },
    getPendingChangeByRequest: (workspaceId, requestId) => {
      const row = getByRequest.get(workspaceId, requestId) as PendingChangeRow | undefined;
      return row && pendingChangeFromRow(row);
    },
    listPendingChanges: (workspaceId, filter = {}) => {
      const clauses = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.ownerUserId) { clauses.push("owner_user_id = ?"); params.push(filter.ownerUserId); }
      if (filter.statuses && filter.statuses.length > 0) {
        clauses.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
        params.push(...filter.statuses);
      }
      if (filter.targetKind) { clauses.push("target_kind = ?"); params.push(filter.targetKind); }
      if (filter.targetId) { clauses.push("target_id = ?"); params.push(filter.targetId); }
      const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
      params.push(limit);
      const rows = sql(`SELECT * FROM pending_changes WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ?`).all(...params) as PendingChangeRow[];
      return rows.map(pendingChangeFromRow);
    },
    savePendingChange: (record) => {
      upsertPending.run(...pendingChangeValues(record));
    },

    getInjectionFlag: (workspaceId, id) => {
      const row = getFlag.get(workspaceId, id) as PromptInjectionFlagRow | undefined;
      return row && promptInjectionFlagFromRow(row);
    },
    getInjectionFlagBySource: (workspaceId, sourceKind, sourceId) => {
      const row = getFlagBySource.get(workspaceId, sourceKind, sourceId) as PromptInjectionFlagRow | undefined;
      return row && promptInjectionFlagFromRow(row);
    },
    listInjectionFlags: (workspaceId, status) => {
      if (status) {
        return (sql("SELECT * FROM prompt_injection_flags WHERE workspace_id = ? AND status = ? ORDER BY flagged_at DESC, id DESC")
          .all(workspaceId, status) as PromptInjectionFlagRow[]).map(promptInjectionFlagFromRow);
      }
      return (sql("SELECT * FROM prompt_injection_flags WHERE workspace_id = ? ORDER BY flagged_at DESC, id DESC")
        .all(workspaceId) as PromptInjectionFlagRow[]).map(promptInjectionFlagFromRow);
    },
    saveInjectionFlag: (record) => {
      upsertFlag.run(...promptInjectionFlagValues(record));
    },

    getDirectSecretaryEdit: (workspaceId, id) => {
      const row = getDirectEdit.get(workspaceId, id) as DirectSecretaryEditRow | undefined;
      return row && directSecretaryEditFromRow(row);
    },
    listDirectSecretaryEdits: (workspaceId, userId, options = {}) => {
      const clauses = ["workspace_id = ?", "user_id = ?"];
      const params: unknown[] = [workspaceId, userId];
      if (options.fileId) { clauses.push("file_id = ?"); params.push(options.fileId); }
      const limit = Math.max(1, Math.min(200, options.limit ?? 50));
      params.push(limit);
      return (sql(`SELECT * FROM office_direct_secretary_edits WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(...params) as DirectSecretaryEditRow[]).map(directSecretaryEditFromRow);
    },
    saveDirectSecretaryEdit: (record) => {
      insertDirectEdit.run(...directSecretaryEditValues(record));
    },
    markDirectSecretaryEditUndone: (workspaceId, id, undoneAt) => markDirectUndone.run(undoneAt, workspaceId, id).changes > 0,
  });
}
