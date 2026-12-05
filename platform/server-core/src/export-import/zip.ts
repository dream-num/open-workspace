import { crc32, inflateRawSync } from "node:zlib";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  EXPORT_IMPORT_MAX_ARCHIVE_BYTES,
  EXPORT_IMPORT_MAX_COMPRESSION_RATIO,
  EXPORT_IMPORT_MAX_ENTRIES,
  EXPORT_IMPORT_MAX_SINGLE_FILE_BYTES,
  EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES,
} from "@open-workspace/core/export-import";

/*
 * Hardened ZIP reader & path validator for file-based export imports (BP53).
 *
 * Security invariants:
 * - Bounded archive byte size (default 32 MiB), bounded entry count (default 2,000),
 *   bounded single-entry uncompressed size (default 32 MiB), and bounded cumulative
 *   uncompressed bytes (default 128 MiB).
 * - Zip-bomb defense at BOTH header check and native zlib inflation (`maxOutputLength`),
 *   plus compression ratio enforcement (default 100x).
 * - Strict zip-slip protection: rejects `..` segments, absolute POSIX/UNC paths,
 *   Windows drive prefixes (`C:...`), NUL bytes, control characters, and Unix symlinks
 *   (`S_IFLNK = 0o120000` in external file attributes).
 * - Rejects encrypted entries and verifies CRC-32 and exact uncompressed byte lengths.
 */

export interface SafeZipLimits {
  maxArchiveBytes?: number;
  maxEntries?: number;
  maxSingleFileBytes?: number;
  maxUncompressedBytes?: number;
  maxCompressionRatio?: number;
}

export interface ExtractedZipEntry {
  path: string;
  data: Buffer;
}

const UNIX_MODE_MASK = 0o170000;
const UNIX_SYMLINK_MODE = 0o120000;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/**
 * Validates and normalizes a relative import path from a ZIP entry or uploaded file batch.
 * Rejects zip-slip path traversal (`..`), absolute paths, Windows drive letters, NUL/control bytes,
 * and overly long or empty paths.
 */
export function sanitizeRelativeImportPath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    throw new WorkspaceError("invalid_input", "Archive entry path must not be empty.");
  }
  if (rawPath.length > 1024) {
    throw new WorkspaceError("invalid_input", "Archive entry path is too long (maximum 1,024 characters).");
  }
  if (rawPath.includes("\0") || CONTROL_CHAR_RE.test(rawPath)) {
    throw new WorkspaceError("invalid_input", `Unsafe archive path "${rawPath.slice(0, 64)}": control characters are not allowed.`);
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("\\") || WINDOWS_DRIVE_RE.test(rawPath)) {
    throw new WorkspaceError("invalid_input", `Unsafe archive path "${rawPath.slice(0, 64)}": absolute paths are not allowed.`);
  }
  const normalized = rawPath.replaceAll("\\", "/");
  if (normalized.startsWith("/") || normalized.endsWith("/")) {
    throw new WorkspaceError("invalid_input", `Unsafe archive path "${rawPath.slice(0, 64)}": path must name a relative file.`);
  }
  const rawSegments = normalized.split("/");
  const cleanSegments: string[] = [];
  for (const segment of rawSegments) {
    if (segment === "" || segment === ".") {
      throw new WorkspaceError("invalid_input", `Unsafe archive path "${rawPath.slice(0, 64)}": empty or relative dot segments are not allowed.`);
    }
    if (segment === "..") {
      throw new WorkspaceError("invalid_input", `Unsafe archive path "${rawPath.slice(0, 64)}": path traversal ("..") is rejected.`);
    }
    if (WINDOWS_DRIVE_RE.test(segment)) {
      throw new WorkspaceError("invalid_input", `Unsafe archive path "${rawPath.slice(0, 64)}": drive prefixes are not allowed.`);
    }
    cleanSegments.push(segment);
  }
  if (cleanSegments.length === 0 || cleanSegments.length > 32) {
    throw new WorkspaceError("invalid_input", `Archive path "${rawPath.slice(0, 64)}" exceeds maximum folder depth (32).`);
  }
  return cleanSegments.join("/");
}

