import type { CopilotRepository } from "@open-workspace/copilot-server/repository";
import { runColumns, runRow, runValues, sessionRow, sessionValues, type RunRow, type SessionRow } from "../schema/copilot.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteCopilot(database: SqliteDatabase): CopilotRepository {
  const sql = (text: string) => database.prepare(text);
  const putSession = sql(`INSERT INTO copilot_sessions (workspace_id, id, user_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at`);
  const session = sql("SELECT * FROM copilot_sessions WHERE workspace_id = ? AND id = ?");
  const sessions = sql("SELECT * FROM copilot_sessions WHERE workspace_id = ? AND user_id = ? ORDER BY updated_at DESC, id DESC LIMIT ?");
  const removeRuns = sql("DELETE FROM copilot_runs WHERE workspace_id = ? AND session_id = ?");
  const removeSession = sql("DELETE FROM copilot_sessions WHERE workspace_id = ? AND id = ?");
  const putRun = sql(`INSERT INTO copilot_runs (${runColumns}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (workspace_id, id) DO UPDATE SET state = excluded.state, prompt = excluded.prompt, answer = excluded.answer, target = excluded.target,
      context = excluded.context, profile_version = excluded.profile_version, provider = excluded.provider, use_id = excluded.use_id, started_at = excluded.started_at,
      ended_at = excluded.ended_at, error = excluded.error, steps = excluded.steps, artifacts = excluded.artifacts`);
  const run = sql("SELECT * FROM copilot_runs WHERE workspace_id = ? AND id = ?");
  const runs = sql("SELECT * FROM copilot_runs WHERE workspace_id = ? AND session_id = ? ORDER BY started_at, id");
  const unfinished = sql("SELECT * FROM copilot_runs WHERE state IN ('running', 'waiting')");
  const old = sql("SELECT id FROM copilot_sessions WHERE workspace_id = ? AND updated_at < ?");
  return repositoryOf<CopilotRepository>(database, {
    putSession: (entry) => void putSession.run(...sessionValues(entry)),
    session: (workspace, id) => { const row = session.get(workspace, id) as SessionRow | undefined; return row && sessionRow(row); },
    sessions: (workspace, user, limit) => (sessions.all(workspace, user, limit) as SessionRow[]).map(sessionRow),
    removeSession: (workspace, id) => {
      removeRuns.run(workspace, id);
      return removeSession.run(workspace, id).changes > 0;
    },
    putRun: (entry) => void putRun.run(...runValues(entry)),
    run: (workspace, id) => { const row = run.get(workspace, id) as RunRow | undefined; return row && runRow(row); },
    runs: (workspace, session) => (runs.all(workspace, session) as RunRow[]).map(runRow),
    unfinished: () => (unfinished.all() as RunRow[]).map(runRow),
    purge: (workspace, before) => {
      const ids = (old.all(workspace, before) as { id: string }[]).map((row) => row.id);
      for (const id of ids) { removeRuns.run(workspace, id); removeSession.run(workspace, id); }
      return ids.length;
    },
  });
}
