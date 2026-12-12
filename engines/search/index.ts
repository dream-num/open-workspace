import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

export interface SearchDocument {
  pid: string;
  resource: string;
  revision: string;
  module: string;
  type: string;
  places: readonly string[];
  field?: string;
  persons?: readonly string[];
  updatedAt: number;
  /** Pre-segmented by the workspace. Never stored as a document field. */
  words: string;
  aclTokens: readonly string[];
  labels: readonly string[];
  entityIds?: readonly string[];
  entityTypes?: readonly string[];
  version: number;
}

export interface SearchFilter {
  modules?: readonly string[];
  types?: readonly string[];
  places?: readonly string[];
  field?: string;
  persons?: readonly string[];
  entityIds?: readonly string[];
  entityTypes?: readonly string[];
  updatedFrom?: number;
  updatedTo?: number;
  /** Omit only for unfiltered internal reads. An empty set matches nothing. */
  aclTokens?: readonly string[];
  blockedLabels?: readonly string[];
}

export interface SearchCursor { score: number; pid: string }
export interface SearchHit extends SearchCursor { revision: string; entityIds?: string[] }
export interface SearchCheckpoint { version: number; key: string }
export interface SearchBatch {
  resources: readonly string[];
  documents: readonly SearchDocument[];
  checkpoint: SearchCheckpoint;
  previous?: SearchCheckpoint;
  acls?: readonly { resource: string; aclTokens: readonly string[]; labels: readonly string[] }[];
  /** Reclaim deleted terms before acknowledging an erasure. */
  purge?: boolean;
}

export interface SearchEngineOptions {
  directory: string;
  maxOpenWriters?: number;
  writerHeapBytes?: number;
}

/** SRC-013. Structural subset of the deployment's blob store for a future shared segment cache. */
export interface SearchSnapshotStorage {
  begin(key: string): Promise<{
    write(bytes: AsyncIterable<Uint8Array>, options: { final: true }): Promise<unknown>;
    commit(): Promise<{ size: number; sha256: string }>;
    abort(): Promise<void>;
  }>;
  read(key: string): Promise<AsyncIterable<Uint8Array>>;
}

export interface SearchSnapshot { key: string; sha256: string; checkpoint: SearchCheckpoint }

export interface SearchEngine {
  /** Atomically replace all passages of these resources and advance the disk checkpoint. */
  applyBatch(workspace: string, batch: SearchBatch): Promise<void>;
  upsertBatch(workspace: string, docs: readonly SearchDocument[]): Promise<void>;
  deleteByResources(workspace: string, resources: readonly string[]): Promise<void>;
  deleteByPids(workspace: string, pids: readonly string[]): Promise<void>;
  updateResourceAcl(workspace: string, resource: string, aclTokens: readonly string[], labels: readonly string[]): Promise<void>;
  commit(workspace: string, checkpoint?: SearchCheckpoint): Promise<void>;
  checkpoint(workspace: string): Promise<SearchCheckpoint | undefined>;
  search(workspace: string, words: readonly string[], filter: SearchFilter, limit: number, after?: SearchCursor): Promise<SearchHit[]>;
  dropWorkspace(workspace: string): Promise<void>;
  stats(workspace: string): Promise<{ docs: number; segments: number; diskBytes: number; checkpoint?: SearchCheckpoint }>;
  snapshotTo?(workspace: string, storage: SearchSnapshotStorage): Promise<SearchSnapshot>;
  hydrateFrom?(workspace: string, storage: SearchSnapshotStorage, snapshot: SearchSnapshot): Promise<void>;
  close(): Promise<void>;
}

export function isSearchCorruption(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("search_index_corrupt:");
}

export interface ChatSearchEvent { room: string; eventId: string; seq: number; searchText: string }
export interface ChatSearchIndex {
  append(rows: ChatSearchEvent[]): Promise<void>;
  remove(ids: string[]): Promise<void>;
  checkpoint(): Promise<number>;
  commit(sequence: number): Promise<void>;
  search(rooms: string[], tokens: string[], before: number | undefined, limit: number): Promise<Omit<ChatSearchEvent, "searchText">[]>;
  close(): Promise<void>;
}

