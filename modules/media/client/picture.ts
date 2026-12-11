import { imageDocument, isInline } from "@open-workspace/media-contracts/image";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { readContent, readFilePart } from "@open-workspace/client-core/storage";
import { decoded, exported, importImage, pictureBlob, sourceBlob } from "./render";

/** An image file's result as a PNG, for whatever places pictures (client-core's pictures.ts): what Download gives. */
export async function picture(file: WorkspaceFile): Promise<Blob | undefined> {
  const content = await readContent(file.id);
  // Drive's Edit leaves the upload's bytes in the file until the editor opens it: its whole picture, then.
  if (content instanceof Blob) return pictureBlob(await importImage(content));
  const document = imageDocument(content);
  if (!document) return undefined;
  const bytes = isInline(document) ? sourceBlob(document.source) : await readFilePart(file.id, document.source.part), source = await decoded(bytes);
  try {
    return await exported(document, source, "image/png", bytes);
  } finally {
    source.close();
  }
}
