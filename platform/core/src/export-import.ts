import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * File-based export importers (BP53): moving in from Google Takeout, Feishu, DingTalk, or generic folders/files
 * (`.zip`, `.ics`, `.vcf`, `.csv`, `.xlsx`, Office documents and ordinary files) using 100% file-based imports with
 * zero external account connections.
 *
 * Every import follows a two-step workflow:
 *   1. Dry-run preview (`admin.import.preview`): inspects the archive or file batch without writing any Drive,
 *      Calendar or Contacts data, checks BP26 pooled storage quotas, explicitly excludes chat history, and persists
 *      an item-by-item plan showing what will import, where it goes, and what will be skipped with exact reasons.
 *   2. Queued background execution (`admin.import.start`): requires explicit confirmation of the previewed plan
 *      (bound to `(workspaceId, actorId)` with atomic CAS), executes on the worker queue, enforces BP26 quota
 *      before every file write, and records a per-item completion report (`succeeded`, `skipped`, `failed`).
 *
 * Members import into their own account; organization administrators may specify `targetUserId` (active member of
 * the same organization) with full audit logging.
 */

/** The resource kind for export import jobs in grants, events and the audit log. */
export const EXPORT_IMPORT_RESOURCE = "admin.import";

/** Safe identifier format for an import job. */
export const EXPORT_IMPORT_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** Security & resource bounds for archive/file export imports. */
export const EXPORT_IMPORT_MAX_ARCHIVE_BYTES = 32 * 1024 * 1024; // 32 MiB uploaded archive
export const EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024; // 128 MiB cumulative uncompressed
export const EXPORT_IMPORT_MAX_SINGLE_FILE_BYTES = 32 * 1024 * 1024; // 32 MiB single extracted file
export const EXPORT_IMPORT_MAX_ENTRIES = 2_000;
export const EXPORT_IMPORT_MAX_COMPRESSION_RATIO = 100;
export const EXPORT_IMPORT_MAX_ICS_BYTES = 10 * 1024 * 1024; // 10 MiB per .ics file
export const EXPORT_IMPORT_MAX_ICS_EVENTS = 5_000;
export const EXPORT_IMPORT_MAX_VCARD_BYTES = 10 * 1024 * 1024;
export const EXPORT_IMPORT_MAX_CONTACTS_PER_FILE = 2_000;
/** Default lifetime of an unconfirmed dry-run preview and its staged payload blob (24 hours). */
export const EXPORT_IMPORT_PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;
/** Maximum simultaneous active (unexpired, unconfirmed) dry-run previews per user per organization. */
export const EXPORT_IMPORT_MAX_ACTIVE_PREVIEWS_PER_USER = 5;

export const exportImportSources = ["auto", "google_takeout", "feishu", "dingtalk", "files"] as const;
export type ExportImportSource = typeof exportImportSources[number];

export const exportImportDetectedSources = ["google_takeout", "feishu", "dingtalk", "files"] as const;
export type ExportImportDetectedSource = typeof exportImportDetectedSources[number];

export const exportImportStatuses = [
  "preview",
  "queued",
  "running",
  "completed",
  "completed_with_errors",
  "failed",
  "cancelled",
  "expired",
] as const;
export type ExportImportStatus = typeof exportImportStatuses[number];

export const exportImportItemKinds = [
  "drive_file",
  "calendar_ics",
  "contacts_vcard",
  "contacts_table",
  "chat_history",
  "unsupported",
  "invalid",
] as const;
export type ExportImportItemKind = typeof exportImportItemKinds[number];

export const exportImportItemStatuses = [
  "will_import",
  "will_skip",
  "succeeded",
  "skipped",
  "failed",
] as const;
export type ExportImportItemStatus = typeof exportImportItemStatuses[number];

export const exportImportTargetApps = ["drive", "calendar", "contacts", "none"] as const;
export type ExportImportTargetApp = typeof exportImportTargetApps[number];

export interface ExportImportItem {
  id: string;
  jobId: string;
  index: number;
  sourcePath: string;
  kind: ExportImportItemKind;
  targetApp: ExportImportTargetApp;
  targetPath?: string;
  targetKind?: string;
  mediaType?: string;
  sizeBytes: number;
  estimatedCount: number;
  status: ExportImportItemStatus;
  reason?: string;
  createdId?: string;
  createdCount?: number;
  skippedCount?: number;
  failedCount?: number;
}

export interface ExportImportCounts {
  totalItems: number;
  willImport: number;
  willSkip: number;
  driveFiles: number;
  calendarFiles: number;
  calendarEvents: number;
  contactFiles: number;
  contacts: number;
  chatSkipped: number;
  succeeded: number;
  skipped: number;
  failed: number;
  importedRecords: number;
  skippedRecords: number;
  estimatedDriveBytes: number;
}

