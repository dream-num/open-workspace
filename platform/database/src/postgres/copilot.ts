import { WorkspaceError } from "@open-workspace/core/errors";
import type { CopilotRepository } from "@open-workspace/copilot-server/repository";
import { agentColumns, agentRow, agentValues, noteRow, runColumns, runRow, runValues, sessionRow, sessionValues, type AgentRow, type NoteRow, type RunRow, type SessionRow } from "../schema/copilot.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresCopilot(database: PostgresDatabase): CopilotRepository {
  return repositoryOf<CopilotRepository>(database, {
    async putSession(on, entry) {
      const result = await on.query(`INSERT INTO copilot_sessions (workspace_id, id, user_id, title, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at WHERE copilot_sessions.user_id = excluded.user_id`, sessionValues(entry));
      if (!result.rowCount) throw new WorkspaceError("not_found", "There is no such conversation of yours.");
    },
    session: async (on, workspace, id) => {
      const row = (await on.query<SessionRow>("SELECT * FROM copilot_sessions WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && sessionRow(row);
    },
    sessions: async (on, workspace, user, limit) => (await on.query<SessionRow>(
      "SELECT * FROM copilot_sessions WHERE workspace_id = $1 AND user_id = $2 ORDER BY updated_at DESC, id DESC LIMIT $3", [workspace, user, limit])).rows.map(sessionRow),
    async removeSession(on, workspace, id, user) {
      const result = await on.query("DELETE FROM copilot_sessions WHERE workspace_id = $1 AND id = $2 AND user_id = $3", [workspace, id, user]);
      return Boolean(result.rowCount);
    },
    async putRun(on, entry) {
      const result = await on.query(`INSERT INTO copilot_runs (${runColumns}) SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18
        FROM copilot_sessions WHERE workspace_id = $1 AND id = $3 AND user_id = $4
        ON CONFLICT (workspace_id, id) DO UPDATE SET state = excluded.state, prompt = excluded.prompt, answer = excluded.answer, target = excluded.target,
          context = excluded.context, profile_version = excluded.profile_version, provider = excluded.provider, use_id = excluded.use_id, started_at = excluded.started_at,
          ended_at = excluded.ended_at, error = excluded.error, steps = excluded.steps, artifacts = excluded.artifacts, input = excluded.input
        WHERE copilot_runs.user_id = excluded.user_id AND copilot_runs.session_id = excluded.session_id`, runValues(entry));
      if (!result.rowCount) throw new WorkspaceError("not_found", "There is no such conversation of yours.");
    },
    run: async (on, workspace, id) => {
      const row = (await on.query<RunRow>("SELECT r.* FROM copilot_runs r JOIN copilot_sessions s ON s.workspace_id = r.workspace_id AND s.id = r.session_id AND s.user_id = r.user_id WHERE r.workspace_id = $1 AND r.id = $2", [workspace, id])).rows[0];
      return row && runRow(row);
    },
    runs: async (on, workspace, session, user) => (await on.query<RunRow>(
      "SELECT r.* FROM copilot_runs r JOIN copilot_sessions s ON s.workspace_id = r.workspace_id AND s.id = r.session_id AND s.user_id = r.user_id WHERE r.workspace_id = $1 AND r.session_id = $2 AND r.user_id = $3 ORDER BY r.started_at, r.id", [workspace, session, user])).rows.map(runRow),
    unfinished: async (on) => (await on.query<RunRow>("SELECT r.* FROM copilot_runs r JOIN copilot_sessions s ON s.workspace_id = r.workspace_id AND s.id = r.session_id AND s.user_id = r.user_id WHERE r.state IN ('running', 'waiting')")).rows.map(runRow),
    async purge(on, workspace, before) {
      const ids = (await on.query<{ id: string }>("SELECT id FROM copilot_sessions WHERE workspace_id = $1 AND updated_at < $2", [workspace, before])).rows.map((row) => row.id);
      if (!ids.length) return 0;
      await on.query("DELETE FROM copilot_runs WHERE workspace_id = $1 AND session_id = ANY($2)", [workspace, ids]);
      await on.query("DELETE FROM copilot_sessions WHERE workspace_id = $1 AND id = ANY($2)", [workspace, ids]);
      return ids.length;
    },
    agent: async (on, workspace, person) => {
      const row = (await on.query<AgentRow>("SELECT * FROM copilot_agents WHERE workspace_id = $1 AND person_id = $2", [workspace, person])).rows[0];
      return row && agentRow(row);
    },
    agents: async (on, workspace) => (await on.query<AgentRow>("SELECT * FROM copilot_agents WHERE workspace_id = $1 ORDER BY created_at, id", [workspace])).rows.map(agentRow),
    async putAgent(on, entry, expectedVersion) {
      const result = expectedVersion === 0
        ? await on.query(`INSERT INTO copilot_agents (${agentColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`, agentValues(entry))
        : await on.query("UPDATE copilot_agents SET name = $1, persona = $2, face = $3, version = $4, updated_at = $5 WHERE workspace_id = $6 AND person_id = $7 AND id = $8 AND version = $9",
          [entry.name, entry.persona, JSON.stringify(entry.face), entry.version, entry.updatedAt, entry.workspace, entry.person, entry.id, expectedVersion]);
      return Boolean(result.rowCount);
    },
    notes: async (on, workspace, person) => (await on.query<NoteRow>(
      "SELECT * FROM copilot_agent_notes WHERE workspace_id = $1 AND person_id = $2 ORDER BY updated_at DESC, id DESC", [workspace, person])).rows.map(noteRow),
    async putNote(on, entry) {
      const result = await on.query(`INSERT INTO copilot_agent_notes (workspace_id, id, person_id, text, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at WHERE copilot_agent_notes.person_id = excluded.person_id`,
        [entry.workspace, entry.id, entry.person, entry.text, entry.createdAt, entry.updatedAt]);
      return Boolean(result.rowCount);
    },
    async removeNotes(on, workspace, person, id) {
      const result = id === undefined
        ? await on.query("DELETE FROM copilot_agent_notes WHERE workspace_id = $1 AND person_id = $2", [workspace, person])
        : await on.query("DELETE FROM copilot_agent_notes WHERE workspace_id = $1 AND person_id = $2 AND id = $3", [workspace, person, id]);
      return result.rowCount ?? 0;
    },
  });
}
