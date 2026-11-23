import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "@open-workspace/server-core/module";

/** Only vectors produced by the same connection, model and dimension may be compared. */
export interface PassageVector { connection: string; model: string; values: number[] }
export interface IndexedPassage { passage: KnowledgePassage; words: string[]; vector?: PassageVector }
export interface ResourceIndex {
  module: string;
  resource: ResourceRef;
  places: ResourceRef[];
  passages: IndexedPassage[];
}

export interface CandidateCursor { score: number; id: string }
export interface IndexCandidate { passage: KnowledgePassage; cursor: CandidateCursor }
export interface IndexQuery {
  workspace: string;
  words: string[];
  vector?: PassageVector;
  module?: string;
  type?: string;
  place?: ResourceRef;
  after?: CandidateCursor;
  limit: number;
}

/** Administration may disable a whole source module or a place within that module in one organization. */
export interface IndexScope { workspace: string; module: string; place?: ResourceRef }

export interface KnowledgeRepository {
  /** Existing organizations, for initial indexing after installing the module over an older database. */
  workspaceIds(): Promise<string[]>;
  /** Reserve before reading the source. A slow, older read cannot replace data published by a later one. */
  begin(resource: ResourceRef): Promise<number>;
  /** Atomically replace text, index tokens and vectors when the reservation still owns the resource.
   * Omitting the index removes all its content. A disabled scope must reject repopulation.
   */
  replace(resource: ResourceRef, generation: number, index?: ResourceIndex): Promise<boolean>;
  /** Every read is workspace-scoped. The caller checks the returned revisions and permissions before disclosure. */
  passage(workspace: string, id: string): Promise<KnowledgePassage | undefined>;
  /** Candidate scores descend, with passage ID ascending as a stable tie-break. No unfiltered count is returned. */
  search(query: IndexQuery): Promise<IndexCandidate[]>;
  /** Disabling a scope removes its indexed passages atomically, including their vectors. */
  scopeState(scope: IndexScope): Promise<{ enabled: boolean; version: number }>;
  setEnabled(scope: IndexScope, enabled: boolean, options?: {
    expectedVersion: number;
    /** Publish the change or schedule recovery in the same transaction as discarding indexed content. */
    onChanged(version: number): Promise<void>;
  }): Promise<void>;
  /** Whether the module and all the places containing this resource allow indexing. */
  enabled(workspace: string, module: string, places: readonly ResourceRef[]): Promise<boolean>;
}

export const KNOWLEDGE_REPOSITORY = token<KnowledgeRepository>("knowledge.repository", "the workspace content index");
