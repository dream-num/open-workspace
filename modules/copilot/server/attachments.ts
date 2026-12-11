import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { isContainer } from "@open-workspace/core/files";
import type { RunAttachment } from "@open-workspace/copilot-contracts";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { StoredRun } from "./repository.ts";

/*
 * Drive-backed Copilot attachments: the folder uploads go to, on-demand reading, and multimodal vision image loading.
 * Every attachment is a normal Drive file subject to Drive permissions, protection rules (decision 0044), legal holds
 * and V.4 outbound DLP, and stays until its person deletes it.
 */

export const MAX_ATTACHMENTS = 10;
export const MAX_INLINE_IMAGES = 4;
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;

const RASTER_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

const TEXT_MEDIA_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/xml",
  "application/javascript",
  "application/typescript",
  "application/x-javascript",
  "application/x-typescript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/sql",
  "application/x-sh",
  "image/svg+xml",
]);

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "csv", "tsv", "json", "jsonl", "xml", "yaml", "yml",
  "svg", "html", "htm", "css", "js", "mjs", "cjs", "ts", "tsx", "jsx",
  "py", "rb", "rs", "go", "java", "kt", "c", "h", "cc", "cpp", "hpp", "cs",
  "sh", "bash", "zsh", "sql", "log", "ini", "toml", "conf", "env",
]);

export interface InlineImagePart {
  type: "image";
  data: string;
  mimeType: string;
}

export interface LoadedAttachmentImages {
  images: InlineImagePart[];
  inlineIds: Set<string>;
  omittedReasons: Map<string, string>;
}

export type AttachmentDocuments = Partial<Pick<Documents, "find" | "capabilities" | "entry" | "bytes" | "uploadFolder" | "findUploadFolder" | "rename">>;

function normalizeMediaType(mediaType?: string): string | undefined {
  const normalized = mediaType?.split(";")[0]?.trim().toLowerCase();
  return normalized || undefined;
}

function fileExtension(name: string): string | undefined {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return undefined;
  return name.slice(dot + 1).toLowerCase();
}

/** True only for raster image types sent to vision models; explicitly excludes SVG. */
export function isRasterImageType(mediaType?: string): boolean {
  const normalized = normalizeMediaType(mediaType);
  return Boolean(normalized && RASTER_IMAGE_TYPES.has(normalized));
}

function isPdfAttachment(att: Pick<RunAttachment, "kind" | "mediaType" | "name">): boolean {
  if (att.kind !== "upload") return false;
  return normalizeMediaType(att.mediaType) === "application/pdf" || fileExtension(att.name) === "pdf";
}

function isTextUpload(att: Pick<RunAttachment, "kind" | "mediaType" | "name">): boolean {
  if (att.kind !== "upload") return false;
  const mediaType = normalizeMediaType(att.mediaType);
  if (mediaType) {
    if (mediaType.startsWith("text/")) return true;
    if (TEXT_MEDIA_TYPES.has(mediaType)) return true;
    if (RASTER_IMAGE_TYPES.has(mediaType) || mediaType === "application/pdf") return false;
  }
  const ext = fileExtension(att.name);
  return Boolean(ext && TEXT_EXTENSIONS.has(ext));
}

/** Maps a Drive attachment to the read capability Copilot should call on demand. */
export function attachmentReadCapability(att: Pick<RunAttachment, "kind" | "mediaType" | "name">): string | undefined {
  if (att.kind === "doc" || att.kind === "smartdoc") return "office.doc.read";
  if (att.kind === "sheet") return "office.sheet.read";
  if (att.kind === "slide") return "office.slide.read";
  if (att.kind === "board") return "office.board.read";
  if (att.kind === "base") return "office.base.read";
  if (isPdfAttachment(att)) return "drive.pdf.read";
  if (isTextUpload(att)) return "drive.file.read";
  return undefined;
}

/** Extracts stored turn attachments from `StoredRun.context` (zero-migration JSON storage). */
export function recordAttachments(record: Pick<StoredRun, "context">): RunAttachment[] | undefined {
  const ctx = record.context;
  if (!ctx || typeof ctx !== "object" || !("attachments" in ctx) || !Array.isArray(ctx.attachments)) return undefined;
  return ctx.attachments.length ? ctx.attachments : undefined;
}

/** What the folder of a conversation is called while nothing has been said in it, and so it has no title. */
export const UNTITLED_FOLDER = "New conversation";

/** A conversation as its uploads' folder is named after it: without a title where its first turn is still to come. */
export interface UploadConversation { id: string; title?: string }

