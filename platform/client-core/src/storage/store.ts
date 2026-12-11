import type { FilePatch, Kind, NewFile, WorkspaceFile } from "../model";
import type { FilePartsStore, SaveOptions } from "./parts";

/** `asPart`: the editor keeps the upload's bytes as a part of the new file, so one that could not be a part is refused. */
export interface ConvertOptions { asPart?: boolean }

/**
 * Where the file catalog and the content are kept. There are two answers: the workspace server
 * (remote.ts), which is the usual one, and this browser (local.ts), for a page that runs without a server.
 * Both keep the catalog by the rules in platform/core/src/files.ts, so the rest of the page cannot tell them apart.
 */
export interface FileStore {
  list(): Promise<WorkspaceFile[]>;
  /** An editor's saved content as it was given, the bytes of an uploaded file as a Blob, or `undefined`. */
  content(id: string): Promise<unknown>;
  /** Adds an entry; with `bytes`, they become its content. */
  create(file: Omit<NewFile, "id">, bytes?: Blob): Promise<WorkspaceFile>;
  update(id: string, patch: FilePatch): Promise<void>;
  /** Saves an editor's content; `options.parts` names the parts it uses, which only the workspace server keeps (OD2). */
  save(id: string, content: unknown, preview: string, options?: SaveOptions): Promise<void>;
  copy(id: string, name: string): Promise<WorkspaceFile>;
  /** Makes an editor file of `kind` from an uploaded one. */
  convert(id: string, kind: Kind, options?: ConvertOptions): Promise<WorkspaceFile>;
  /** Deletes a file in Trash for good, with everything inside it, and says which files went. */
  remove(id: string): Promise<string[]>;
  /**
   * The parts files own beside their content (OD1, parts.ts). Only the workspace server keeps parts: a page without a
   * server keeps such bytes in a file's content, which is the one exception decision 0093 makes.
   */
  readonly parts?: FilePartsStore;
}
