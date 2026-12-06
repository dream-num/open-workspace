import assert from "node:assert/strict";
import { test } from "node:test";
import {
  emptyExportImportCounts,
  type ExportImportItem,
  type ExportImportJob,
  type ExportImportStatus,
} from "@open-workspace/core/export-import";
import { token } from "../module.ts";
import type { BlobStorage } from "../storage.ts";

/*
 * Persisted repository contract and in-memory test implementation for BP53 export import jobs (migration 580).
 */

/** Area of BLOB_STORAGE holding temporary staged archive payloads between dry-run preview and execution. */
export const EXPORT_IMPORT_AREA = "imports";

/** Stored job record carrying internal blob storage key (never returned on public API). */
export interface StoredExportImportJob extends ExportImportJob {
  payloadKey?: string;
}

export type ExportImportJobPatch = Partial<Omit<
  StoredExportImportJob,
  "id" | "workspace" | "sourceRequested" | "sourceDetected" | "archiveName" | "requestedBy" | "targetUser" | "createdAt" | "items"
>>;

export interface ExportImportJobUpdateOptions {
  /** Atomic CAS guard on current status. */
  expectedStatus?: ExportImportStatus | readonly ExportImportStatus[];
  /** Atomic guard binding preview confirmation strictly to the previewing actor. */
  expectedRequestedById?: string;
}

export type ExportImportItemPatch = Partial<Pick<
  ExportImportItem,
  "status" | "reason" | "createdId" | "createdCount" | "skippedCount" | "failedCount"
>>;

export interface ExportImportRepository {
  createJob(job: StoredExportImportJob, items: readonly ExportImportItem[]): Promise<void>;
  getJob(workspace: string, id: string, includeItems?: boolean): Promise<StoredExportImportJob | undefined>;
  listJobs(
    workspace: string,
    options?: { requestedById?: string; targetUserId?: string; status?: ExportImportStatus; limit?: number },
  ): Promise<StoredExportImportJob[]>;
  updateJob(
    workspace: string,
    id: string,
    patch: ExportImportJobPatch,
    options?: ExportImportJobUpdateOptions,
  ): Promise<StoredExportImportJob | undefined>;
  listItems(workspace: string, jobId: string): Promise<ExportImportItem[]>;
  updateItem(workspace: string, jobId: string, itemId: string, patch: ExportImportItemPatch): Promise<void>;
  removeJob(workspace: string, id: string): Promise<boolean>;
  /** Finds unconfirmed preview jobs across all workspaces whose expiresAt <= now, oldest expiry first. */
  expiredPreviews(now: number, limit: number): Promise<StoredExportImportJob[]>;
  /** Counts active (unexpired) preview jobs owned by `requestedById` in `workspace`. */
  countActivePreviews(workspace: string, requestedById: string, now: number): Promise<number>;
}

export const EXPORT_IMPORT_REPOSITORY = token<ExportImportRepository>(
  "admin.export-import-repository",
  "persisted file-based export import dry-run previews, queued jobs, and per-item reports",
);

const clone = <T>(value: T): T => structuredClone(value);

