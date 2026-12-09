export interface LicenseFilePair {
  license: string;
  licenseKey: string;
}

const MAX_ARCHIVE_BYTES = 256 * 1024;
const MAX_ENTRIES = 32;
const MAX_ENTRY_BYTES = 64 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

const decoder = new TextDecoder("utf-8", { fatal: true });

function isZip(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 22
    && bytes[0] === 0x50 && bytes[1] === 0x4b
    && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06));
}

function isOsJunk(rawName: string): boolean {
  const segments = rawName.replaceAll("\\", "/").split("/").filter(Boolean);
  if (!segments.length) return true;
  if (segments[0] === "__MACOSX") return true;
  const base = segments[segments.length - 1];
  return base === ".DS_Store" || base === "Thumbs.db" || base === "desktop.ini" || base.startsWith("._");
}

function safeEntryBase(rawName: string): string | undefined {
  if (!rawName || rawName.length > 512 || CONTROL_CHAR_RE.test(rawName)) throw new Error("invalid");
  const normalized = rawName.replaceAll("\\", "/");
  if (normalized.endsWith("/")) return undefined;
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) throw new Error("invalid");
  const segments = normalized.split("/");
  if (segments.length > 4) throw new Error("invalid");
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || /^[A-Za-z]:/.test(segment)) throw new Error("invalid");
  }
  return segments[segments.length - 1];
}

async function inflateRawBounded(compressed: Uint8Array, expectedSize: number): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") throw new Error("invalid");
  const copy = new Uint8Array(compressed.byteLength);
  copy.set(compressed);
  const stream = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  }).pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_ENTRY_BYTES || (expectedSize > 0 && total > expectedSize)) throw new Error("invalid");
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  if (expectedSize > 0 && out.byteLength !== expectedSize) throw new Error("invalid");
  return out;
}

/** Extracts `license.txt` and `licenseKey.txt` from a Univer-issued ZIP archive with strict size and path bounds. */
export async function parseLicenseZipBytes(bytes: Uint8Array): Promise<LicenseFilePair> {
  if (bytes.byteLength < 22 || bytes.byteLength > MAX_ARCHIVE_BYTES) throw new Error("invalid");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      const commentLength = view.getUint16(i + 20, true);
      if (i + 22 + commentLength === bytes.byteLength) {
        eocd = i;
        break;
      }
    }
  }
  if (eocd < 0) throw new Error("invalid");
  const disk = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const entryCount = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (disk !== 0 || cdDisk !== 0 || entryCount === 0 || entryCount > MAX_ENTRIES) throw new Error("invalid");
  if (cdOffset + cdSize > eocd) throw new Error("invalid");

  let licenseText: string | undefined;
  let licenseKeyText: string | undefined;
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  for (let index = 0; index < entryCount; index++) {
    if (cursor + 46 > cdEnd || view.getUint32(cursor, true) !== 0x02014b50) throw new Error("invalid");
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const entryEnd = cursor + 46 + nameLength + extraLength + commentLength;
    if (entryEnd > cdEnd) throw new Error("invalid");
    if ((flags & 0x1) !== 0) throw new Error("invalid");
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    cursor = entryEnd;

    if (isOsJunk(name)) continue;
    const base = safeEntryBase(name);
    if (!base) continue;
    const key = base.toLowerCase();
    if (key !== "license.txt" && key !== "licensekey.txt") continue;
    if (uncompressedSize === 0 || uncompressedSize > MAX_ENTRY_BYTES || compressedSize > bytes.byteLength) throw new Error("invalid");
    if (localOffset + 30 > bytes.byteLength || view.getUint32(localOffset, true) !== 0x04034b50) throw new Error("invalid");
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (dataStart + compressedSize > bytes.byteLength) throw new Error("invalid");
    const compressed = bytes.subarray(dataStart, dataStart + compressedSize);

    let contentBytes: Uint8Array;
    if (method === 0) {
      if (compressed.byteLength !== uncompressedSize) throw new Error("invalid");
      contentBytes = compressed;
    } else if (method === 8) {
      contentBytes = await inflateRawBounded(compressed, uncompressedSize);
    } else {
      throw new Error("invalid");
    }
    const text = decoder.decode(contentBytes).trim();
    if (!text) throw new Error("invalid");
    if (key === "license.txt") {
      if (licenseText !== undefined) throw new Error("invalid");
      licenseText = text;
    } else {
      if (licenseKeyText !== undefined) throw new Error("invalid");
      licenseKeyText = text;
    }
  }
  if (!licenseText || !licenseKeyText) throw new Error("invalid");
  return { license: licenseText, licenseKey: licenseKeyText };
}

/** Parses a Univer license pair from either a Univer-issued `.zip` (`license.txt` + `licenseKey.txt`) or `.json` file. */
export async function parseLicenseUpload(bytes: Uint8Array): Promise<LicenseFilePair> {
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_ARCHIVE_BYTES) throw new Error("invalid");
  if (isZip(bytes)) return parseLicenseZipBytes(bytes);
  const text = decoder.decode(bytes);
  const parsed = JSON.parse(text) as { license?: unknown; licenseKey?: unknown };
  if (typeof parsed?.license !== "string" || !parsed.license.trim() || typeof parsed?.licenseKey !== "string" || !parsed.licenseKey.trim()) {
    throw new Error("invalid");
  }
  return { license: parsed.license.trim(), licenseKey: parsed.licenseKey.trim() };
}
