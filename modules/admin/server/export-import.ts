import { createHash, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  EXPORT_IMPORT_ID,
  EXPORT_IMPORT_MAX_ACTIVE_PREVIEWS_PER_USER,
  EXPORT_IMPORT_MAX_ARCHIVE_BYTES,
  EXPORT_IMPORT_MAX_ENTRIES,
  EXPORT_IMPORT_MAX_SINGLE_FILE_BYTES,
  EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES,
  EXPORT_IMPORT_PREVIEW_TTL_MS,
  EXPORT_IMPORT_RESOURCE,
  exportImportCapabilities,
  exportImportEvents,
  type ExportImportFileInput,
  type ExportImportItem,
  type ExportImportJob,
  type ExportImportSource,
  type ExportImportStatus,
} from "@open-workspace/core/export-import";
import { administers } from "@open-workspace/core/organization";
import { noteAudit, type AuditRepository } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { createZipArchive } from "@open-workspace/server-core/data-export";
import type { Events } from "@open-workspace/server-core/events";
import {
  classifyImportBundle,
  defaultDestinationFolderName,
  extensionOf,
  type BundleEntry,
} from "@open-workspace/server-core/export-import/classify";
import { parseCsvRows } from "@open-workspace/server-core/export-import/contacts-table";
import type {
  CalendarImportPort,
  ContactsImportPort,
  DriveImportPort,
} from "@open-workspace/server-core/export-import/ports";
import type {
  ExportImportRepository,
  StoredExportImportJob,
} from "@open-workspace/server-core/export-import/repository";
import { readXlsxRows } from "@open-workspace/server-core/export-import/xlsx";
import { readArchiveSafely, sanitizeRelativeImportPath } from "@open-workspace/server-core/export-import/zip";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { StorageQuotaPort } from "@open-workspace/server-core/storage-quota";
import type { Tasks } from "@open-workspace/server-core/tasks";

/*
 * File-based export importer orchestrator (BP53):
 *   1. Dry-run preview (`admin.import.preview`): validates & classifies Google Takeout, Feishu, DingTalk,
 *      or generic folders/files, checks BP26 pooled storage quota before any write, explicitly skips chat
 *      history, stages only `will_import` payloads in BLOB_STORAGE (`imports`), and persists the plan.
 *   2. Queued execution (`admin.import.start`): requires atomic CAS confirmation bound strictly to
 *      `(workspaceId, actorId)`, executes on the `imports` background worker queue via cross-module ports
 *      (`DRIVE_IMPORT_PORT`, `CALENDAR_IMPORT_PORT`, `CONTACTS_IMPORT_PORT`), enforces BP26 quota on every
 *      Drive write, cleans up staged blobs, and records a structured per-item report and audit trail.
 */

export const EXPORT_IMPORT_QUEUE = "imports";
export const EXPORT_IMPORT_TASK = "admin.export_import.run";

const BASE64_RE = /^[A-Za-z0-9+/\s]*={0,2}\s*$/;

function isOrgAdmin(context: ExecutionContext): boolean {
  return administers(context.role) || context.scopes.includes("admin");
}

function requireActiveMemberCaller(context: ExecutionContext): void {
  if (context.actor.kind !== "person" || context.role === "guest") {
    throw new WorkspaceError("forbidden", "Only active non-guest organization members can preview or run export imports.");
  }
}

/** Hides export-import tools from service accounts and guests in MCP tools/list while refusing HTTP calls with 403. */
function memberImportAvailability(context: ExecutionContext) {
  if (context.actor.kind !== "person" || context.role === "guest") {
    return {
      state: "not_enabled" as const,
      reason: "Only active non-guest organization members can preview or run export imports.",
    };
  }
  return { state: "ready" as const };
}

function publicJob(stored: StoredExportImportJob): ExportImportJob {
  const { payloadKey: _internal, ...rest } = stored;
  return rest;
}

function payloadKeyFor(workspace: string, jobId: string): string {
  const orgHash = createHash("sha256").update(workspace).digest("hex").slice(0, 16);
  return `import-${orgHash}-${jobId}.zip`;
}

function decodeBase64Strict(raw: string, label: string, maxBytes: number): Buffer {
  if (typeof raw !== "string") {
    throw new WorkspaceError("invalid_input", `${label} must be base64-encoded bytes.`);
  }
  const stripped = raw.replace(/\s+/g, "");
  if (stripped.length === 0) return Buffer.alloc(0);
  // Rough upper bound check before decoding so huge payloads never allocate needlessly.
  if (Math.ceil((stripped.length * 3) / 4) > maxBytes + 4) {
    throw new WorkspaceError("invalid_input", `${label} exceeds the maximum allowed size (${Math.floor(maxBytes / (1024 * 1024))} MiB).`);
  }
  if (!BASE64_RE.test(stripped)) {
    throw new WorkspaceError("invalid_input", `${label} is not valid base64.`);
  }
  const decoded = Buffer.from(stripped, "base64");
  if (decoded.byteLength > maxBytes) {
    throw new WorkspaceError("invalid_input", `${label} exceeds the maximum allowed size (${Math.floor(maxBytes / (1024 * 1024))} MiB).`);
  }
  return decoded;
}

