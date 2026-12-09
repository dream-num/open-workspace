import { hasLinks, type ChatMessage, type Mention, type SearchMessageType } from "@open-workspace/chat-contracts";
import type { Documents } from "@open-workspace/server-core/documents";
import type { StoredMessage } from "./repository.ts";

/*
 * Message content classification for type-filtered search (CHAT-070, CHAT-153).
 * Uses the canonical `hasLinks` parser from `@open-workspace/chat-contracts` so link classification
 * matches message rendering exactly, and classifies Drive attachments as image, video, or file
 * using the same media-type and extension rules as the client upload viewer.
 */

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "avif", "bmp", "ico", "svg"]);
const VIDEO_EXTENSIONS = new Set(["mp4", "webm", "mov", "m4v", "ogv"]);

export interface FileClassificationMeta {
  kind?: string;
  name?: string;
  mediaType?: string;
}

export interface MessageClassification {
  hasImage: boolean;
  hasVideo: boolean;
  hasLink: boolean;
  hasFile: boolean;
}

function fileExtension(name: string | undefined): string {
  if (!name) return "";
  const match = /\.([^.\\/]+)$/.exec(name);
  return match ? match[1].toLowerCase() : "";
}

/** Classifies one Drive attachment metadata record into image, video, or generic file. */
export function classifyFileKind(file: FileClassificationMeta | undefined): "image" | "video" | "file" {
  if (!file) return "file";
  // Native Workspace documents (sheets, docs, slides, etc.) are always files, never image/video.
  if (file.kind && file.kind !== "upload") return "file";
  const mediaType = (file.mediaType ?? "").toLowerCase().split(";")[0].trim();
  const ext = fileExtension(file.name);
  if (mediaType.startsWith("image/") || IMAGE_EXTENSIONS.has(ext)) return "image";
  if (mediaType.startsWith("video/") || VIDEO_EXTENSIONS.has(ext)) return "video";
  return "file";
}

/** Resolves Drive metadata for a batch of file IDs outside any Chat database transaction. */
export async function resolveFileMeta(
  documents: Documents | undefined,
  workspace: string,
  fileIds: readonly string[],
): Promise<Map<string, FileClassificationMeta>> {
  const meta = new Map<string, FileClassificationMeta>();
  if (!documents || !fileIds.length) return meta;
  const unique = [...new Set(fileIds)];
  const entries = await Promise.all(unique.map((id) => documents.entry(workspace, id).catch(() => undefined)));
  for (let index = 0; index < unique.length; index++) {
    const entry = entries[index];
    if (entry) {
      meta.set(unique[index], {
        kind: entry.kind,
        name: entry.name,
        ...(entry.mediaType ? { mediaType: entry.mediaType } : {}),
      });
    }
  }
  return meta;
}

/** Classifies a message's text and attachments into structured search flags. */
export function classifyMessageContent(
  input: { text: string; mentions?: Mention[]; everyone?: boolean; files: readonly string[] },
  fileMeta: ReadonlyMap<string, FileClassificationMeta> = new Map(),
): MessageClassification {
  let hasImage = false;
  let hasVideo = false;
  let hasFile = false;
  for (const fileId of input.files) {
    const kind = classifyFileKind(fileMeta.get(fileId));
    if (kind === "image") hasImage = true;
    else if (kind === "video") hasVideo = true;
    else hasFile = true;
  }
  const hasLink = hasLinks(input.text, input.mentions ?? [], Boolean(input.everyone));
  return { hasImage, hasVideo, hasLink, hasFile };
}

/**
 * Fast stored-row pre-filter for classified messages.
 * Returns `true` when the row is unclassified (caller falls back to live classification) or matches `type`.
 */
export function storedMatchesType(message: StoredMessage, type: SearchMessageType): boolean {
  if (message.classifiedAt === undefined) return true;
  switch (type) {
    case "image": return Boolean(message.hasImage);
    case "video": return Boolean(message.hasVideo);
    case "link": return Boolean(message.hasLink);
    case "file": return Boolean(message.hasFile);
    case "text": return !message.hasImage && !message.hasVideo && !message.hasFile && !message.voice;
  }
}

/**
 * Per-reader live classification check on a hydrated `ChatMessage`.
 * For `image`, `video`, and `file`, only attachment cards resolved as `state === "ok"` for this reader count,
 * so unauthorized readers never learn about restricted, trashed, or deleted attachments (CHAT-153).
 */
export function viewMatchesType(view: ChatMessage, type: SearchMessageType): boolean {
  if (view.removed || view.unavailable || view.notice) return false;
  switch (type) {
    case "image":
      return view.files.some((card) => card.state === "ok" && classifyFileKind(card) === "image");
    case "video":
      return view.files.some((card) => card.state === "ok" && classifyFileKind(card) === "video");
    case "file":
      return view.files.some((card) => card.state === "ok" && classifyFileKind(card) === "file");
    case "link":
      return hasLinks(view.text, view.mentions, view.everyone);
    case "text":
      return !view.voice && view.files.length === 0 && (!view.meeting || Boolean(view.text.trim()));
  }
}
