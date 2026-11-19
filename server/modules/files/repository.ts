import type { ContentKind } from "../../../shared/api.ts";
import type { WorkspaceFile } from "../../../shared/files.ts";

/*
 * What the files module asks of a database. The module's rules and routes use only this; the SQL that answers
 * it lives with each database (server/db/sqlite/files.ts), so another database is another implementation of
 * this interface and nothing else changes.
 */

/** What is stored for a file's content. A snapshot is kept as text; bytes are kept on disk, by the module. */
export interface StoredContent { kind: ContentKind; body?: string; mediaType?: string }

export interface FilesRepository {
  /** One person's catalog. */
  list(owner: string): WorkspaceFile[];
  /** Adds an entry or replaces the one with the same id. */
  put(owner: string, file: WorkspaceFile): void;
  /** Which of these ids already name a file, whoever it belongs to. An id names one file in the whole workspace. */
  taken(ids: string[]): string[];
  /** Removes entries and what is stored of their content. */
  remove(owner: string, ids: string[]): void;
  content(id: string): StoredContent | undefined;
  putContent(id: string, content: StoredContent): void;
  /** Runs `change` so that either all of what it stores is kept or none of it. */
  atomically<T>(change: () => T): T;
}
