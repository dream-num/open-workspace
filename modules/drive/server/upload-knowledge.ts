import { markdownUpload, ocrImageType } from "@open-workspace/core/drive-ai";
import type { WorkspaceFile } from "@open-workspace/core/files";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { UploadPassages } from "@open-workspace/server-core/knowledge";
import { blobOf } from "./blobs.ts";
import type { StoredContent } from "./repository.ts";

export interface UploadReader { port: UploadPassages; blobs: BlobStorage }
export function uploadType(file: WorkspaceFile, port?: UploadPassages) {
  if (file.kind !== "upload") return;
  const type = file.mediaType?.split(";")[0].trim().toLowerCase();
  if (type && (type === "application/pdf" || ocrImageType(type))) return { mediaType: type };
  if ((!type || type === "application/octet-stream") && /\.pdf$/i.test(file.name)) return { mediaType: "application/pdf" };
  if (markdownUpload(file.name, type)) return { mediaType: "text/markdown" };
  const officeFormat = port?.officeFormat?.(file.name, type);
  if (officeFormat) return { mediaType: type || "application/octet-stream", officeFormat };
}
export async function uploadPassages(reader: UploadReader, content: StoredContent | undefined, input: Omit<Parameters<UploadPassages["read"]>[0], "size" | "bytes">) {
  const blob = blobOf(input.resource.id, content), size = content?.size;
  if (!blob || !size) return [];
  return reader.port.read({ ...input, size, async bytes() {
    const stream = await reader.blobs.read(blob);
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > size) { stream.destroy(); return Buffer.alloc(0); }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } });
}
