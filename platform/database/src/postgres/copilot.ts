import { WorkspaceError } from "@open-workspace/core/errors";
import type { CopilotRepository } from "@open-workspace/copilot-server/repository";
import type {
  StoredActivity, StoredConnector, StoredDailyBriefing, StoredFailure, StoredGem,
  StoredInboxItem, StoredNotice, StoredResearchReport, StoredSkill, StoredWork,
} from "@open-workspace/copilot-server/repository";
import {
  activityValues, agentColumns, agentRow, agentValues, bodyOf, connectorValues, dailyBriefingValues, failureValues, gemValues, inboxValues, noteRow, placeMemoryColumns, placeMemoryRow, placeMemoryValues, researchReportValues, runColumns, runRow, runValues, sessionRow, sessionValues, skillStateRow, skillValues, workValues,
  type AgentRow, type BodyRow, type NoteRow, type PlaceMemoryRow, type RunRow, type SessionRow, type SkillStateRow,
} from "../schema/copilot.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresCopilot(database: PostgresDatabase): CopilotRepository {
  const all = <T>(rows: BodyRow[]) => rows.map((row) => bodyOf<T>(row));
  const one = <T>(rows: BodyRow[]) => rows[0] ? bodyOf<T>(rows[0]) : undefined;
  return repositoryOf<CopilotRepository>(database, {
    async putSession(on, entry) {
      const result = await on.query(`INSERT INTO copilot_sessions (workspace_id, id, user_id, title, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at WHERE copilot_sessions.user_id = excluded.user_id`, sessionValues(entry));
      if (!result.rowCount) throw new WorkspaceError("not_found", "There is no such conversation of yours.");
    },
    changeNotice: async (on, workspace, session, previous, entry) => !!(await on.query("UPDATE copilot_thread_notices SET body = $1 WHERE workspace_id = $2 AND session_id = $3 AND id = $4 AND body = $5", [JSON.stringify(entry), workspace, session, previous.id, JSON.stringify(previous)])).rowCount,
    addNotice: async (on, workspace, session, entry) => !!(await on.query("INSERT INTO copilot_thread_notices (workspace_id, session_id, id, at, body) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", [workspace, session, entry.id, entry.at, JSON.stringify(entry)])).rowCount,
    notices: async (on, workspace, session, limit) => all<StoredNotice>((await on.query<BodyRow>("SELECT body FROM copilot_thread_notices WHERE workspace_id = $1 AND session_id = $2 ORDER BY at DESC, id DESC LIMIT $3", [workspace, session, limit])).rows),
    notice: async (on, workspace, session, id) => one<StoredNotice>((await on.query<BodyRow>("SELECT body FROM copilot_thread_notices WHERE workspace_id = $1 AND session_id = $2 AND id = $3", [workspace, session, id])).rows),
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
      const result = await on.query(`INSERT INTO copilot_runs (${runColumns}) SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21
        FROM copilot_sessions WHERE workspace_id = $1 AND id = $3 AND user_id = $4
        ON CONFLICT (workspace_id, id) DO UPDATE SET state = excluded.state, prompt = excluded.prompt, answer = excluded.answer, target = excluded.target,
          context = excluded.context, profile_version = excluded.profile_version, provider = excluded.provider, use_id = excluded.use_id, started_at = excluded.started_at,
          ended_at = excluded.ended_at, error = excluded.error, steps = excluded.steps, artifacts = excluded.artifacts, input = excluded.input, skills = excluded.skills, run_time = excluded.run_time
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
    placeMemories: async (on, workspace, placeKind, placeId, options = {}) => (await on.query<PlaceMemoryRow>(
      `SELECT * FROM copilot_place_memories
       WHERE workspace_id = $1 AND place_kind = $2 AND place_id = $3
         AND ($4::text IS NULL OR category = $4)
         AND ($5::boolean OR archived_at IS NULL)
         AND ($6::bigint IS NULL OR expires_at IS NULL OR expires_at > $6)
       ORDER BY updated_at DESC, id DESC`,
      [workspace, placeKind, placeId, options.category ?? null, Boolean(options.includeArchived), options.now ?? null],
    )).rows.map(placeMemoryRow),
    placeMemory: async (on, workspace, placeKind, placeId, id) => {
      const row = (await on.query<PlaceMemoryRow>(
        "SELECT * FROM copilot_place_memories WHERE workspace_id = $1 AND place_kind = $2 AND place_id = $3 AND id = $4",
        [workspace, placeKind, placeId, id],
      )).rows[0];
      return row && placeMemoryRow(row);
    },
    async putPlaceMemory(on, entry, expectedVersion) {
      const result = (expectedVersion === undefined || expectedVersion === 0)
        ? await on.query(`INSERT INTO copilot_place_memories (${placeMemoryColumns}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT DO NOTHING`, placeMemoryValues(entry))
        : await on.query(
          `UPDATE copilot_place_memories
           SET category = $1, text = $2, provenance = $3, version = $4, updated_at = $5, expires_at = $6, archived_at = $7
           WHERE workspace_id = $8 AND place_kind = $9 AND place_id = $10 AND id = $11 AND version = $12`,
          [entry.category, entry.text, JSON.stringify(entry.provenance), entry.version, entry.updatedAt, entry.expiresAt ?? null, entry.archivedAt ?? null,
            entry.workspace, entry.placeKind, entry.placeId, entry.id, expectedVersion],
        );
      return Boolean(result.rowCount);
    },
    async removePlaceMemory(on, workspace, placeKind, placeId, id) {
      const result = await on.query(
        "DELETE FROM copilot_place_memories WHERE workspace_id = $1 AND place_kind = $2 AND place_id = $3 AND id = $4",
        [workspace, placeKind, placeId, id],
      );
      return Boolean(result.rowCount);
    },
    async clearPlaceMemories(on, workspace, placeKind, placeId, category) {
      const result = category === undefined
        ? await on.query("DELETE FROM copilot_place_memories WHERE workspace_id = $1 AND place_kind = $2 AND place_id = $3", [workspace, placeKind, placeId])
        : await on.query("DELETE FROM copilot_place_memories WHERE workspace_id = $1 AND place_kind = $2 AND place_id = $3 AND category = $4", [workspace, placeKind, placeId, category]);
      return result.rowCount ?? 0;
    },
    async purgePlaceMemories(on, workspace, placeKind, options = {}) {
      if (options.before === undefined && options.now === undefined) {
        if (options.placeId === undefined) return 0;
        const result = await on.query("DELETE FROM copilot_place_memories WHERE workspace_id = $1 AND place_kind = $2 AND place_id = $3", [workspace, placeKind, options.placeId]);
        return result.rowCount ?? 0;
      }
      const result = await on.query(
        `DELETE FROM copilot_place_memories
         WHERE workspace_id = $1 AND place_kind = $2
           AND ($3::text IS NULL OR place_id = $3)
           AND (($4::bigint IS NOT NULL AND updated_at < $4) OR ($5::bigint IS NOT NULL AND expires_at IS NOT NULL AND expires_at <= $5))`,
        [workspace, placeKind, options.placeId ?? null, options.before ?? null, options.now ?? null],
      );
      return result.rowCount ?? 0;
    },
    work: async (on, workspace, person) => one<StoredWork>((await on.query<BodyRow>("SELECT body FROM copilot_agent_work WHERE workspace_id = $1 AND person_id = $2", [workspace, person])).rows),
    async putWork(on, entry, expectedVersion) {
      const result = expectedVersion === 0
        ? await on.query("INSERT INTO copilot_agent_work (workspace_id, person_id, next_wake, version, body) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", workValues(entry))
        : await on.query("UPDATE copilot_agent_work SET next_wake = $1, version = $2, body = $3 WHERE workspace_id = $4 AND person_id = $5 AND version = $6",
          [entry.nextWake ?? null, entry.version, JSON.stringify(entry), entry.workspace, entry.person, expectedVersion]);
      return Boolean(result.rowCount);
    },
    unplanned: async (on, before, limit) => (await on.query<{ workspace_id: string; person_id: string }>(
      `SELECT a.workspace_id, a.person_id FROM copilot_agents a LEFT JOIN copilot_agent_work w ON w.workspace_id = a.workspace_id AND w.person_id = a.person_id
        WHERE w.next_wake IS NULL OR w.next_wake < $1 ORDER BY a.created_at, a.id LIMIT $2`, [before, limit])).rows.map((row) => ({ workspace: row.workspace_id, person: row.person_id })),
    async addInbox(on, entry) {
      return Boolean((await on.query("INSERT INTO copilot_agent_inbox (workspace_id, person_id, id, at, body) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING", inboxValues(entry))).rowCount);
    },
    inbox: async (on, workspace, person, limit) => all<StoredInboxItem>((await on.query<BodyRow>(
      "SELECT body FROM copilot_agent_inbox WHERE workspace_id = $1 AND person_id = $2 ORDER BY at, id LIMIT $3", [workspace, person, limit])).rows),
    async takeInbox(on, workspace, person, ids) {
      if (!ids.length) return 0;
      return (await on.query("DELETE FROM copilot_agent_inbox WHERE workspace_id = $1 AND person_id = $2 AND id = ANY($3)", [workspace, person, ids])).rowCount ?? 0;
    },
    async addActivity(on, entry) {
      await on.query("INSERT INTO copilot_activity (workspace_id, id, person_id, at, undone_at, body) VALUES ($1, $2, $3, $4, $5, $6)", activityValues(entry));
    },
    activity: async (on, workspace, id) => one<StoredActivity>((await on.query<BodyRow>("SELECT body FROM copilot_activity WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows),
    activities: async (on, workspace, person, filter) => all<StoredActivity>((await on.query<BodyRow>(
      "SELECT body FROM copilot_activity WHERE workspace_id = $1 AND person_id = $2 AND ($3::bigint IS NULL OR at < $3) ORDER BY at DESC, id DESC LIMIT $4",
      [workspace, person, filter.before ?? null, filter.limit])).rows),
    async markUndone(on, workspace, person, id, at, by) {
      const found = one<StoredActivity>((await on.query<BodyRow>("SELECT body FROM copilot_activity WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows);
      if (!found || found.person !== person) return false;
      const result = await on.query("UPDATE copilot_activity SET undone_at = $1, body = $2 WHERE workspace_id = $3 AND id = $4 AND person_id = $5 AND undone_at IS NULL",
        [at, JSON.stringify({ ...found, undoneAt: at, undoneBy: by }), workspace, id, person]);
      return Boolean(result.rowCount);
    },
    failure: async (on, workspace, person, key) => one<StoredFailure>((await on.query<BodyRow>(
      "SELECT body FROM copilot_failures WHERE workspace_id = $1 AND person_id = $2 AND key = $3", [workspace, person, key])).rows),
    async putFailure(on, entry) {
      await on.query(`INSERT INTO copilot_failures (workspace_id, person_id, key, last_at, resolved_at, body) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, person_id, key) DO UPDATE SET last_at = excluded.last_at, resolved_at = excluded.resolved_at, body = excluded.body`, failureValues(entry));
    },
    failures: async (on, workspace, person) => all<StoredFailure>((await on.query<BodyRow>(
      "SELECT body FROM copilot_failures WHERE workspace_id = $1 AND person_id = $2 AND resolved_at IS NULL ORDER BY last_at DESC, key DESC", [workspace, person])).rows),
    skill: async (on, workspace, id) => one<StoredSkill>((await on.query<BodyRow>("SELECT body FROM copilot_skills WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows),
    skills: async (on, workspace, scope) => all<StoredSkill>((await on.query<BodyRow>(
      "SELECT body FROM copilot_skills WHERE workspace_id = $1 AND ($2::text IS NULL OR scope = $2) ORDER BY created_at, id", [workspace, scope ?? null])).rows),
    async putSkill(on, entry) {
      await on.query(`INSERT INTO copilot_skills (workspace_id, id, scope, owner_id, created_at, updated_at, body) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, id) DO UPDATE SET scope = excluded.scope, owner_id = excluded.owner_id, updated_at = excluded.updated_at, body = excluded.body`, skillValues(entry));
    },
    async removeSkill(on, workspace, id) {
      await on.query("DELETE FROM copilot_skill_states WHERE workspace_id = $1 AND skill_id = $2", [workspace, id]);
      return Boolean((await on.query("DELETE FROM copilot_skills WHERE workspace_id = $1 AND id = $2", [workspace, id])).rowCount);
    },
    skillStates: async (on, workspace, person) => (await on.query<SkillStateRow>(
      "SELECT * FROM copilot_skill_states WHERE workspace_id = $1 AND person_id = $2 ORDER BY skill_id", [workspace, person])).rows.map(skillStateRow),
    async putSkillState(on, entry) {
      await on.query(`INSERT INTO copilot_skill_states (workspace_id, person_id, skill_id, state, at) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (workspace_id, person_id, skill_id) DO UPDATE SET state = excluded.state, at = excluded.at`, [entry.workspace, entry.person, entry.skill, entry.state, entry.at]);
    },
    connector: async (on, workspace, id) => one<StoredConnector>((await on.query<BodyRow>(
      "SELECT body FROM copilot_connectors WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows),
    connectors: async (on, workspace, filter) => all<StoredConnector>((await on.query<BodyRow>(
      "SELECT body FROM copilot_connectors WHERE workspace_id = $1 AND ($2::text IS NULL OR kind = $2) ORDER BY updated_at DESC, id",
      [workspace, filter?.kind ?? null])).rows),
    async putConnector(on, entry) {
      await on.query(`INSERT INTO copilot_connectors (workspace_id, id, kind, scope, owner_id, created_at, updated_at, body) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (workspace_id, id) DO UPDATE SET kind = excluded.kind, scope = excluded.scope, owner_id = excluded.owner_id, updated_at = excluded.updated_at, body = excluded.body`, connectorValues(entry));
    },
    removeConnector: async (on, workspace, id) => Boolean((await on.query("DELETE FROM copilot_connectors WHERE workspace_id = $1 AND id = $2", [workspace, id])).rowCount),
    gem: async (on, workspace, id) => one<StoredGem>((await on.query<BodyRow>(
      "SELECT body FROM copilot_gems WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows),
    gems: async (on, workspace, scope) => all<StoredGem>((await on.query<BodyRow>(
      "SELECT body FROM copilot_gems WHERE workspace_id = $1 AND ($2::text IS NULL OR scope = $2) ORDER BY updated_at DESC, id",
      [workspace, scope ?? null])).rows),
    async putGem(on, entry) {
      await on.query(`INSERT INTO copilot_gems (workspace_id, id, scope, owner_id, created_at, updated_at, body) VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (workspace_id, id) DO UPDATE SET scope = excluded.scope, owner_id = excluded.owner_id, updated_at = excluded.updated_at, body = excluded.body`, gemValues(entry));
    },
    removeGem: async (on, workspace, id) => Boolean((await on.query("DELETE FROM copilot_gems WHERE workspace_id = $1 AND id = $2", [workspace, id])).rowCount),
    researchReport: async (on, workspace, id) => one<StoredResearchReport>((await on.query<BodyRow>(
      "SELECT body FROM copilot_research_reports WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows),
    researchReports: async (on, workspace, userId, limit) => all<StoredResearchReport>((await on.query<BodyRow>(
      "SELECT body FROM copilot_research_reports WHERE workspace_id = $1 AND user_id = $2 ORDER BY created_at DESC, id DESC LIMIT $3", [workspace, userId, limit])).rows),
    async putResearchReport(on, entry) {
      await on.query(`INSERT INTO copilot_research_reports (workspace_id, id, user_id, created_at, updated_at, body) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, id) DO UPDATE SET updated_at = excluded.updated_at, body = excluded.body`, researchReportValues(entry));
    },
    dailyBriefing: async (on, workspace, userId, day) => one<StoredDailyBriefing>((await on.query<BodyRow>(
      "SELECT body FROM copilot_daily_briefings WHERE workspace_id = $1 AND user_id = $2 AND day = $3 ORDER BY created_at DESC, id DESC LIMIT 1", [workspace, userId, day])).rows),
    dailyBriefings: async (on, workspace, userId, limit) => all<StoredDailyBriefing>((await on.query<BodyRow>(
      "SELECT body FROM copilot_daily_briefings WHERE workspace_id = $1 AND user_id = $2 ORDER BY created_at DESC, id DESC LIMIT $3", [workspace, userId, limit])).rows),
    async putDailyBriefing(on, entry) {
      await on.query(`INSERT INTO copilot_daily_briefings (workspace_id, id, user_id, day, created_at, body) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (workspace_id, id) DO UPDATE SET day = excluded.day, body = excluded.body`, dailyBriefingValues(entry));
    },
  }, { lock: "copilot" });
}