export interface ExportImportQuotaCheck {
  allowed: boolean;
  estimatedBytes: number;
  remainingBytes?: number;
  reason?: string;
}

export interface ExportImportJob {
  id: string;
  workspace: string;
  sourceRequested: ExportImportSource;
  sourceDetected: ExportImportDetectedSource;
  archiveName: string;
  status: ExportImportStatus;
  requestedBy: { id: string; name: string };
  targetUser: { id: string; name: string };
  destinationFolderId?: string | null;
  destinationFolderName?: string;
  calendarId?: string;
  convertOffice: boolean;
  taskId?: string;
  counts: ExportImportCounts;
  warnings: string[];
  quotaCheck?: ExportImportQuotaCheck;
  items?: ExportImportItem[];
  createdAt: number;
  expiresAt?: number;
  startedAt?: number;
  completedAt?: number;
  error?: string;
}

export interface ExportImportFileInput {
  path: string;
  contentBase64: string;
  mediaType?: string;
  /** Optional explicit hint to route a `.csv`/`.xlsx` table to Contacts rather than Drive. */
  hint?: "auto" | "contacts" | "calendar" | "drive";
}

export function emptyExportImportCounts(): ExportImportCounts {
  return {
    totalItems: 0,
    willImport: 0,
    willSkip: 0,
    driveFiles: 0,
    calendarFiles: 0,
    calendarEvents: 0,
    contactFiles: 0,
    contacts: 0,
    chatSkipped: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    importedRecords: 0,
    skippedRecords: 0,
    estimatedDriveBytes: 0,
  };
}

const common = {
  version: 1,
  module: "admin",
  execution: "inline",
  openWorld: false,
  channels: ["http", "mcp", "cli", "automation"],
} as const;

const importIdSchema: JsonSchema = {
  type: "string",
  minLength: 1,
  maxLength: 80,
  pattern: EXPORT_IMPORT_ID.source,
  description: "The export import job id.",
};

const personSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "name"],
  properties: {
    id: { type: "string", description: "User id." },
    name: { type: "string", description: "Display name." },
  },
};

const itemSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "jobId", "index", "sourcePath", "kind", "targetApp", "sizeBytes", "estimatedCount", "status"],
  properties: {
    id: { type: "string", description: "Stable item id within the import job." },
    jobId: importIdSchema,
    index: { type: "integer", minimum: 0, description: "Zero-based item index in the archive." },
    sourcePath: { type: "string", description: "Sanitized relative source path inside the archive or file batch." },
    kind: { type: "string", enum: [...exportImportItemKinds], description: "Detected content classification." },
    targetApp: { type: "string", enum: [...exportImportTargetApps], description: "Target Open Workspace app, or none when skipped." },
    targetPath: { type: "string", description: "Destination path in Drive or destination label in Calendar/Contacts." },
    targetKind: { type: "string", description: "Target Drive file kind (doc, sheet, slide, upload) or record type (events, contacts)." },
    mediaType: { type: "string", description: "Detected MIME media type." },
    sizeBytes: { type: "integer", minimum: 0, description: "Uncompressed size in bytes." },
    estimatedCount: { type: "integer", minimum: 0, description: "Estimated number of files, calendar events, or contacts." },
    status: { type: "string", enum: [...exportImportItemStatuses], description: "Dry-run plan status or post-execution outcome." },
    reason: { type: "string", description: "Exact explanation when skipped, failed, or partially deduplicated." },
    createdId: { type: "string", description: "Primary created Drive file id or first created event/contact id." },
    createdCount: { type: "integer", minimum: 0, description: "Number of records created during execution." },
    skippedCount: { type: "integer", minimum: 0, description: "Number of duplicate or excluded records skipped during execution." },
    failedCount: { type: "integer", minimum: 0, description: "Number of records that failed during execution." },
  },
};

const countsSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "totalItems", "willImport", "willSkip", "driveFiles", "calendarFiles", "calendarEvents",
    "contactFiles", "contacts", "chatSkipped", "succeeded", "skipped", "failed",
    "importedRecords", "skippedRecords", "estimatedDriveBytes",
  ],
  properties: {
    totalItems: { type: "integer", minimum: 0 },
    willImport: { type: "integer", minimum: 0 },
    willSkip: { type: "integer", minimum: 0 },
    driveFiles: { type: "integer", minimum: 0 },
    calendarFiles: { type: "integer", minimum: 0 },
    calendarEvents: { type: "integer", minimum: 0 },
    contactFiles: { type: "integer", minimum: 0 },
    contacts: { type: "integer", minimum: 0 },
    chatSkipped: { type: "integer", minimum: 0 },
    succeeded: { type: "integer", minimum: 0 },
    skipped: { type: "integer", minimum: 0 },
    failed: { type: "integer", minimum: 0 },
    importedRecords: { type: "integer", minimum: 0 },
    skippedRecords: { type: "integer", minimum: 0 },
    estimatedDriveBytes: { type: "integer", minimum: 0 },
  },
};

const quotaCheckSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["allowed", "estimatedBytes"],
  properties: {
    allowed: { type: "boolean" },
    estimatedBytes: { type: "integer", minimum: 0 },
    remainingBytes: { type: "integer", minimum: 0 },
    reason: { type: "string" },
  },
};

const jobSchema: JsonSchema = {
  type: "object",
  additionalProperties: false,
  required: [
    "id", "workspace", "sourceRequested", "sourceDetected", "archiveName",
    "status", "requestedBy", "targetUser", "convertOffice", "counts", "warnings", "createdAt",
  ],
  properties: {
    id: importIdSchema,
    workspace: { type: "string" },
    sourceRequested: { type: "string", enum: [...exportImportSources] },
    sourceDetected: { type: "string", enum: [...exportImportDetectedSources] },
    archiveName: { type: "string" },
    status: { type: "string", enum: [...exportImportStatuses] },
    requestedBy: personSchema,
    targetUser: personSchema,
    destinationFolderId: { type: ["string", "null"] },
    destinationFolderName: { type: "string" },
    calendarId: { type: "string" },
    convertOffice: { type: "boolean" },
    taskId: { type: "string" },
    counts: countsSchema,
    warnings: { type: "array", items: { type: "string" } },
    quotaCheck: quotaCheckSchema,
    items: { type: "array", items: itemSchema },
    createdAt: { type: "number" },
    expiresAt: { type: "number" },
    startedAt: { type: "number" },
    completedAt: { type: "number" },
    error: { type: "string" },
  },
};

export const exportImportCapabilities = {
  preview: {
    ...common,
    id: "admin.import.preview",
    kind: "command",
    effect: "write",
    idempotent: false,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "preview", resource: EXPORT_IMPORT_RESOURCE }],
    description: "Inspects an uploaded export archive (.zip) or batch of files from Google Takeout, Feishu, DingTalk, or generic folders (.ics, .vcf, .csv, .xlsx, Office and ordinary files) in dry-run mode. Writes zero Drive, Calendar, or Contacts data, enforces zip-slip and zip-bomb limits, checks storage quotas before any write, explicitly skips chat history, and returns a persisted preview plan detailing every item that will import or be skipped with its exact reason. Members preview for themselves; organization administrators may specify targetUserId for an active member.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        source: {
          type: "string",
          enum: [...exportImportSources],
          description: "Export source format (auto, google_takeout, feishu, dingtalk, or files). Defaults to auto.",
        },
        archiveName: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Display name of the uploaded archive or batch (e.g. Takeout.zip or feishu-export.zip).",
        },
        archiveBase64: {
          type: "string",
          minLength: 1,
          description: "Base64-encoded bytes of a standard .zip export archive (max 32 MiB).",
        },
        files: {
          type: "array",
          minItems: 1,
          maxItems: EXPORT_IMPORT_MAX_ENTRIES,
          description: "Alternative to archiveBase64: an array of individual files with relative paths and base64 content.",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["path", "contentBase64"],
            properties: {
              path: { type: "string", minLength: 1, maxLength: 500, description: "Relative path of the file (e.g. Docs/Q4.docx or events.ics)." },
              contentBase64: { type: "string", description: "Base64-encoded file bytes." },
              mediaType: { type: "string", maxLength: 200, description: "Optional MIME type." },
              hint: { type: "string", enum: ["auto", "contacts", "calendar", "drive"], description: "Optional routing hint for CSV/XLSX files." },
            },
          },
        },
        targetUserId: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Active organization member user id to import into. Regular members may only target themselves; organization administrators may target any active non-guest member.",
        },
        destinationFolderId: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Optional existing Drive folder id in the target user's Drive where imported files will be placed.",
        },
        destinationFolderName: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Optional root folder name to create in the target user's Drive for imported files (ignored if destinationFolderId is provided).",
        },
        calendarId: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Optional target calendar id (defaults to the target user's primary calendar).",
        },
        convertOffice: {
          type: "boolean",
          description: "Whether to register imported .docx/.xlsx/.pptx files for Open Workspace native Office editors (default true).",
        },
      },
    },
    output: jobSchema,
  },
  start: {
    ...common,
    id: "admin.import.start",
    kind: "command",
    effect: "write",
    idempotent: false,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "import", resource: EXPORT_IMPORT_RESOURCE }],
    description: "Confirms a previously previewed export import job and enqueues it onto the background worker queue for execution into Drive, Calendar, and Contacts. Bound strictly to the previewing actor and workspace with atomic status transition so previews cannot be replayed or hijacked. Enforces storage quotas before every Drive file write and records a full per-item report and audit trail.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: importIdSchema,
      },
    },
    output: jobSchema,
  },
  get: {
    ...common,
    id: "admin.import.get",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: EXPORT_IMPORT_RESOURCE }],
    description: "Reads one export import job by id, including its dry-run preview plan, live queued/running progress, summary counts, storage quota check, and per-item completion report (succeeded, skipped, failed with exact reasons and created resource ids).",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: importIdSchema,
      },
    },
    output: jobSchema,
  },
  list: {
    ...common,
    id: "admin.import.list",
    kind: "query",
    effect: "none",
    idempotent: true,
    requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: EXPORT_IMPORT_RESOURCE }],
    description: "Lists export import jobs in the caller's organization, newest first, with detected source, target user, status, and item counts. Members see their own import jobs; organization administrators see all organization import jobs and may filter by targetUserId or status.",
    input: {
      type: "object",
      additionalProperties: false,
      properties: {
        targetUserId: { type: "string", minLength: 1, maxLength: 128, description: "Optional filter by target member user id (organization administrators)." },
        status: { type: "string", enum: [...exportImportStatuses], description: "Optional filter by import job status." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of jobs to return (default 50)." },
      },
    },
    output: { type: "array", items: jobSchema },
  },
  cancel: {
    ...common,
    id: "admin.import.cancel",
    kind: "command",
    effect: "write",
    idempotent: true,
    audited: true,
    requires: { scopes: ["write"] },
    acts: [{ act: "cancel", resource: EXPORT_IMPORT_RESOURCE }],
    description: "Cancels a previewed, queued, or running export import job, stops its background worker task if queued or running, deletes its staged archive payload from temporary storage, and records the cancellation in the organization audit log.",
    input: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: importIdSchema,
      },
    },
    output: jobSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

