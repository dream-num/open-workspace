import { WorkspaceError } from "@open-workspace/core/errors";
import type { CopilotRepository, StoredAgent, StoredNote, StoredRun, StoredSession } from "./repository.ts";

/* Conversations and runs in memory: the repository's second implementation, for tests. */
export function memoryCopilot(): CopilotRepository {
  let state = { sessions: new Map<string, StoredSession>(), runs: new Map<string, StoredRun>(), agents: new Map<string, StoredAgent>(), notes: new Map<string, StoredNote>() };
  const key = (workspace: string, id: string) => `${workspace}\n${id}`;
  const copy = <T>(value: T): T => structuredClone(value);
  let queue = Promise.resolve();
  const store: CopilotRepository = {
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