interface Binding {
  createIndex(directory: string, writers: number, heap: number): SearchEngine;
  ChatIndex?: new (directory: string) => ChatSearchIndex;
}

function load() {
  const require = createRequire(import.meta.url);
  const suffix = process.platform === "linux"
    ? ((process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime ? "-gnu" : "-musl")
    : process.platform === "win32" ? "-msvc" : "";
  const platform = process.platform + "-" + process.arch + suffix;
  for (const source of ["./search.node", "@universpace/engine-search-" + platform, "cache"]) {
    try {
      let path = source;
      if (source === "cache") {
        // Source installations use the same lockfile fingerprint as the release asset.
        const lock = readFileSync(new URL("../Cargo.lock", import.meta.url), "utf8").replaceAll("\r\n", "\n");
        const version = createHash("sha256").update(lock).digest("hex").slice(0, 16);
        path = "../../.data/engines-cache/search-" + platform + "-" + version + ".node";
      }
      const binding = require(path) as Binding;
      if (typeof binding.createIndex === "function") return binding;
    } catch {
      // An absent package or a binary for another ABI must not prevent startup.
    }
  }
}

export function createChatSearchIndex(directory: string): ChatSearchIndex | undefined {
  const Index = load()?.ChatIndex;
  if (Index && typeof Index.prototype.checkpoint === "function") return new Index(directory);
}

export function createSearchEngine(options: SearchEngineOptions): SearchEngine | undefined {
  const create = load()?.createIndex;
  if (!create) return;
  const native = create(options.directory, options.maxOpenWriters ?? 8, options.writerHeapBytes ?? 24 * 1024 * 1024);
  const key = (workspace: string) => createHash("sha256").update(workspace).digest("hex");
  const idle = new Map<string, NodeJS.Timeout>();
  const failures = new Map<string, unknown>();
  function cancel(workspace: string) {
    clearTimeout(idle.get(workspace));
    idle.delete(workspace);
  }
  function check(workspace: string) {
    if (!failures.has(workspace)) return;
    const error = failures.get(workspace);
    failures.delete(workspace);
    throw error;
  }
  // Background sync commits in one call. Only the explicit staging API can leave a writer idle.
  async function stage(workspace: string, write: (id: string) => Promise<void>) {
    check(workspace);
    cancel(workspace);
    const id = key(workspace);
    await write(id);
    idle.set(workspace, setTimeout(() => {
      idle.delete(workspace);
      native.commit(id).catch(error => failures.set(workspace, error));
    }, 60_000).unref());
  }
  return {
    applyBatch: (workspace, batch) => native.applyBatch(key(workspace), batch),
    upsertBatch: (workspace, docs) => stage(workspace, id => native.upsertBatch(id, docs)),
    deleteByResources: (workspace, resources) => stage(workspace, id => native.deleteByResources(id, resources)),
    deleteByPids: (workspace, pids) => stage(workspace, id => native.deleteByPids(id, pids)),
    updateResourceAcl: (workspace, resource, aclTokens, labels) => stage(workspace, id => native.updateResourceAcl(id, resource, aclTokens, labels)),
    async commit(workspace, checkpoint) {
      check(workspace);
      cancel(workspace);
      await native.commit(key(workspace), checkpoint);
    },
    checkpoint: async workspace => (await native.checkpoint(key(workspace))) ?? undefined,
    search: (workspace, words, filter, limit, after) => native.search(key(workspace), words, filter, limit, after),
    async dropWorkspace(workspace) {
      cancel(workspace);
      failures.delete(workspace);
      await native.dropWorkspace(key(workspace));
    },
    stats: workspace => native.stats(key(workspace)),
    async close() {
      for (const workspace of idle.keys()) cancel(workspace);
      await native.close();
      for (const workspace of failures.keys()) check(workspace);
    },
  };
}