export const exportImportEvents = {
  previewed: {
    type: "admin.import.previewed",
    version: 1,
    resource: EXPORT_IMPORT_RESOURCE,
    description: "A dry-run preview of an export archive import completed without writing user data.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "sourceDetected", "requestedBy", "targetUserId", "willImport", "willSkip"],
      properties: {
        id: importIdSchema,
        sourceDetected: { type: "string", enum: [...exportImportDetectedSources] },
        requestedBy: { type: "string" },
        targetUserId: { type: "string" },
        willImport: { type: "integer", minimum: 0 },
        willSkip: { type: "integer", minimum: 0 },
      },
    },
  },
  started: {
    type: "admin.import.started",
    version: 1,
    resource: EXPORT_IMPORT_RESOURCE,
    description: "A previewed export import job was confirmed and queued for background execution.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "sourceDetected", "requestedBy", "targetUserId"],
      properties: {
        id: importIdSchema,
        sourceDetected: { type: "string", enum: [...exportImportDetectedSources] },
        requestedBy: { type: "string" },
        targetUserId: { type: "string" },
        taskId: { type: "string" },
      },
    },
  },
  completed: {
    type: "admin.import.completed",
    version: 1,
    resource: EXPORT_IMPORT_RESOURCE,
    description: "A queued export import job finished executing and recorded its per-item report.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "status", "sourceDetected", "targetUserId", "succeeded", "skipped", "failed"],
      properties: {
        id: importIdSchema,
        status: { type: "string", enum: ["completed", "completed_with_errors"] },
        sourceDetected: { type: "string", enum: [...exportImportDetectedSources] },
        targetUserId: { type: "string" },
        succeeded: { type: "integer", minimum: 0 },
        skipped: { type: "integer", minimum: 0 },
        failed: { type: "integer", minimum: 0 },
      },
    },
  },
  failed: {
    type: "admin.import.failed",
    version: 1,
    resource: EXPORT_IMPORT_RESOURCE,
    description: "A queued export import job failed before completing.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "targetUserId"],
      properties: {
        id: importIdSchema,
        targetUserId: { type: "string" },
        error: { type: "string" },
      },
    },
  },
  cancelled: {
    type: "admin.import.cancelled",
    version: 1,
    resource: EXPORT_IMPORT_RESOURCE,
    description: "A previewed, queued, or running export import job was cancelled.",
    data: {
      type: "object",
      additionalProperties: false,
      required: ["id", "targetUserId"],
      properties: {
        id: importIdSchema,
        targetUserId: { type: "string" },
      },
    },
  },
} satisfies Record<string, EventDefinition>;
