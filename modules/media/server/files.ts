import { createHash } from "node:crypto";
import { routes } from "@open-workspace/core/api";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CatalogError, type WorkspaceFile } from "@open-workspace/core/files";
import { THUMBNAIL_WIDTH } from "@open-workspace/media-contracts/draw";
import {
  identity, IMAGE_KIND, imageDocument, isInline, outputSize, partDocument, SOURCE_TYPES, upgraded,
  type ImageContent, type ImageDocument, type ImageSize, type ImageSource, type ImageTransform, type SourceType,
} from "@open-workspace/media-contracts/image";
import { animated, MAX_PIXELS, MAX_SIDE, pictureHeader, sniffed, type PictureRefusal } from "@open-workspace/media-contracts/pictures";
import { callerOf, type Caller, type Documents } from "@open-workspace/server-core/documents";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { Tasks } from "@open-workspace/server-core/tasks";
import { MAX_SENT_BYTES, pictureRefused, type PictureRenderer } from "./renderer.ts";

/*
 * Image files as the server works on them: what one holds, whichever way its picture is kept, its picture's bytes, its
 * content saved, and the small picture file lists show of it drawn again after a program changed it.
 */

/** Where the module says why an image file stayed at version 1, or why a small picture was not drawn: the server's log. */
export interface Log { info(details: object, message: string): void; warn(details: object, message: string): void }

export interface ImageFilesOptions { documents: Documents; blobs: BlobStorage | undefined; tasks: Tasks | undefined; renderer: PictureRenderer; log: Log }

/** An image file as it is now. */
export interface OpenedImage {
  caller: Caller;
  entry: WorkspaceFile;
  revision: number;
  source: ImageSize & { type: SourceType };
  transform: ImageTransform;
  /** What is saved of it: absent while the file still holds an upload's bytes that no editor has opened. */
  content?: ImageContent;
  /** The key of those bytes, while it does. */
  blob?: string;
}

export interface PictureState { type: string; width: number; height: number; part?: string; url?: string }
export interface State {
  id: string; name: string; revision: number;
  source: PictureState;
  transform: ImageTransform; output: { width: number; height: number };
  /** The picture as it arrived, where a model has made the source of it since (P1.4). */
  original?: PictureState;
}
const pictureState = (id: string, { type, width, height, part }: ImageSource): PictureState => ({ type, width, height, part, url: routes.filePart(id, part) });
/** What a program is told of an image file: where its picture is, never the picture itself. */
export const stateOf = ({ entry: { id, name }, revision, source: { type, width, height }, transform, content }: OpenedImage): State => ({
  id, name, revision,
  source: !content || isInline(content) ? { type, width, height } : pictureState(id, content.source),
  transform, output: outputSize(transform),
  ...(content && !isInline(content) && content.original ? { original: pictureState(id, content.original) } : {}),
});

/** How much of a picture is read for its header: past the colour profile and the thumbnail a camera writes before the size. */
const HEADER_BYTES = 2 * 1024 * 1024;

/** A picture's type and upright size from its bytes, or why an image file cannot keep it. It is not decoded. */
export function headerOf(bytes: Uint8Array): ImageSize & { type: SourceType } | PictureRefusal {
  const type = sniffed(bytes);
  if (type === "image/heic") return "heic";
  if (!type || !(SOURCE_TYPES as readonly string[]).includes(type)) return "type";
  if (animated(bytes)) return "animated";
  const header = pictureHeader(bytes);
  if (!header) return "decode";
  const { width, height } = header.size;
  return width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS ? "large" : { type: type as SourceType, width, height };
}

/** The task that draws a file's small picture again. */
export const THUMBNAIL_TASK = "media.image.thumbnail", PICTURES_QUEUE = "pictures";