async function readStreamToBuffer(stream: AsyncIterable<Uint8Array>, maxBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new WorkspaceError("invalid_input", "Staged import payload exceeded maximum safety size.");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

export interface ExportImportServiceOptions {
  repository?: ExportImportRepository;
  tasks?: Tasks;
  blobs?: BlobStorage;
  memberships?: Memberships;
  storageQuota?: StorageQuotaPort;
  audit?: AuditRepository;
  events?: Events;
  drivePort?: () => DriveImportPort | undefined;
  calendarPort?: () => CalendarImportPort | undefined;
  contactsPort?: () => ContactsImportPort | undefined;
  now?: () => number;
}

export function exportImportService(options: ExportImportServiceOptions) {
  const { repository, tasks, blobs, memberships, storageQuota, audit, events } = options;
  const clock = options.now ?? Date.now;

  function requireConfigured() {
    if (!repository || !tasks || !blobs) {
      throw new WorkspaceError("not_configured", "File-based export import is not configured on this server.");
    }
    return { repository, tasks, blobs };
  }

  async function resolveTargetUser(
    context: ExecutionContext,
    requestedTargetUserId?: string,
  ): Promise<{ id: string; name: string }> {
    const targetId = requestedTargetUserId?.trim() || context.actor.id;
    if (targetId === context.actor.id) {
      return { id: context.actor.id, name: context.actor.name };
    }
    if (!isOrgAdmin(context)) {
      throw new WorkspaceError("forbidden", "Only organization administrators can import data on behalf of another member.");
    }
    if (!memberships) {
      throw new WorkspaceError("not_found", `Member "${targetId}" was not found in this organization.`);
    }
    if (memberships.membership) {
      const status = await memberships.membership(context.workspace, targetId);
      if (!status) {
        throw new WorkspaceError("not_found", `Member "${targetId}" is not an active member of this organization.`);
      }
      if (status.state !== "active" || status.role === "guest") {
        throw new WorkspaceError("forbidden", "Imports can only target active non-guest members of this organization.");
      }
    } else {
      const orgs = await memberships.of(targetId);
      const inOrg = orgs.find((entry) => entry.id === context.workspace);
      if (!inOrg) {
        throw new WorkspaceError("not_found", `Member "${targetId}" is not an active member of this organization.`);
      }
      if (inOrg.role === "guest") {
        throw new WorkspaceError("forbidden", "Imports cannot target guest accounts.");
      }
    }
    const people = await memberships.people(context.workspace, [targetId]).catch(() => []);
    const displayName = people[0]?.name || targetId;
    return { id: targetId, name: displayName };
  }

  async function recordAudit(
    context: ExecutionContext,
    capability: string,
    job: StoredExportImportJob,
    stage: "previewed" | "started" | "completed" | "failed" | "cancelled" | "expired",
    outcome: "done" | "internal" = "done",
  ) {
    if (!audit) return;
    await audit.add({
      id: randomUUID(),
      workspace: context.workspace,
      at: clock(),
      actor: context.actor,
      channel: context.channel,
      capability,
      outcome,
      requestId: context.requestId,
      ...(context.correlationId ? { correlationId: context.correlationId } : {}),
      ...(context.taskId ? { taskId: context.taskId } : {}),
      ...(context.delegation ? { delegation: context.delegation } : {}),
      operation: {
        service: "admin",
        resource: { workspace: context.workspace, type: EXPORT_IMPORT_RESOURCE, id: job.id },
        ...(job.targetUser.id !== context.actor.id ? { onBehalfOf: job.targetUser.id } : {}),
        exportImport: {
          jobId: job.id,
          source: job.sourceDetected,
          targetUserId: job.targetUser.id,
          stage,
          willImport: job.counts.willImport,
          willSkip: job.counts.willSkip,
          succeeded: job.counts.succeeded,
          skipped: job.counts.skipped,
          failed: job.counts.failed,
        },
      },
    }).catch(() => undefined);
  }

  async function cleanupPayload(payloadKey: string | undefined) {
    if (!payloadKey || !blobs) return;
    await blobs.remove(payloadKey).catch(() => undefined);
  }

  /** Lazily expires an unconfirmed preview past its TTL, deleting its staged payload blob and auditing expiry. */
  async function settlePreviewExpiry(
    entry: StoredExportImportJob,
    context?: ExecutionContext,
  ): Promise<StoredExportImportJob> {
    if (entry.status !== "preview" || entry.expiresAt === undefined || entry.expiresAt > clock()) return entry;
    const now = clock();
    const updated = await repository?.updateJob(
      entry.workspace,
      entry.id,
      { status: "expired", payloadKey: undefined, completedAt: now },
      { expectedStatus: "preview" },
    );
    if (updated) {
      await cleanupPayload(entry.payloadKey);
      if (context) {
        await recordAudit(context, "admin.import.expire", updated, "expired", "done");
      }
      return entry.items ? { ...updated, items: entry.items } : updated;
    }
    const latest = await repository?.getJob(entry.workspace, entry.id, Boolean(entry.items));
    return latest ?? { ...entry, status: "expired", payloadKey: undefined, completedAt: now };
  }

  async function runImportTask(input: { jobId: string }, run: { context: ExecutionContext; signal: AbortSignal }) {
    const ready = requireConfigured();
    const { context, signal } = run;
    const workspace = context.workspace;

    // Atomic CAS: queued -> running so cancelled or already-running jobs never double-run.
    const startedAt = clock();
    const claimed = await ready.repository.updateJob(
      workspace,
      input.jobId,
      { status: "running", startedAt },
      { expectedStatus: "queued" },
    );
    if (!claimed) return { jobId: input.jobId, skipped: true };

    const items = await ready.repository.listItems(workspace, claimed.id);
    const counts = { ...claimed.counts, succeeded: 0, skipped: 0, failed: 0, importedRecords: 0, skippedRecords: 0 };
    const warnings = [...claimed.warnings];
    const payloadKey = claimed.payloadKey;

    try {
      // Load staged payloads ZIP (only will_import items).
      let payloads = new Map<string, Buffer>();
      if (payloadKey) {
        const stream = await ready.blobs.read(payloadKey);
        const archiveBytes = await readStreamToBuffer(stream, EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES + 1024 * 1024);
        const extracted = readArchiveSafely(archiveBytes, {
          maxArchiveBytes: EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES + 1024 * 1024,
          maxUncompressedBytes: EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES,
          maxSingleFileBytes: EXPORT_IMPORT_MAX_SINGLE_FILE_BYTES,
          maxEntries: EXPORT_IMPORT_MAX_ENTRIES + 10,
          // Trusted server-staged ZIP: user-supplied ZIPs were already checked at preview time;
          // legitimate sparse/repetitive files uploaded via `files: [...]` can deflate >100:1.
          maxCompressionRatio: Number.POSITIVE_INFINITY,
        });
        payloads = new Map(extracted.map((entry) => [entry.path, entry.data]));
      }

      const drivePort = options.drivePort?.();
      const calendarPort = options.calendarPort?.();
      const contactsPort = options.contactsPort?.();

      const hasDriveItems = items.some((item) => item.status === "will_import" && item.kind === "drive_file");
      let rootFolderId: string | null = claimed.destinationFolderId ?? null;
      if (hasDriveItems && drivePort) {
        if (rootFolderId) {
          const verified = await drivePort.resolveDestinationFolder(workspace, claimed.targetUser.id, rootFolderId);
          if (!verified) {
            throw new WorkspaceError("not_found", "Destination Drive folder is no longer available or writable.");
          }
        } else if (claimed.destinationFolderName) {
          rootFolderId = await drivePort.ensureFolderPath(
            workspace,
            claimed.targetUser.id,
            null,
            [claimed.destinationFolderName],
            context,
          );
        }
      }

      const folderPrefix = claimed.destinationFolderName && !claimed.destinationFolderId
        ? `${claimed.destinationFolderName}/`
        : "";

      for (const item of items) {
        if (signal.aborted) {
          throw new WorkspaceError("conflict", "Import job was cancelled.");
        }
        const live = await ready.repository.getJob(workspace, claimed.id, false);
        if (!live || live.status !== "running") {
          return { jobId: claimed.id, cancelled: true };
        }

        if (item.status === "will_skip") {
          await ready.repository.updateItem(workspace, claimed.id, item.id, { status: "skipped" });
          counts.skipped++;
          continue;
        }

        const bytes = payloads.get(`items/${item.id}.bin`);
        if (!bytes) {
          await ready.repository.updateItem(workspace, claimed.id, item.id, {
            status: "failed",
            reason: "Staged item payload was missing from temporary storage.",
            failedCount: Math.max(1, item.estimatedCount),
          });
          counts.failed++;
          continue;
        }

        try {
          if (item.kind === "drive_file") {
            if (!drivePort) throw new WorkspaceError("not_configured", "Drive import service is unavailable.");
            const rawTarget = item.targetPath ?? item.sourcePath;
            const stripped = folderPrefix && rawTarget.startsWith(folderPrefix)
              ? rawTarget.slice(folderPrefix.length)
              : rawTarget;
            const segments = stripped.split("/").filter(Boolean);
            const filename = segments.pop() ?? item.sourcePath.split("/").pop() ?? "Untitled";
            const parentId = segments.length > 0
              ? await drivePort.ensureFolderPath(workspace, claimed.targetUser.id, rootFolderId, segments, context)
              : rootFolderId;
            const result = await drivePort.importFile(workspace, claimed.targetUser.id, {
              parentId,
              name: filename,
              bytes,
              mediaType: item.mediaType ?? "application/octet-stream",
              convertOffice: claimed.convertOffice,
            }, context);
            if (result.status === "created") {
              await ready.repository.updateItem(workspace, claimed.id, item.id, {
                status: "succeeded",
                createdId: result.fileId,
                createdCount: 1,
                skippedCount: 0,
              });
              counts.succeeded++;
              counts.importedRecords++;
            } else {
              await ready.repository.updateItem(workspace, claimed.id, item.id, {
                status: "skipped",
                createdId: result.fileId,
                createdCount: 0,
                skippedCount: 1,
                reason: result.reason ?? "Duplicate file skipped.",
              });
              counts.skipped++;
              counts.skippedRecords++;
            }
          } else if (item.kind === "calendar_ics") {
            if (!calendarPort) throw new WorkspaceError("not_configured", "Calendar import service is unavailable.");
            const result = await calendarPort.importIcs(workspace, claimed.targetUser.id, {
              ics: bytes.toString("utf8"),
              ...(claimed.calendarId ? { calendarId: claimed.calendarId } : {}),
              skipExisting: true,
            }, context);
            for (const w of result.warnings.slice(0, 5)) warnings.push(`${item.sourcePath}: ${w}`);
            if (result.imported > 0) {
              const note = result.skipped > 0
                ? `Imported ${result.imported} event(s); ${result.skipped} duplicate UID(s) skipped.`
                : undefined;
              await ready.repository.updateItem(workspace, claimed.id, item.id, {
                status: "succeeded",
                ...(result.createdIds[0] ? { createdId: result.createdIds[0] } : {}),
                createdCount: result.imported,
                skippedCount: result.skipped,
                ...(note ? { reason: note } : {}),
              });
              counts.succeeded++;
              counts.importedRecords += result.imported;
              counts.skippedRecords += result.skipped;
            } else {
              await ready.repository.updateItem(workspace, claimed.id, item.id, {
                status: "skipped",
                createdCount: 0,
                skippedCount: result.skipped,
                reason: result.skipped > 0
                  ? `All ${result.skipped} event(s) already exist in target calendar (duplicate UIDs skipped).`
                  : "No importable events found in iCalendar file.",
              });
              counts.skipped++;
              counts.skippedRecords += result.skipped;
            }
          } else if (item.kind === "contacts_vcard") {
            if (!contactsPort) throw new WorkspaceError("not_configured", "Contacts import service is unavailable.");
            const result = await contactsPort.importVCard(workspace, claimed.targetUser.id, bytes.toString("utf8"), context);
            for (const w of result.warnings.slice(0, 5)) warnings.push(`${item.sourcePath}: ${w}`);
            if (result.imported > 0) {
              const note = result.skipped > 0
                ? `Imported ${result.imported} contact(s); ${result.skipped} duplicate(s) skipped.`
                : undefined;
              await ready.repository.updateItem(workspace, claimed.id, item.id, {
                status: "succeeded",
                ...(result.createdIds[0] ? { createdId: result.createdIds[0] } : {}),
                createdCount: result.imported,
                skippedCount: result.skipped,
                ...(note ? { reason: note } : {}),
              });
              counts.succeeded++;
              counts.importedRecords += result.imported;
              counts.skippedRecords += result.skipped;
            } else {
              await ready.repository.updateItem(workspace, claimed.id, item.id, {
                status: "skipped",
                createdCount: 0,
                skippedCount: result.skipped,
                reason: result.skipped > 0
                  ? `All ${result.skipped} contact(s) already exist (duplicates skipped).`
                  : "No importable contacts found in vCard file.",
              });
              counts.skipped++;
              counts.skippedRecords += result.skipped;
            }
          } else if (item.kind === "contacts_table") {
            if (!contactsPort) throw new WorkspaceError("not_configured", "Contacts import service is unavailable.");
            const ext = extensionOf(item.sourcePath);
            const rows = ext === "xlsx"
              ? readXlsxRows(bytes)
              : parseCsvRows(bytes.toString("utf8"));
            const result = await contactsPort.importTable(workspace, claimed.targetUser.id, rows, context);
            for (const w of result.warnings.slice(0, 5)) warnings.push(`${item.sourcePath}: ${w}`);
            if (result.imported > 0) {
              const note = result.skipped > 0
                ? `Imported ${result.imported} contact(s); ${result.skipped} duplicate(s) skipped.`
                : undefined;
              await ready.repository.updateItem(workspace, claimed.id, item.id, {
                status: "succeeded",
                ...(result.createdIds[0] ? { createdId: result.createdIds[0] } : {}),
                createdCount: result.imported,
                skippedCount: result.skipped,
                ...(note ? { reason: note } : {}),
              });
              counts.succeeded++;
              counts.importedRecords += result.imported;
              counts.skippedRecords += result.skipped;
            } else {
              await ready.repository.updateItem(workspace, claimed.id, item.id, {
                status: "skipped",
                createdCount: 0,
                skippedCount: result.skipped,
                reason: result.skipped > 0
                  ? `All ${result.skipped} contact(s) already exist (duplicates skipped).`
                  : "No importable contacts found in address book table.",
              });
              counts.skipped++;
              counts.skippedRecords += result.skipped;
            }
          }
        } catch (itemError) {
          const reason = itemError instanceof Error ? itemError.message : "Failed to import item.";
          await ready.repository.updateItem(workspace, claimed.id, item.id, {
            status: "failed",
            reason,
            failedCount: Math.max(1, item.estimatedCount),
          });
          counts.failed++;
        }
      }

      const finalStatus: "completed" | "completed_with_errors" = counts.failed > 0 ? "completed_with_errors" : "completed";
      const completedAt = clock();
      const finished = await ready.repository.updateJob(workspace, claimed.id, {
        status: finalStatus,
        counts,
        warnings: warnings.slice(0, 50),
        payloadKey: undefined,
        completedAt,
      }, { expectedStatus: "running" });

      if (finished) {
        await recordAudit(context, "admin.import.complete", finished, "completed", "done");
        await events?.publish(context, exportImportEvents.completed.type, {
          id: finished.id,
          status: finalStatus,
          sourceDetected: finished.sourceDetected,
          targetUserId: finished.targetUser.id,
          succeeded: counts.succeeded,
          skipped: counts.skipped,
          failed: counts.failed,
        }, { subject: finished.id }).catch(() => undefined);
      }

      return { jobId: claimed.id, status: finalStatus, counts };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Import job failed.";
      const failed = await ready.repository.updateJob(workspace, claimed.id, {
        status: "failed",
        counts,
        warnings: warnings.slice(0, 50),
        payloadKey: undefined,
        completedAt: clock(),
        error: message,
      }, { expectedStatus: "running" });
      if (failed) {
        await recordAudit(context, "admin.import.complete", failed, "failed", "internal");
        await events?.publish(context, exportImportEvents.failed.type, {
          id: failed.id,
          targetUserId: failed.targetUser.id,
          error: message,
        }, { subject: failed.id }).catch(() => undefined);
      }
      throw error;
    } finally {
      await cleanupPayload(payloadKey);
    }
  }

  // Register background worker queue & task handler.
  if (tasks) {
    tasks.defineQueue({
      name: EXPORT_IMPORT_QUEUE,
      concurrency: 2,
      timeoutMs: 15 * 60_000,
      maxWaiting: 500,
      maxWaitingPerOrganization: 20,
      organizationShare: 1,
    });
    tasks.define({
      kind: EXPORT_IMPORT_TASK,
      queue: EXPORT_IMPORT_QUEUE,
      maxAttempts: 1,
      description: "Executes a confirmed file-based export import job into Drive, Calendar, and Contacts.",
      run: (input: { jobId: string }, run) => runImportTask(input, run),
    });
  }

  const capabilities: Capability[] = [
    {
      definition: exportImportCapabilities.preview,
      availability: memberImportAvailability,
      async run(rawInput, context): Promise<ExportImportJob> {
        requireActiveMemberCaller(context);
        const ready = requireConfigured();
        // Settle any expired unconfirmed previews belonging to this caller before enforcing the active preview cap.
        const existingPreviews = await ready.repository.listJobs(context.workspace, {
          requestedById: context.actor.id,
          status: "preview",
          limit: EXPORT_IMPORT_MAX_ACTIVE_PREVIEWS_PER_USER + 20,
        });
        for (const prev of existingPreviews) {
          if (prev.expiresAt !== undefined && prev.expiresAt <= clock()) {
            await settlePreviewExpiry(prev, context);
          }
        }
        const activePreviewCount = await ready.repository.countActivePreviews(context.workspace, context.actor.id, clock());
        if (activePreviewCount >= EXPORT_IMPORT_MAX_ACTIVE_PREVIEWS_PER_USER) {
          throw new WorkspaceError(
            "conflict",
            `You already have ${EXPORT_IMPORT_MAX_ACTIVE_PREVIEWS_PER_USER} active unconfirmed import previews. Start or cancel an existing preview before creating another.`,
          );
        }
        const input = rawInput as {
          source?: ExportImportSource;
          archiveName?: string;
          archiveBase64?: string;
          files?: ExportImportFileInput[];
          targetUserId?: string;
          destinationFolderId?: string;
          destinationFolderName?: string;
          calendarId?: string;
          convertOffice?: boolean;
        };

        const hasArchive = typeof input.archiveBase64 === "string" && input.archiveBase64.trim().length > 0;
        const hasFiles = Array.isArray(input.files) && input.files.length > 0;
        if (!hasArchive && !hasFiles) {
          throw new WorkspaceError("invalid_input", "Provide either a .zip archive (archiveBase64) or at least one file (files).");
        }
        if (hasArchive && hasFiles) {
          throw new WorkspaceError("invalid_input", "Provide either archiveBase64 or files, not both.");
        }

        const targetUser = await resolveTargetUser(context, input.targetUserId);
        const convertOffice = input.convertOffice !== false;
        const sourceRequested: ExportImportSource = input.source ?? "auto";
        const archiveName = (input.archiveName?.trim() || (hasArchive ? "export.zip" : "uploaded-files")).slice(0, 200);

        // Validate optional existing destination Drive folder in target user's Drive.
        let destinationFolderId: string | null = null;
        let resolvedFolderLabel: string | undefined;
        if (input.destinationFolderId) {
          const drivePort = options.drivePort?.();
          if (!drivePort) throw new WorkspaceError("not_configured", "Drive import service is unavailable.");
          const folder = await drivePort.resolveDestinationFolder(context.workspace, targetUser.id, input.destinationFolderId);
          if (!folder) {
            throw new WorkspaceError("not_found", "The specified destination Drive folder was not found or is not writable by the target user.");
          }
          destinationFolderId = folder.id;
          resolvedFolderLabel = folder.name;
        }

        // Extract and validate all input entries with strict zip-slip and zip-bomb defense.
        const entries: BundleEntry[] = [];
        if (hasArchive) {
          const zipBytes = decodeBase64Strict(input.archiveBase64!, "Archive", EXPORT_IMPORT_MAX_ARCHIVE_BYTES);
          const extracted = readArchiveSafely(zipBytes);
          if (extracted.length === 0) {
            throw new WorkspaceError("invalid_input", "The uploaded ZIP archive contains no importable files.");
          }
          for (const entry of extracted) {
            entries.push({ path: entry.path, data: entry.data });
          }
        } else {
          const fileList = input.files!;
          if (fileList.length > EXPORT_IMPORT_MAX_ENTRIES) {
            throw new WorkspaceError("invalid_input", `Upload at most ${EXPORT_IMPORT_MAX_ENTRIES} files per import.`);
          }
          const seenPaths = new Set<string>();
          let totalBytes = 0;
          for (const file of fileList) {
            const cleanPath = sanitizeRelativeImportPath(file.path);
            if (seenPaths.has(cleanPath)) {
              throw new WorkspaceError("invalid_input", `Duplicate file path "${cleanPath}" in upload batch.`);
            }
            seenPaths.add(cleanPath);
            const data = decodeBase64Strict(file.contentBase64, `File "${cleanPath}"`, EXPORT_IMPORT_MAX_ARCHIVE_BYTES);
            totalBytes += data.byteLength;
            if (totalBytes > EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES) {
              throw new WorkspaceError("invalid_input", `Uploaded files exceed maximum cumulative size (${Math.floor(EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES / (1024 * 1024))} MiB).`);
            }
            entries.push({
              path: cleanPath,
              data,
              ...(file.mediaType ? { mediaType: file.mediaType } : {}),
              ...(file.hint ? { hint: file.hint } : {}),
            });
          }
        }

        const jobId = randomUUID();
        const tentative = classifyImportBundle(jobId, entries, archiveName, sourceRequested, {
          convertOffice,
          destinationFolderLabel: resolvedFolderLabel ?? (input.destinationFolderName?.trim() || undefined),
        });
        const destinationFolderName = destinationFolderId
          ? resolvedFolderLabel
          : (input.destinationFolderName?.trim().slice(0, 200) || defaultDestinationFolderName(tentative.sourceDetected));

        // Re-classify with the resolved destination folder label if it was defaulted from auto-detection.
        const classified = resolvedFolderLabel || input.destinationFolderName?.trim()
          ? tentative
          : classifyImportBundle(jobId, entries, archiveName, sourceRequested, {
            convertOffice,
            destinationFolderLabel: destinationFolderName,
          });

        // Check BP26 STORAGE_QUOTA_PORT strictly BEFORE any write!
        let quotaCheck: ExportImportJob["quotaCheck"];
        if (storageQuota && classified.counts.estimatedDriveBytes > 0) {
          const isSelf = targetUser.id === context.actor.id;
          const targetContext: ExecutionContext = {
            ...context,
            ...(isSelf
              ? { actor: context.actor }
              : {
                role: "member",
                scopes: context.scopes.filter((scope) => scope !== "admin"),
                actor: { id: targetUser.id, name: targetUser.name, kind: "person" },
              }),
          };
          const decision = await storageQuota.checkQuota(targetContext, {
            userId: targetUser.id,
            app: "drive",
            deltaBytes: classified.counts.estimatedDriveBytes,
            operation: "upload",
          });
          const remainingBytes = decision.limitBytes !== null
            ? Math.max(0, decision.limitBytes - decision.usedBytes)
            : undefined;
          quotaCheck = {
            allowed: decision.allowed,
            estimatedBytes: classified.counts.estimatedDriveBytes,
            ...(remainingBytes !== undefined ? { remainingBytes } : {}),
            ...(decision.remediation ? { reason: decision.remediation } : {}),
          };
          if (!decision.allowed) {
            const quotaReason = decision.remediation ?? "Storage quota exceeded: free space or raise quota before importing this file.";
            classified.warnings.push(quotaReason);
            let remaining = remainingBytes ?? 0;
            for (const item of classified.items) {
              if (item.kind !== "drive_file" || item.status !== "will_import") continue;
              if (item.sizeBytes <= remaining) {
                remaining -= item.sizeBytes;
              } else {
                item.status = "will_skip";
                item.reason = quotaReason;
                classified.payloads.delete(item.id);
                classified.counts.willImport--;
                classified.counts.willSkip++;
                classified.counts.driveFiles--;
                classified.counts.estimatedDriveBytes = Math.max(0, classified.counts.estimatedDriveBytes - item.sizeBytes);
              }
            }
          }
        } else {
          quotaCheck = {
            allowed: true,
            estimatedBytes: classified.counts.estimatedDriveBytes,
          };
        }

        // Stage ONLY the `will_import` payloads as a normalized temporary ZIP in BLOB_STORAGE (`imports`).
        let payloadKey: string | undefined;
        if (classified.payloads.size > 0) {
          const stagedEntries = [...classified.payloads.entries()].map(([itemId, data]) => ({
            path: `items/${itemId}.bin`,
            data,
          }));
          const stagedZip = createZipArchive(stagedEntries);
          const key = payloadKeyFor(context.workspace, jobId);
          const pending = await ready.blobs.begin(key);
          try {
            await pending.write([stagedZip], { final: true });
            await pending.commit({
              size: stagedZip.byteLength,
              sha256: createHash("sha256").update(stagedZip).digest("hex"),
            });
            payloadKey = key;
          } catch (error) {
            await pending.abort().catch(() => undefined);
            throw error;
          }
        }

        const createdAt = clock();
        const storedJob: StoredExportImportJob = {
          id: jobId,
          workspace: context.workspace,
          sourceRequested,
          sourceDetected: classified.sourceDetected,
          archiveName,
          status: "preview",
          requestedBy: { id: context.actor.id, name: context.actor.name },
          targetUser,
          ...(destinationFolderId !== null ? { destinationFolderId } : {}),
          ...(destinationFolderName ? { destinationFolderName } : {}),
          ...(input.calendarId ? { calendarId: input.calendarId } : {}),
          convertOffice,
          ...(payloadKey ? { payloadKey } : {}),
          counts: classified.counts,
          warnings: classified.warnings.slice(0, 50),
          quotaCheck,
          createdAt,
          expiresAt: createdAt + EXPORT_IMPORT_PREVIEW_TTL_MS,
        };

        try {
          await ready.repository.createJob(storedJob, classified.items);
        } catch (error) {
          await cleanupPayload(payloadKey);
          throw error;
        }

        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: EXPORT_IMPORT_RESOURCE, id: jobId },
          ...(targetUser.id !== context.actor.id ? { onBehalfOf: targetUser.id } : {}),
          exportImport: {
            jobId,
            source: classified.sourceDetected,
            targetUserId: targetUser.id,
            stage: "previewed",
            willImport: classified.counts.willImport,
            willSkip: classified.counts.willSkip,
          },
        });
        await events?.publish(context, exportImportEvents.previewed.type, {
          id: jobId,
          sourceDetected: classified.sourceDetected,
          requestedBy: context.actor.id,
          targetUserId: targetUser.id,
          willImport: classified.counts.willImport,
          willSkip: classified.counts.willSkip,
        }, { subject: jobId }).catch(() => undefined);

        return { ...publicJob(storedJob), items: classified.items };
      },
    },
    {
      definition: exportImportCapabilities.start,
      availability: memberImportAvailability,
      async run(rawInput, context): Promise<ExportImportJob> {
        requireActiveMemberCaller(context);
        const ready = requireConfigured();
        const { id } = rawInput as { id: string };
        if (!EXPORT_IMPORT_ID.test(id)) {
          throw new WorkspaceError("not_found", "There is no such export import job.");
        }

        const existing = await ready.repository.getJob(context.workspace, id, true);
        // Strict workspace + requesting-actor binding (cross-user & cross-org get 404).
        if (!existing || existing.requestedBy.id !== context.actor.id) {
          throw new WorkspaceError("not_found", "There is no such export import preview.");
        }
        // Re-verify target membership & admin permission at confirmation time.
        if (existing.targetUser.id !== context.actor.id) {
          await resolveTargetUser(context, existing.targetUser.id);
        }
        const settled = await settlePreviewExpiry(existing, context);
        if (settled.status === "expired") {
          throw new WorkspaceError("conflict", "This import preview has expired and its temporary payload was removed. Run a new preview to import.");
        }
        if (settled.status !== "preview") {
          throw new WorkspaceError("conflict", `Import job "${id}" has already been ${settled.status} and cannot be started again.`);
        }
        if (settled.counts.willImport <= 0) {
          throw new WorkspaceError("invalid_input", "This import preview contains no importable items to execute.");
        }

        // Atomic CAS bound strictly to `(workspace, id, status='preview', requested_by_id=actor.id)`.
        const queued = await ready.repository.updateJob(
          context.workspace,
          id,
          { status: "queued", expiresAt: undefined },
          { expectedStatus: "preview", expectedRequestedById: context.actor.id },
        );
        if (!queued) {
          throw new WorkspaceError("conflict", "This import preview was already started or cancelled.");
        }

        try {
          const task = await ready.tasks.enqueue(EXPORT_IMPORT_TASK, { jobId: id }, context);
          const withTask = (await ready.repository.updateJob(context.workspace, id, { taskId: task.id })) ?? { ...queued, taskId: task.id };

          noteAudit(context, {
            service: "admin",
            resource: { workspace: context.workspace, type: EXPORT_IMPORT_RESOURCE, id },
            queued: task.id,
            ...(withTask.targetUser.id !== context.actor.id ? { onBehalfOf: withTask.targetUser.id } : {}),
            exportImport: {
              jobId: id,
              source: withTask.sourceDetected,
              targetUserId: withTask.targetUser.id,
              stage: "started",
              willImport: withTask.counts.willImport,
              willSkip: withTask.counts.willSkip,
            },
          });
          await events?.publish(context, exportImportEvents.started.type, {
            id,
            sourceDetected: withTask.sourceDetected,
            requestedBy: context.actor.id,
            targetUserId: withTask.targetUser.id,
            taskId: task.id,
          }, { subject: id }).catch(() => undefined);

          return { ...publicJob(withTask), items: existing.items ?? [] };
        } catch (error) {
          // Roll back status to preview if enqueue fails so the user can retry or cancel cleanly.
          await ready.repository.updateJob(context.workspace, id, { status: "preview", expiresAt: settled.expiresAt }, { expectedStatus: "queued" }).catch(() => undefined);
          throw error;
        }
      },
    },
    {
      definition: exportImportCapabilities.get,
      availability: memberImportAvailability,
      async run(rawInput, context): Promise<ExportImportJob> {
        requireActiveMemberCaller(context);
        const ready = requireConfigured();
        const { id } = rawInput as { id: string };
        if (!EXPORT_IMPORT_ID.test(id)) {
          throw new WorkspaceError("not_found", "There is no such export import job.");
        }
        const found = await ready.repository.getJob(context.workspace, id, true);
        if (!found) {
          throw new WorkspaceError("not_found", "There is no such export import job.");
        }
        if (!isOrgAdmin(context) && found.requestedBy.id !== context.actor.id && found.targetUser.id !== context.actor.id) {
          throw new WorkspaceError("not_found", "There is no such export import job.");
        }
        return publicJob(await settlePreviewExpiry(found, context));
      },
    },
    {
      definition: exportImportCapabilities.list,
      availability: memberImportAvailability,
      async run(rawInput, context): Promise<ExportImportJob[]> {
        requireActiveMemberCaller(context);
        const ready = requireConfigured();
        const input = rawInput as { targetUserId?: string; status?: ExportImportStatus; limit?: number };
        const admin = isOrgAdmin(context);
        if (input.targetUserId && !admin && input.targetUserId !== context.actor.id) {
          throw new WorkspaceError("forbidden", "Members can only list their own export import jobs.");
        }
        const rows = await ready.repository.listJobs(context.workspace, {
          ...(!admin ? { requestedById: context.actor.id } : {}),
          ...(input.targetUserId ? { targetUserId: input.targetUserId } : {}),
          ...(input.status && input.status !== "expired" ? { status: input.status } : {}),
          limit: input.limit ?? 50,
        });
        const settled = await Promise.all(rows.map((row) => settlePreviewExpiry(row, context)));
        const filtered = input.status ? settled.filter((row) => row.status === input.status) : settled;
        return filtered.map(publicJob);
      },
    },
    {
      definition: exportImportCapabilities.cancel,
      availability: memberImportAvailability,
      async run(rawInput, context): Promise<ExportImportJob> {
        requireActiveMemberCaller(context);
        const ready = requireConfigured();
        const { id } = rawInput as { id: string };
        if (!EXPORT_IMPORT_ID.test(id)) {
          throw new WorkspaceError("not_found", "There is no such export import job.");
        }
        const found = await ready.repository.getJob(context.workspace, id, false);
        if (!found) {
          throw new WorkspaceError("not_found", "There is no such export import job.");
        }
        if (!isOrgAdmin(context) && found.requestedBy.id !== context.actor.id) {
          throw new WorkspaceError("not_found", "There is no such export import job.");
        }
        if (found.status === "cancelled") {
          return publicJob(found);
        }
        const updated = await ready.repository.updateJob(
          context.workspace,
          id,
          { status: "cancelled", completedAt: clock(), payloadKey: undefined, expiresAt: undefined },
          { expectedStatus: ["preview", "queued", "running"] },
        );
        if (!updated) {
          const latest = await ready.repository.getJob(context.workspace, id, false);
          if (latest?.status === "cancelled") return publicJob(latest);
          throw new WorkspaceError("conflict", "Only previewed, queued, or running export import jobs can be cancelled.");
        }
        await cleanupPayload(found.payloadKey);
        if (found.taskId) {
          await ready.tasks.cancel(found.taskId).catch(() => undefined);
        }
        noteAudit(context, {
          service: "admin",
          resource: { workspace: context.workspace, type: EXPORT_IMPORT_RESOURCE, id },
          ...(found.targetUser.id !== context.actor.id ? { onBehalfOf: found.targetUser.id } : {}),
          exportImport: {
            jobId: id,
            source: found.sourceDetected,
            targetUserId: found.targetUser.id,
            stage: "cancelled",
          },
        });
        await events?.publish(context, exportImportEvents.cancelled.type, {
          id,
          targetUserId: found.targetUser.id,
        }, { subject: id }).catch(() => undefined);
        return publicJob(updated);
      },
    },
  ];

  return { capabilities, runImportTask };
}
