import type { CopilotRepository } from "@open-workspace/copilot-server/repository";
import { runColumns, runRow, runValues, sessionRow, sessionValues, type RunRow, type SessionRow } from "../schema/copilot.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresCopilot(database: PostgresDatabase): CopilotRepository {
  return repositoryOf<CopilotRepository>(database, {
    async putSession(on, entry) {
      await on.query(`INSERT INTO copilot_sessions (workspace_id, id, user_id, title, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`, sessionValues(entry));
    },
    session: async (on, workspace, id) => {
      const row = (await on.query<SessionRow>("SELECT * FROM copilot_sessions WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && sessionRow(row);
    },
    sessions: async (on, workspace, user, limit) => (await on.query<SessionRow>(
      "SELECT * FROM copilot_sessions WHERE workspace_id = $1 AND user_id = $2 ORDER BY updated_at DESC, id DESC LIMIT $3", [workspace, user, limit])).rows.map(sessionRow),
    async removeSession(on, workspace, id) {
      await on.query("DELETE FROM copilot_runs WHERE workspace_id = $1 AND session_id = $2", [workspace, id]);
      return ((await on.query("DELETE FROM copilot_sessions WHERE workspace_id = $1 AND id = $2", [workspace, id])).rowCount ?? 0) > 0;
    },
    async putRun(on, entry) {
      await on.query(`INSERT INTO copilot_runs (${runColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
        ON CONFLICT (workspace_id, id) DO UPDATE SET state = excluded.state, prompt = excluded.prompt, answer = excluded.answer, target = excluded.target,
          context = excluded.context, profile_version = excluded.profile_version, provider = excluded.provider, use_id = excluded.use_id, started_at = excluded.started_at,
          ended_at = excluded.ended_at, error = excluded.error, steps = excluded.steps, artifacts = excluded.artifacts`, runValues(entry));
    },
    run: async (on, workspace, id) => {
      const row = (await on.query<RunRow>("SELECT * FROM copilot_runs WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && runRow(row);
    },
    runs: async (on, workspace, session) => (await on.query<RunRow>(
      "SELECT * FROM copilot_runs WHERE workspace_id = $1 AND session_id = $2 ORDER BY started_at, id", [workspace, session])).rows.map(runRow),
    unfinished: async (on) => (await on.query<RunRow>("SELECT * FROM copilot_runs WHERE state IN ('running', 'waiting')")).rows.map(runRow),
    async purge(on, workspace, before) {
      const ids = (await on.query<{ id: string }>("SELECT id FROM copilot_sessions WHERE workspace_id = $1 AND updated_at < $2", [workspace, before])).rows.map((row) => row.id);
      if (!ids.length) return 0;
      await on.query("DELETE FROM copilot_runs WHERE workspace_id = $1 AND session_id = ANY($2)", [workspace, ids]);
      await on.query("DELETE FROM copilot_sessions WHERE workspace_id = $1 AND id = ANY($2)", [workspace, ids]);
      return ids.length;
    },
  });
}
