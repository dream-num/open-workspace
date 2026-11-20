import type { ContentKind } from "../../../platform/core/src/api.ts";
import type { WorkspaceFile } from "../../../platform/core/src/files.ts";

/*
 * What the files module asks of a database. The module's rules and routes use only this; the SQL that answers
 * it lives with each database (platform/database/src/sqlite/files.ts), so another database is another implementation of
 * this interface and nothing else changes. Every answer is a promise: SQLite could answer at once, and a
 * database across a network cannot.
 */

/** What is stored for a file's content. A snapshot is kept as text; bytes are kept on disk, by the module. */
export interface StoredContent { kind: ContentKind; body?: string; mediaType?: string }

export interface FilesRepository {
  /** One person's catalog. */
  list(owner: string): Promise<WorkspaceFile[]>;
  /** Adds an entry or replaces the one with the same id. */
  put(owner: string, file: WorkspaceFile): Promise<void>;
  /** Which of these ids already name a file, whoever it belongs to. An id names one file in the whole workspace. */
  taken(ids: string[]): Promise<string[]>;
  /** Removes entries and what is stored of their content. */
  remove(owner: string, ids: string[]): Promise<void>;
  content(id: string): Promise<StoredContent | undefined>;
  putContent(id: string, content: StoredContent): Promise<void>;
  /**
   * Runs `change` so that either all of what it stores is kept or none of it. `change` reads and writes
   * through the repository it is handed, which works inside the transaction. The one outside does not.
   */
  atomically<T>(change: (store: FilesRepository) => Promise<T>): Promise<T>;
}
