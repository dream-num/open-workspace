import type { JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { EXPORT_IMPORT_MAX_ARCHIVE_BYTES } from "./export-import.ts";
import type { FileView } from "./files.ts";
import type { StorageAlertLevel } from "./storage-quota.ts";

/*
 * Contracts shared between Drive server, Drive client and Copilot client for BP32
 * (DRV-BP-001 to DRV-BP-007):
 *   - PDF text extraction, grounded Q&A & summarization with page citations
 *   - Spoken audio summaries of PDFs (20/day allowance)
 *   - AI-assisted Drive organization with preview-before-apply confirmation (30/month allowance)
 *   - Shared-drive storage quota status, item/depth/member limits and governance policies
 *   - Cross-drive batch moves
 */

/** Google Workspace Business Plus shared-drive limits (defaults, configurable by organization). */
export const SHARED_DRIVE_DEFAULT_MAX_ITEMS = 400_000;
export const SHARED_DRIVE_DEFAULT_MAX_DEPTH = 20;
export const SHARED_DRIVE_DEFAULT_MAX_MEMBERS = 600;

/** Bounded PDF reading limits so untrusted or huge files cannot exhaust memory or model tokens. */
export const MAX_PDF_BYTES = 50 * 1024 * 1024;
export const MAX_PDF_PAGES = 200;
export const MAX_PDF_CHARS = 120_000;
export const MAX_PDF_QUESTION_CHARS = 2_000;
export const MAX_PDF_SPOKEN_CHARS = 3_500;
export const MAX_PDF_SPOKEN_AUDIO_BYTES = 10 * 1024 * 1024;

/** Bounded Drive AI organize plan limits. */
export const MAX_ORGANIZE_FILES = 50;
export const MAX_ORGANIZE_INSTRUCTIONS_CHARS = 2_000;
export const MAX_BATCH_MOVE_ITEMS = 100;
export const ORGANIZE_PLAN_TTL_MS = 60 * 60 * 1000;

/** Model uses & features owned by Drive for BP32. */
export const DRIVE_AI_USE = "drive.ai";
export const DRIVE_SPEECH_USE = "drive.speech";
export const DRIVE_AI_FEATURE = "drive.ai";
export const DRIVE_SPOKEN_PDF_FEATURE = "drive.spokenPdf";

export interface PdfPageText {
  page: number;
  text: string;
}

export interface PdfReadResult {
  file: {
    id: string;
    name: string;
    kind: string;
    pageCount: number;
  };
  pages: PdfPageText[];
  truncated: boolean;
  redacted?: boolean;
}

export interface PdfCitation {
  page: number;
  excerpt: string;
}

export interface PdfAskInput {
  id: string;
  question?: string;
  mode?: "ask" | "summarize";
  maxPages?: number;
  language?: string;
}

export interface PdfAskResult {
  file: {
    id: string;
    name: string;
    kind: string;
    pageCount: number;
  };
  mode: "ask" | "summarize";
  answer: string;
  citations: PdfCitation[];
  truncated?: boolean;
  notices?: string[];
}

export interface PdfSpokenInput {
  id: string;
  voice?: string;
  language?: string;
  saveToDrive?: boolean;
  folder?: string | null;
}

export interface PdfSpokenResult {
  file: {
    id: string;
    name: string;
    kind: string;
    pageCount: number;
  };
  summary: string;
  citations: PdfCitation[];
  mediaType: string;
  audio: string;
  bytes: number;
  savedFile?: FileView;
  notices?: string[];
}

export interface DriveOrganizeNewFolder {
  tempId: string;
  name: string;
  parentId: string | null;
}

export interface DriveOrganizeAction {
  fileId: string;
  fileName: string;
  currentParentId: string | null;
  targetFolderId?: string | null;
  targetFolderName?: string;
  targetNewFolderTempId?: string;
  labelId?: string;
  labelName?: string;
  reason: string;
}

export interface DriveOrganizeSkipped {
  fileId: string;
  fileName?: string;
  reason: string;
}

export interface DriveOrganizePreviewInput {
  fileIds?: string[];
  folderId?: string | null;
  instructions?: string;
  maxFiles?: number;
}

export interface DriveOrganizePlan {
  planId: string;
  summary: string;
  newFolders: DriveOrganizeNewFolder[];
  actions: DriveOrganizeAction[];
  skipped: DriveOrganizeSkipped[];
  expiresAt: number;
  notices?: string[];
}

export interface DriveOrganizeApplyInput {
  planId: string;
  confirm: boolean;
  selectedFileIds?: string[];
}

export interface DriveOrganizeApplyResult {
  planId: string;
  createdFolders: Array<{ tempId: string; id: string; name: string; parentId: string | null }>;
  moved: Array<{ fileId: string; fileName: string; targetFolderId: string | null }>;
  labeled: Array<{ fileId: string; fileName: string; labelId: string }>;
  skipped: DriveOrganizeSkipped[];
}

export interface SharedDriveStorageStatus {
  driveId: string;
  name: string;
  usedBytes: number;
  limitBytes: number | null;
  remainingBytes: number | null;
  percentUsed: number;
  status: StorageAlertLevel;
  remediation?: string;
  fileCount: number;
  trashedBytes: number;
  itemCount: number;
  maxItems: number;
  currentMaxDepth: number;
  maxDepth: number;
  memberCount: number;
  maxMembers: number;
}

export interface SharedDrivePolicy {
  allowSharedDriveCreation: boolean;
  allowPersonalMoveToSharedDrive: boolean;
  maxItems: number;
  maxDepth: number;
  maxMembers: number;
}

export interface DriveBatchMoveInput {
  ids: string[];
  folder: string | null;
}

export interface DriveBatchMoveResult {
  moved: FileView[];
  failed: Array<{ id: string; code: string; message: string }>;
}

/** Shared JSON schemas for capabilities & MCP/OpenAPI documentation. */
export const pdfCitationSchema: JsonSchema = {
  type: "object",
  required: ["page", "excerpt"],
  additionalProperties: false,
  properties: {
    page: { type: "integer", minimum: 1, description: "1-based page number in the PDF." },
    excerpt: { type: "string", description: "Short verbatim excerpt or heading from that page." },
  },
};

export const pdfFileMetaSchema: JsonSchema = {
  type: "object",
  required: ["id", "name", "kind", "pageCount"],
  additionalProperties: false,
  properties: {
    id: { type: "string" },
    name: { type: "string" },
    kind: { type: "string" },
    pageCount: { type: "integer", minimum: 0 },
  },
};

export const organizeNewFolderSchema: JsonSchema = {
  type: "object",
  required: ["tempId", "name", "parentId"],
  additionalProperties: false,
  properties: {
    tempId: { type: "string", minLength: 1 },
    name: { type: "string", minLength: 1 },
    parentId: { type: ["string", "null"] },
  },
};

export const organizeActionSchema: JsonSchema = {
  type: "object",
  required: ["fileId", "fileName", "currentParentId", "reason"],
  additionalProperties: false,
  properties: {
    fileId: { type: "string", minLength: 1 },
    fileName: { type: "string" },
    currentParentId: { type: ["string", "null"] },
    targetFolderId: { type: ["string", "null"] },
    targetFolderName: { type: "string" },
    targetNewFolderTempId: { type: "string" },
    labelId: { type: "string" },
    labelName: { type: "string" },
    reason: { type: "string" },
  },
};

export const organizeSkippedSchema: JsonSchema = {
  type: "object",
  required: ["fileId", "reason"],
  additionalProperties: false,
  properties: {
    fileId: { type: "string" },
    fileName: { type: "string" },
    reason: { type: "string" },
  },
};

export const sharedDriveStorageStatusSchema: JsonSchema = {
  type: "object",
  required: [
    "driveId", "name", "usedBytes", "limitBytes", "remainingBytes", "percentUsed", "status",
    "fileCount", "trashedBytes", "itemCount", "maxItems", "currentMaxDepth", "maxDepth", "memberCount", "maxMembers",
  ],
  additionalProperties: false,
  properties: {
    driveId: { type: "string" },
    name: { type: "string" },
    usedBytes: { type: "integer", minimum: 0 },
    limitBytes: { type: ["integer", "null"] },
    remainingBytes: { type: ["integer", "null"] },
    percentUsed: { type: "number", minimum: 0 },
    status: { enum: ["ok", "warning", "critical", "exceeded"] },
    remediation: { type: "string" },
    fileCount: { type: "integer", minimum: 0 },
    trashedBytes: { type: "integer", minimum: 0 },
    itemCount: { type: "integer", minimum: 0 },
    maxItems: { type: "integer", minimum: 1 },
    currentMaxDepth: { type: "integer", minimum: 0 },
    maxDepth: { type: "integer", minimum: 1 },
    memberCount: { type: "integer", minimum: 0 },
    maxMembers: { type: "integer", minimum: 1 },
  },
};

export const sharedDrivePolicySchema: JsonSchema = {
  type: "object",
  required: ["allowSharedDriveCreation", "allowPersonalMoveToSharedDrive", "maxItems", "maxDepth", "maxMembers"],
  additionalProperties: false,
  properties: {
    allowSharedDriveCreation: { type: "boolean" },
    allowPersonalMoveToSharedDrive: { type: "boolean" },
    maxItems: { type: "integer", minimum: 1 },
    maxDepth: { type: "integer", minimum: 1 },
    maxMembers: { type: "integer", minimum: 1 },
  },
};

/** Declared Drive AI events (W7 / BP32). Never include file text or audio bytes. */
export const driveAiEvents = {
  pdfSpokenCreated: {
    type: "drive.pdf.spoken.created",
    version: 1,
    resource: "drive.file",
    description: "A spoken audio summary was generated for a PDF file in Drive.",
    data: {
      type: "object",
      required: ["id", "name", "pageCount", "mediaType", "bytes"],
      additionalProperties: false,
      properties: {
        id: { type: "string" },
        name: { type: "string" },
        pageCount: { type: "integer", minimum: 0 },
        mediaType: { type: "string" },
        bytes: { type: "integer", minimum: 0 },
        audioFileId: { type: "string" },
      },
    },
  },
  organized: {
    type: "drive.ai.organized",
    version: 1,
    resource: "drive.file",
    description: "A user confirmed and applied an AI-suggested Drive organization plan.",
    data: {
      type: "object",
      required: ["planId", "movedCount", "createdFolderCount", "labeledCount"],
      additionalProperties: false,
      properties: {
        planId: { type: "string" },
        movedCount: { type: "integer", minimum: 0 },
        createdFolderCount: { type: "integer", minimum: 0 },
        labeledCount: { type: "integer", minimum: 0 },
      },
    },
  },
} as const satisfies Record<string, EventDefinition>;

/** Returns true if a Drive file entry represents a PDF (native PDF editor document or uploaded PDF). */
export function isPdfFile(file: { kind?: string; mediaType?: string; name?: string } | undefined | null): boolean {
  if (!file) return false;
  if (file.kind === "pdf") return true;
  if (file.kind !== "upload") return false;
  const type = file.mediaType?.split(";")[0]?.trim().toLowerCase();
  if (type === "application/pdf") return true;
  return (!type || type === "application/octet-stream") && Boolean(file.name && /\.pdf$/i.test(file.name));
}

const TEXT_MEDIA_TYPES = new Set([
  "application/markdown",
  "application/x-markdown",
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

/** Drive and the assistant must agree on which uploaded bytes a text read can return. */
export const TEXT_READ_LIMIT = 1024 * 1024;

export function readableTextUpload(name: string, type?: string): boolean {
  const mediaType = type?.split(";")[0].trim().toLowerCase();
  if (mediaType && mediaType !== "application/octet-stream") {
    return mediaType.startsWith("text/") || TEXT_MEDIA_TYPES.has(mediaType);
  }
  const dot = name.lastIndexOf(".");
  return dot > 0 && TEXT_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

export function markdownUpload(name: string, type?: string) {
  const mediaType = type?.split(";")[0].trim().toLowerCase();
  if (mediaType && ["text/markdown", "text/x-markdown", "application/markdown", "application/x-markdown"].includes(mediaType)) return true;
  return (!mediaType || mediaType === "application/octet-stream" || mediaType === "text/plain") && /\.(md|markdown)$/i.test(name);
}

export function ocrImageType(mediaType?: string) {
  const type = mediaType?.split(";")[0].trim().toLowerCase();
  if (type && ["image/png", "image/jpeg", "image/tiff", "image/bmp", "image/heif"].includes(type)) return type;
}

/** Maps a Drive attachment to the read capability Copilot should call on demand. */
export function attachmentReadCapability(att: { kind: string; name: string; mediaType?: string; size?: number }): string | undefined {
  if (att.kind === "doc" || att.kind === "smartdoc") return "office.doc.read";
  if (att.kind === "sheet") return "office.sheet.read";
  if (att.kind === "slide") return "office.slide.read";
  if (att.kind === "board") return "office.board.read";
  if (att.kind === "base") return "office.base.read";
  if (isPdfFile(att)) return "drive.pdf.read";
  if (att.kind !== "upload") return undefined;
  if (ocrImageType(att.mediaType)) return "drive.image.read";
  const type = att.mediaType?.split(";")[0].trim().toLowerCase();
  if (type === "application/zip" || type === "application/x-zip-compressed" ||
    ((!type || type === "application/octet-stream") && /\.zip$/i.test(att.name))) {
    return (att.size ?? 0) <= EXPORT_IMPORT_MAX_ARCHIVE_BYTES ? "drive.archive.read" : undefined;
  }
  if (readableTextUpload(att.name, att.mediaType) && (att.size === undefined || att.size <= TEXT_READ_LIMIT)) return "drive.file.read";
  return undefined;
}