/** A title as a folder's name, by the rule Drive names upload folders with (modules/drive/server/sending.ts). */
const asName = (title: string | undefined) => (title ?? "").replace(/[\u0000-\u001f\u007f/\\]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * The folder of the caller's Drive where files uploaded for a conversation with Copilot are kept, `Copilot/<its title>`
 * (decision 0093, point 6; the owner, 2026-12-11), found again by the conversation wherever the person moved it and
 * whatever they called it. They are the person's files: Copilot never removes them, also when the conversation goes.
 */
export async function uploadFolderOf(documents: AttachmentDocuments | undefined, context: ExecutionContext, conversation: UploadConversation): Promise<string> {
  if (!documents?.uploadFolder) {
    throw new WorkspaceError("unsupported", "Uploading files to Copilot needs Drive, which this server does not run.");
  }
  const { folder } = await documents.uploadFolder(callerOf(context), { app: "copilot", place: conversation.id, appName: "Copilot", placeName: asName(conversation.title) || UNTITLED_FOLDER });
  if (conversation.title) await nameFolder(documents, context, folder, conversation.title);
  return folder;
}

/** Calls a folder made before its conversation had a title by that title, and leaves one the person named. */
async function nameFolder(documents: AttachmentDocuments, context: ExecutionContext, folder: string, title: string) {
  const name = asName(title);
  if (!name || (await documents.find?.(callerOf(context), folder))?.name !== UNTITLED_FOLDER) return;
  // A folder that cannot be renamed keeps its files all the same.
  await documents.rename?.(callerOf(context), folder, name).catch(() => undefined);
}

/** Once a first turn gave the conversation its title: the folder its attachments were uploaded to takes it. */
export async function titleUploads(documents: AttachmentDocuments | undefined, context: ExecutionContext, conversation: Required<UploadConversation>, fileIds: readonly string[]): Promise<void> {
  if (!documents?.find || !documents.findUploadFolder) return;
  const folder = await documents.findUploadFolder(callerOf(context), { app: "copilot", place: conversation.id });
  if (!folder) return;
  for (const id of fileIds) {
    const parent = (await documents.find(callerOf(context), id))?.parentId;
    if (parent !== folder) continue;
    await nameFolder(documents, context, folder, conversation.title);
    return;
  }
}

/**
 * Validates and resolves Drive file ids attached to a Copilot turn.
 * Rejects missing/trashed files (`not_found`), folders (`invalid_input`), unreadable files (`forbidden`),
 * and protected files (`forbidden`, decision 0044 — protected files never reach models).
 */
export async function resolveTurnAttachments(
  deps: { documents?: Partial<Pick<Documents, "find" | "capabilities">> },
  context: ExecutionContext,
  fileIds: readonly string[],
): Promise<{ attachments: RunAttachment[]; fileIds: string[] }> {
  if (!Array.isArray(fileIds)) {
    throw new WorkspaceError("invalid_input", "Attachments must be an array of Drive file ids.");
  }
  if (!fileIds.length) return { attachments: [], fileIds: [] };
  if (fileIds.length > MAX_ATTACHMENTS) {
    throw new WorkspaceError("invalid_input", `Attach at most ${MAX_ATTACHMENTS} files per message.`);
  }
  const uniqueIds: string[] = [];
  const seen = new Set<string>();
  for (const raw of fileIds) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new WorkspaceError("invalid_input", "Each attachment must be a non-empty Drive file id.");
    }
    const id = raw.trim();
    if (seen.has(id)) {
      throw new WorkspaceError("invalid_input", "Attach each file at most once per message.");
    }
    seen.add(id);
    uniqueIds.push(id);
  }
  if (!deps.documents?.find || !deps.documents?.capabilities) {
    throw new WorkspaceError("unsupported", "Attachments need Drive, which this server does not run.");
  }

  const caller = callerOf(context);
  const attachments: RunAttachment[] = [];
  for (const id of uniqueIds) {
    const file = await deps.documents.find(caller, id);
    if (!file || file.trashedAt !== undefined) {
      throw new WorkspaceError("not_found", `Attached file ${id} was not found or is in Trash.`);
    }
    if (isContainer(file.kind)) {
      throw new WorkspaceError("invalid_input", `"${file.name}" is a folder and cannot be attached. Attach individual files instead.`);
    }
    if (file.protected === true) {
      throw new WorkspaceError(
        "forbidden",
        `"${file.name}" is protected: its content opens only in an approved browser and cannot be attached to Copilot or sent to a model.`,
        { detail: { protected: true } },
      );
    }
    const caps = await deps.documents.capabilities(caller, id);
    if (!caps || !caps.canRead) {
      throw new WorkspaceError("forbidden", `You do not have permission to read "${file.name}".`);
    }
    attachments.push({
      id: file.id,
      name: file.name,
      kind: file.kind,
      ...(file.mediaType ? { mediaType: file.mediaType } : {}),
      ...(file.size !== undefined ? { size: file.size } : {}),
      state: "ok",
    });
  }
  return { attachments, fileIds: uniqueIds };
}

