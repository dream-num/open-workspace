import type { RecordingRecord, RecordingRepository } from "./repository.ts";

/* Recordings in memory: the repository's second implementation, for tests. */
export function memoryRecording(): RecordingRepository {
  let state = new Map<string, RecordingRecord>();
  const copy = <T>(value: T): T => structuredClone(value);
  const store: Omit<RecordingRepository, "atomically"> = {
    async recording(workspace, id) { const found = state.get(id); return found && found.workspace === workspace ? copy(found) : undefined; },
    async recordingsOf(workspace, call) {
      return [...state.values()].filter((entry) => entry.workspace === workspace && entry.call === call)
        .sort((left, right) => left.requestedAt - right.requestedAt || left.id.localeCompare(right.id)).map(copy);
    },
    async putRecording(recording) { state.set(recording.id, copy(recording)); },
  };
  let turn: Promise<unknown> = Promise.resolve();
  const inside: RecordingRepository = { ...store, atomically: (change) => change(inside) };
  return {
    ...store,
    atomically<T>(change: (store: RecordingRepository) => Promise<T>): Promise<T> {
      const run = turn.then(async () => {
        const before = structuredClone(state);
        try { return await change(inside); } catch (error) { state = before; throw error; }
      });
      turn = run.catch(() => undefined);
      return run;
    },
  };
}
