import { WorkspaceError } from "@open-workspace/core/errors";
import type { CopilotRepository } from "@open-workspace/copilot-server/repository";
import { runColumns, runRow, runValues, sessionRow, sessionValues, type RunRow, type SessionRow } from "../schema/copilot.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteCopilot(database: SqliteDatabase): CopilotRepository {
  const sql = (text: string) => database.prepare(text);
  const putSession = sql(`INSERT INTO copilot_sessions (workspace_id, id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at WHERE copilot_sessions.user_id = excluded.user_id`);
  const session = sql("SELECT * FROM copilot_sessions WHERE workspace_id = ? AND id = ?");
  const sessions = sql("SELECT * FROM copilot_sessions WHERE workspace_id = ? AND user_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?");
  const removeSession = sql("DELETE FROM copilot_sessions WHERE workspace_id = ? AND id = ? AND user_id = ?");
  const putRun = sql(`INSERT INTO copilot_runs (${runColumns}) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    FROM copilot_sessions WHERE workspace_id = ? AND id = ? AND user_id = ?
    ON CONFLICT (workspace_id, id) DO UPDATE SET state = excluded.state, prompt = excluded.prompt, answer = excluded.answer, target = excluded.target,
      context = excluded.context, profile_version = excluded.profile_version, provider = excluded.provider, use_id = excluded.use_id, started_at = excluded.started_at,
      ended_at = excluded.ended_at, error = excluded.error, steps = excluded.steps, artifacts = excluded.artifacts, input = excluded.input
        WHERE copilot_runs.user_id = excluded.user_id AND copilot_runs.session_id = excluded.session_id`);
  const run = sql("SELECT r.* FROM copilot_runs r JOIN copilot_sessions s ON s.workspace_id = r.workspace_id AND s.id = r.session_id AND s.user_id = r.user_id WHERE r.workspace_id = ? AND r.id = ?");
  const runs = sql("SELECT r.* FROM copilot_runs r JOIN copilot_sessions s ON s.workspace_id = r.workspace_id AND s.id = r.session_id AND s.user_id = r.user_id WHERE r.workspace_id = ? AND r.session_id = ? AND r.user_id = ? ORDER BY r.started_at, r.id");
  const unfinished = sql("SELECT r.* FROM copilot_runs r JOIN copilot_sessions s ON s.workspace_id = r.workspace_id AND s.id = r.session_id AND s.user_id = r.user_id WHERE r.state IN ('running', 'waiting')");
  const old = sql("DELETE FROM copilot_sessions WHERE workspace_id = ? AND updated_at < ?");
  return repositoryOf<CopilotRepository>(database, {
    putSession(entry) {
      if (!putSession.run(...sessionValues(entry)).changes) throw new WorkspaceError("not_found", "There is no such conversation of yours.");
    },
    session: (workspace, id) => { const row = session.get(workspace, id) as SessionRow | undefined; return row && sessionRow(row); },
    sessions: (workspace, user, limit) => (sessions.all(workspace, user, limit) as SessionRow[]).map(sessionRow),
    removeSession: (workspace, id, user) => removeSession.run(workspace, id, user).changes > 0,
    putRun(entry) {
      const result = putRun.run(...runValues(entry), entry.workspace, entry.session, entry.user);
      if (!result.changes) throw new WorkspaceError("not_found", "There is no such conversation of yours.");
    },
    run: (workspace, id) => { const row = run.get(workspace, id) as RunRow | undefined; return row && runRow(row); },
    runs: (workspace, session, user) => (runs.all(workspace, session, user) as RunRow[]).map(runRow),
    unfinished: () => (unfinished.all() as RunRow[]).map(runRow),
    purge: (workspace, before) => Number(old.run(workspace, before).changes),
  });
}
