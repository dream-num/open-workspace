import { API } from "./api.ts";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Organization data export (Takeout) contracts (BP18; ADP-050): an administrator asks for an export of the
 * organization's data per app; it runs as a queued task on the worker and leaves a portable ZIP archive with a
 * SHA-256 manifest in the organization's storage, with audit records when it is asked for, done and downloaded.
 * Secrets, password hashes, OAuth secrets, TOTP secrets, session tokens and private keys are never included.
 */

/** The resource kind for organization data exports in grants, events and the audit. */
export const DATA_EXPORT_RESOURCE = "admin.export";

/** Default archive retention in days (matches Google Workspace Data Export's 30-day archive retention). */
export const DATA_EXPORT_DEFAULT_RETENTION_DAYS = 30;
/** Longest permitted archive retention in days. */
export const DATA_EXPORT_MAX_RETENTION_DAYS = 90;

/** Organization settings drawn by Admin › Security › Data export. */
export const dataExportSettingKeys = {
  retentionDays: "admin.dataExportRetentionDays",
  memberTakeoutAllowed: "admin.memberTakeoutAllowed",
} as const;

export const dataExportScopes = ["organization", "personal"] as const;
export type DataExportScope = typeof dataExportScopes[number];

/** Safe identifier format for an export job. */
export const DATA_EXPORT_ID = /^[A-Za-z0-9_-]{1,80}$/;

/** HTTP routes for downloading an organization or personal data export archive. */
export const dataExportRoutes = {
  downloadPattern: `${API}/admin/exports/:id/archive`,
  download: (id: string) => `${API}/admin/exports/${encodeURIComponent(id)}/archive`,
  personalDownloadPattern: `${API}/takeout/:id/archive`,
  personalDownload: (id: string) => `${API}/takeout/${encodeURIComponent(id)}/archive`,
} as const;

export const dataExportStatuses = ["queued", "running", "ready", "failed", "expired", "cancelled"] as const;
export type DataExportStatus = typeof dataExportStatuses[number];

export interface DataExportSource {
  id: string;
  name: string;
  description: string;
  module: string;
  enabled: boolean;
}

export interface DataExportManifestEntry {
  path: string;
  app: string;
  mediaType: string;
  size: number;
  sha256: string;
}

export interface DataExportManifest {
  formatVersion: 1;
  exportId: string;
  workspace: string;
  scope?: DataExportScope;
  requestedBy: { id: string; name: string };
  apps: string[];
  users?: string[];
  createdAt: number;
  completedAt: number;
  entries: DataExportManifestEntry[];
  totals: { files: number; bytes: number };
  notes: string[];
}

export interface DataExportJob {
  id: string;
  workspace: string;
  scope?: DataExportScope;
  status: DataExportStatus;
  apps: string[];
  users?: string[];
  requestedBy: { id: string; name: string };
  taskId?: string;
  createdAt: number;
  startedAt?: number;
  completedAt?: number;
  expiresAt?: number;
  archiveSize?: number;
  archiveSha256?: string;
  fileCount?: number;
  manifest?: DataExportManifest;
  downloadUrl?: string;
  error?: string;
}

