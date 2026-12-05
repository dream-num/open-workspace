import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";
import type { DataExportJob, DataExportManifest, DataExportScope, DataExportStatus } from "@open-workspace/core/data-export";
import { token } from "./module.ts";
import type { BlobStorage } from "./storage.ts";

/*
 * Organization data export (Takeout) ports, repository contract and archive builder (BP18; ADP-050).
 *
 * Modules contribute their own data by registering a DataExporter on DATA_EXPORTERS during startup, keeping every
 * module independent (no module-to-module imports). The admin module orchestrates queued export jobs on the worker
 * and writes portable ZIP archives to the `exports` area of BLOB_STORAGE.
 */

/** The area of BLOB_STORAGE where organization data export archives are stored. */
export const DATA_EXPORT_AREA = "exports";

/** Writer handed to each registered module exporter while building an archive. */
export interface DataExportWriter {
  /** Adds a file at `<app>/<relativePath>` inside the archive. Rejects path traversal or duplicate paths. */
  add(relativePath: string, data: Uint8Array | string, mediaType?: string): void;
  /** Serializes a JSON value (checked against sensitive secret fields) to `<app>/<relativePath>`. */
  addJson(relativePath: string, value: unknown): void;
}

/** Input passed to each module exporter during a background worker run. */
export interface DataExportRequest {
  workspace: string;
  /** Whether this export is organization-wide or a member's own personal Takeout. */
  scope?: DataExportScope;
  /** Optional list of member user ids to restrict the export to; undefined exports the entire organization. */
  users?: readonly string[];
  signal?: AbortSignal;
}

/** Per-app exporter registered by a module on DATA_EXPORTERS. */
export interface DataExporter {
  /** Stable app identifier exposed in admin.export.sources and admin.export.create (e.g. "drive", "chat"). */
  readonly id: string;
  /** Human-readable English app name (e.g. "Drive", "Chat"). */
  readonly name: string;
  /** Short English description of what data this exporter writes. */
  readonly description: string;
  /** Module id checked against workspace.servicesOff (defaults to `id`, e.g. "files" for "drive"). */
  readonly moduleId?: string;
  /** Writes the organization's data for this app into `writer`. Must NEVER include secrets, hashes, tokens or private keys. */
  export(request: DataExportRequest, writer: DataExportWriter): Promise<void>;
}

/** Registry of per-app data exporters bound by the server before modules start. */
export interface DataExporters {
  register(exporter: DataExporter): void;
  list(): readonly DataExporter[];
  get(id: string): DataExporter | undefined;
}

export function dataExporters(): DataExporters {
  const registered = new Map<string, DataExporter>();
  return {
    register(exporter) {
      if (!/^[a-z][a-z0-9_-]{0,63}$/.test(exporter.id)) {
        throw new Error(`Invalid data exporter id "${exporter.id}".`);
      }
      if (registered.has(exporter.id)) {
        throw new Error(`Data exporter "${exporter.id}" is already registered.`);
      }
      registered.set(exporter.id, exporter);
    },
    list: () => [...registered.values()].sort((left, right) => left.id.localeCompare(right.id)),
    get: (id) => registered.get(id),
  };
}

export const DATA_EXPORTERS = token<DataExporters>("workspace.data-exporters", "per-app exporters that contribute organization data to Takeout archives");

/** Stored representation of an organization data export job (includes internal blob storage key). */
export interface StoredDataExport extends Omit<DataExportJob, "downloadUrl"> {
  /** Internal key inside BLOB_STORAGE.area(DATA_EXPORT_AREA); never exposed on the public API. */
  archiveKey?: string;
}

export type DataExportPatch = Partial<Omit<StoredDataExport, "id" | "workspace" | "createdAt" | "requestedBy">>;

export interface DataExportUpdateOptions {
  /** Conditional status guard (CAS): only updates when the stored status matches. */
  expectedStatus?: DataExportStatus | readonly DataExportStatus[];
}