/** In-memory ExportImportRepository for unit tests. */
export function memoryExportImports(): ExportImportRepository {
  const jobs = new Map<string, StoredExportImportJob>();
  const itemsByJob = new Map<string, ExportImportItem[]>();
  const key = (workspace: string, id: string) => `${workspace}\0${id}`;

  return {
    async createJob(job, items) {
      const k = key(job.workspace, job.id);
      if (jobs.has(k)) throw new Error(`Import job ${job.id} already exists in ${job.workspace}.`);
      const { items: _ignored, ...stored } = job;
      jobs.set(k, clone(stored));
      itemsByJob.set(k, items.map(clone).sort((a, b) => a.index - b.index));
    },
    async getJob(workspace, id, includeItems = false) {
      const k = key(workspace, id);
      const found = jobs.get(k);
      if (!found) return undefined;
      const result = clone(found);
      if (includeItems) result.items = (itemsByJob.get(k) ?? []).map(clone);
      return result;
    },
    async listJobs(workspace, options = {}) {
      const limit = options.limit ?? 50;
      return [...jobs.values()]
        .filter((entry) =>
          entry.workspace === workspace
          && (!options.requestedById || entry.requestedBy.id === options.requestedById)
          && (!options.targetUserId || entry.targetUser.id === options.targetUserId)
          && (!options.status || entry.status === options.status),
        )
        .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))
        .slice(0, limit)
        .map(clone);
    },
    async updateJob(workspace, id, patch, options) {
      const k = key(workspace, id);
      const existing = jobs.get(k);
      if (!existing) return undefined;
      if (options?.expectedStatus !== undefined) {
        const allowed = typeof options.expectedStatus === "string" ? [options.expectedStatus] : options.expectedStatus;
        if (!allowed.includes(existing.status)) return undefined;
      }
      if (options?.expectedRequestedById !== undefined && existing.requestedBy.id !== options.expectedRequestedById) {
        return undefined;
      }
      const updated: StoredExportImportJob = { ...existing };
      for (const [field, value] of Object.entries(patch)) {
        if (!Object.hasOwn(patch, field)) continue;
        if (value === undefined) delete (updated as unknown as Record<string, unknown>)[field];
        else (updated as unknown as Record<string, unknown>)[field] = clone(value);
      }
      jobs.set(k, updated);
      return clone(updated);
    },
    async listItems(workspace, jobId) {
      return (itemsByJob.get(key(workspace, jobId)) ?? []).map(clone);
    },
    async updateItem(workspace, jobId, itemId, patch) {
      const list = itemsByJob.get(key(workspace, jobId));
      if (!list) return;
      const idx = list.findIndex((entry) => entry.id === itemId);
      if (idx < 0) return;
      const next: ExportImportItem = { ...list[idx] };
      for (const [field, value] of Object.entries(patch)) {
        if (!Object.hasOwn(patch, field)) continue;
        if (value === undefined) delete (next as unknown as Record<string, unknown>)[field];
        else (next as unknown as Record<string, unknown>)[field] = clone(value);
      }
      list[idx] = next;
    },
    async removeJob(workspace, id) {
      const k = key(workspace, id);
      itemsByJob.delete(k);
      return jobs.delete(k);
    },
    async expiredPreviews(now, limit) {
      return [...jobs.values()]
        .filter((entry) => entry.status === "preview" && entry.expiresAt !== undefined && entry.expiresAt <= now)
        .sort((left, right) => (left.expiresAt ?? 0) - (right.expiresAt ?? 0) || left.id.localeCompare(right.id))
        .slice(0, limit)
        .map(clone);
    },
    async countActivePreviews(workspace, requestedById, now) {
      let count = 0;
      for (const entry of jobs.values()) {
        if (
          entry.workspace === workspace
          && entry.requestedBy.id === requestedById
          && entry.status === "preview"
          && (entry.expiresAt === undefined || entry.expiresAt > now)
        ) {
          count++;
        }
      }
      return count;
    },
  };
}

/** Transitions expired unconfirmed import previews to `expired` and deletes their staged blobs from BLOB_STORAGE. */
export async function purgeExpiredImportPreviews(
  repository: ExportImportRepository,
  blobs: BlobStorage | undefined,
  now: number,
  limit = 100,
  onExpired?: (entry: StoredExportImportJob) => Promise<void>,
): Promise<number> {
  const due = await repository.expiredPreviews(now, limit);
  let purged = 0;
  for (const entry of due) {
    const transitioned = await repository.updateJob(
      entry.workspace,
      entry.id,
      { status: "expired", payloadKey: undefined, completedAt: now },
      { expectedStatus: "preview" },
    );
    if (!transitioned) continue;
    if (entry.payloadKey && blobs) {
      await blobs.remove(entry.payloadKey).catch(() => undefined);
    }
    if (onExpired) {
      await onExpired(entry).catch(() => undefined);
    }
    purged++;
  }
  return purged;
}