/** Sanitizes a single path segment for inclusion in an archive without path traversal or control characters. */
export function sanitizeExportPathSegment(name: string, fallback = "item"): string {
  const cleaned = name
    .replaceAll(/[\\/\u0000-\u001f\u007f<>:"|?*]/g, "_")
    .replaceAll(/\.{2,}/g, "_")
    .trim()
    .replace(/^\.+|\.+$/g, "")
    .slice(0, 120);
  return cleaned || fallback;
}

const common = {
  version: 1, module: "admin", execution: "inline", openWorld: false, administrative: true,
  channels: ["http", "cli"], leftOut: administrationLeftOut,
} as const;

const personalCommon = {
  version: 1, module: "admin", execution: "inline", openWorld: false,
  channels: ["http", "mcp", "cli", "automation"],
} as const;

const exportIdSchema: JsonSchema = {
  type: "string", minLength: 1, maxLength: 80, pattern: DATA_EXPORT_ID.source,
  description: "The data export job id.",
};

const sourceSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name", "description", "module", "enabled"],
  properties: {
    id: { type: "string", description: "Stable app identifier to pass in admin.export.create, such as drive or chat." },
    name: { type: "string", description: "Human-readable name of the app." },
    description: { type: "string", description: "What data this app contributes to an export archive." },
    module: { type: "string", description: "The workspace module that supplies this exporter." },
    enabled: { type: "boolean", description: "Whether the app is currently turned on for this organization." },
  },
};

const manifestEntrySchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["path", "app", "mediaType", "size", "sha256"],
  properties: {
    path: { type: "string", description: "Relative path of this file inside the ZIP archive." },
    app: { type: "string", description: "App id that produced this entry." },
    mediaType: { type: "string", description: "Media type of the entry." },
    size: { type: "integer", minimum: 0, description: "Uncompressed byte length." },
    sha256: { type: "string", description: "Hex-encoded SHA-256 digest of the uncompressed entry bytes." },
  },
};

const manifestSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["formatVersion", "exportId", "workspace", "requestedBy", "apps", "createdAt", "completedAt", "entries", "totals", "notes"],
  properties: {
    formatVersion: { type: "integer", enum: [1] },
    exportId: { type: "string" },
    workspace: { type: "string" },
    scope: { type: "string", enum: [...dataExportScopes] },
    requestedBy: { type: "object", additionalProperties: false, required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } },
    apps: { type: "array", items: { type: "string" } },
    users: { type: "array", items: { type: "string" } },
    createdAt: { type: "number" },
    completedAt: { type: "number" },
    entries: { type: "array", items: manifestEntrySchema },
    totals: { type: "object", additionalProperties: false, required: ["files", "bytes"], properties: { files: { type: "integer" }, bytes: { type: "integer" } } },
    notes: { type: "array", items: { type: "string" } },
  },
};

const jobSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  required: ["id", "workspace", "status", "apps", "requestedBy", "createdAt"],
  properties: {
    id: exportIdSchema,
    workspace: { type: "string" },
    scope: { type: "string", enum: [...dataExportScopes] },
    status: { type: "string", enum: [...dataExportStatuses] },
    apps: { type: "array", items: { type: "string" } },
    users: { type: "array", items: { type: "string" } },
    requestedBy: { type: "object", additionalProperties: false, required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } },
    taskId: { type: "string" },
    createdAt: { type: "number" },
    startedAt: { type: "number" },
    completedAt: { type: "number" },
    expiresAt: { type: "number" },
    archiveSize: { type: "integer" },
    archiveSha256: { type: "string" },
    fileCount: { type: "integer" },
    manifest: manifestSchema,
    downloadUrl: { type: "string", description: "Authenticated relative URL to download the ZIP archive while the export is ready and unexpired." },
    error: { type: "string" },
  },
};

