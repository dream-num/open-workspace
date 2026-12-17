import type { ApprovalsRepository } from "@open-workspace/approvals-server/repository";
import {
  approvalAgentDelegationFromRow,
  approvalAgentDelegationValues,
  approvalAwayDelegateFromRow,
  approvalAwayDelegateValues,
  approvalChatCardFromRow,
  approvalChatCardValues,
  approvalCommentFromRow,
  approvalCommentValues,
  approvalRequestFromRow,
  approvalRequestValues,
  approvalStepFromRow,
  approvalStepValues,
  approvalTemplateFromRow,
  approvalTemplateValues,
  approvalTemplateVersionFromRow,
  approvalTemplateVersionValues,
  type ApprovalAgentDelegationRow,
  type ApprovalAwayDelegateRow,
  type ApprovalChatCardRow,
  type ApprovalCommentRow,
  type ApprovalRequestRow,
  type ApprovalStepRow,
  type ApprovalTemplateRow,
  type ApprovalTemplateVersionRow,
} from "../schema/approvals.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

export function postgresApprovals(database: PostgresDatabase): ApprovalsRepository {
  return repositoryOf<ApprovalsRepository>(database, {
    listTemplates: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.status) { params.push(filter.status); where.push(`status = $${params.length}`); }
      if (filter.category) { params.push(filter.category); where.push(`category = $${params.length}`); }
      if (filter.scopeDepartmentId !== undefined) {
        if (filter.scopeDepartmentId === null) where.push("scope_department_id IS NULL");
        else { params.push(filter.scopeDepartmentId); where.push(`scope_department_id = $${params.length}`); }
      }
      return (await on.query<ApprovalTemplateRow>(`SELECT * FROM approvals_templates WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id COLLATE "C" ASC`, params)).rows.map(approvalTemplateFromRow);
    },
    getTemplate: async (on, workspaceId, id) => {
      const row = (await on.query<ApprovalTemplateRow>("SELECT * FROM approvals_templates WHERE workspace_id = $1 AND id = $2", [workspaceId, id])).rows[0];
      return row ? approvalTemplateFromRow(row) : undefined;
    },
    getTemplateBySlug: async (on, workspaceId, slug) => {
      const row = (await on.query<ApprovalTemplateRow>("SELECT * FROM approvals_templates WHERE workspace_id = $1 AND slug = $2", [workspaceId, slug])).rows[0];
      return row ? approvalTemplateFromRow(row) : undefined;
    },
    putTemplate: async (on, template) => {
      await on.query(`INSERT INTO approvals_templates (
          workspace_id, id, slug, name, description, category, status, active_version, scope_department_id,
          department_overrides_json, submitter_audience_json, form_schema_json, chain_spec_json,
          special_cases_json, timeout_config_json, reporting_base_file_id, reporting_base_table_id,
          template_admin_ids_json, flow_id, created_by, created_at, updated_at, published_at
        ) VALUES (${ph(23)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          slug = excluded.slug, name = excluded.name, description = excluded.description,
          category = excluded.category, status = excluded.status, active_version = excluded.active_version,
          scope_department_id = excluded.scope_department_id,
          department_overrides_json = excluded.department_overrides_json,
          submitter_audience_json = excluded.submitter_audience_json,
          form_schema_json = excluded.form_schema_json, chain_spec_json = excluded.chain_spec_json,
          special_cases_json = excluded.special_cases_json, timeout_config_json = excluded.timeout_config_json,
          reporting_base_file_id = excluded.reporting_base_file_id,
          reporting_base_table_id = excluded.reporting_base_table_id,
          template_admin_ids_json = excluded.template_admin_ids_json, flow_id = excluded.flow_id,
          updated_at = excluded.updated_at, published_at = excluded.published_at`, approvalTemplateValues(template));
    },
    deleteTemplate: async (on, workspaceId, id) => {
      const res = await on.query("DELETE FROM approvals_templates WHERE workspace_id = $1 AND id = $2", [workspaceId, id]);
      return (res.rowCount ?? 0) > 0;
    },

    listTemplateVersions: async (on, workspaceId, templateId) =>
      (await on.query<ApprovalTemplateVersionRow>("SELECT * FROM approvals_template_versions WHERE workspace_id = $1 AND template_id = $2 ORDER BY version_number DESC", [workspaceId, templateId])).rows.map(approvalTemplateVersionFromRow),
    getTemplateVersion: async (on, workspaceId, templateId, versionNumber) => {
      const row = (await on.query<ApprovalTemplateVersionRow>("SELECT * FROM approvals_template_versions WHERE workspace_id = $1 AND template_id = $2 AND version_number = $3", [workspaceId, templateId, versionNumber])).rows[0];
      return row ? approvalTemplateVersionFromRow(row) : undefined;
    },
    putTemplateVersion: async (on, version) => {
      await on.query(`INSERT INTO approvals_template_versions (
          workspace_id, id, template_id, version_number, name, description, form_schema_json, chain_spec_json,
          special_cases_json, timeout_config_json, department_overrides_json, submitter_audience_json,
          flow_id, created_by, created_at
        ) VALUES (${ph(15)})`, approvalTemplateVersionValues(version));
    },

    listRequests: async (on, workspaceId, filter = {}) => {
      const where = ["workspace_id = $1"];
      const params: unknown[] = [workspaceId];
      if (filter.status) { params.push(filter.status); where.push(`status = $${params.length}`); }
      if (filter.templateId) { params.push(filter.templateId); where.push(`template_id = $${params.length}`); }
      if (filter.requesterId) { params.push(filter.requesterId); where.push(`requester_id = $${params.length}`); }
      if (filter.dateFrom !== undefined) { params.push(filter.dateFrom); where.push(`created_at >= $${params.length}`); }
      if (filter.dateTo !== undefined) { params.push(filter.dateTo); where.push(`created_at <= $${params.length}`); }
      if (filter.completedFrom !== undefined) { params.push(filter.completedFrom); where.push(`completed_at >= $${params.length}`); }
      if (filter.completedBefore !== undefined) { params.push(filter.completedBefore); where.push(`completed_at < $${params.length}`); }
      const order = filter.completedFrom !== undefined || filter.completedBefore !== undefined ? "completed_at" : "created_at";
      params.push(filter.limit ?? 200);
      return (await on.query<ApprovalRequestRow>(`SELECT * FROM approvals_requests WHERE ${where.join(" AND ")} ORDER BY ${order} DESC, id COLLATE "C" ASC LIMIT $${params.length}`, params)).rows.map(approvalRequestFromRow);
    },
    listRequestsSyncedToBase: async (on, workspaceId, baseFileId) =>
      (await on.query<ApprovalRequestRow>("SELECT * FROM approvals_requests WHERE workspace_id = $1 AND position($2 in resolved_chain_json) > 0", [workspaceId, baseFileId])).rows
        .map(approvalRequestFromRow)
        .filter((r) => {
          const syncMap = r.resolvedChain?.reportingSync as Record<string, unknown> | undefined;
          return Boolean(syncMap && Object.hasOwn(syncMap, baseFileId));
        }),
    getRequest: async (on, workspaceId, id) => {
      const row = (await on.query<ApprovalRequestRow>("SELECT * FROM approvals_requests WHERE workspace_id = $1 AND id = $2", [workspaceId, id])).rows[0];
      return row ? approvalRequestFromRow(row) : undefined;
    },
    putRequest: async (on, request) => {
      await on.query(`INSERT INTO approvals_requests (
          workspace_id, id, template_id, template_version, subject_kind, subject_ref_id, title,
          requester_id, requester_department_id, status, form_values_json, attachments_json,
          copy_to_user_ids_json, current_step_index, resolved_chain_json, resubmission_count,
          created_at, updated_at, completed_at
        ) VALUES (${ph(19)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          title = excluded.title, status = excluded.status, form_values_json = excluded.form_values_json,
          attachments_json = excluded.attachments_json, copy_to_user_ids_json = excluded.copy_to_user_ids_json,
          current_step_index = excluded.current_step_index, resolved_chain_json = excluded.resolved_chain_json,
          resubmission_count = excluded.resubmission_count, updated_at = excluded.updated_at,
          completed_at = excluded.completed_at`, approvalRequestValues(request));
    },
    deleteRequest: async (on, workspaceId, id) => {
      const res = await on.query("DELETE FROM approvals_requests WHERE workspace_id = $1 AND id = $2", [workspaceId, id]);
      return (res.rowCount ?? 0) > 0;
    },

    listSteps: async (on, workspaceId, requestId) =>
      (await on.query<ApprovalStepRow>('SELECT * FROM approvals_steps WHERE workspace_id = $1 AND request_id = $2 ORDER BY step_order ASC, id COLLATE "C" ASC', [workspaceId, requestId])).rows.map(approvalStepFromRow),
    listStepsByRequests: async (on, workspaceId, requestIds) => {
      if (!requestIds.length) return [];
      return (await on.query<ApprovalStepRow>('SELECT * FROM approvals_steps WHERE workspace_id = $1 AND request_id = ANY($2::text[]) ORDER BY request_id COLLATE "C" ASC, step_order ASC, id COLLATE "C" ASC', [workspaceId, requestIds])).rows.map(approvalStepFromRow);
    },
    getStep: async (on, workspaceId, id) => {
      const row = (await on.query<ApprovalStepRow>("SELECT * FROM approvals_steps WHERE workspace_id = $1 AND id = $2", [workspaceId, id])).rows[0];
      return row ? approvalStepFromRow(row) : undefined;
    },
    getStepByAp3Request: async (on, workspaceId, ap3RequestId) => {
      const direct = (await on.query<ApprovalStepRow>("SELECT * FROM approvals_steps WHERE workspace_id = $1 AND ap3_request_id = $2 LIMIT 1", [workspaceId, ap3RequestId])).rows[0];
      if (direct) return approvalStepFromRow(direct);
      const candidates = (await on.query<ApprovalStepRow>("SELECT * FROM approvals_steps WHERE workspace_id = $1 AND assigned_meta_json LIKE $2", [workspaceId, `%${ap3RequestId}%`])).rows;
      for (const row of candidates) {
        const parsed = approvalStepFromRow(row);
        if (parsed.assignedMeta.some((m) => m.ap3RequestId === ap3RequestId)) return parsed;
      }
      return undefined;
    },
    listActiveStepsDue: async (on, workspaceId, beforeMs, limit = 100) =>
      (await on.query<ApprovalStepRow>('SELECT * FROM approvals_steps WHERE workspace_id = $1 AND status = \'active\' AND due_at IS NOT NULL AND due_at <= $2 ORDER BY due_at ASC, id COLLATE "C" ASC LIMIT $3', [workspaceId, beforeMs, limit])).rows.map(approvalStepFromRow),
    listWorkspacesWithActiveSteps: async (on) =>
      (await on.query<{ workspace_id: string }>('SELECT DISTINCT workspace_id FROM approvals_steps WHERE status = \'active\' ORDER BY workspace_id COLLATE "C" ASC')).rows.map((row) => row.workspace_id),
    putStep: async (on, step) => {
      await on.query(`INSERT INTO approvals_steps (
          workspace_id, id, request_id, step_order, label, mode, status, target_spec_json,
          assigned_user_ids_json, assigned_meta_json, active_at, due_at, reminded_at, escalated_at,
          decisions_json, ap3_request_id, notes_json
        ) VALUES (${ph(17)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          step_order = excluded.step_order, label = excluded.label, mode = excluded.mode,
          status = excluded.status, target_spec_json = excluded.target_spec_json,
          assigned_user_ids_json = excluded.assigned_user_ids_json,
          assigned_meta_json = excluded.assigned_meta_json, active_at = excluded.active_at,
          due_at = excluded.due_at, reminded_at = excluded.reminded_at, escalated_at = excluded.escalated_at,
          decisions_json = excluded.decisions_json, ap3_request_id = excluded.ap3_request_id,
          notes_json = excluded.notes_json`, approvalStepValues(step));
    },
    deleteStepsForRequest: async (on, workspaceId, requestId) => {
      await on.query("DELETE FROM approvals_steps WHERE workspace_id = $1 AND request_id = $2", [workspaceId, requestId]);
    },

    listComments: async (on, workspaceId, requestId) =>
      (await on.query<ApprovalCommentRow>('SELECT * FROM approvals_comments WHERE workspace_id = $1 AND request_id = $2 ORDER BY created_at ASC, id COLLATE "C" ASC', [workspaceId, requestId])).rows.map(approvalCommentFromRow),
    addComment: async (on, comment) => {
      await on.query(`INSERT INTO approvals_comments (workspace_id, id, request_id, author_id, body, kind, created_at) VALUES (${ph(7)})`, approvalCommentValues(comment));
    },

    putChatCard: async (on, card) => {
      await on.query(`INSERT INTO approvals_chat_cards (workspace_id, message_id, conversation_id, request_id, step_id, recipient_user_id, created_at)
        VALUES (${ph(7)})
        ON CONFLICT (workspace_id, message_id) DO UPDATE SET
          step_id = excluded.step_id, recipient_user_id = excluded.recipient_user_id`, approvalChatCardValues(card));
    },
    getChatCard: async (on, workspaceId, messageId) => {
      const row = (await on.query<ApprovalChatCardRow>("SELECT * FROM approvals_chat_cards WHERE workspace_id = $1 AND message_id = $2", [workspaceId, messageId])).rows[0];
      return row ? approvalChatCardFromRow(row) : undefined;
    },
    listChatCardsByMessages: async (on, workspaceId, messageIds) => {
      if (!messageIds.length) return [];
      return (await on.query<ApprovalChatCardRow>("SELECT * FROM approvals_chat_cards WHERE workspace_id = $1 AND message_id = ANY($2::text[])", [workspaceId, messageIds])).rows.map(approvalChatCardFromRow);
    },
    listChatCardsForRequest: async (on, workspaceId, requestId) =>
      (await on.query<ApprovalChatCardRow>('SELECT * FROM approvals_chat_cards WHERE workspace_id = $1 AND request_id = $2 ORDER BY created_at ASC, message_id COLLATE "C" ASC', [workspaceId, requestId])).rows.map(approvalChatCardFromRow),

    getAwayDelegate: async (on, workspaceId, userId) => {
      const row = (await on.query<ApprovalAwayDelegateRow>("SELECT * FROM approvals_away_delegates WHERE workspace_id = $1 AND user_id = $2", [workspaceId, userId])).rows[0];
      return row ? approvalAwayDelegateFromRow(row) : undefined;
    },
    listAwayDelegates: async (on, workspaceId) =>
      (await on.query<ApprovalAwayDelegateRow>('SELECT * FROM approvals_away_delegates WHERE workspace_id = $1 ORDER BY user_id COLLATE "C" ASC', [workspaceId])).rows.map(approvalAwayDelegateFromRow),
    putAwayDelegate: async (on, delegate) => {
      await on.query(`INSERT INTO approvals_away_delegates (workspace_id, user_id, delegate_user_id, starts_at, ends_at, reason, active, updated_at)
        VALUES (${ph(8)})
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET
          delegate_user_id = excluded.delegate_user_id, starts_at = excluded.starts_at,
          ends_at = excluded.ends_at, reason = excluded.reason, active = excluded.active,
          updated_at = excluded.updated_at`, approvalAwayDelegateValues(delegate));
    },
    deleteAwayDelegate: async (on, workspaceId, userId) => {
      const res = await on.query("DELETE FROM approvals_away_delegates WHERE workspace_id = $1 AND user_id = $2", [workspaceId, userId]);
      return (res.rowCount ?? 0) > 0;
    },

    getAgentDelegation: async (on, workspaceId, userId, templateId) => {
      const row = (await on.query<ApprovalAgentDelegationRow>("SELECT * FROM approvals_agent_delegations WHERE workspace_id = $1 AND user_id = $2 AND template_id = $3", [workspaceId, userId, templateId])).rows[0];
      return row ? approvalAgentDelegationFromRow(row) : undefined;
    },
    listAgentDelegations: async (on, workspaceId, userId) => (userId
      ? await on.query<ApprovalAgentDelegationRow>('SELECT * FROM approvals_agent_delegations WHERE workspace_id = $1 AND user_id = $2 ORDER BY updated_at DESC, id COLLATE "C" ASC', [workspaceId, userId])
      : await on.query<ApprovalAgentDelegationRow>('SELECT * FROM approvals_agent_delegations WHERE workspace_id = $1 ORDER BY updated_at DESC, id COLLATE "C" ASC', [workspaceId])
    ).rows.map(approvalAgentDelegationFromRow),
    putAgentDelegation: async (on, delegation) => {
      await on.query(`INSERT INTO approvals_agent_delegations (
          workspace_id, id, user_id, template_id, agent_id, allow_approve, allow_decline,
          max_amount, currency, expires_at, active, created_at, updated_at
        ) VALUES (${ph(13)})
        ON CONFLICT (workspace_id, user_id, template_id) DO UPDATE SET
          agent_id = excluded.agent_id, allow_approve = excluded.allow_approve,
          allow_decline = excluded.allow_decline, max_amount = excluded.max_amount,
          currency = excluded.currency, expires_at = excluded.expires_at,
          active = excluded.active, updated_at = excluded.updated_at`, approvalAgentDelegationValues(delegation));
    },
    deleteAgentDelegation: async (on, workspaceId, userId, templateId) => {
      const res = await on.query("DELETE FROM approvals_agent_delegations WHERE workspace_id = $1 AND user_id = $2 AND template_id = $3", [workspaceId, userId, templateId]);
      return (res.rowCount ?? 0) > 0;
    },
  });
}
