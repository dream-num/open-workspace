import type { AiFeedbackRepository } from "@open-workspace/copilot-server/feedback-repository";
import {
  aiFeedbackFromRow,
  aiFeedbackPromptFromRow,
  aiFeedbackPromptValues,
  aiFeedbackRequestFromRow,
  aiFeedbackRequestValues,
  aiFeedbackUserPrefsFromRow,
  aiFeedbackUserPrefsValues,
  aiFeedbackValues,
  aiOutputRegistryFromRow,
  aiOutputRegistryValues,
  chatPlatformOutputLinkFromRow,
  chatPlatformOutputLinkValues,
  type AiFeedbackRequestPromptRow,
  type AiFeedbackRequestRow,
  type AiFeedbackRow,
  type AiFeedbackUserPrefsRow,
  type AiOutputRegistryRow,
  type ChatPlatformOutputLinkRow,
} from "../schema/ai-feedback.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

const marks = (n: number) => Array(n).fill("?").join(", ");

export function sqliteAiFeedback(database: SqliteDatabase): AiFeedbackRepository {
  const sql = (text: string) => database.prepare(text);

  const insertFeedback = sql(`INSERT INTO ai_feedback (
      id, workspace_id, user_id, department_id, output_id, output_kind, level, channel,
      verdict, implicit_signal, signal_weight, reasons_json, note, output_snapshot_json,
      capture_id, use_id, task_id, model_id, skill_id, knowledge_sources_json, release_id,
      process_id, process_step, correlation_id, request_id, eval_candidate_state, eval_case_id,
      expected_guidance, resolved_by_release_id, resolution_notified_at, created_at
    ) VALUES (${marks(31)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      department_id = excluded.department_id,
      verdict = excluded.verdict,
      implicit_signal = excluded.implicit_signal,
      signal_weight = excluded.signal_weight,
      reasons_json = excluded.reasons_json,
      note = excluded.note,
      output_snapshot_json = excluded.output_snapshot_json,
      capture_id = excluded.capture_id,
      eval_candidate_state = excluded.eval_candidate_state,
      eval_case_id = excluded.eval_case_id,
      expected_guidance = excluded.expected_guidance,
      resolved_by_release_id = excluded.resolved_by_release_id,
      resolution_notified_at = excluded.resolution_notified_at`);
  const getFeedback = sql("SELECT * FROM ai_feedback WHERE workspace_id = ? AND id = ?");
  const deleteFeedback = sql("DELETE FROM ai_feedback WHERE workspace_id = ? AND id = ?");
  const deleteFeedbackByUser = sql("DELETE FROM ai_feedback WHERE workspace_id = ? AND user_id = ?");
  const hasFeedbackForOutput = sql("SELECT 1 FROM ai_feedback WHERE workspace_id = ? AND user_id = ? AND output_id = ? LIMIT 1");

  const putRequest = sql(`INSERT INTO ai_feedback_requests (
      id, workspace_id, status, asker_label, created_by, target_kind, target_id, target_label,
      target_departments_json, target_groups_json, starts_at, ends_at, max_per_person,
      question_text, stopped_at, stopped_by, created_at, updated_at
    ) VALUES (${marks(18)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      status = excluded.status,
      asker_label = excluded.asker_label,
      target_label = excluded.target_label,
      target_departments_json = excluded.target_departments_json,
      target_groups_json = excluded.target_groups_json,
      starts_at = excluded.starts_at,
      ends_at = excluded.ends_at,
      max_per_person = excluded.max_per_person,
      question_text = excluded.question_text,
      stopped_at = excluded.stopped_at,
      stopped_by = excluded.stopped_by,
      updated_at = excluded.updated_at`);
  const getRequest = sql("SELECT * FROM ai_feedback_requests WHERE workspace_id = ? AND id = ?");
  const expireRequestIfActive = sql(
    "UPDATE ai_feedback_requests SET status = 'ended', updated_at = ? WHERE workspace_id = ? AND id = ? AND status = 'active' AND ends_at <= ?",
  );

  const putPrompt = sql(`INSERT INTO ai_feedback_request_prompts (
      id, workspace_id, request_id, user_id, output_id, status, prompted_at, resolved_at
    ) VALUES (${marks(8)})
    ON CONFLICT (workspace_id, id) DO UPDATE SET
      status = excluded.status,
      resolved_at = excluded.resolved_at`);
  const getPrompt = sql("SELECT * FROM ai_feedback_request_prompts WHERE workspace_id = ? AND id = ?");
  const findPrompt = sql("SELECT * FROM ai_feedback_request_prompts WHERE workspace_id = ? AND request_id = ? AND user_id = ? AND output_id = ? LIMIT 1");
  const findPromptForOutput = sql("SELECT * FROM ai_feedback_request_prompts WHERE workspace_id = ? AND user_id = ? AND output_id = ? LIMIT 1");
  const countPromptsInDay = sql("SELECT COUNT(*) AS cnt FROM ai_feedback_request_prompts WHERE workspace_id = ? AND user_id = ? AND prompted_at >= ? AND prompted_at < ?");
  const countPromptsForRequest = sql("SELECT COUNT(*) AS cnt FROM ai_feedback_request_prompts WHERE workspace_id = ? AND user_id = ? AND request_id = ?");
  const deletePromptsByUser = sql("DELETE FROM ai_feedback_request_prompts WHERE workspace_id = ? AND user_id = ?");
  const clearPromptsForOutput = sql("DELETE FROM ai_feedback_request_prompts WHERE workspace_id = ? AND user_id = ? AND output_id = ?");

  const getPrefs = sql("SELECT * FROM ai_feedback_user_prefs WHERE workspace_id = ? AND user_id = ?");
  const putPrefs = sql(`INSERT INTO ai_feedback_user_prefs (
      workspace_id, user_id, requests_enabled, updated_at
    ) VALUES (${marks(4)})
    ON CONFLICT (workspace_id, user_id) DO UPDATE SET
      requests_enabled = excluded.requests_enabled,
      updated_at = excluded.updated_at`);
  const deletePrefs = sql("DELETE FROM ai_feedback_user_prefs WHERE workspace_id = ? AND user_id = ?");

  const putOutput = sql(`INSERT INTO ai_output_registry (
      workspace_id, output_id, output_kind, app, use_id, task_id, model_id, skill_id,
      knowledge_sources_json, release_id, process_id, process_step, correlation_id,
      recipient_user_id, output_text_redacted, created_at
    ) VALUES (${marks(16)})
    ON CONFLICT (workspace_id, output_id) DO UPDATE SET
      output_kind = excluded.output_kind,
      app = COALESCE(excluded.app, ai_output_registry.app),
      use_id = COALESCE(excluded.use_id, ai_output_registry.use_id),
      task_id = COALESCE(excluded.task_id, ai_output_registry.task_id),
      model_id = COALESCE(excluded.model_id, ai_output_registry.model_id),
      skill_id = COALESCE(excluded.skill_id, ai_output_registry.skill_id),
      knowledge_sources_json = excluded.knowledge_sources_json,
      release_id = COALESCE(excluded.release_id, ai_output_registry.release_id),
      process_id = COALESCE(excluded.process_id, ai_output_registry.process_id),
      process_step = COALESCE(excluded.process_step, ai_output_registry.process_step),
      correlation_id = COALESCE(excluded.correlation_id, ai_output_registry.correlation_id),
      recipient_user_id = COALESCE(excluded.recipient_user_id, ai_output_registry.recipient_user_id),
      output_text_redacted = COALESCE(excluded.output_text_redacted, ai_output_registry.output_text_redacted)`);
  const getOutput = sql("SELECT * FROM ai_output_registry WHERE workspace_id = ? AND output_id = ?");
  const listOutputsByCorrelation = sql("SELECT * FROM ai_output_registry WHERE workspace_id = ? AND correlation_id = ? ORDER BY created_at ASC, output_id ASC");
  const deleteOutputsByUser = sql("DELETE FROM ai_output_registry WHERE workspace_id = ? AND recipient_user_id = ?");

  const putChatLink = sql(`INSERT INTO chat_platform_output_links (
      workspace_id, installation_id, conversation, platform_message_id, output_id, output_kind, run_id, created_at
    ) VALUES (${marks(8)})
    ON CONFLICT (workspace_id, installation_id, conversation, platform_message_id) DO UPDATE SET
      output_id = excluded.output_id,
      output_kind = excluded.output_kind,
      run_id = COALESCE(excluded.run_id, chat_platform_output_links.run_id)`);
  const getChatLink = sql(
    "SELECT * FROM chat_platform_output_links WHERE workspace_id = ? AND installation_id = ? AND conversation = ? AND platform_message_id = ?",
  );

  return repositoryOf<AiFeedbackRepository>(database, {
    insertFeedback(record) {
      insertFeedback.run(...aiFeedbackValues(record));
    },
    getFeedback(workspace, id) {
      const row = getFeedback.get(workspace, id) as AiFeedbackRow | undefined;
      return row ? aiFeedbackFromRow(row) : undefined;
    },
    listFeedback(workspace, filter = {}) {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.userId) { where.push("user_id = ?"); values.push(filter.userId); }
      if (filter.outputId) { where.push("output_id = ?"); values.push(filter.outputId); }
      if (filter.skillId) { where.push("skill_id = ?"); values.push(filter.skillId); }
      if (filter.taskId) { where.push("task_id = ?"); values.push(filter.taskId); }
      if (filter.releaseId) { where.push("release_id = ?"); values.push(filter.releaseId); }
      if (filter.departmentId) { where.push("department_id = ?"); values.push(filter.departmentId); }
      if (filter.requestId) { where.push("request_id = ?"); values.push(filter.requestId); }
      if (filter.verdict) { where.push("verdict = ?"); values.push(filter.verdict); }
      if (filter.evalCandidateState) { where.push("eval_candidate_state = ?"); values.push(filter.evalCandidateState); }
      if (filter.explicitOnly) { where.push("verdict IS NOT NULL"); }
      if (filter.from !== undefined) { where.push("created_at >= ?"); values.push(filter.from); }
      if (filter.to !== undefined) { where.push("created_at <= ?"); values.push(filter.to); }
      values.push(Math.max(1, Math.min(5000, filter.limit ?? 500)));
      const rows = database.prepare(
        `SELECT * FROM ai_feedback WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT ?`,
      ).all(...values) as AiFeedbackRow[];
      return rows.map(aiFeedbackFromRow);
    },
    updateFeedback(record) {
      insertFeedback.run(...aiFeedbackValues(record));
    },
    deleteFeedback(workspace, id) {
      return Number(deleteFeedback.run(workspace, id).changes ?? 0) > 0;
    },
    deleteFeedbackByUser(workspace, userId) {
      return Number(deleteFeedbackByUser.run(workspace, userId).changes ?? 0);
    },
    hasFeedbackForOutput(workspace, userId, outputId) {
      return Boolean(hasFeedbackForOutput.get(workspace, userId, outputId));
    },

    putRequest(request) {
      putRequest.run(...aiFeedbackRequestValues(request));
    },
    getRequest(workspace, id) {
      const row = getRequest.get(workspace, id) as AiFeedbackRequestRow | undefined;
      return row ? aiFeedbackRequestFromRow(row) : undefined;
    },
    listRequests(workspace, filter = {}) {
      const where = ["workspace_id = ?"];
      const values: unknown[] = [workspace];
      if (filter.status) { where.push("status = ?"); values.push(filter.status); }
      if (filter.targetKind) { where.push("target_kind = ?"); values.push(filter.targetKind); }
      if (filter.targetId) { where.push("target_id = ?"); values.push(filter.targetId); }
      values.push(Math.max(1, Math.min(500, filter.limit ?? 200)));
      const rows = database.prepare(
        `SELECT * FROM ai_feedback_requests WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id ASC LIMIT ?`,
      ).all(...values) as AiFeedbackRequestRow[];
      return rows.map(aiFeedbackRequestFromRow);
    },
    expireRequestIfActive(workspace, id, now) {
      return Number(expireRequestIfActive.run(now, workspace, id, now).changes ?? 0) > 0;
    },

    putPrompt(prompt) {
      putPrompt.run(...aiFeedbackPromptValues(prompt));
    },
    getPrompt(workspace, id) {
      const row = getPrompt.get(workspace, id) as AiFeedbackRequestPromptRow | undefined;
      return row ? aiFeedbackPromptFromRow(row) : undefined;
    },
    findPrompt(workspace, requestId, userId, outputId) {
      const row = findPrompt.get(workspace, requestId, userId, outputId) as AiFeedbackRequestPromptRow | undefined;
      return row ? aiFeedbackPromptFromRow(row) : undefined;
    },
    listPromptsForUser(workspace, userId, filter = {}) {
      const where = ["workspace_id = ?", "user_id = ?"];
      const values: unknown[] = [workspace, userId];
      if (filter.requestId) { where.push("request_id = ?"); values.push(filter.requestId); }
      if (filter.from !== undefined) { where.push("prompted_at >= ?"); values.push(filter.from); }
      if (filter.to !== undefined) { where.push("prompted_at <= ?"); values.push(filter.to); }
      const rows = database.prepare(
        `SELECT * FROM ai_feedback_request_prompts WHERE ${where.join(" AND ")} ORDER BY prompted_at DESC, id ASC`,
      ).all(...values) as AiFeedbackRequestPromptRow[];
      return rows.map(aiFeedbackPromptFromRow);
    },
    claimPromptAtomically(workspace, input) {
      const existingRow = findPromptForOutput.get(workspace, input.userId, input.outputId) as AiFeedbackRequestPromptRow | undefined;
      if (existingRow) {
        const existing = aiFeedbackPromptFromRow(existingRow);
        if (existing.status === "shown") return { outcome: "existing_shown", prompt: existing };
        return { outcome: "already_prompted" };
      }
      const today = countPromptsInDay.get(workspace, input.userId, input.dayStart, input.dayEnd) as { cnt: number } | undefined;
      if (Number(today?.cnt ?? 0) >= input.dailyCap) return { outcome: "daily_limit" };
      for (const cand of input.candidates) {
        const reqCnt = countPromptsForRequest.get(workspace, input.userId, cand.requestId) as { cnt: number } | undefined;
        if (Number(reqCnt?.cnt ?? 0) >= cand.maxPerPerson) continue;
        const promptRow = {
          id: input.promptId,
          workspace,
          requestId: cand.requestId,
          userId: input.userId,
          outputId: input.outputId,
          status: "shown" as const,
          promptedAt: input.now,
        };
        putPrompt.run(...aiFeedbackPromptValues(promptRow));
        return { outcome: "claimed", prompt: promptRow };
      }
      return { outcome: "no_eligible_candidate" };
    },
    deletePromptsByUser(workspace, userId) {
      return Number(deletePromptsByUser.run(workspace, userId).changes ?? 0);
    },
    clearPromptsForOutput(workspace, userId, outputId) {
      return Number(clearPromptsForOutput.run(workspace, userId, outputId).changes ?? 0);
    },

    getUserPreferences(workspace, userId) {
      const row = getPrefs.get(workspace, userId) as AiFeedbackUserPrefsRow | undefined;
      return row ? aiFeedbackUserPrefsFromRow(row) : undefined;
    },
    putUserPreferences(prefs) {
      putPrefs.run(...aiFeedbackUserPrefsValues(prefs));
    },
    deleteUserPreferences(workspace, userId) {
      return Number(deletePrefs.run(workspace, userId).changes ?? 0) > 0;
    },

    putOutput(output) {
      putOutput.run(...aiOutputRegistryValues(output));
    },
    getOutput(workspace, outputId) {
      const row = getOutput.get(workspace, outputId) as AiOutputRegistryRow | undefined;
      return row ? aiOutputRegistryFromRow(row) : undefined;
    },
    listOutputsByCorrelation(workspace, correlationId) {
      const rows = listOutputsByCorrelation.all(workspace, correlationId) as AiOutputRegistryRow[];
      return rows.map(aiOutputRegistryFromRow);
    },
    deleteOutputsByUser(workspace, userId) {
      return Number(deleteOutputsByUser.run(workspace, userId).changes ?? 0);
    },

    putChatPlatformLink(link) {
      putChatLink.run(...chatPlatformOutputLinkValues(link));
    },
    getChatPlatformLink(workspace, installationId, conversation, platformMessageId) {
      const row = getChatLink.get(workspace, installationId, conversation, platformMessageId) as ChatPlatformOutputLinkRow | undefined;
      return row ? chatPlatformOutputLinkFromRow(row) : undefined;
    },
  });
}