export const dataExportCapabilities = {
  sources: {
    ...common, id: "admin.export.sources", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: DATA_EXPORT_RESOURCE }],
    description: "Lists the apps registered on this server that can be included in an organization data export, and whether each is enabled for the caller's organization. For the organization's administrators.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "array", items: sourceSchema },
  },
  create: {
    ...common, id: "admin.export.create", kind: "command", effect: "external", openWorld: true, idempotent: false, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "export", resource: DATA_EXPORT_RESOURCE }],
    description: "Starts a queued organization data export job on the worker for the selected apps (or all enabled registered apps when `apps` is omitted), optionally narrowed to specific member user ids. Produces a portable ZIP archive with a SHA-256 manifest in organization storage and never includes secrets, password hashes, OAuth secrets, TOTP secrets, session tokens or private keys. Delegated apps and agents must confirm before starting an export; archives can only be downloaded in person by a signed-in administrator. For the organization's administrators.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        apps: { type: "array", minItems: 1, maxItems: 50, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 64 }, description: "App ids to export, such as [\"drive\", \"chat\"]. Omit to export all enabled registered apps." },
        users: { type: "array", minItems: 1, maxItems: 500, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 128 }, description: "Optional list of member user ids to scope the export to. Omit to export the entire organization." },
        retentionDays: { type: "integer", minimum: 1, maximum: DATA_EXPORT_MAX_RETENTION_DAYS, description: "How many days to keep the finished archive before it expires. Defaults to admin.dataExportRetentionDays (30 days)." },
        expectedWorkspace: { type: "string", minLength: 1, maxLength: 128, description: "The organization shown when the page was loaded." },
      },
    },
    output: jobSchema,
  },
  list: {
    ...common, id: "admin.export.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: DATA_EXPORT_RESOURCE }],
    description: "Lists the organization's data export jobs, newest first, with their status, apps, expiry and download link when ready. For the organization's administrators.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        status: { type: "string", enum: [...dataExportStatuses], description: "Filter exports by status." },
        scope: { type: "string", enum: [...dataExportScopes], description: "Optional filter for organization or personal Takeout exports." },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Maximum number of export jobs to return (default 50)." },
      },
    },
    output: { type: "array", items: jobSchema },
  },
  get: {
    ...common, id: "admin.export.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: DATA_EXPORT_RESOURCE }],
    description: "Reads one organization data export job by id, including its manifest with per-file SHA-256 checksums and its authenticated download URL while ready and unexpired. For the organization's administrators.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: exportIdSchema } },
    output: jobSchema,
  },
  cancel: {
    ...common, id: "admin.export.cancel", kind: "command", effect: "write", idempotent: true, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "cancel", resource: DATA_EXPORT_RESOURCE }],
    description: "Cancels a queued or running organization data export job and its background worker task. For the organization's administrators.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: exportIdSchema } },
    output: jobSchema,
  },
  delete: {
    ...common, id: "admin.export.delete", kind: "command", effect: "destructive", idempotent: true, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "delete", resource: DATA_EXPORT_RESOURCE }],
    description: "Deletes a finished, failed, expired or cancelled organization data export job and permanently removes its archive from storage. For the organization's administrators.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: exportIdSchema } },
    output: { type: "object", additionalProperties: false, required: ["deleted"], properties: { deleted: exportIdSchema } },
  },
  personalSources: {
    ...personalCommon, id: "admin.export.personal.sources", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: DATA_EXPORT_RESOURCE }],
    description: "Lists the apps available for a member's own personal Takeout export in the current organization, excluding administrative sources, and whether each app is enabled.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "array", items: sourceSchema },
  },
  personalCreate: {
    ...personalCommon, id: "admin.export.personal.create", kind: "command", effect: "external", openWorld: true, idempotent: false, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "export", resource: DATA_EXPORT_RESOURCE }],
    description: "Starts a queued personal Takeout data export job for the signed-in member's own data across the selected enabled apps when allowed by admin.memberTakeoutAllowed. Always scoped strictly to the caller's own user id and audited in Admin › Reporting › Audit and investigation.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        apps: { type: "array", minItems: 1, maxItems: 50, uniqueItems: true, items: { type: "string", minLength: 1, maxLength: 64 }, description: "App ids to export for the member's own data (excluding admin). Omit to export all enabled personal apps." },
        retentionDays: { type: "integer", minimum: 1, maximum: DATA_EXPORT_MAX_RETENTION_DAYS, description: "Optional days to retain the finished personal archive before expiry." },
      },
    },
    output: jobSchema,
  },
  personalList: {
    ...personalCommon, id: "admin.export.personal.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: DATA_EXPORT_RESOURCE }],
    description: "Lists the signed-in member's own personal Takeout data export jobs in the current organization, newest first, with their status, apps, expiry and download link when ready.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        status: { type: "string", enum: [...dataExportStatuses], description: "Filter personal exports by status." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum number of personal export jobs to return (default 50)." },
      },
    },
    output: { type: "array", items: jobSchema },
  },
  personalGet: {
    ...personalCommon, id: "admin.export.personal.get", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: DATA_EXPORT_RESOURCE }],
    description: "Reads one of the signed-in member's own personal Takeout export jobs by id, including its manifest and authenticated personal download URL while ready and unexpired.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: exportIdSchema } },
    output: jobSchema,
  },
  personalCancel: {
    ...personalCommon, id: "admin.export.personal.cancel", kind: "command", effect: "write", idempotent: true, audited: true, requires: { scopes: ["write"] },
    acts: [{ act: "cancel", resource: DATA_EXPORT_RESOURCE }],
    description: "Cancels one of the signed-in member's own queued or running personal Takeout data export jobs and its background worker task.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: exportIdSchema } },
    output: jobSchema,
  },
} satisfies Record<string, CapabilityDefinition>;

