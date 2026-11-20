import type { ContentKind } from "@open-workspace/core/api";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { token } from "@open-workspace/server-core/module";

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
   * Set by a store that only reads, such as an outside drive shared without write permission. What would
   * change it is then not offered: the capabilities that write say they are unsupported (AT-32).
   */
  readonly readOnly?: boolean;
  /**
   * Runs `change` so that either all of what it stores is kept or none of it. `change` reads and writes
   * through the repository it is handed, which works inside the transaction. The one outside does not.
   */
  atomically<T>(change: (store: FilesRepository) => Promise<T>): Promise<T>;
}

/** The file catalog's store. The server entry binds the database layer's answer to it. */
export const FILES_REPOSITORY = token<FilesRepository>("drive.files-repository", "the store of the file catalog");