/** Database repository for organization and personal data export jobs (migrations 346, 560). */
export interface DataExportRepository {
  create(entry: StoredDataExport): Promise<void>;
  get(workspace: string, id: string): Promise<StoredDataExport | undefined>;
  list(workspace: string, options?: { status?: DataExportStatus; scope?: DataExportScope; requestedBy?: string; limit?: number }): Promise<StoredDataExport[]>;
  update(workspace: string, id: string, patch: DataExportPatch, options?: DataExportUpdateOptions): Promise<StoredDataExport | undefined>;
  remove(workspace: string, id: string): Promise<boolean>;
  /** Finds ready export jobs across all workspaces whose expiresAt <= now, oldest expiry first. */
  expired(now: number, limit: number): Promise<StoredDataExport[]>;
}

export const DATA_EXPORT_REPOSITORY = token<DataExportRepository>("admin.data-export-repository", "organization data export jobs and their archive metadata");

const clone = <T>(value: T): T => structuredClone(value);

/** In-memory DataExportRepository for unit tests. */
export function memoryDataExports(): DataExportRepository {
  const rows = new Map<string, StoredDataExport>();
  const key = (workspace: string, id: string) => `${workspace}\0${id}`;
  return {
    async create(entry) {
      const k = key(entry.workspace, entry.id);
      if (rows.has(k)) throw new Error(`Export ${entry.id} already exists in ${entry.workspace}.`);
      rows.set(k, clone(entry));
    },
    async get(workspace, id) {
      const found = rows.get(key(workspace, id));
      return found ? clone(found) : undefined;
    },
    async list(workspace, options = {}) {
      const limit = options.limit ?? 50;
      return [...rows.values()]
        .filter((entry) => entry.workspace === workspace
          && (!options.status || entry.status === options.status)
          && (!options.scope || (entry.scope ?? "organization") === options.scope)
          && (!options.requestedBy || entry.requestedBy.id === options.requestedBy))
        .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))
        .slice(0, limit)
        .map(clone);
    },
    async update(workspace, id, patch, options) {
      const k = key(workspace, id);
      const existing = rows.get(k);
      if (!existing) return undefined;
      if (options?.expectedStatus !== undefined) {
        const allowed = typeof options.expectedStatus === "string" ? [options.expectedStatus] : options.expectedStatus;
        if (!allowed.includes(existing.status)) return undefined;
      }
      const updated: StoredDataExport = { ...existing };
      for (const [field, value] of Object.entries(patch)) {
        if (!Object.hasOwn(patch, field)) continue;
        if (value === undefined) delete (updated as unknown as Record<string, unknown>)[field];
        else (updated as unknown as Record<string, unknown>)[field] = clone(value);
      }
      rows.set(k, updated);
      return clone(updated);
    },
    async remove(workspace, id) {
      return rows.delete(key(workspace, id));
    },
    async expired(now, limit) {
      return [...rows.values()]
        .filter((entry) => entry.status === "ready" && entry.expiresAt !== undefined && entry.expiresAt <= now)
        .sort((left, right) => (left.expiresAt ?? 0) - (right.expiresAt ?? 0) || left.id.localeCompare(right.id))
        .slice(0, limit)
        .map(clone);
    },
  };
}

/** Transitions expired ready exports to `expired` and deletes their archives from BLOB_STORAGE. */
export async function purgeExpiredExports(
  repository: DataExportRepository,
  blobs: BlobStorage | undefined,
  now: number,
  limit = 100,
  onExpired?: (entry: StoredDataExport) => Promise<void>,
): Promise<number> {
  const due = await repository.expired(now, limit);
  let purged = 0;
  for (const entry of due) {
    const transitioned = await repository.update(
      entry.workspace,
      entry.id,
      { status: "expired", archiveKey: undefined },
      { expectedStatus: "ready" },
    );
    if (!transitioned) continue;
    if (entry.archiveKey && blobs) {
      await blobs.remove(entry.archiveKey).catch(() => undefined);
    }
    if (onExpired) {
      await onExpired(entry).catch(() => undefined);
    }
    purged++;
  }
  return purged;
}

/**
 * Defense-in-depth guard: refuses known sensitive credential or secret property names in any exported JSON payload
 * so a bug in a module exporter can never silently leak passwords, tokens, keys or secrets into a Takeout archive.
 */
