import type { WorkspaceFile } from "@open-workspace/core/files";
import { token } from "./module.ts";

/*
 * The files of the workspace, for a module that works on what is inside them. The files module answers this
 * (modules/drive/server/documents.ts) and provides it under the DOCUMENTS token; a module that needs it says so in
 * its manifest and the host hands it over, so such a module neither reads the database nor knows the files module. Whatever it does goes by the catalog's
 * rules, as the page's routes do.
 */
export interface Documents {
  /** One person's file. A file in Trash, or someone else's, is not found. */
  find(owner: string, id: string): Promise<WorkspaceFile | undefined>;
  /**
   * What an editor saved for a file, and the revision that is. The snapshot is `undefined` for a file nobody
   * has opened since it was made.
   */
  read(owner: string, id: string): Promise<{ snapshot: unknown; revision: number }>;
  /** Adds an editor's file under an id the caller made, with its first content when there is some. */
  create(owner: string, file: { id: string; kind: string; name: string; parentId: string | null }, content?: SavedContent): Promise<WorkspaceFile>;
  /**
   * Stores new content for a file, the way an editor's save does. `base` is the revision the content was
   * made from: when the file has been saved by someone else since, this fails with a CatalogError whose
   * message is CHANGED_ELSEWHERE (platform/core/src/files.ts) and stores nothing.
   */
  save(owner: string, id: string, content: SavedContent, base: number): Promise<WorkspaceFile>;
}

/** An editor's snapshot, and the few lines of text a file list shows of it. */
export interface SavedContent { snapshot: unknown; preview: string }

/** The files for modules that work on what is inside them. The files module provides it. */
export const DOCUMENTS = token<Documents>("workspace.documents", "the files, for the modules that work on what is inside them");
