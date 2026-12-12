import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { CandidateEvent } from "./tantivy.ts";

interface ChatIndex {
  append(rows: CandidateEvent[]): Promise<void>;
  add(rows: CandidateEvent[]): Promise<void>;
  remove(ids: string[]): Promise<void>;
  commit(): Promise<void>;
  search(rooms: string[], tokens: string[], before: number | undefined, limit: number): Promise<Pick<CandidateEvent, "room" | "eventId" | "seq">[]>;
  stats(): Promise<{ docs: number; segments: number; diskBytes: number }>;
  close(): Promise<void>;
}

// A benchmark build is local to this checkout. Released Knowledge bindings do not expose ChatIndex.
export function createChatIndexStore(directory: string) {
  const { ChatIndex } = createRequire(import.meta.url)("../../engines/search/search.node") as {
    ChatIndex?: new (directory: string) => ChatIndex;
  };
  assert.ok(ChatIndex, "Build ow-engine-search with --features chat-bench");
  const Binding = ChatIndex;
  const indexes = new Map<string, ChatIndex>();

  function indexFor(workspace: string) {
    let index = indexes.get(workspace);
    if (!index) {
      const key = createHash("sha256").update(workspace).digest("hex");
      index = new Binding(join(directory, key));
      indexes.set(workspace, index);
    }
    return index;
  }

  async function stage(rows: readonly CandidateEvent[], method: "append" | "add") {
    for (const [workspace, events] of Map.groupBy(rows, row => row.workspace)) {
      await indexFor(workspace)[method](events);
    }
  }

  return {
    append: (rows: readonly CandidateEvent[]) => stage(rows, "append"),
    add: (rows: readonly CandidateEvent[]) => stage(rows, "add"),
    remove: (workspace: string, _room: string, eventId: string) => indexFor(workspace).remove([eventId]),
    stats: (workspace: string) => indexFor(workspace).stats(),
    searchProviderEvents(workspace: string, rooms: readonly string[], tokens: readonly string[], before: number | undefined, limit: number) {
      return indexFor(workspace).search([...rooms], [...tokens], before, limit);
    },
    async commit() {
      for (const index of indexes.values()) await index.commit();
    },
    async close() {
      await Promise.all(Array.from(indexes.values(), index => index.close()));
      indexes.clear();
    },
  };
}
