import { mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";

const MAX_ARCHIVE_BYTES = 256 * 1024;
const MAX_ENTRIES = 32;
const MAX_ENTRY_BYTES = 64 * 1024;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isZip(bytes) {
  return bytes.byteLength >= 22
    && bytes[0] === 0x50 && bytes[1] === 0x4b
    && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06));
}

function isOsJunk(rawName) {
  const segments = rawName.replaceAll("\\", "/").split("/").filter(Boolean);
  if (!segments.length) return true;
  if (segments[0] === "__MACOSX") return true;
  const base = segments[segments.length - 1];
  return base === ".DS_Store" || base === "Thumbs.db" || base === "desktop.ini" || base.startsWith("._");
}

function safeEntryBase(rawName) {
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

function parseZip(bytes) {
  if (bytes.byteLength < 22 || bytes.byteLength > MAX_ARCHIVE_BYTES) throw new Error("invalid");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50 && i + 22 + view.getUint16(i + 20, true) === bytes.byteLength) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("invalid");
  const disk = view.getUint16(eocd + 4, true);
  const cdDisk = view.getUint16(eocd + 6, true);
  const entryCount = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  if (disk !== 0 || cdDisk !== 0 || entryCount === 0 || entryCount > MAX_ENTRIES || cdOffset + cdSize > eocd) {
    throw new Error("invalid");
  }

  let license;
  let licenseKey;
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
    if (entryEnd > cdEnd || (flags & 0x1) !== 0) throw new Error("invalid");
    const name = Buffer.from(bytes.buffer, bytes.byteOffset + cursor + 46, nameLength).toString("utf8");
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

    let out;
    if (method === 0) {
      if (compressed.byteLength !== uncompressedSize) throw new Error("invalid");
      out = Buffer.from(compressed);
    } else if (method === 8) {
      out = inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
      if (out.byteLength !== uncompressedSize) throw new Error("invalid");
    } else {
      throw new Error("invalid");
    }
    const text = out.toString("utf8").trim();
    if (!text) throw new Error("invalid");
    if (key === "license.txt") {
      if (license !== undefined) throw new Error("invalid");
      license = text;
    } else {
      if (licenseKey !== undefined) throw new Error("invalid");
      licenseKey = text;
    }
  }
  if (!license || !licenseKey) throw new Error("invalid");
  return { license, licenseKey };
}

function parse(input) {
  if (input instanceof Uint8Array && isZip(input)) {
    try { return parseZip(input); } catch {
      throw new Error("Supply a Univer license ZIP (license.txt and licenseKey.txt) or JSON with nonempty license and licenseKey strings.");
    }
  }
  const text = input instanceof Uint8Array ? Buffer.from(input).toString("utf8") : input;
  let value;
  try { value = JSON.parse(text); } catch { /* Use one message without echoing input. */ }
  if (!value || typeof value.license !== "string" || !value.license.trim() ||
      typeof value.licenseKey !== "string" || !value.licenseKey.trim()) {
    throw new Error("Supply JSON with nonempty license and licenseKey strings.");
  }
  return { license: value.license.trim(), licenseKey: value.licenseKey.trim() };
}

export async function saveLicense(data, input) {
  const pair = parse(input);
  await mkdir(data, { recursive: true, mode: 0o700 });
  const temporary = join(data, ".license-" + randomUUID());
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(JSON.stringify(pair) + "\n");
    await file.sync();
    await file.close();
    await rename(temporary, join(data, "license.json"));
  } finally {
    await file.close();
    await rm(temporary, { force: true });
  }
}

export async function loadLicense(data, env) {
  if (env.UNIVER_LICENSE || env.UNIVER_LICENSE_KEY) return;
  let text;
  try { text = await readFile(join(data, "license.json"), "utf8"); }
  catch (error) { if (error.code === "ENOENT") return; throw error; }
  const { license, licenseKey } = parse(text);
  env.UNIVER_LICENSE = license;
  env.UNIVER_LICENSE_KEY = licenseKey;
}