const FORBIDDEN_SECRET_KEYS = new Set([
  "password", "passwordhash", "secrethash", "totpsecret", "otpsecret", "sessiontoken", "refreshtoken",
  "accesstoken", "privatekey", "privatekeypem", "clientsecret", "clientsecrethash", "managehash", "linkhash",
  "tokenhash", "keyhash", "sealedsecret", "jwtkey", "recoverycode", "recoverycodes", "backupcode", "backupcodes",
  "signingkey", "webhooksecret", "apikey", "secretkey", "secretvalue", "passphrase", "credentialsecret",
]);

export function assertNoSensitiveFields(value: unknown, location: string): void {
  const seen = new Set<object>();
  const walk = (current: unknown, path: string): void => {
    if (!current || typeof current !== "object") return;
    if (seen.has(current)) return;
    seen.add(current);
    if (Array.isArray(current)) {
      for (let index = 0; index < current.length; index++) walk(current[index], `${path}[${index}]`);
      return;
    }
    for (const [key, nested] of Object.entries(current as Record<string, unknown>)) {
      const normalized = key.toLowerCase().replaceAll(/[_-]/g, "");
      if (FORBIDDEN_SECRET_KEYS.has(normalized)) {
        throw new Error(`Refused to export sensitive field "${key}" at ${path}.`);
      }
      walk(nested, `${path}.${key}`);
    }
  };
  walk(value, location);
}

/** Normalizes and validates an archive entry path (relative, forward slashes, no traversal). */
export function normalizeArchivePath(path: string): string {
  const normalized = path.replaceAll("\\", "/").replace(/^\/+/, "");
  if (!normalized || normalized.endsWith("/") || normalized.includes("\0")) {
    throw new Error(`Invalid archive path "${path}".`);
  }
  const segments = normalized.split("/");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error(`Unsafe archive path "${path}".`);
    }
  }
  return segments.join("/");
}

export interface ZipEntryInput {
  path: string;
  data: Uint8Array;
  mtime?: Date;
}

/** ZIP32 format header limits (without ZIP64 extensions). */
export const ZIP32_MAX_ENTRIES = 0xffff;
export const ZIP32_MAX_NAME_BYTES = 0xffff;
export const ZIP32_MAX_UINT32 = 0xffffffff;

function dosTimestamp(date: Date): { time: number; date: number } {
  const year = Math.max(1980, Math.min(2107, date.getUTCFullYear()));
  const dosDate = ((year - 1980) << 9) | ((date.getUTCMonth() + 1) << 5) | date.getUTCDate();
  const dosTime = (date.getUTCHours() << 11) | (date.getUTCMinutes() << 5) | (date.getUTCSeconds() >> 1);
  return { time: dosTime, date: dosDate };
}

/**
 * Creates a portable, standard ZIP archive (UTF-8 filenames, CRC-32, deflate compression where smaller)
 * using only Node's built-in `node:zlib`. Enforces ZIP32 header bounds explicitly.
 */
export function createZipArchive(entries: readonly ZipEntryInput[]): Buffer {
  if (entries.length > ZIP32_MAX_ENTRIES) {
    throw new Error(`ZIP32 archive entry limit exceeded (${entries.length} > ${ZIP32_MAX_ENTRIES}).`);
  }
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  const seen = new Set<string>();
  let offset = 0;

  for (const entry of entries) {
    const path = normalizeArchivePath(entry.path);
    if (seen.has(path)) throw new Error(`Duplicate archive entry "${path}".`);
    seen.add(path);

    const nameBytes = Buffer.from(path, "utf8");
    if (nameBytes.length > ZIP32_MAX_NAME_BYTES) {
      throw new Error(`ZIP32 filename length limit exceeded for "${path.slice(0, 48)}..." (${nameBytes.length} > ${ZIP32_MAX_NAME_BYTES} bytes).`);
    }
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    if (raw.length > ZIP32_MAX_UINT32) {
      throw new Error(`ZIP32 entry size limit exceeded for "${path}" (${raw.length} > ${ZIP32_MAX_UINT32} bytes).`);
    }
    const checksum = crc32(raw) >>> 0;
    const deflated = raw.length > 0 ? deflateRawSync(raw) : raw;
    const useDeflate = raw.length > 0 && deflated.length < raw.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : raw;
    if (payload.length > ZIP32_MAX_UINT32) {
      throw new Error(`ZIP32 compressed entry size limit exceeded for "${path}".`);
    }
    if (offset > ZIP32_MAX_UINT32) {
      throw new Error(`ZIP32 archive offset limit exceeded (${offset} > ${ZIP32_MAX_UINT32} bytes).`);
    }
    const stamp = dosTimestamp(entry.mtime ?? new Date(0));

    // Local file header (30 bytes + filename).
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed to extract (2.0)
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    localParts.push(local, nameBytes, payload);

    // Central directory header (46 bytes + filename).
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4); // version made by
    central.writeUInt16LE(20, 6); // version needed
    central.writeUInt16LE(0x0800, 8); // UTF-8 filename flag
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt16LE(0, 30); // extra length
    central.writeUInt16LE(0, 32); // comment length
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal file attributes
    central.writeUInt32LE(0, 38); // external file attributes
    central.writeUInt32LE(offset, 42); // local header offset
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + payload.length;
  }

  const centralBuffer = Buffer.concat(centralParts);
  if (offset > ZIP32_MAX_UINT32 || centralBuffer.length > ZIP32_MAX_UINT32) {
    throw new Error("ZIP32 archive size limit exceeded (max 4 GiB).");
  }
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central dir
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

