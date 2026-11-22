import type { ExecutionContext } from "@open-workspace/core/context";
import type { Action, FileCapabilities } from "@open-workspace/core/access";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { token } from "./module.ts";

/*
 * The files of the workspace, for a module that works on what is inside them. The files module answers this
 * (modules/drive/server/documents.ts) and provides it under the DOCUMENTS token; a module that needs it says so in
 * its manifest and the host hands it over, so such a module neither reads the database nor knows the files module. Whatever it does goes by the catalog's
 * rules, as the page's routes do.
 */
/**
 * Whose files a call works on: a person, in one organization. With the call's context, the events the change
 * publishes name who made it and the chain of work it belongs to.
 */
export interface Caller { workspace: string; user: string; context?: ExecutionContext }
/** The caller a capability's context names. */
export const callerOf = (context: ExecutionContext): Caller => ({ workspace: context.workspace, user: context.actor.id, context });

export interface Documents {
  /** One person's file in their organization. A file in Trash, someone else's, or another organization's is not found. */
  find(caller: Caller, id: string): Promise<WorkspaceFile | undefined>;
  /**
   * What an editor saved for a file, and the revision that is. The snapshot is `undefined` for a file nobody
   * has opened since it was made.
   */
  read(caller: Caller, id: string): Promise<{ snapshot: unknown; revision: number }>;
  /** Adds an editor's file under an id the caller made, with its first content when there is some. */
  create(caller: Caller, file: { id: string; kind: string; name: string; parentId: string | null }, content?: SavedContent): Promise<WorkspaceFile>;
  /**
   * Adds an uploaded file under an id the caller made, holding `bytes`: a file a module made for the caller, such as
   * a document exported to an Office or PDF file. It goes by an upload's rules: the caller adds to the folder, and the
   * file is no larger than the organization lets an upload be.
   */
  upload(caller: Caller, file: { id: string; name: string; parentId: string | null; mediaType: string }, bytes: Uint8Array): Promise<WorkspaceFile>;
  /**
   * Stores new content for a file, the way an editor's save does. `base` is the revision the content was
   * made from: when the file has been saved by someone else since, this fails with a CatalogError whose
   * message is CHANGED_ELSEWHERE (platform/core/src/files.ts) and stores nothing.
   */
  save(caller: Caller, id: string, content: SavedContent, base: number): Promise<WorkspaceFile>;
  /**
   * Whether the caller may do an action to a file (`read`, `comment`, `edit`, `export` and the others of
   * core/access.ts), by the same answer the files module gives its own routes. A file one has no role on is `false`.
   */
  allowed(caller: Caller, id: string, action: Action): Promise<boolean>;
  /** Everything the caller may do with a file at once, or `undefined` for one they have no role on. */
  capabilities(caller: Caller, id: string): Promise<FileCapabilities | undefined>;
  /** The file, whoever may see it: for what works on a file on behalf of the people who may (W8). */
  entry(workspace: string, id: string): Promise<WorkspaceFile | undefined>;
  /**
   * Keeps the content the collaboration service holds for a file as the file's content in Drive, for what reads
   * it there: covers, downloads, previews. Only the collaboration service writes this way, after a change it has
   * confirmed; it is not a way to change a document (DOC-02). `by` made the change, in the file's organization.
   */
  mirror(by: Caller, id: string, content: SavedContent): Promise<void>;
}

/** An editor's snapshot, and the few lines of text a file list shows of it. */
export interface SavedContent { snapshot: unknown; preview: string }

/** The files for modules that work on what is inside them. The files module provides it. */
export const DOCUMENTS = token<Documents>("workspace.documents", "the files, for the modules that work on what is inside them");
