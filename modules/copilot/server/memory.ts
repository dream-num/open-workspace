import { WorkspaceError } from "@open-workspace/core/errors";
import type {
  CopilotRepository, StoredActivity, StoredAgent, StoredConnector, StoredDailyBriefing, StoredFailure, StoredGem,
  StoredInboxItem, StoredNote, StoredNotice, StoredPlaceMemory, StoredResearchReport, StoredRun, StoredSession, StoredSkill, StoredSkillState, StoredWork,
} from "./repository.ts";

/* Conversations and runs in memory: the repository's second implementation, for tests. */
export function memoryCopilot(): CopilotRepository {
  let state = {
    notices: new Map<string, Map<string, StoredNotice>>(), sessions: new Map<string, StoredSession>(), runs: new Map<string, StoredRun>(), agents: new Map<string, StoredAgent>(), notes: new Map<string, StoredNote>(),
    placeMemories: new Map<string, StoredPlaceMemory>(),
    work: new Map<string, StoredWork>(), inbox: new Map<string, StoredInboxItem>(),
    activity: new Map<string, StoredActivity>(), failures: new Map<string, StoredFailure>(),
    skills: new Map<string, StoredSkill>(), skillStates: new Map<string, StoredSkillState>(),
    connectors: new Map<string, StoredConnector>(),
    gems: new Map<string, StoredGem>(),
    researchReports: new Map<string, StoredResearchReport>(),
    dailyBriefings: new Map<string, StoredDailyBriefing>(),
  };
  const mine = <T extends { workspace: string; person: string }>(entry: T, workspace: string, person: string) => entry.workspace === workspace && entry.person === person;
  const key = (workspace: string, id: string) => `${workspace}\n${id}`;
  const placeKey = (workspace: string, placeKind: string, placeId: string, id: string) => `${workspace}\n${placeKind}\n${placeId}\n${id}`;
  const copy = <T>(value: T): T => structuredClone(value);
  let queue = Promise.resolve();
  const store: CopilotRepository = {
    async addNotice(workspace, session, notice) {
      const thread = key(workspace, session);
      if (!state.sessions.has(thread)) throw new WorkspaceError("not_found", "There is no such conversation.");
      const notices = state.notices.get(thread) ?? new Map<string, StoredNotice>();
      if (notices.has(notice.id)) return false;
      notices.set(notice.id, copy(notice));
      state.notices.set(thread, notices);
      return true;
    },
    async changeNotice(workspace, session, previous, entry) {
      const notices = state.notices.get(key(workspace, session));
      if (!notices || JSON.stringify(notices.get(previous.id)) !== JSON.stringify(previous)) return false;
      notices.set(previous.id, copy(entry));
      return true;
    },
    async notices(workspace, session, limit) {
      return [...(state.notices.get(key(workspace, session))?.values() ?? [])]
        .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id)).slice(0, limit).map(copy);
    },
    async notice(workspace, session, id) { return copy(state.notices.get(key(workspace, session))?.get(id)); },
    async putSession(session) {
      const previous = state.sessions.get(key(session.workspace, session.id));
      if (previous && previous.user !== session.user) throw new WorkspaceError("not_found", "There is no such conversation of yours.");
      state.sessions.set(key(session.workspace, session.id), copy(session));
    },
    async session(workspace, id) { const found = state.sessions.get(key(workspace, id)); return found && copy(found); },
    async sessions(workspace, user, limit) {
      return [...state.sessions.values()].filter((session) => session.workspace === workspace && session.user === user)
        .sort((left, right) => right.updatedAt - left.updatedAt || right.id.localeCompare(left.id)).slice(0, limit).map(copy);
    },
    async removeSession(workspace, id, user) {
      if (state.sessions.get(key(workspace, id))?.user !== user) return false;
      state.notices.delete(key(workspace, id));
      const had = state.sessions.delete(key(workspace, id));
      for (const [at, run] of state.runs) if (run.workspace === workspace && run.session === id) state.runs.delete(at);
      return had;
    },
    async putRun(run) {
      const previous = state.runs.get(key(run.workspace, run.id));
      if (state.sessions.get(key(run.workspace, run.session))?.user !== run.user ||
          previous && (previous.user !== run.user || previous.session !== run.session)) throw new WorkspaceError("not_found", "There is no such conversation of yours.");
      state.runs.set(key(run.workspace, run.id), copy(run));
    },
    async run(workspace, id) { const found = state.runs.get(key(workspace, id)); return found && copy(found); },
    async runs(workspace, session, user) {
      return [...state.runs.values()].filter((run) => run.workspace === workspace && run.session === session && run.user === user)
        .sort((left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id)).map(copy);
    },
    async unfinished() { return [...state.runs.values()].filter((run) => run.state === "running" || run.state === "waiting").map(copy); },
    async purge(workspace, before) {
      const old = [...state.sessions.values()].filter((session) => session.workspace === workspace && session.updatedAt < before);
      for (const session of old) await store.removeSession(workspace, session.id, session.user);
      return old.length;
    },
    async agent(workspace, person) { const found = state.agents.get(key(workspace, person)); return found && copy(found); },
    async agents(workspace) {
      return [...state.agents.values()].filter((agent) => agent.workspace === workspace).sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async putAgent(agent, expectedVersion) {
      const previous = state.agents.get(key(agent.workspace, agent.person));
      if ((previous?.version ?? 0) !== expectedVersion || (previous && previous.id !== agent.id)) return false;
      state.agents.set(key(agent.workspace, agent.person), copy(agent));
      return true;
    },
    async notes(workspace, person) {
      return [...state.notes.values()].filter((note) => note.workspace === workspace && note.person === person)
        .sort((left, right) => right.updatedAt - left.updatedAt || right.id.localeCompare(left.id)).map(copy);
    },
    async putNote(note) {
      const previous = state.notes.get(key(note.workspace, note.id));
      if (previous && previous.person !== note.person) return false;
      state.notes.set(key(note.workspace, note.id), copy(previous ? { ...note, createdAt: previous.createdAt } : note));
      return true;
    },
    async removeNotes(workspace, person, id) {
      let removed = 0;
      for (const [at, note] of state.notes) {
        if (note.workspace === workspace && note.person === person && (id === undefined || note.id === id)) { state.notes.delete(at); removed++; }
      }
      return removed;
    },
    async placeMemories(workspace, placeKind, placeId, options = {}) {
      const includeArchived = Boolean(options.includeArchived);
      const nowAt = options.now;
      return [...state.placeMemories.values()]
        .filter((entry) =>
          entry.workspace === workspace
          && entry.placeKind === placeKind
          && entry.placeId === placeId
          && (!options.category || entry.category === options.category)
          && (includeArchived || entry.archivedAt === undefined)
          && (nowAt === undefined || entry.expiresAt === undefined || entry.expiresAt > nowAt))
        .sort((left, right) => right.updatedAt - left.updatedAt || right.id.localeCompare(left.id))
        .map(copy);
    },
    async placeMemory(workspace, placeKind, placeId, id) {
      const found = state.placeMemories.get(placeKey(workspace, placeKind, placeId, id));
      return found && copy(found);
    },
    async putPlaceMemory(entry, expectedVersion) {
      const at = placeKey(entry.workspace, entry.placeKind, entry.placeId, entry.id);
      const previous = state.placeMemories.get(at);
      if (expectedVersion === undefined || expectedVersion === 0) {
        if (previous) return false;
        state.placeMemories.set(at, copy(entry));
        return true;
      }
      if (!previous || previous.version !== expectedVersion) return false;
      state.placeMemories.set(at, copy({ ...entry, createdAt: previous.createdAt }));
      return true;
    },
    async removePlaceMemory(workspace, placeKind, placeId, id) {
      return state.placeMemories.delete(placeKey(workspace, placeKind, placeId, id));
    },
    async clearPlaceMemories(workspace, placeKind, placeId, category) {
      let removed = 0;
      for (const [at, entry] of state.placeMemories) {
        if (entry.workspace === workspace && entry.placeKind === placeKind && entry.placeId === placeId && (!category || entry.category === category)) {
          state.placeMemories.delete(at);
          removed++;
        }
      }
      return removed;
    },
    async purgePlaceMemories(workspace, placeKind, options = {}) {
      let removed = 0;
      for (const [at, entry] of state.placeMemories) {
        if (entry.workspace !== workspace || entry.placeKind !== placeKind) continue;
        if (options.placeId !== undefined && entry.placeId !== options.placeId) continue;
        const removeAllForPlace = options.before === undefined && options.now === undefined && options.placeId !== undefined;
        const tooOld = options.before !== undefined && entry.updatedAt < options.before;
        const expired = options.now !== undefined && entry.expiresAt !== undefined && entry.expiresAt <= options.now;
        if (removeAllForPlace || tooOld || expired) {
          state.placeMemories.delete(at);
          removed++;
        }
      }
      return removed;
    },
    async work(workspace, person) { const found = state.work.get(key(workspace, person)); return found && copy(found); },
    async putWork(work, expectedVersion) {
      if ((state.work.get(key(work.workspace, work.person))?.version ?? 0) !== expectedVersion) return false;
      state.work.set(key(work.workspace, work.person), copy(work));
      return true;
    },
    async unplanned(before, limit) {
      return [...state.agents.values()].filter((agent) => (state.work.get(key(agent.workspace, agent.person))?.nextWake ?? -Infinity) < before)
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).slice(0, limit).map(({ workspace, person }) => ({ workspace, person }));
    },
    async addInbox(item) {
      const at = `${key(item.workspace, item.person)}\n${item.id}`;
      if (state.inbox.has(at)) return false;
      state.inbox.set(at, copy(item));
      return true;
    },
    async inbox(workspace, person, limit) {
      return [...state.inbox.values()].filter((item) => mine(item, workspace, person)).sort((left, right) => left.at - right.at || left.id.localeCompare(right.id)).slice(0, limit).map(copy);
    },
    async takeInbox(workspace, person, ids) {
      let taken = 0;
      for (const id of ids) if (state.inbox.delete(`${key(workspace, person)}\n${id}`)) taken++;
      return taken;
    },
    async addActivity(entry) { state.activity.set(key(entry.workspace, entry.id), copy(entry)); },
    async activity(workspace, id) { const found = state.activity.get(key(workspace, id)); return found && copy(found); },
    async activities(workspace, person, { before, limit }) {
      return [...state.activity.values()].filter((entry) => mine(entry, workspace, person) && (before === undefined || entry.at < before))
        .sort((left, right) => right.at - left.at || right.id.localeCompare(left.id)).slice(0, limit).map(copy);
    },
    async markUndone(workspace, person, id, at, by) {
      const found = state.activity.get(key(workspace, id));
      if (!found || found.person !== person || found.undoneAt !== undefined) return false;
      state.activity.set(key(workspace, id), { ...found, undoneAt: at, undoneBy: by });
      return true;
    },
    async failure(workspace, person, failureKey) { const found = state.failures.get(`${key(workspace, person)}\n${failureKey}`); return found && copy(found); },
    async putFailure(failure) { state.failures.set(`${key(failure.workspace, failure.person)}\n${failure.key}`, copy(failure)); },
    async failures(workspace, person) {
      return [...state.failures.values()].filter((entry) => mine(entry, workspace, person) && entry.resolvedAt === undefined)
        .sort((left, right) => right.lastAt - left.lastAt || right.key.localeCompare(left.key)).map(copy);
    },
    async skill(workspace, id) { const found = state.skills.get(key(workspace, id)); return found && copy(found); },
    async skills(workspace, scope) {
      return [...state.skills.values()].filter((entry) => entry.workspace === workspace && (!scope || entry.scope === scope))
        .sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id)).map(copy);
    },
    async putSkill(skill) { state.skills.set(key(skill.workspace, skill.id), copy(skill)); },
    async removeSkill(workspace, id) {
      for (const [at, entry] of state.skillStates) if (entry.workspace === workspace && entry.skill === id) state.skillStates.delete(at);
      return state.skills.delete(key(workspace, id));
    },
    async skillStates(workspace, person) {
      return [...state.skillStates.values()].filter((entry) => mine(entry, workspace, person)).sort((left, right) => left.skill.localeCompare(right.skill)).map(copy);
    },
    async putSkillState(entry) { state.skillStates.set(`${key(entry.workspace, entry.person)}\n${entry.skill}`, copy(entry)); },
    async connector(workspace, id) { const found = state.connectors.get(key(workspace, id)); return found && copy(found); },
    async connectors(workspace, filter) {
      return [...state.connectors.values()]
        .filter((entry) => entry.workspace === workspace && (!filter?.kind || entry.kind === filter.kind))
        .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
        .map(copy);
    },
    async putConnector(entry) { state.connectors.set(key(entry.workspace, entry.id), copy(entry)); },
    async removeConnector(workspace, id) { return state.connectors.delete(key(workspace, id)); },
    async gem(workspace, id) { const found = state.gems.get(key(workspace, id)); return found && copy(found); },
    async gems(workspace, scope) {
      return [...state.gems.values()]
        .filter((entry) => entry.workspace === workspace && (!scope || entry.scope === scope))
        .sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id))
        .map(copy);
    },
    async putGem(entry) { state.gems.set(key(entry.workspace, entry.id), copy(entry)); },
    async removeGem(workspace, id) { return state.gems.delete(key(workspace, id)); },
    async researchReport(workspace, id) { const found = state.researchReports.get(key(workspace, id)); return found && copy(found); },
    async researchReports(workspace, userId, limit) {
      return [...state.researchReports.values()]
        .filter((entry) => entry.workspace === workspace && entry.userId === userId)
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id))
        .slice(0, limit)
        .map(copy);
    },
    async putResearchReport(entry) { state.researchReports.set(key(entry.workspace, entry.id), copy(entry)); },
    async dailyBriefing(workspace, userId, day) {
      return [...state.dailyBriefings.values()]
        .filter((entry) => entry.workspace === workspace && entry.userId === userId && entry.day === day)
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id))
        .map(copy)[0];
    },
    async dailyBriefings(workspace, userId, limit) {
      return [...state.dailyBriefings.values()]
        .filter((entry) => entry.workspace === workspace && entry.userId === userId)
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id))
        .slice(0, limit)
        .map(copy);
    },
    async putDailyBriefing(entry) { state.dailyBriefings.set(key(entry.workspace, entry.id), copy(entry)); },
    async atomically(change) {
      const previous = queue;
      let release!: () => void;
      queue = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      const before = structuredClone(state);
      const inside: CopilotRepository = { ...store, atomically: (nested) => nested(inside) };
      try { return await change(inside); } catch (error) { state = before; throw error; } finally { release(); }
    },
  };
  return store;
}
