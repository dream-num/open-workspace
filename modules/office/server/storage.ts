import type { ICommentDatabaseAdapter } from "@univerjs-pro/collaboration-comment-service";
import type { IFileDatabaseAdapter } from "@univerjs-pro/collaboration-file-service";
import type { IHistoryDatabaseAdapter } from "@univerjs-pro/collaboration-history-service";
import type { IDatabaseAdapter } from "@univerjs-pro/collaboration-service";
import { token } from "@open-workspace/server-core/module";

/*
 * Where the Univer Server SDK keeps the documents it collaborates on, the index of their versions, their comments
 * and the records of the files it converts:
 * the SDK's own adapters for the database the deployment chose (WORKSPACE_DATABASE). They live with that
 * database (platform/database/src/sqlite/collaboration.ts, postgres/collaboration.ts), so this module chooses
 * nothing about storage; the server entry binds the answer. The uploads and results themselves stay on disk.
 */
export interface CollaborationStorage {
  database: IDatabaseAdapter;
  files: IFileDatabaseAdapter;
  /** The segments version history groups the changes into (W8). */
  history: IHistoryDatabaseAdapter;
  /** Comment threads: their text and state. Their anchors are in the documents. */
  comments: ICommentDatabaseAdapter;
}

export const COLLABORATION_STORAGE = token<CollaborationStorage>("exchange.collaboration-storage", "where the Univer Server SDK keeps documents and file records");