/** Reads and verifies (CRC-32 + sizes) all entries from a ZIP archive produced by `createZipArchive`. */
export function readZipArchive(archive: Buffer): Map<string, Buffer> {
  if (archive.length < 22) throw new Error("Archive is truncated.");
  let eocdOffset = -1;
  const minOffset = Math.max(0, archive.length - 22 - 65_535);
  for (let pos = archive.length - 22; pos >= minOffset; pos--) {
    if (archive.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error("ZIP end-of-central-directory record not found.");
  const totalEntries = archive.readUInt16LE(eocdOffset + 10);
  const centralSize = archive.readUInt32LE(eocdOffset + 12);
  const centralOffset = archive.readUInt32LE(eocdOffset + 16);
  if (centralOffset + centralSize > eocdOffset) throw new Error("ZIP central directory out of bounds.");

  const result = new Map<string, Buffer>();
  let cursor = centralOffset;
  for (let index = 0; index < totalEntries; index++) {
    if (archive.readUInt32LE(cursor) !== 0x02014b50) throw new Error("Invalid ZIP central directory header.");
    const method = archive.readUInt16LE(cursor + 10);
    const expectedCrc = archive.readUInt32LE(cursor + 16);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const uncompressedSize = archive.readUInt32LE(cursor + 24);
    const nameLen = archive.readUInt16LE(cursor + 28);
    const extraLen = archive.readUInt16LE(cursor + 30);
    const commentLen = archive.readUInt16LE(cursor + 32);
    const localOffset = archive.readUInt32LE(cursor + 42);
    const name = archive.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (archive.readUInt32LE(localOffset) !== 0x04034b50) throw new Error(`Invalid local header for ${name}.`);
    const localNameLen = archive.readUInt16LE(localOffset + 26);
    const localExtraLen = archive.readUInt16LE(localOffset + 28);
    const localName = archive.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString("utf8");
    if (localName !== name) throw new Error(`ZIP local filename mismatch for ${name}.`);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = archive.subarray(dataStart, dataStart + compressedSize);
    const raw = method === 0 ? Buffer.from(compressed)
      : method === 8 ? inflateRawSync(compressed)
      : (() => { throw new Error(`Unsupported ZIP compression method ${method} for ${name}.`); })();
    if (raw.length !== uncompressedSize) throw new Error(`Uncompressed size mismatch for ${name}.`);
    if ((crc32(raw) >>> 0) !== expectedCrc) throw new Error(`CRC-32 mismatch for ${name}.`);
    result.set(name, raw);
  }
  return result;
}

/** Shared repository contract test run against memory, SQLite and PostgreSQL implementations. */
export function dataExportRepositoryContract(name: string, open: () => Promise<DataExportRepository> | DataExportRepository) {
  test(`${name}: creates, reads, lists, updates, expires and deletes workspace-scoped data exports`, async () => {
    const repo = await open();
    const manifest: DataExportManifest = {
      formatVersion: 1, exportId: "exp-1", workspace: "org-a",
      requestedBy: { id: "u-ada", name: "Ada" },
      apps: ["drive", "chat"], createdAt: 1000, completedAt: 2000,
      entries: [{ path: "drive/catalog.json", app: "drive", mediaType: "application/json", size: 2, sha256: "a".repeat(64) }],
      totals: { files: 1, bytes: 2 },
      notes: ["Secrets excluded."],
    };

    await repo.create({
      id: "exp-1", workspace: "org-a", status: "queued", apps: ["drive", "chat"],
      requestedBy: { id: "u-ada", name: "Ada" }, taskId: "task-1", createdAt: 1000,
    });
    await repo.create({
      id: "exp-2", workspace: "org-a", status: "queued", apps: ["organization"], users: ["u-ada"],
      requestedBy: { id: "u-ada", name: "Ada" }, taskId: "task-2", createdAt: 1500,
    });
    await repo.create({
      id: "exp-other", workspace: "org-b", status: "queued", apps: ["drive"],
      requestedBy: { id: "u-bob", name: "Bob" }, taskId: "task-3", createdAt: 1200,
    });

    // Strict workspace isolation on get and list.
    assert.equal(await repo.get("org-b", "exp-1"), undefined);
    const listedA = await repo.list("org-a");
    assert.deepEqual(listedA.map((entry) => entry.id), ["exp-2", "exp-1"]);
    assert.deepEqual(listedA[0].users, ["u-ada"]);
    assert.deepEqual((await repo.list("org-b")).map((entry) => entry.id), ["exp-other"]);

    // Update transitions and manifest storage.
    const ready = await repo.update("org-a", "exp-1", {
      status: "ready", startedAt: 1100, completedAt: 2000, expiresAt: 5000,
      archiveKey: "org-a-exp-1.zip", archiveSize: 512, archiveSha256: "b".repeat(64), fileCount: 1, manifest,
    });
    assert.equal(ready?.status, "ready");
    assert.equal(ready?.archiveKey, "org-a-exp-1.zip");
    assert.deepEqual(ready?.manifest, manifest);

    // Filter by status.
    assert.deepEqual((await repo.list("org-a", { status: "ready" })).map((entry) => entry.id), ["exp-1"]);
    assert.deepEqual((await repo.list("org-a", { status: "queued" })).map((entry) => entry.id), ["exp-2"]);

    // Expired lookup only returns ready jobs past expiresAt.
    assert.deepEqual(await repo.expired(4999, 10), []);
    assert.deepEqual((await repo.expired(5000, 10)).map((entry) => entry.id), ["exp-1"]);

    // Clearing archiveKey when transitioning to expired with status CAS guard.
    assert.equal(await repo.update("org-a", "exp-1", { status: "expired" }, { expectedStatus: "running" }), undefined);
    const expired = await repo.update("org-a", "exp-1", { status: "expired", archiveKey: undefined }, { expectedStatus: "ready" });
    assert.equal(expired?.status, "expired");
    assert.equal(expired?.archiveKey, undefined);
    assert.deepEqual(await repo.expired(9999, 10), []);

    // Partial update must NOT clobber untouched columns, and CAS prevents overwriting a concurrent cancel.
    const started = await repo.update("org-a", "exp-2", { status: "running", startedAt: 1600 }, { expectedStatus: "queued" });
    assert.equal(started?.status, "running");
    assert.equal(started?.taskId, "task-2");
    assert.deepEqual(started?.users, ["u-ada"]);
    const cancelled = await repo.update("org-a", "exp-2", { status: "cancelled", completedAt: 1700 }, { expectedStatus: ["queued", "running"] });
    assert.equal(cancelled?.status, "cancelled");
    assert.equal(cancelled?.startedAt, 1600);
    // Worker trying to transition running -> ready after cancel fails cleanly.
    const lateReady = await repo.update("org-a", "exp-2", { status: "ready", archiveKey: "late.zip" }, { expectedStatus: "running" });
    assert.equal(lateReady, undefined);
    assert.equal((await repo.get("org-a", "exp-2"))?.status, "cancelled");
    assert.equal((await repo.get("org-a", "exp-2"))?.archiveKey, undefined);

    // Removal is workspace-scoped.
    assert.equal(await repo.remove("org-b", "exp-1"), false);
    assert.equal(await repo.remove("org-a", "exp-1"), true);
    assert.equal(await repo.get("org-a", "exp-1"), undefined);
  });
}
