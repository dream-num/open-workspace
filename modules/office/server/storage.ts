import type { ICommentDatabaseAdapter } from "@univerjs-pro/collaboration-comment-service";
import type { IFileBlobStore, IFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-service";
import type { IHistoryDatabaseAdapter } from "@univerjs-pro/collaboration-history-service";
import type { IDatabaseAdapter } from "@univerjs-pro/collaboration-service";
import type { IWorktreeDatabaseAdapter } from "@univerjs-pro/collaboration-worktree-service";
import { token } from "@open-workspace/server-core/module";

/*
 * Where the Univer Server SDK keeps the documents it collaborates on, the index of their versions, their comments
 * and the records of the files it converts:
 * the SDK's own adapters for the database the deployment chose (WORKSPACE_DATABASE). They live with that
 * database (platform/database/src/sqlite/collaboration.ts, postgres/collaboration.ts), so this module chooses
 * nothing about storage; the server entry binds the answer. With an object store (WORKSPACE_STORAGE=s3, N1) the
 * uploads and results go there too, and on PostgreSQL the blocks of sheets; otherwise they are files in the data
 * directory.
 */
export interface CollaborationStorage {
  database: IDatabaseAdapter;
  /** Live committed file heads. A unit with comments needs a separate anchor and thread check. */
  fileHeads?(workspace: string, ids: readonly string[]): Promise<Map<string, { revision: number; comments: boolean }>>;
  /** Commits only inside the private-checklist guard. An adapter without that guarantee leaves the sheet a snapshot. */
  commitChecklist?: IDatabaseAdapter["commitChangeset"];
  files: IFileDatabaseAdapter;
  /** The segments version history groups the changes into (W8). */
  history: IHistoryDatabaseAdapter;
  /** Comment threads: their text and state. Their anchors are in the documents. */
  comments: ICommentDatabaseAdapter;
  /** Worktrees (AP5): their state, their drafts' changesets and their merge results. Their units are the documents'. */
  worktrees: IWorktreeDatabaseAdapter;
  /** Where the files the SDK converts are kept, when not in the data directory's `files` folder. */
  fileBlobs?(directory: string): IFileBlobStore;
  /** What the deployment's administrator should know of where the SDK keeps its data. */
  notes?: string[];
}

export const COLLABORATION_STORAGE = token<CollaborationStorage>("exchange.collaboration-storage", "where the Univer Server SDK keeps documents and file records");
