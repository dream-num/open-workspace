import { createHash } from "node:crypto";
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
  /** Reclaim deleted terms before acknowledging an erasure. */
  purge?: boolean;
}

export interface SearchEngineOptions {
  directory: string;
  maxOpenWriters?: number;
  writerHeapBytes?: number;
}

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
  close(): Promise<void>;
}

export function isSearchCorruption(error: unknown): boolean {
  return error instanceof Error && error.message.startsWith("search_index_corrupt:");
}

function load() {
  const require = createRequire(import.meta.url);
  const suffix = process.platform === "linux"
    ? ((process.report.getReport().header as { glibcVersionRuntime?: string }).glibcVersionRuntime ? "-gnu" : "-musl")
    : process.platform === "win32" ? "-msvc" : "";
  const platform = process.platform + "-" + process.arch + suffix;
  for (const source of ["./search.node", "@universpace/engine-search-" + platform, "../../.data/engines-cache/search-" + platform + ".node"]) {
    try {
      const binding = require(source) as { createIndex?: (directory: string, writers: number, heap: number) => SearchEngine };
      if (typeof binding.createIndex === "function") return binding.createIndex;
    } catch {
      // An absent package or a binary for another ABI must not prevent startup.
    }
  }
}

export function createSearchEngine(options: SearchEngineOptions): SearchEngine | undefined {
  const create = load();
  if (!create) return;
  const native = create(options.directory, options.maxOpenWriters ?? 8, options.writerHeapBytes ?? 24 * 1024 * 1024);
  const key = (workspace: string) => createHash("sha256").update(workspace).digest("hex");
  return {
    applyBatch: (workspace, batch) => native.applyBatch(key(workspace), batch),
    upsertBatch: (workspace, docs) => native.upsertBatch(key(workspace), docs),
    deleteByResources: (workspace, resources) => native.deleteByResources(key(workspace), resources),
    deleteByPids: (workspace, pids) => native.deleteByPids(key(workspace), pids),
    updateResourceAcl: (workspace, resource, aclTokens, labels) => native.updateResourceAcl(key(workspace), resource, aclTokens, labels),
    commit: (workspace, checkpoint) => native.commit(key(workspace), checkpoint),
    checkpoint: workspace => native.checkpoint(key(workspace)),
    search: (workspace, words, filter, limit, after) => native.search(key(workspace), words, filter, limit, after),
    dropWorkspace: workspace => native.dropWorkspace(key(workspace)),
    stats: workspace => native.stats(key(workspace)),
    close: () => native.close(),
  };
}
