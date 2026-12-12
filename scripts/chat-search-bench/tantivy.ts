import { createSearchEngine, type SearchDocument } from "../../engines/search/index.ts";

export interface CandidateEvent {
  workspace: string;
  room: string;
  eventId: string;
  seq: number;
  /** The built-in provider's already normalized search_text. */
  searchText: string;
}

type Hit = Pick<CandidateEvent, "room" | "eventId" | "seq">;

function trigrams(text: string): Set<string> {
  const points = Array.from(text);
  const grams = new Set<string>();
  for (let i = 2; i < points.length; i++) grams.add(points[i - 2] + points[i - 1] + points[i]);
  return grams;
}

/** A disposable benchmark index. The Chat service still authorizes and hydrates every result. */
export function createTantivyCandidateStore(directory: string, candidateBudgetMs = Infinity) {
  const binding = createSearchEngine({ directory, writerHeapBytes: 64 * 1024 * 1024 });
  if (!binding) throw new Error("Build the native search binding with node scripts/build-engines.mjs.");
  const engine = binding;

  // Limit outstanding native input even when the importer commits only once at the end.
  const pending = new Map<string, Map<string, SearchDocument | null>>();
  const importedThrough = new Map<string, number>();
  let importing = true;
  let buffered = 0;
  let writes = Promise.resolve();
  const serialize = (op: () => Promise<void>) => (writes = writes.then(op));
  const readers = new Set<Promise<unknown>>();
  let publishing: Promise<void> | undefined;
  async function read<T>(operation: () => Promise<T>) {
    while (publishing) await publishing;
    const request = operation();
    readers.add(request);
    try { return await request; } finally { readers.delete(request); }
  }
  function batch(workspace: string) {
    let entries = pending.get(workspace);
    if (!entries) pending.set(workspace, entries = new Map());
    return entries;
  }

  // Select one rare posting from a bounded document sample. Stale estimates can affect cost only.
  const frequency = new Map<string, number>();
  let sampled = 0;
  function selectGram(tokens: readonly string[]) {
    let selected: string | undefined;
    let lowest = Infinity;
    for (const token of tokens) {
      for (const gram of trigrams(token)) {
        const count = frequency.get(gram) ?? 0;
        if (count < lowest) {
          lowest = count;
          selected = gram;
        }
      }
    }
    return selected;
  }

  async function flush() {
    for (const [workspace, entries] of pending) {
      const previous = await engine.checkpoint(workspace);
      const checkpoint = { version: (previous?.version ?? 0) + 1, key: "" };
      const documents = [...entries.values()].filter((doc): doc is SearchDocument => doc !== null);
      const resources = importing ? [] : [...entries.keys()];
      // A native reader can hold the old segment files or reopen meta.json during its replacement.
      // Finish active reads before publishing. New searches include the wait in their measured latency.
      publishing = Promise.allSettled(readers).then(() => engine.applyBatch(workspace, { resources, documents, previous, checkpoint }));
      try { await publishing; } finally { publishing = undefined; }
      pending.delete(workspace);
    }
    buffered = 0;
  }

  async function beginUpdates() {
    if (!importing) return;
    await flush();
    importing = false;
  }
  async function stage(rows: readonly CandidateEvent[]) {
    for (const row of rows) {
      if (!Number.isSafeInteger(row.seq) || row.seq < 0) throw new Error("Invalid Chat provider sequence.");
      if (importing) {
        const last = importedThrough.get(row.workspace);
        if (last === undefined && (await engine.stats(row.workspace)).docs > 0) throw new Error("Initial import needs an empty index.");
        if (last !== undefined && row.seq <= last) throw new Error("Initial import needs rows in provider sequence order.");
        importedThrough.set(row.workspace, row.seq);
      }
      const grams = [...trigrams(row.searchText)];
      if (sampled < 4096) {
        for (const gram of grams) frequency.set(gram, (frequency.get(gram) ?? 0) + 1);
        sampled++;
      }
      // (workspace, seq) is unique. AllQuery has constant score, so pid ASC is seq DESC.
      const pid = String(Number.MAX_SAFE_INTEGER - row.seq).padStart(16, "0");
      const resource = JSON.stringify([row.room, row.eventId]);
      batch(row.workspace).set(resource, {
        pid, resource, revision: row.searchText, words: "", type: "event", module: "chat",
        version: 1, updatedAt: row.seq, places: [row.room], aclTokens: grams, labels: [],
        entityIds: [row.room, row.eventId],
      });
      if (++buffered >= 16384) await flush();
    }
  }

  return {
    /** Import a fresh database snapshot in ascending sequence order. Its unique event IDs need no replacements. */
    append: (rows: readonly CandidateEvent[]) => serialize(async () => {
      if (!importing) throw new Error("Initial import must precede incremental updates.");
      await stage(rows);
    }),
    add: (rows: readonly CandidateEvent[]) => serialize(async () => {
      await beginUpdates();
      await stage(rows);
    }),
    remove(workspace: string, room: string, eventId: string) {
      return serialize(async () => {
        await beginUpdates();
        batch(workspace).set(JSON.stringify([room, eventId]), null);
        if (++buffered >= 16384) await flush();
      });
    },
    commit: () => serialize(flush),
    stats: (workspace: string) => read(() => engine.stats(workspace)),
    async searchProviderEvents(workspace: string, rooms: readonly string[], tokens: readonly string[], beforeSeq: number | undefined, limit: number): Promise<Hit[]> {
      if (!rooms.length || !tokens.length || limit <= 0) return [];
      const gram = selectGram(tokens);
      const result: Hit[] = [];
      const size = Math.max(32, Math.min(limit, 256));
      let before = beforeSeq;
      const deadline = performance.now() + candidateBudgetMs;
      for (;;) {
        if (!result.length && performance.now() >= deadline) throw new Error("Chat candidate time budget exhausted");
        const hits = await read(() => engine.search(workspace, [], {
          places: rooms, updatedTo: before, ...(gram !== undefined && { aclTokens: [gram] }),
        }, size));
        for (const hit of hits) {
          const seq = Number.MAX_SAFE_INTEGER - Number(hit.pid);
          before = seq;
          if (!tokens.every(token => hit.revision.includes(token))) continue;
          const [room, eventId] = hit.entityIds!;
          result.push({ room, eventId, seq });
          if (result.length === limit) return result;
        }
        if (hits.length < size) return result;
      }
    },
    async close() {
      try { await serialize(flush); } finally { await engine.close(); }
    },
  };
}
