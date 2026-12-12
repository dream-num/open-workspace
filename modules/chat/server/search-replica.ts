import { createHash } from "node:crypto";
import { join } from "node:path";
import { createChatSearchIndex, type ChatSearchEvent, type ChatSearchIndex } from "@open-workspace/engine-search";
import type { SearchReplicas } from "@open-workspace/server-core/search-replicas";
import type { ChatRepository } from "./repository.ts";

type Candidates = Awaited<ReturnType<ChatRepository["searchProviderEvents"]>>;
interface Query { workspace: string; rooms: string[]; tokens: string[]; before?: number; limit: number }
const key = "chat.events";

/** The replica returns identifiers only. Chat still reads the current message and verifies the audience. */
export function replicaCandidates(replicas: SearchReplicas, input: Query) {
  return replicas.query<Candidates>(key, input);
}

/** Each independent copy reads the same transactionally ordered built-in provider stream as Chat sync. */
export function serveChatSearch(replicas: SearchReplicas, repository: ChatRepository, data: string, interval: number,
  open = createChatSearchIndex) {
  const indexes = new Map<string, ChatSearchIndex>();
  const checkpoints = new Map<string, number>();
  const requested = new Set<string>();
  let heads: Awaited<ReturnType<ChatRepository["providerSearchHeads"]>> = [];
  let stopped = false;
  let failures = 0;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;

  replicas.metrics(() => {
    let chatPending = 0, chatReady = 0, chatIndexed = 0;
    for (const { workspace, seq } of heads) {
      const cursor = checkpoints.get(workspace);
      chatIndexed += cursor ?? 0;
      chatPending += Math.max(0, seq - (cursor ?? 0));
      if (seq === cursor) chatReady++;
    }
    return { chatPending, chatReady, chatIndexed, chatSyncFailures: failures };
  });

  replicas.register<Query, Candidates>(key, async ({ workspace, rooms, tokens, before, limit }) => {
    if (stopped) return;
    const index = indexes.get(workspace);
    if (!index) {
      requested.add(workspace);
      return;
    }
    // A poll is not a freshness guarantee. Compare with the committed counter on every search,
    // including an empty search and the first request after an edit, recall or node restart.
    const cursor = checkpoints.get(workspace);
    if (cursor === undefined) return;
    const gap = await repository.latestProviderSeq(workspace) - cursor;
    if (stopped || indexes.get(workspace) !== index || gap < 0 || gap > limit) return;
    indexes.delete(workspace);
    indexes.set(workspace, index);
    if (!gap) return index.search(rooms, tokens, before, limit);

    // A busy room can keep the writer behind indefinitely. Read at most one page of
    // events pending indexing by sequence, including redactions in every room.
    const tail = await repository.providerSearchChanges(workspace, cursor, gap);
    if (stopped || indexes.get(workspace) !== index || tail.length !== gap || tail.at(-1)?.seq !== cursor + gap) return;
    const removed = new Set(tail.flatMap(row => row.remove ? [row.remove] : []));
    const allowed = new Set(rooms);
    const recent: Candidates = [];
    for (const row of tail.reverse()) {
      if (before !== undefined && row.seq >= before || !allowed.has(row.room) || removed.has(row.eventId)) continue;
      const text = row.searchText;
      if (text !== undefined && tokens.every(token => text.includes(token))) {
        recent.push({ room: row.room, eventId: row.eventId, seq: row.seq });
      }
    }
    if (recent.length === limit) return recent;
    // A concurrent commit can advance the native reader between the counter read
    // and the search. Never return those events both here and from the tail.
    const upper = Math.min(before ?? cursor + 1, cursor + 1);
    const older = await index.search(rooms, tokens, upper, limit - recent.length + removed.size);
    return recent.concat(older.filter(hit => !removed.has(hit.eventId))).slice(0, limit);
  });

  async function release(workspace: string) {
    const index = indexes.get(workspace);
    indexes.delete(workspace);
    await index?.close();
  }

  async function sync(workspace: string, target: number) {
    let index = indexes.get(workspace);
    if (!index) {
      // Follow the Knowledge writer cache limit. Cold tenants keep their committed files.
      if (indexes.size >= 8) await release(indexes.keys().next().value!);
      index = open(join(data, "search", "chat-v1", createHash("sha256").update(workspace).digest("hex")));
      if (!index) throw new Error("The Chat search binding is unavailable.");
      indexes.set(workspace, index);
      checkpoints.set(workspace, await index.checkpoint());
    }
    const previous = checkpoints.get(workspace)!;
    if (previous === target) return;
    if (previous > target) throw new Error("The Chat search checkpoint is ahead of the provider.");
    // Use the capacity driver's page and checkpoint sizes. Bound work per workspace during bootstrap.
    let cursor = previous;
    while (!stopped && cursor < target && cursor - previous < 1_000_000) {
      const batch = await repository.providerSearchChanges(workspace, cursor, 4096);
      if (stopped) return;
      if (!batch.length) throw new Error("The provider stream ended before its counter.");
      const documents: ChatSearchEvent[] = [], removed: string[] = [];
      for (const row of batch) {
        if (row.searchText !== undefined) documents.push({ room: row.room, seq: row.seq, eventId: row.eventId, searchText: row.searchText });
        if (row.remove) removed.push(row.remove);
        cursor = row.seq;
      }
      if (documents.length) await index.append(documents);
      if (removed.length) await index.remove(removed);
    }
    if (!stopped) {
      await index.commit(cursor);
      checkpoints.set(workspace, cursor);
    }
  }

  async function poll() {
    heads = await repository.providerSearchHeads();
    for (const { workspace, seq } of heads) {
      if (stopped) return;
      if (!requested.delete(workspace) && checkpoints.get(workspace) === seq) continue;
      try {
        await sync(workspace, seq);
      } catch {
        // Discard a partly staged batch. Reopening starts from the last atomic Tantivy commit.
        failures++;
        checkpoints.delete(workspace);
        await release(workspace);
      }
    }
  }
  function start() {
    running = poll().catch(() => { failures++; }).finally(() => {
      if (!stopped) timer = setTimeout(start, interval).unref();
    });
  }
  function stop() {
    stopped = true;
    clearTimeout(timer);
  }
  replicas.signal.addEventListener("abort", stop, { once: true });
  if (!replicas.signal.aborted) start();
  return async () => {
    replicas.signal.removeEventListener("abort", stop);
    stop();
    await running;
    for (const workspace of indexes.keys()) await release(workspace);
  };
}