/** True for OS archive junk entries such as macOS `__MACOSX/` resource forks and `.DS_Store`. */
export function isOsArchiveJunk(rawPath: string): boolean {
  const normalized = rawPath.replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.length === 0) return true;
  if (segments[0] === "__MACOSX") return true;
  const base = segments[segments.length - 1];
  return base === ".DS_Store" || base === "Thumbs.db" || base === "desktop.ini" || base.startsWith("._");
}

function checkCompressionRatio(
  name: string,
  compressedSize: number,
  uncompressedSize: number,
  maxRatio: number,
): void {
  if (uncompressedSize === 0) return;
  // Enforce ratio strictly for any entry whose uncompressed output exceeds 64 KiB
  // OR whose compressed size is >= 1024 bytes, preventing tiny plain CSVs from false-positiving
  // while blocking all zip bombs (including tiny 100-byte deflate streams expanding to megabytes).
  const checkable = uncompressedSize > 65_536 || compressedSize >= 1024;
  if (!checkable) return;
  const effectiveCompressed = Math.max(1, compressedSize);
  if (uncompressedSize / effectiveCompressed > maxRatio) {
    throw new WorkspaceError(
      "invalid_input",
      `Archive entry "${name.slice(0, 80)}" rejected: compression ratio exceeds safety limit (${maxRatio}:1, possible zip bomb).`,
    );
  }
}

/**
 * Safely reads a standard ZIP archive with strict bounds against zip-slip, symlinks,
 * zip bombs, forged headers, encrypted entries, and CRC mismatches.
 */
