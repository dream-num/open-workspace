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
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const marks = (n: number) => Array(n).fill("?").join(", ");

export function sqliteApprovals(database: SqliteDatabase): ApprovalsRepository {
  const sql = (text: string) => database.prepare(text);

  const getTemplate = sql("SELECT * FROM approvals_templates WHERE workspace_id = ? AND id = ?");
  const getTemplateBySlug = sql("SELECT * FROM approvals_templates WHERE workspace_id = ? AND slug = ?");
  const putTemplate = sql(`INSERT INTO approvals_templates (
      workspace_id, id, slug, name, description, category, status, active_version, scope_department_id,
      department_overrides_json, submitter_audience_json, form_schema_json, chain_spec_json,
      special_cases_json, timeout_config_json, reporting_base_file_id, reporting_base_table_id,
      template_admin_ids_json, flow_id, created_by, created_at, updated_at, published_at
    ) VALUES (${marks(23)})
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
      updated_at = excluded.updated_at, published_at = excluded.published_at`);
  const deleteTemplate = sql("DELETE FROM approvals_templates WHERE workspace_id = ? AND id = ?");

  const listTemplateVersions = sql("SELECT * FROM approvals_template_versions WHERE workspace_id = ? AND template_id = ? ORDER BY version_number DESC");
  const getTemplateVersion = sql("SELECT * FROM approvals_template_versions WHERE workspace_id = ? AND template_id = ? AND version_number = ?");
  const putTemplateVersion = sql(`INSERT INTO approvals_template_versions (
      workspace_id, id, template_id, version_number, name, description, form_schema_json, chain_spec_json,
      special_cases_json, timeout_config_json, department_overrides_json, submitter_audience_json,
      flow_id, created_by, created_at
    ) VALUES (${marks(15)})`);

  const getRequest = sql("SELECT * FROM approvals_requests WHERE workspace_id = ? AND id = ?");
  const putRequest = sql(`INSERT INTO approvals_requests (
      workspace_id, id, template_id, template_version, subject_kind, subject_ref_id, title,
      requester_id, requester_department_id, status, form_values_json, attachments_json,
      copy_to_user_ids_json, current_step_index, resolved_chain_json, resubmission_count,
      created_at, updated_at, completed_at
    ) VALUES (${marks(19)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      title = excluded.title, status = excluded.status, form_values_json = excluded.form_values_json,
      attachments_json = excluded.attachments_json, copy_to_user_ids_json = excluded.copy_to_user_ids_json,
      current_step_index = excluded.current_step_index, resolved_chain_json = excluded.resolved_chain_json,
      resubmission_count = excluded.resubmission_count, updated_at = excluded.updated_at,
      completed_at = excluded.completed_at`);
  const deleteRequest = sql("DELETE FROM approvals_requests WHERE workspace_id = ? AND id = ?");

  const listSteps = sql("SELECT * FROM approvals_steps WHERE workspace_id = ? AND request_id = ? ORDER BY step_order ASC, id ASC");
  const getStep = sql("SELECT * FROM approvals_steps WHERE workspace_id = ? AND id = ?");
  const getStepByAp3 = sql("SELECT * FROM approvals_steps WHERE workspace_id = ? AND ap3_request_id = ? LIMIT 1");
  const getStepsByAp3Meta = sql("SELECT * FROM approvals_steps WHERE workspace_id = ? AND assigned_meta_json LIKE ?");
  const listActiveStepsDue = sql("SELECT * FROM approvals_steps WHERE workspace_id = ? AND status = 'active' AND due_at IS NOT NULL AND due_at <= ? ORDER BY due_at ASC, id ASC LIMIT ?");
  const listWorkspacesWithActiveSteps = sql("SELECT DISTINCT workspace_id FROM approvals_steps WHERE status = 'active' ORDER BY workspace_id ASC");
  const putStep = sql(`INSERT INTO approvals_steps (
      workspace_id, id, request_id, step_order, label, mode, status, target_spec_json,
      assigned_user_ids_json, assigned_meta_json, active_at, due_at, reminded_at, escalated_at,
      decisions_json, ap3_request_id, notes_json
    ) VALUES (${marks(17)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      step_order = excluded.step_order, label = excluded.label, mode = excluded.mode,
      status = excluded.status, target_spec_json = excluded.target_spec_json,
      assigned_user_ids_json = excluded.assigned_user_ids_json,
      assigned_meta_json = excluded.assigned_meta_json, active_at = excluded.active_at,
      due_at = excluded.due_at, reminded_at = excluded.reminded_at, escalated_at = excluded.escalated_at,
      decisions_json = excluded.decisions_json, ap3_request_id = excluded.ap3_request_id,
      notes_json = excluded.notes_json`);
  const deleteStepsForRequest = sql("DELETE FROM approvals_steps WHERE workspace_id = ? AND request_id = ?");

  const listComments = sql("SELECT * FROM approvals_comments WHERE workspace_id = ? AND request_id = ? ORDER BY created_at ASC, id ASC");
  const addComment = sql(`INSERT INTO approvals_comments (workspace_id, id, request_id, author_id, body, kind, created_at) VALUES (${marks(7)})`);

  const putChatCard = sql(`INSERT INTO approvals_chat_cards (workspace_id, message_id, conversation_id, request_id, step_id, recipient_user_id, created_at)
    VALUES (${marks(7)})
    ON CONFLICT (workspace_id, message_id) DO UPDATE SET
      step_id = excluded.step_id, recipient_user_id = excluded.recipient_user_id`);
  const getChatCard = sql("SELECT * FROM approvals_chat_cards WHERE workspace_id = ? AND message_id = ?");
  const listChatCardsForRequest = sql("SELECT * FROM approvals_chat_cards WHERE workspace_id = ? AND request_id = ? ORDER BY created_at ASC, message_id ASC");

  const getAwayDelegate = sql("SELECT * FROM approvals_away_delegates WHERE workspace_id = ? AND user_id = ?");
  const listAwayDelegates = sql("SELECT * FROM approvals_away_delegates WHERE workspace_id = ? ORDER BY user_id ASC");
  const putAwayDelegate = sql(`INSERT INTO approvals_away_delegates (workspace_id, user_id, delegate_user_id, starts_at, ends_at, reason, active, updated_at)
    VALUES (${marks(8)})
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET
      delegate_user_id = excluded.delegate_user_id, starts_at = excluded.starts_at,
      ends_at = excluded.ends_at, reason = excluded.reason, active = excluded.active,
      updated_at = excluded.updated_at`);
  const deleteAwayDelegate = sql("DELETE FROM approvals_away_delegates WHERE workspace_id = ? AND user_id = ?");

  const getAgentDelegation = sql("SELECT * FROM approvals_agent_delegations WHERE workspace_id = ? AND user_id = ? AND template_id = ?");
  const listAllAgentDelegations = sql("SELECT * FROM approvals_agent_delegations WHERE workspace_id = ? ORDER BY updated_at DESC, id ASC");
  const listUserAgentDelegations = sql("SELECT * FROM approvals_agent_delegations WHERE workspace_id = ? AND user_id = ? ORDER BY updated_at DESC, id ASC");
  const putAgentDelegation = sql(`INSERT INTO approvals_agent_delegations (
      workspace_id, id, user_id, template_id, agent_id, allow_approve, allow_decline,
      max_amount, currency, expires_at, active, created_at, updated_at
    ) VALUES (${marks(13)})
    ON CONFLICT (workspace_id, user_id, template_id) DO UPDATE SET
      agent_id = excluded.agent_id, allow_approve = excluded.allow_approve,
      allow_decline = excluded.allow_decline, max_amount = excluded.max_amount,
      currency = excluded.currency, expires_at = excluded.expires_at,
      active = excluded.active, updated_at = excluded.updated_at`);
  const deleteAgentDelegation = sql("DELETE FROM approvals_agent_delegations WHERE workspace_id = ? AND user_id = ? AND template_id = ?");

  return repositoryOf<ApprovalsRepository>(database, {
    listTemplates(workspaceId, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.status) { where.push("status = ?"); params.push(filter.status); }
      if (filter.category) { where.push("category = ?"); params.push(filter.category); }
      if (filter.scopeDepartmentId !== undefined) {
        if (filter.scopeDepartmentId === null) where.push("scope_department_id IS NULL");
        else { where.push("scope_department_id = ?"); params.push(filter.scopeDepartmentId); }
      }
      return (sql(`SELECT * FROM approvals_templates WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id ASC`).all(...params) as ApprovalTemplateRow[]).map(approvalTemplateFromRow);
    },
    getTemplate(workspaceId, id) {
      const row = getTemplate.get(workspaceId, id) as ApprovalTemplateRow | undefined;
      return row ? approvalTemplateFromRow(row) : undefined;
    },
    getTemplateBySlug(workspaceId, slug) {
      const row = getTemplateBySlug.get(workspaceId, slug) as ApprovalTemplateRow | undefined;
      return row ? approvalTemplateFromRow(row) : undefined;
    },
    putTemplate(template) { putTemplate.run(...approvalTemplateValues(template)); },
    deleteTemplate(workspaceId, id) { return deleteTemplate.run(workspaceId, id).changes > 0; },

    listTemplateVersions(workspaceId, templateId) {
      return (listTemplateVersions.all(workspaceId, templateId) as ApprovalTemplateVersionRow[]).map(approvalTemplateVersionFromRow);
    },
    getTemplateVersion(workspaceId, templateId, versionNumber) {
      const row = getTemplateVersion.get(workspaceId, templateId, versionNumber) as ApprovalTemplateVersionRow | undefined;
      return row ? approvalTemplateVersionFromRow(row) : undefined;
    },
    putTemplateVersion(version) { putTemplateVersion.run(...approvalTemplateVersionValues(version)); },

    listRequests(workspaceId, filter = {}) {
      const where = ["workspace_id = ?"];
      const params: unknown[] = [workspaceId];
      if (filter.status) { where.push("status = ?"); params.push(filter.status); }
      if (filter.templateId) { where.push("template_id = ?"); params.push(filter.templateId); }
      if (filter.requesterId) { where.push("requester_id = ?"); params.push(filter.requesterId); }
      if (filter.dateFrom !== undefined) { where.push("created_at >= ?"); params.push(filter.dateFrom); }
      if (filter.dateTo !== undefined) { where.push("created_at <= ?"); params.push(filter.dateTo); }
      if (filter.completedFrom !== undefined) { where.push("completed_at >= ?"); params.push(filter.completedFrom); }
      if (filter.completedBefore !== undefined) { where.push("completed_at < ?"); params.push(filter.completedBefore); }
      const order = filter.completedFrom !== undefined || filter.completedBefore !== undefined ? "completed_at" : "created_at";
      params.push(filter.limit ?? 200);
      return (sql(`SELECT * FROM approvals_requests WHERE ${where.join(" AND ")} ORDER BY ${order} DESC, id ASC LIMIT ?`).all(...params) as ApprovalRequestRow[]).map(approvalRequestFromRow);
    },
    listRequestsSyncedToBase(workspaceId, baseFileId) {
      return (sql("SELECT * FROM approvals_requests WHERE workspace_id = ? AND instr(resolved_chain_json, ?) > 0").all(workspaceId, baseFileId) as ApprovalRequestRow[])
        .map(approvalRequestFromRow)
        .filter((r) => {
          const syncMap = r.resolvedChain?.reportingSync as Record<string, unknown> | undefined;
          return Boolean(syncMap && Object.hasOwn(syncMap, baseFileId));
        });
    },
    getRequest(workspaceId, id) {
      const row = getRequest.get(workspaceId, id) as ApprovalRequestRow | undefined;
      return row ? approvalRequestFromRow(row) : undefined;
    },
    putRequest(request) { putRequest.run(...approvalRequestValues(request)); },
    deleteRequest(workspaceId, id) { return deleteRequest.run(workspaceId, id).changes > 0; },

    listSteps(workspaceId, requestId) {
      return (listSteps.all(workspaceId, requestId) as ApprovalStepRow[]).map(approvalStepFromRow);
    },
    listStepsByRequests(workspaceId, requestIds) {
      if (!requestIds.length) return [];
      const placeholders = marks(requestIds.length);
      return (sql(`SELECT * FROM approvals_steps WHERE workspace_id = ? AND request_id IN (${placeholders}) ORDER BY request_id ASC, step_order ASC, id ASC`).all(workspaceId, ...requestIds) as ApprovalStepRow[]).map(approvalStepFromRow);
    },
    getStep(workspaceId, id) {
      const row = getStep.get(workspaceId, id) as ApprovalStepRow | undefined;
      return row ? approvalStepFromRow(row) : undefined;
    },
    getStepByAp3Request(workspaceId, ap3RequestId) {
      const direct = getStepByAp3.get(workspaceId, ap3RequestId) as ApprovalStepRow | undefined;
      if (direct) return approvalStepFromRow(direct);
      const candidates = getStepsByAp3Meta.all(workspaceId, `%${ap3RequestId}%`) as ApprovalStepRow[];
      for (const row of candidates) {
        const parsed = approvalStepFromRow(row);
        if (parsed.assignedMeta.some((m) => m.ap3RequestId === ap3RequestId)) return parsed;
      }
      return undefined;
    },
    listActiveStepsDue(workspaceId, beforeMs, limit = 100) {
      return (listActiveStepsDue.all(workspaceId, beforeMs, limit) as ApprovalStepRow[]).map(approvalStepFromRow);
    },
    listWorkspacesWithActiveSteps() {
      return (listWorkspacesWithActiveSteps.all() as { workspace_id: string }[]).map((row) => row.workspace_id);
    },
    putStep(step) { putStep.run(...approvalStepValues(step)); },
    deleteStepsForRequest(workspaceId, requestId) { deleteStepsForRequest.run(workspaceId, requestId); },

    listComments(workspaceId, requestId) {
      return (listComments.all(workspaceId, requestId) as ApprovalCommentRow[]).map(approvalCommentFromRow);
    },
    addComment(comment) { addComment.run(...approvalCommentValues(comment)); },

    putChatCard(card) { putChatCard.run(...approvalChatCardValues(card)); },
    getChatCard(workspaceId, messageId) {
      const row = getChatCard.get(workspaceId, messageId) as ApprovalChatCardRow | undefined;
      return row ? approvalChatCardFromRow(row) : undefined;
    },
    listChatCardsByMessages(workspaceId, messageIds) {
      if (!messageIds.length) return [];
      const placeholders = marks(messageIds.length);
      return (sql(`SELECT * FROM approvals_chat_cards WHERE workspace_id = ? AND message_id IN (${placeholders})`).all(workspaceId, ...messageIds) as ApprovalChatCardRow[]).map(approvalChatCardFromRow);
    },
    listChatCardsForRequest(workspaceId, requestId) {
      return (listChatCardsForRequest.all(workspaceId, requestId) as ApprovalChatCardRow[]).map(approvalChatCardFromRow);
    },

    getAwayDelegate(workspaceId, userId) {
      const row = getAwayDelegate.get(workspaceId, userId) as ApprovalAwayDelegateRow | undefined;
      return row ? approvalAwayDelegateFromRow(row) : undefined;
    },
    listAwayDelegates(workspaceId) {
      return (listAwayDelegates.all(workspaceId) as ApprovalAwayDelegateRow[]).map(approvalAwayDelegateFromRow);
    },
    putAwayDelegate(delegate) { putAwayDelegate.run(...approvalAwayDelegateValues(delegate)); },
    deleteAwayDelegate(workspaceId, userId) { return deleteAwayDelegate.run(workspaceId, userId).changes > 0; },

    getAgentDelegation(workspaceId, userId, templateId) {
      const row = getAgentDelegation.get(workspaceId, userId, templateId) as ApprovalAgentDelegationRow | undefined;
      return row ? approvalAgentDelegationFromRow(row) : undefined;
    },
    listAgentDelegations(workspaceId, userId) {
      const rows = (userId ? listUserAgentDelegations.all(workspaceId, userId) : listAllAgentDelegations.all(workspaceId)) as ApprovalAgentDelegationRow[];
      return rows.map(approvalAgentDelegationFromRow);
    },
    putAgentDelegation(delegation) { putAgentDelegation.run(...approvalAgentDelegationValues(delegation)); },
    deleteAgentDelegation(workspaceId, userId, templateId) { return deleteAgentDelegation.run(workspaceId, userId, templateId).changes > 0; },
  });
}