/** An id a retried task makes again, so that the file it made the first time is found. */
export const retriedId = (...parts: (string | undefined)[]) => {
  const hex = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export function imageFiles({ documents, blobs, tasks, renderer, log }: ImageFilesOptions) {
  async function read(key: string, most?: number) {
    if (!blobs) throw new WorkspaceError("not_configured", "The workspace has no store of bytes to read the picture from.");
    const chunks: Buffer[] = [];
    for await (const chunk of await blobs.read(key, most === undefined ? undefined : { start: 0, end: most - 1 })) chunks.push(Buffer.from(chunk as Uint8Array));
    return Buffer.concat(chunks);
  }

  /** The image file an input names, for someone who may read it, or change it when `change` is set. */
  async function opened(context: ExecutionContext, id: string, change: boolean): Promise<OpenedImage> {
    const caller = callerOf(context);
    const entry = await documents.allowed(caller, id, "read") ? await documents.entry(context.workspace, id) : undefined;
    if (!entry || entry.inTrash) throw new WorkspaceError("not_found", "There is no such file, or it is not shared with you.");
    if (entry.kind !== IMAGE_KIND) throw new WorkspaceError("invalid_input", "This file is not an image file. media.image.create makes one from an uploaded picture, and drive.file.list shows its kind as image.");
    if (change && !(await documents.allowed(caller, id, "edit"))) throw new WorkspaceError("forbidden", "You may view this image file and not change it.");
    let snapshot: unknown, revision: number;
    try {
      ({ snapshot, revision } = await documents.read(caller, id));
    } catch (error) {
      // Drive's Edit leaves the upload's bytes in the file until a browser opens it. Its header says what is needed here.
      const waiting = error instanceof CatalogError ? await documents.coverSource?.(context.workspace, id) : undefined;
      if (!waiting?.blobKey) throw error;
      const head = await read(waiting.blobKey, HEADER_BYTES), header = headerOf(head);
      // A browser draws a vector to a PNG as the person opens the file.
      if (sniffed(head) === "image/svg+xml") throw new WorkspaceError("precondition_failed", "This image file was made from a vector picture and has not been opened yet. It is drawn when a person first opens the file in the image editor; ask them to open it once.");
      if (typeof header === "string") throw pictureRefused(header, "precondition_failed");
      return { caller, entry, revision: waiting.revision, source: header, transform: identity(header), blob: waiting.blobKey };
    }
    const content = imageDocument(snapshot);
    if (!content) throw new WorkspaceError("precondition_failed", "This image file holds no picture yet. Make one from a picture with media.image.create.");
    const { type, width, height } = content.source;
    return { caller, entry, revision, source: { type, width, height }, transform: content.transform, content };
  }

  /** The picture's bytes, for someone who may take them out: to be drawn. */
  async function sourceBytes({ caller, entry, content, blob }: OpenedImage): Promise<Uint8Array> {
    if (content && isInline(content)) return Buffer.from(content.source.data, "base64");
    const part = content && await documents.part?.(caller, entry.id, content.source.part, "export");
    if (content && !part) throw new WorkspaceError("not_found", "The picture this image file names is not among its parts.");
    const key = part ? part.key : blob!;
    const size = part ? part.size : (await blobs?.stat(key))?.size ?? 0;
    if (size > MAX_SENT_BYTES) throw pictureRefused("large");
    return read(key);
  }

  /**
   * What a change saves: the content on version 2, its source a part of the file. Whatever refuses a version 1 file's
   * part (the largest part a file takes, the quota, a lock, the file's protection) leaves the content at version 1, which
   * every reader still reads; a refusal that holds for the save too is told by the save. The log says why, for whoever
   * looks into a file that stays version 1: a refusal as information, anything else, such as the storage failing, as a
   * warning. An upload nobody has opened has no version to stay at, so its refusal is the change's.
   */
  async function onParts({ caller, entry, source, transform, content, blob }: OpenedImage): Promise<ImageContent> {
    if (!content) {
      const size = (await blobs?.stat(blob!))?.size;
      if (!documents.putPart || !blobs) throw new WorkspaceError("not_configured", "The workspace cannot keep the picture as a part of the file.");
      const part = await documents.putPart(caller, entry.id, { bytes: await blobs.read(blob!), mediaType: source.type, fileName: entry.importName, size });
      return { ...partDocument(source.type, source, part.name), transform };
    }
    if (!isInline(content) || !documents.putPart) return content;
    try {
      const bytes = Buffer.from(content.source.data, "base64");
      const part = await documents.putPart(caller, entry.id, { bytes: new Uint8Array(bytes), mediaType: source.type, size: bytes.length });
      return upgraded(content, part.name);
    } catch (error) {
      if (error instanceof WorkspaceError || error instanceof CatalogError) log.info({ file: entry.id, reason: error.message }, "The image file keeps its picture inside its content: the part was refused.");
      else log.warn({ err: error, file: entry.id }, "The image file keeps its picture inside its content: the part could not be put.");
      return content;
    }
  }

  /** The file's content with its picture a part of it: what a change has to have whose result names that picture. */
  async function withParts(file: OpenedImage): Promise<ImageDocument> {
    const content = await onParts(file);
    if (isInline(content)) throw new WorkspaceError("precondition_failed", "This image file keeps its picture inside its content, and the picture could not be put into a part of the file, which this change needs. An administrator may have set how large a part of a file may be, or the file is locked.");
    return content;
  }

  /** Keeps a transform as the file's content, over the revision it was made from. */
  const kept = async (file: OpenedImage, transform: ImageTransform, base?: number): Promise<State> => saved(file, { ...await onParts(file), transform }, base);

  /** Keeps a content, over the revision it was made from. `onSaved` runs in the save's own transaction. */
  async function saved({ caller, entry, revision }: OpenedImage, content: ImageContent, base?: number, onSaved?: () => Promise<void>): Promise<State> {
    try {
      // The small picture of a file list stays until the renderer has drawn the new one, or the file is next opened.
      await documents.save(caller, entry.id, { snapshot: content, preview: entry.preview ?? "" }, base ?? revision, onSaved);
    } catch (error) {
      if (error instanceof CatalogError) throw new WorkspaceError("conflict", error.message);
      throw error;
    }
    const now = (await documents.read(caller, entry.id)).revision;
    await redraw(caller.workspace, entry.id, now);
    const { type, width, height } = content.source;
    return stateOf({ caller, entry, revision: now, source: { type, width, height }, transform: content.transform, content });
  }

  /** Asks for a file's small picture at this revision, where there is a renderer. A failure to ask leaves the old one. */
  async function redraw(workspace: string, id: string, revision: number) {
    if (!renderer.configured || !tasks || !documents.keepPreview) return;
    const key = `media:thumbnail:${workspace}:${id}:${revision}`;
    const context: ExecutionContext = { workspace, actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: key };
    await tasks.enqueue(THUMBNAIL_TASK, { file: id, revision }, context, { idempotencyKey: key, priority: "batch" })
      .catch((error: unknown) => log.warn({ err: error, file: id }, "The image file's small picture stays as it was until the file is opened."));
  }

  /** A small picture of a result for file lists, as a data URL: what the page makes when it saves. */
  async function thumbnail(bytes: Uint8Array, source?: ImageSize, transform?: ImageTransform, signal?: AbortSignal) {
    const drawn = await renderer.draw(bytes, { type: "image/webp", width: THUMBNAIL_WIDTH, ...(source && transform ? { source: { width: source.width, height: source.height }, transform } : {}) }, signal);
    return `data:image/webp;base64,${drawn.bytes.toString("base64")}`;
  }

  if (tasks) {
    tasks.defineQueue({
      name: PICTURES_QUEUE, concurrency: 1, timeoutMs: 5 * 60_000, maxWaiting: 10_000, maxWaitingPerOrganization: 500, organizationShare: 1,
      breaker: { failures: 5, cooldownMs: 30_000 },
    });
    tasks.define({
      kind: THUMBNAIL_TASK, queue: PICTURES_QUEUE, maxAttempts: 5,
      description: "Draws the small picture file lists show of an image file again, after a program changed the file.",
      async run({ file: id, revision }: { file: string; revision: number }, { context, signal }) {
        if (context.actor.kind !== "system") throw new WorkspaceError("forbidden", "Only the workspace draws the small pictures of its files.");
        // The file as it is now, for nobody in particular: a file in Trash or a protected one shows none (EN2).
        const now = await documents.coverSource?.(context.workspace, id);
        const content = now && !now.inTrash && !now.protected ? imageDocument(now.snapshot) : undefined;
        // A later change asks for a picture of its own.
        if (!now || !content || now.revision !== revision) return { drawn: false };
        const part = isInline(content) ? undefined : await documents.partEntry?.(context.workspace, id, content.source.part);
        if (part && part.size > MAX_SENT_BYTES) return { drawn: false };
        const bytes = isInline(content) ? Buffer.from(content.source.data, "base64") : part && await read(part.key);
        if (!bytes) return { drawn: false };
        const preview = await thumbnail(bytes, content.source, content.transform, signal);
        return { drawn: await documents.keepPreview?.(callerOf(context), id, preview, revision) ?? false };
      },
    });
  }

  return { opened, kept, saved, withParts, onParts, sourceBytes, read, thumbnail, redraw };
}
export type ImageFiles = ReturnType<typeof imageFiles>;