export function readArchiveSafely(
  input: Uint8Array,
  limits: SafeZipLimits = {},
): ExtractedZipEntry[] {
  const maxArchiveBytes = limits.maxArchiveBytes ?? EXPORT_IMPORT_MAX_ARCHIVE_BYTES;
  const maxEntries = limits.maxEntries ?? EXPORT_IMPORT_MAX_ENTRIES;
  const maxSingleFileBytes = limits.maxSingleFileBytes ?? EXPORT_IMPORT_MAX_SINGLE_FILE_BYTES;
  const maxUncompressedBytes = limits.maxUncompressedBytes ?? EXPORT_IMPORT_MAX_UNCOMPRESSED_BYTES;
  const maxCompressionRatio = limits.maxCompressionRatio ?? EXPORT_IMPORT_MAX_COMPRESSION_RATIO;

  const archive = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (archive.length > maxArchiveBytes) {
    throw new WorkspaceError(
      "invalid_input",
      `Archive exceeds maximum allowed size of ${Math.floor(maxArchiveBytes / (1024 * 1024))} MiB.`,
    );
  }
  if (archive.length < 22) {
    throw new WorkspaceError("invalid_input", "The uploaded file is not a valid ZIP archive (truncated header).");
  }

  // Locate End of Central Directory (EOCD) record from the tail.
  let eocdOffset = -1;
  const minOffset = Math.max(0, archive.length - 22 - 65_535);
  for (let pos = archive.length - 22; pos >= minOffset; pos--) {
    if (archive.readUInt32LE(pos) === 0x06054b50) {
      const commentLen = archive.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === archive.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset < 0) {
    throw new WorkspaceError("invalid_input", "The uploaded file is not a valid ZIP archive (missing end-of-central-directory).");
  }

  const diskNumber = archive.readUInt16LE(eocdOffset + 4);
  const centralDisk = archive.readUInt16LE(eocdOffset + 6);
  if (diskNumber !== 0 || centralDisk !== 0) {
    throw new WorkspaceError("invalid_input", "Multi-disk ZIP archives are not supported.");
  }

  const totalEntries = archive.readUInt16LE(eocdOffset + 10);
  const centralSize = archive.readUInt32LE(eocdOffset + 12);
  const centralOffset = archive.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || centralSize === 0xffffffff || centralOffset === 0xffffffff) {
    throw new WorkspaceError("invalid_input", "ZIP64 archives exceeding standard 32-bit bounds are not supported.");
  }
  if (totalEntries > maxEntries) {
    throw new WorkspaceError("invalid_input", `Archive contains ${totalEntries} entries, exceeding the maximum limit of ${maxEntries}.`);
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw new WorkspaceError("invalid_input", "ZIP central directory is corrupt or out of bounds.");
  }

  const entries: ExtractedZipEntry[] = [];
  const seenPaths = new Set<string>();
  let cumulativeBytes = 0;
  let cursor = centralOffset;

  for (let index = 0; index < totalEntries; index++) {
    if (cursor + 46 > centralOffset + centralSize) {
      throw new WorkspaceError("invalid_input", "ZIP central directory ended unexpectedly.");
    }
    if (archive.readUInt32LE(cursor) !== 0x02014b50) {
      throw new WorkspaceError("invalid_input", "ZIP archive contains an invalid central directory header.");
    }

    const versionMadeBy = archive.readUInt16LE(cursor + 4);
    const flags = archive.readUInt16LE(cursor + 8);
    const method = archive.readUInt16LE(cursor + 10);
    const expectedCrc = archive.readUInt32LE(cursor + 16);
    const compressedSize = archive.readUInt32LE(cursor + 20);
    const uncompressedSize = archive.readUInt32LE(cursor + 24);
    const nameLen = archive.readUInt16LE(cursor + 28);
    const extraLen = archive.readUInt16LE(cursor + 30);
    const commentLen = archive.readUInt16LE(cursor + 32);
    const externalAttrs = archive.readUInt32LE(cursor + 38);
    const localOffset = archive.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > centralOffset + centralSize) {
      throw new WorkspaceError("invalid_input", "ZIP central directory entry exceeds directory bounds.");
    }

    const rawName = archive.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor = recordEnd;

    // Reject encrypted entries immediately.
    if ((flags & 0x0001) !== 0) {
      throw new WorkspaceError("invalid_input", `Archive entry "${rawName.slice(0, 64)}" is password-protected; encrypted ZIP entries are not supported.`);
    }

    // Reject symbolic links (Unix host OS = 3 or explicit S_IFLNK mode bits in upper 16 bits of external attributes).
    const hostOs = versionMadeBy >> 8;
    const unixMode = (externalAttrs >>> 16) & UNIX_MODE_MASK;
    if (unixMode === UNIX_SYMLINK_MODE || (hostOs === 3 && ((externalAttrs >>> 16) & 0o120000) === 0o120000 && unixMode === UNIX_SYMLINK_MODE)) {
      throw new WorkspaceError("invalid_input", `Archive entry "${rawName.slice(0, 64)}" is a symbolic link, which is not allowed.`);
    }

    // Directory entries: validate against zip-slip and skip (folders are created from file paths).
    if (rawName.endsWith("/") || rawName.endsWith("\\")) {
      const trimmed = rawName.replace(/[\\/]+$/, "");
      if (trimmed.length > 0 && !isOsArchiveJunk(trimmed)) {
        // Still reject traversal directory entries like "../evil/".
        sanitizeRelativeImportPath(`${trimmed}/placeholder`);
      }
      continue;
    }

    if (isOsArchiveJunk(rawName)) continue;

    // Strict zip-slip validation on every non-junk entry.
    const cleanPath = sanitizeRelativeImportPath(rawName);
    if (seenPaths.has(cleanPath)) {
      throw new WorkspaceError("invalid_input", `Archive contains duplicate entry path "${cleanPath}".`);
    }
    seenPaths.add(cleanPath);

    // Pre-inflation size and ratio checks.
    if (uncompressedSize > maxSingleFileBytes) {
      throw new WorkspaceError(
        "invalid_input",
        `Archive entry "${cleanPath}" exceeds the maximum single-file size (${Math.floor(maxSingleFileBytes / (1024 * 1024))} MiB).`,
      );
    }
    if (cumulativeBytes + uncompressedSize > maxUncompressedBytes) {
      throw new WorkspaceError(
        "invalid_input",
        `Archive exceeds maximum cumulative uncompressed size of ${Math.floor(maxUncompressedBytes / (1024 * 1024))} MiB.`,
      );
    }
    checkCompressionRatio(cleanPath, compressedSize, uncompressedSize, maxCompressionRatio);

    // Validate local file header.
    if (localOffset + 30 > centralOffset) {
      throw new WorkspaceError("invalid_input", `ZIP local header for "${cleanPath}" is out of bounds.`);
    }
    if (archive.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new WorkspaceError("invalid_input", `Invalid ZIP local header for "${cleanPath}".`);
    }
    const localNameLen = archive.readUInt16LE(localOffset + 26);
    const localExtraLen = archive.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    if (dataStart + compressedSize > centralOffset) {
      throw new WorkspaceError("invalid_input", `ZIP compressed payload for "${cleanPath}" is out of bounds.`);
    }
    const localName = archive.subarray(localOffset + 30, localOffset + 30 + localNameLen).toString("utf8");
    if (localName !== rawName) {
      throw new WorkspaceError("invalid_input", `ZIP local filename mismatch for "${cleanPath}".`);
    }

    const compressed = archive.subarray(dataStart, dataStart + compressedSize);
    let raw: Buffer;
    if (method === 0) {
      if (compressed.length !== uncompressedSize) {
        throw new WorkspaceError("invalid_input", `Stored ZIP entry "${cleanPath}" has inconsistent byte length.`);
      }
      raw = Buffer.from(compressed);
    } else if (method === 8) {
      const remainingBudget = Math.min(maxSingleFileBytes, maxUncompressedBytes - cumulativeBytes);
      // Also cap by declared ratio guard so forged uncompressedSize=0 streams can't expand infinitely.
      const ratioBudget = compressedSize > 0
        ? Math.max(65_536, compressedSize * maxCompressionRatio)
        : 65_536;
      const maxOutputLength = Math.min(remainingBudget, ratioBudget);
      try {
        raw = inflateRawSync(compressed, { maxOutputLength });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/maxOutputLength|length|buffer/i.test(message)) {
          throw new WorkspaceError(
            "invalid_input",
            `Archive entry "${cleanPath}" rejected: decompressed output exceeded safety limit (possible zip bomb).`,
          );
        }
        throw new WorkspaceError("invalid_input", `Archive entry "${cleanPath}" could not be decompressed.`);
      }
    } else {
      throw new WorkspaceError("invalid_input", `Unsupported ZIP compression method ${method} for "${cleanPath}".`);
    }

    if (raw.length !== uncompressedSize) {
      throw new WorkspaceError("invalid_input", `Archive entry "${cleanPath}" uncompressed size does not match header.`);
    }
    checkCompressionRatio(cleanPath, compressedSize, raw.length, maxCompressionRatio);
    if ((crc32(raw) >>> 0) !== expectedCrc) {
      throw new WorkspaceError("invalid_input", `Archive entry "${cleanPath}" failed CRC-32 integrity check.`);
    }

    cumulativeBytes += raw.length;
    if (cumulativeBytes > maxUncompressedBytes) {
      throw new WorkspaceError(
        "invalid_input",
        `Archive exceeds maximum cumulative uncompressed size of ${Math.floor(maxUncompressedBytes / (1024 * 1024))} MiB.`,
      );
    }
    entries.push({ path: cleanPath, data: raw });
  }

  return entries;
}
