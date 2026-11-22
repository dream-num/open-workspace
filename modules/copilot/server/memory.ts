import type { CopilotRepository, StoredRun, StoredSession } from "./repository.ts";

/* Conversations and runs in memory: the repository's second implementation, for tests. */
export function memoryCopilot(): CopilotRepository {
  let state = { sessions: new Map<string, StoredSession>(), runs: new Map<string, StoredRun>() };
  const key = (workspace: string, id: string) => `${workspace}\n${id}`;
  const copy = <T>(value: T): T => structuredClone(value);
  const store: CopilotRepository = {
    async putSession(session) { state.sessions.set(key(session.workspace, session.id), copy(session)); },
    async session(workspace, id) { const found = state.sessions.get(key(workspace, id)); return found && copy(found); },
    async sessions(workspace, user, limit) {
      return [...state.sessions.values()].filter((session) => session.workspace === workspace && session.user === user)
        .sort((left, right) => right.updatedAt - left.updatedAt || right.id.localeCompare(left.id)).slice(0, limit).map(copy);
    },
    async removeSession(workspace, id) {
      const had = state.sessions.delete(key(workspace, id));
      for (const [at, run] of state.runs) if (run.workspace === workspace && run.session === id) state.runs.delete(at);
      return had;
    },
    async putRun(run) { state.runs.set(key(run.workspace, run.id), copy(run)); },
    async run(workspace, id) { const found = state.runs.get(key(workspace, id)); return found && copy(found); },
    async runs(workspace, session) {
      return [...state.runs.values()].filter((run) => run.workspace === workspace && run.session === session)
        .sort((left, right) => left.startedAt - right.startedAt || left.id.localeCompare(right.id)).map(copy);
    },
    async unfinished() { return [...state.runs.values()].filter((run) => run.state === "running" || run.state === "waiting").map(copy); },
    async purge(workspace, before) {
      const old = [...state.sessions.values()].filter((session) => session.workspace === workspace && session.updatedAt < before);
      for (const session of old) await store.removeSession(workspace, session.id);
      return old.length;
    },
    async atomically(change) {
      const before = structuredClone(state);
      try { return await change(store); } catch (error) { state = before; throw error; }
    },
  };
  return store;
}