/**
 * Refreshes attachment availability states (`ok`, `trashed`, `deleted`, `restricted`) when reading historical turns.
 * Never fails the read if Drive lookup encounters an error.
 */
export async function enrichRunAttachments(
  documents: Partial<Pick<Documents, "find" | "entry">> | undefined,
  context: ExecutionContext,
  attachments: readonly RunAttachment[],
): Promise<RunAttachment[]> {
  if (!attachments.length || !documents?.find) return attachments.map((att) => ({ ...att }));
  const caller = callerOf(context);
  return Promise.all(attachments.map(async (att): Promise<RunAttachment> => {
    try {
      const file = await documents.find!(caller, att.id);
      if (file) {
        if (file.protected === true) return { ...att, name: file.name, state: "restricted" };
        return { ...att, name: file.name, state: "ok" };
      }
      if (documents.entry) {
        const entry = await documents.entry(context.workspace, att.id);
        if (!entry) return { ...att, state: "deleted" };
        if (entry.inTrash || entry.trashedAt !== undefined) return { ...att, state: "trashed" };
        return { ...att, state: "restricted" };
      }
      return { ...att, state: "deleted" };
    } catch {
      return { ...att };
    }
  }));
}

async function readBlobBounded(blobs: Pick<BlobStorage, "read">, key: string, maxBytes: number): Promise<Buffer | undefined> {
  const stream = await blobs.read(key);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > maxBytes) {
      stream.destroy();
      return undefined;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Loads raster image attachments (`image/png`, `image/jpeg`, `image/webp`, `image/gif`; never `image/svg+xml`)
 * as base64 inline image parts when the active chat model accepts image input.
 */
export async function loadAttachmentImages(
  deps: {
    documents?: Partial<Pick<Documents, "bytes">>;
    blobs?: Pick<BlobStorage, "read">;
  },
  context: ExecutionContext,
  attachments: readonly RunAttachment[],
  supportsImages: boolean,
): Promise<LoadedAttachmentImages> {
  const images: InlineImagePart[] = [];
  const inlineIds = new Set<string>();
  const omittedReasons = new Map<string, string>();
  const caller = callerOf(context);

  for (const att of attachments) {
    if (att.kind !== "upload" || !isRasterImageType(att.mediaType)) continue;
    if (!supportsImages) {
      omittedReasons.set(att.id, "The active chat model does not accept image input; this image could not be viewed directly.");
      continue;
    }
    if (images.length >= MAX_INLINE_IMAGES) {
      omittedReasons.set(att.id, `At most ${MAX_INLINE_IMAGES} images can be sent directly in one turn.`);
      continue;
    }
    if (att.size !== undefined && att.size > MAX_INLINE_IMAGE_BYTES) {
      omittedReasons.set(att.id, `Image exceeds the ${Math.floor(MAX_INLINE_IMAGE_BYTES / (1024 * 1024))} MB inline image limit.`);
      continue;
    }
    if (!deps.documents?.bytes || !deps.blobs) {
      omittedReasons.set(att.id, "Image storage is unavailable on this server.");
      continue;
    }
    const bytesInfo = await deps.documents.bytes(caller, att.id).catch(() => undefined);
    if (!bytesInfo) {
      omittedReasons.set(att.id, "Image bytes are unavailable or export is not permitted.");
      continue;
    }
    const resolvedType = normalizeMediaType(bytesInfo.type);
    if (!resolvedType || !RASTER_IMAGE_TYPES.has(resolvedType)) {
      omittedReasons.set(att.id, `Media type ${bytesInfo.type} is not a supported raster image format.`);
      continue;
    }
    if (bytesInfo.size !== undefined && bytesInfo.size > MAX_INLINE_IMAGE_BYTES) {
      omittedReasons.set(att.id, `Image exceeds the ${Math.floor(MAX_INLINE_IMAGE_BYTES / (1024 * 1024))} MB inline image limit.`);
      continue;
    }
    const buf = await readBlobBounded(deps.blobs, bytesInfo.key, MAX_INLINE_IMAGE_BYTES).catch(() => undefined);
    if (!buf) {
      omittedReasons.set(att.id, `Image exceeds the ${Math.floor(MAX_INLINE_IMAGE_BYTES / (1024 * 1024))} MB inline image limit or could not be read.`);
      continue;
    }
    images.push({ type: "image", data: buf.toString("base64"), mimeType: resolvedType });
    inlineIds.add(att.id);
  }

  return { images, inlineIds, omittedReasons };
}