/** Shared repository contract test suite executed against memory, SQLite, and PostgreSQL. */
export function exportImportRepositoryContract(
  name: string,
  open: () => Promise<ExportImportRepository> | ExportImportRepository,
) {
  test(`${name}: creates, reads, lists, atomically updates with CAS, updates items, and isolates workspaces`, async () => {
    const repo = await open();
    const counts = {
      ...emptyExportImportCounts(),
      totalItems: 2,
      willImport: 1,
      willSkip: 1,
      driveFiles: 1,
      chatSkipped: 1,
      estimatedDriveBytes: 42,
    };

    const jobA: StoredExportImportJob = {
      id: "imp-1",
      workspace: "org-a",
      sourceRequested: "auto",
      sourceDetected: "google_takeout",
      archiveName: "takeout.zip",
      status: "preview",
      requestedBy: { id: "u-ada", name: "Ada" },
      targetUser: { id: "u-grace", name: "Grace" },
      destinationFolderName: "Google Takeout Import",
      convertOffice: true,
      payloadKey: "org-a-imp-1.zip",
      counts,
      warnings: ["One note"],
      quotaCheck: { allowed: true, estimatedBytes: 42, remainingBytes: 1000 },
      createdAt: 1000,
      expiresAt: 5000,
    };
    const itemsA: ExportImportItem[] = [
      {
        id: "item-1",
        jobId: "imp-1",
        index: 0,
        sourcePath: "Takeout/Drive/Docs/Plan.docx",
        kind: "drive_file",
        targetApp: "drive",
        targetPath: "Google Takeout Import/Docs/Plan.docx",
        targetKind: "doc",
        mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        sizeBytes: 42,
        estimatedCount: 1,
        status: "will_import",
      },
      {
        id: "item-2",
        jobId: "imp-1",
        index: 1,
        sourcePath: "Takeout/Google Chat/messages.json",
        kind: "chat_history",
        targetApp: "none",
        sizeBytes: 120,
        estimatedCount: 0,
        status: "will_skip",
        reason: "Chat history is not imported.",
      },
    ];

    await repo.createJob(jobA, itemsA);
    await repo.createJob({
      ...jobA,
      id: "imp-2",
      requestedBy: { id: "u-grace", name: "Grace" },
      targetUser: { id: "u-grace", name: "Grace" },
      createdAt: 2000,
    }, []);
    await repo.createJob({
      ...jobA,
      id: "imp-other",
      workspace: "org-b",
      requestedBy: { id: "u-bob", name: "Bob" },
      targetUser: { id: "u-bob", name: "Bob" },
      createdAt: 1500,
    }, []);

    // Strict workspace isolation.
    assert.equal(await repo.getJob("org-b", "imp-1", true), undefined);
    const loaded = await repo.getJob("org-a", "imp-1", true);
    assert.ok(loaded);
    assert.equal(loaded.payloadKey, "org-a-imp-1.zip");
    assert.equal(loaded.items?.length, 2);
    assert.equal(loaded.items?.[0].sourcePath, "Takeout/Drive/Docs/Plan.docx");
    assert.equal(loaded.items?.[1].reason, "Chat history is not imported.");

    // List filters & newest-first ordering.
    assert.deepEqual((await repo.listJobs("org-a")).map((j) => j.id), ["imp-2", "imp-1"]);
    assert.deepEqual((await repo.listJobs("org-a", { requestedById: "u-ada" })).map((j) => j.id), ["imp-1"]);
    assert.deepEqual((await repo.listJobs("org-b")).map((j) => j.id), ["imp-other"]);

    // Active preview count & expiry lookup.
    assert.equal(await repo.countActivePreviews("org-a", "u-ada", 4999), 1);
    assert.equal(await repo.countActivePreviews("org-a", "u-ada", 5000), 0);
    assert.deepEqual(await repo.expiredPreviews(4999, 10), []);
    assert.deepEqual((await repo.expiredPreviews(5000, 10)).map((j) => j.id).sort(), ["imp-1", "imp-2", "imp-other"]);

    // CAS actor guard prevents cross-user preview confirmation.
    const wrongActor = await repo.updateJob(
      "org-a",
      "imp-1",
      { status: "queued" },
      { expectedStatus: "preview", expectedRequestedById: "u-grace" },
    );
    assert.equal(wrongActor, undefined);

    // Valid CAS transition succeeds once and blocks replay.
    const queued = await repo.updateJob(
      "org-a",
      "imp-1",
      { status: "queued", taskId: "task-1" },
      { expectedStatus: "preview", expectedRequestedById: "u-ada" },
    );
    assert.equal(queued?.status, "queued");
    assert.equal(queued?.taskId, "task-1");
    const replay = await repo.updateJob(
      "org-a",
      "imp-1",
      { status: "queued" },
      { expectedStatus: "preview", expectedRequestedById: "u-ada" },
    );
    assert.equal(replay, undefined);

    // Item update & clear payloadKey.
    await repo.updateItem("org-a", "imp-1", "item-1", { status: "succeeded", createdId: "file-123", createdCount: 1 });
    await repo.updateItem("org-a", "imp-1", "item-2", { status: "skipped" });
    const done = await repo.updateJob(
      "org-a",
      "imp-1",
      { status: "completed", completedAt: 3000, payloadKey: undefined },
      { expectedStatus: "queued" },
    );
    assert.equal(done?.status, "completed");
    assert.equal(done?.payloadKey, undefined);

    const updatedItems = await repo.listItems("org-a", "imp-1");
    assert.equal(updatedItems[0].status, "succeeded");
    assert.equal(updatedItems[0].createdId, "file-123");
    assert.equal(updatedItems[1].status, "skipped");

    // Workspace-scoped removal.
    assert.equal(await repo.removeJob("org-b", "imp-1"), false);
    assert.equal(await repo.removeJob("org-a", "imp-1"), true);
    assert.equal(await repo.getJob("org-a", "imp-1"), undefined);
  });
}
