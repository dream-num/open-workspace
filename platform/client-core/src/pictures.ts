import { kindById } from "./apps";
import type { WorkspaceFile } from "./model";
import { readUpload } from "./storage";
import { viewerFor } from "./uploads";

/*
 * A file as a picture, for whatever places pictures: a picker that takes one from Drive, an editor that inserts it.
 * An uploaded picture is one, and so is a file of a kind that says it is (`FileKind.picture`), as an image file is: what
 * is placed is then its result as it is now, in pixels, not its content.
 */

/** Whether a file can be placed as a picture. An upload the browser then cannot decode is told by whoever draws it. */
export const isPicture = (file: WorkspaceFile) => file.kind === "upload" ? viewerFor(file) === "image" : Boolean(kindById(file.kind)?.picture);

/** The picture's bytes, read under the person's own access to the file. `undefined` when the file holds none yet. */
export const readPicture = (file: WorkspaceFile): Promise<Blob | undefined> =>
  file.kind === "upload" ? readUpload(file.id) : kindById(file.kind)?.picture?.(file) ?? Promise.resolve(undefined);
