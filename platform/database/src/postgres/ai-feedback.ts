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
import { repositoryOf, type PostgresDatabase } from "./database.ts";

const ph = (n: number) => Array.from({ length: n }, (_, i) => `$${i + 1}`).join(", ");

const UPSERT_FEEDBACK_SQL = `INSERT INTO ai_feedback (
    id, workspace_id, user_id, department_id, output_id, output_kind, level, channel,
    verdict, implicit_signal, signal_weight, reasons_json, note, output_snapshot_json,
    capture_id, use_id, task_id, model_id, skill_id, knowledge_sources_json, release_id,
    process_id, process_step, correlation_id, request_id, eval_candidate_state, eval_case_id,
    expected_guidance, resolved_by_release_id, resolution_notified_at, created_at
  ) VALUES (${ph(31)})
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
    resolution_notified_at = excluded.resolution_notified_at`;

export function postgresAiFeedback(database: PostgresDatabase): AiFeedbackRepository {
  return repositoryOf<AiFeedbackRepository>(database, {
    insertFeedback: async (on, record) => {
      await on.query(UPSERT_FEEDBACK_SQL, aiFeedbackValues(record));
    },
    getFeedback: async (on, workspace, id) => {
      const row = (await on.query<AiFeedbackRow>(
        "SELECT * FROM ai_feedback WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      )).rows[0];
      return row ? aiFeedbackFromRow(row) : undefined;
    },
    listFeedback: async (on, workspace, filter = {}) => {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      const push = (col: string, val: unknown, op = "=") => { values.push(val); where.push(`${col} ${op} $${values.length}`); };
      if (filter.userId) push("user_id", filter.userId);
      if (filter.outputId) push("output_id", filter.outputId);
      if (filter.skillId) push("skill_id", filter.skillId);
      if (filter.taskId) push("task_id", filter.taskId);
      if (filter.releaseId) push("release_id", filter.releaseId);
      if (filter.departmentId) push("department_id", filter.departmentId);
      if (filter.requestId) push("request_id", filter.requestId);
      if (filter.verdict) push("verdict", filter.verdict);
      if (filter.evalCandidateState) push("eval_candidate_state", filter.evalCandidateState);
      if (filter.explicitOnly) where.push("verdict IS NOT NULL");
      if (filter.from !== undefined) push("created_at", filter.from, ">=");
      if (filter.to !== undefined) push("created_at", filter.to, "<=");
      values.push(Math.max(1, Math.min(5000, filter.limit ?? 500)));
      const res = await on.query<AiFeedbackRow>(
        `SELECT * FROM ai_feedback WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" ASC LIMIT $${values.length}`,
        values,
      );
      return res.rows.map(aiFeedbackFromRow);
    },
    updateFeedback: async (on, record) => {
      await on.query(UPSERT_FEEDBACK_SQL, aiFeedbackValues(record));
    },
    deleteFeedback: async (on, workspace, id) => {
      const res = await on.query("DELETE FROM ai_feedback WHERE workspace_id = $1 AND id = $2", [workspace, id]);
      return (res.rowCount ?? 0) > 0;
    },
    deleteFeedbackByUser: async (on, workspace, userId) => {
      const res = await on.query("DELETE FROM ai_feedback WHERE workspace_id = $1 AND user_id = $2", [workspace, userId]);
      return res.rowCount ?? 0;
    },
    hasFeedbackForOutput: async (on, workspace, userId, outputId) => {
      const res = await on.query(
        "SELECT 1 FROM ai_feedback WHERE workspace_id = $1 AND user_id = $2 AND output_id = $3 LIMIT 1",
        [workspace, userId, outputId],
      );
      return (res.rowCount ?? 0) > 0;
    },

    putRequest: async (on, request) => {
      await on.query(
        `INSERT INTO ai_feedback_requests (
          id, workspace_id, status, asker_label, created_by, target_kind, target_id, target_label,
          target_departments_json, target_groups_json, starts_at, ends_at, max_per_person,
          question_text, stopped_at, stopped_by, created_at, updated_at
        ) VALUES (${ph(18)})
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
          updated_at = excluded.updated_at`,
        aiFeedbackRequestValues(request),
      );
    },
    getRequest: async (on, workspace, id) => {
      const row = (await on.query<AiFeedbackRequestRow>(
        "SELECT * FROM ai_feedback_requests WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      )).rows[0];
      return row ? aiFeedbackRequestFromRow(row) : undefined;
    },
    listRequests: async (on, workspace, filter = {}) => {
      const where = ["workspace_id = $1"];
      const values: unknown[] = [workspace];
      const push = (col: string, val: unknown) => { values.push(val); where.push(`${col} = $${values.length}`); };
      if (filter.status) push("status", filter.status);
      if (filter.targetKind) push("target_kind", filter.targetKind);
      if (filter.targetId) push("target_id", filter.targetId);
      values.push(Math.max(1, Math.min(500, filter.limit ?? 200)));
      const res = await on.query<AiFeedbackRequestRow>(
        `SELECT * FROM ai_feedback_requests WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id COLLATE "C" ASC LIMIT $${values.length}`,
        values,
      );
      return res.rows.map(aiFeedbackRequestFromRow);
    },
    expireRequestIfActive: async (on, workspace, id, now) => {
      const res = await on.query(
        "UPDATE ai_feedback_requests SET status = 'ended', updated_at = $1 WHERE workspace_id = $2 AND id = $3 AND status = 'active' AND ends_at <= $4",
        [now, workspace, id, now],
      );
      return (res.rowCount ?? 0) > 0;
    },

    putPrompt: async (on, prompt) => {
      await on.query(
        `INSERT INTO ai_feedback_request_prompts (
          id, workspace_id, request_id, user_id, output_id, status, prompted_at, resolved_at
        ) VALUES (${ph(8)})
        ON CONFLICT (workspace_id, id) DO UPDATE SET
          status = excluded.status,
          resolved_at = excluded.resolved_at`,
        aiFeedbackPromptValues(prompt),
      );
    },
    getPrompt: async (on, workspace, id) => {
      const row = (await on.query<AiFeedbackRequestPromptRow>(
        "SELECT * FROM ai_feedback_request_prompts WHERE workspace_id = $1 AND id = $2",
        [workspace, id],
      )).rows[0];
      return row ? aiFeedbackPromptFromRow(row) : undefined;
    },
    findPrompt: async (on, workspace, requestId, userId, outputId) => {
      const row = (await on.query<AiFeedbackRequestPromptRow>(
        "SELECT * FROM ai_feedback_request_prompts WHERE workspace_id = $1 AND request_id = $2 AND user_id = $3 AND output_id = $4 LIMIT 1",
        [workspace, requestId, userId, outputId],
      )).rows[0];
      return row ? aiFeedbackPromptFromRow(row) : undefined;
    },
    listPromptsForUser: async (on, workspace, userId, filter = {}) => {
      const where = ["workspace_id = $1", "user_id = $2"];
      const values: unknown[] = [workspace, userId];
      if (filter.requestId) { values.push(filter.requestId); where.push(`request_id = $${values.length}`); }
      if (filter.from !== undefined) { values.push(filter.from); where.push(`prompted_at >= $${values.length}`); }
      if (filter.to !== undefined) { values.push(filter.to); where.push(`prompted_at <= $${values.length}`); }
      const res = await on.query<AiFeedbackRequestPromptRow>(
        `SELECT * FROM ai_feedback_request_prompts WHERE ${where.join(" AND ")} ORDER BY prompted_at DESC, id COLLATE "C" ASC`,
        values,
      );
      return res.rows.map(aiFeedbackPromptFromRow);
    },
    claimPromptAtomically: async (on, workspace, input) => {
      await on.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`ai_feedback_prompt:${workspace}:${input.userId}`]);
      const existingRow = (await on.query<AiFeedbackRequestPromptRow>(
        "SELECT * FROM ai_feedback_request_prompts WHERE workspace_id = $1 AND user_id = $2 AND output_id = $3 LIMIT 1",
        [workspace, input.userId, input.outputId],
      )).rows[0];
      if (existingRow) {
        const existing = aiFeedbackPromptFromRow(existingRow);
        if (existing.status === "shown") return { outcome: "existing_shown", prompt: existing };
        return { outcome: "already_prompted" };
      }
      const todayRow = (await on.query<{ cnt: string | number }>(
        "SELECT COUNT(*) AS cnt FROM ai_feedback_request_prompts WHERE workspace_id = $1 AND user_id = $2 AND prompted_at >= $3 AND prompted_at < $4",
        [workspace, input.userId, input.dayStart, input.dayEnd],
      )).rows[0];
      if (Number(todayRow?.cnt ?? 0) >= input.dailyCap) return { outcome: "daily_limit" };
      for (const cand of input.candidates) {
        const reqRow = (await on.query<{ cnt: string | number }>(
          "SELECT COUNT(*) AS cnt FROM ai_feedback_request_prompts WHERE workspace_id = $1 AND user_id = $2 AND request_id = $3",
          [workspace, input.userId, cand.requestId],
        )).rows[0];
        if (Number(reqRow?.cnt ?? 0) >= cand.maxPerPerson) continue;
        const promptRow = {
          id: input.promptId,
          workspace,
          requestId: cand.requestId,
          userId: input.userId,
          outputId: input.outputId,
          status: "shown" as const,
          promptedAt: input.now,
        };
        await on.query(
          `INSERT INTO ai_feedback_request_prompts (
            id, workspace_id, request_id, user_id, output_id, status, prompted_at, resolved_at
          ) VALUES (${ph(8)})
          ON CONFLICT (workspace_id, id) DO UPDATE SET
            status = excluded.status,
            resolved_at = excluded.resolved_at`,
          aiFeedbackPromptValues(promptRow),
        );
        return { outcome: "claimed", prompt: promptRow };
      }
      return { outcome: "no_eligible_candidate" };
    },
    deletePromptsByUser: async (on, workspace, userId) => {
      const res = await on.query(
        "DELETE FROM ai_feedback_request_prompts WHERE workspace_id = $1 AND user_id = $2",
        [workspace, userId],
      );
      return res.rowCount ?? 0;
    },
    clearPromptsForOutput: async (on, workspace, userId, outputId) => {
      const res = await on.query(
        "DELETE FROM ai_feedback_request_prompts WHERE workspace_id = $1 AND user_id = $2 AND output_id = $3",
        [workspace, userId, outputId],
      );
      return res.rowCount ?? 0;
    },

    getUserPreferences: async (on, workspace, userId) => {
      const row = (await on.query<AiFeedbackUserPrefsRow>(
        "SELECT * FROM ai_feedback_user_prefs WHERE workspace_id = $1 AND user_id = $2",
        [workspace, userId],
      )).rows[0];
      return row ? aiFeedbackUserPrefsFromRow(row) : undefined;
    },
    putUserPreferences: async (on, prefs) => {
      await on.query(
        `INSERT INTO ai_feedback_user_prefs (
          workspace_id, user_id, requests_enabled, updated_at
        ) VALUES (${ph(4)})
        ON CONFLICT (workspace_id, user_id) DO UPDATE SET
          requests_enabled = excluded.requests_enabled,
          updated_at = excluded.updated_at`,
        aiFeedbackUserPrefsValues(prefs),
      );
    },
    deleteUserPreferences: async (on, workspace, userId) => {
      const res = await on.query(
        "DELETE FROM ai_feedback_user_prefs WHERE workspace_id = $1 AND user_id = $2",
        [workspace, userId],
      );
      return (res.rowCount ?? 0) > 0;
    },

    putOutput: async (on, output) => {
      await on.query(
        `INSERT INTO ai_output_registry (
          workspace_id, output_id, output_kind, app, use_id, task_id, model_id, skill_id,
          knowledge_sources_json, release_id, process_id, process_step, correlation_id,
          recipient_user_id, output_text_redacted, created_at
        ) VALUES (${ph(16)})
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
          output_text_redacted = COALESCE(excluded.output_text_redacted, ai_output_registry.output_text_redacted)`,
        aiOutputRegistryValues(output),
      );
    },
    getOutput: async (on, workspace, outputId) => {
      const row = (await on.query<AiOutputRegistryRow>(
        "SELECT * FROM ai_output_registry WHERE workspace_id = $1 AND output_id = $2",
        [workspace, outputId],
      )).rows[0];
      return row ? aiOutputRegistryFromRow(row) : undefined;
    },
    listOutputsByCorrelation: async (on, workspace, correlationId) => {
      const rows = (await on.query<AiOutputRegistryRow>(
        'SELECT * FROM ai_output_registry WHERE workspace_id = $1 AND correlation_id = $2 ORDER BY created_at ASC, output_id COLLATE "C" ASC',
        [workspace, correlationId],
      )).rows;
      return rows.map(aiOutputRegistryFromRow);
    },
    deleteOutputsByUser: async (on, workspace, userId) => {
      const res = await on.query(
        "DELETE FROM ai_output_registry WHERE workspace_id = $1 AND recipient_user_id = $2",
        [workspace, userId],
      );
      return res.rowCount ?? 0;
    },

    putChatPlatformLink: async (on, link) => {
      await on.query(
        `INSERT INTO chat_platform_output_links (
          workspace_id, installation_id, conversation, platform_message_id, output_id, output_kind, run_id, created_at
        ) VALUES (${ph(8)})
        ON CONFLICT (workspace_id, installation_id, conversation, platform_message_id) DO UPDATE SET
          output_id = excluded.output_id,
          output_kind = excluded.output_kind,
          run_id = COALESCE(excluded.run_id, chat_platform_output_links.run_id)`,
        chatPlatformOutputLinkValues(link),
      );
    },
    getChatPlatformLink: async (on, workspace, installationId, conversation, platformMessageId) => {
      const row = (await on.query<ChatPlatformOutputLinkRow>(
        "SELECT * FROM chat_platform_output_links WHERE workspace_id = $1 AND installation_id = $2 AND conversation = $3 AND platform_message_id = $4",
        [workspace, installationId, conversation, platformMessageId],
      )).rows[0];
      return row ? chatPlatformOutputLinkFromRow(row) : undefined;
    },
  });
}