export const dataExportEvents = {
  requested: {
    type: "admin.export.requested", version: 1, resource: DATA_EXPORT_RESOURCE,
    description: "An administrator requested an organization data export.",
    data: {
      type: "object", additionalProperties: false, required: ["id", "apps", "requestedBy"],
      properties: {
        id: exportIdSchema,
        apps: { type: "array", items: { type: "string" } },
        users: { type: "array", items: { type: "string" } },
        taskId: { type: "string" },
        requestedBy: { type: "string" },
      },
    },
  },
  completed: {
    type: "admin.export.completed", version: 1, resource: DATA_EXPORT_RESOURCE,
    description: "A queued organization data export finished on the worker and its archive is ready in organization storage.",
    data: {
      type: "object", additionalProperties: false, required: ["id", "apps", "fileCount", "archiveSize", "archiveSha256", "expiresAt"],
      properties: {
        id: exportIdSchema,
        apps: { type: "array", items: { type: "string" } },
        fileCount: { type: "integer" },
        archiveSize: { type: "integer" },
        archiveSha256: { type: "string" },
        expiresAt: { type: "number" },
      },
    },
  },
  failed: {
    type: "admin.export.failed", version: 1, resource: DATA_EXPORT_RESOURCE,
    description: "An organization data export failed or was cancelled before finishing.",
    data: {
      type: "object", additionalProperties: false, required: ["id", "status"],
      properties: {
        id: exportIdSchema,
        status: { type: "string", enum: ["failed", "cancelled"] },
        error: { type: "string" },
      },
    },
  },
  downloaded: {
    type: "admin.export.downloaded", version: 1, resource: DATA_EXPORT_RESOURCE,
    description: "An administrator downloaded an organization data export archive.",
    data: {
      type: "object", additionalProperties: false, required: ["id", "actorId", "archiveSha256"],
      properties: {
        id: exportIdSchema,
        actorId: { type: "string" },
        archiveSha256: { type: "string" },
      },
    },
  },
  deleted: {
    type: "admin.export.deleted", version: 1, resource: DATA_EXPORT_RESOURCE,
    description: "An administrator deleted an organization data export and removed its archive from storage.",
    data: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: { id: exportIdSchema },
    },
  },
  expired: {
    type: "admin.export.expired", version: 1, resource: DATA_EXPORT_RESOURCE,
    description: "A data export archive reached its retention expiry window and its stored archive blob was removed.",
    data: {
      type: "object", additionalProperties: false, required: ["id", "scope", "apps"],
      properties: {
        id: exportIdSchema,
        scope: { type: "string", enum: [...dataExportScopes], description: "Whether the expired export was organization-wide or personal." },
        apps: { type: "array", items: { type: "string" }, description: "Apps that were included in the expired export." },
      },
    },
  },
} satisfies Record<string, EventDefinition>;
