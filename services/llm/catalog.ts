import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import { dirname, join, relative } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";

/** Only commercial-use permissive licenses may enter the local model catalog (decision 0019). */
export const ALLOWED_MODEL_LICENSES = ["Apache-2.0", "MIT"] as const;
export type AllowedModelLicense = (typeof ALLOWED_MODEL_LICENSES)[number];

const MAX_REDIRECTS = 5;

const blockedAddresses = new BlockList();
blockedAddresses.addSubnet("0.0.0.0", 8, "ipv4");
blockedAddresses.addSubnet("10.0.0.0", 8, "ipv4");
blockedAddresses.addSubnet("100.64.0.0", 10, "ipv4");
blockedAddresses.addSubnet("127.0.0.0", 8, "ipv4");
blockedAddresses.addSubnet("169.254.0.0", 16, "ipv4");
blockedAddresses.addSubnet("172.16.0.0", 12, "ipv4");
blockedAddresses.addSubnet("192.168.0.0", 16, "ipv4");
blockedAddresses.addSubnet("224.0.0.0", 4, "ipv4");
blockedAddresses.addSubnet("240.0.0.0", 4, "ipv4");
blockedAddresses.addAddress("::", "ipv6");
blockedAddresses.addAddress("::1", "ipv6");
blockedAddresses.addSubnet("fc00::", 7, "ipv6");
blockedAddresses.addSubnet("fe80::", 10, "ipv6");
blockedAddresses.addSubnet("ff00::", 8, "ipv6");
blockedAddresses.addSubnet("64:ff9b::", 96, "ipv6");

/** Extracts the embedded IPv4 address from an IPv4-mapped IPv6 literal (`::ffff:x.x.x.x` or `::ffff:hhhh:hhhh`). */
function mappedIpv4(host: string): string | undefined {
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(host);
  if (dotted && isIP(dotted[1]) === 4) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (!hex) return undefined;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/** Validates that a catalog download or redirect URL is HTTPS without credentials and does not target local/private IPs. */
export function assertSafeCatalogUrl(rawUrl: string): URL {
  let url: URL;
  try { url = new URL(rawUrl); } catch { throw new Error("Invalid catalog URL."); }
  if (url.protocol !== "https:") throw new Error("Catalog URL must use HTTPS.");
  if (url.username || url.password) throw new Error("Catalog URL must not include credentials.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const normalizedHost = host.replace(/\.+$/, "");
  if (!normalizedHost || normalizedHost === "localhost" || normalizedHost.endsWith(".localhost")) {
    throw new Error("Catalog URL must not target localhost.");
  }
  const family = isIP(host);
  if (family === 4) {
    if (blockedAddresses.check(host, "ipv4")) throw new Error("Catalog URL must not target a private, loopback, link-local or unspecified IP address.");
  } else if (family === 6) {
    if (blockedAddresses.check(host, "ipv6")) throw new Error("Catalog URL must not target a private, loopback, link-local or unspecified IP address.");
    const embedded = mappedIpv4(host);
    if (embedded && blockedAddresses.check(embedded, "ipv4")) {
      throw new Error("Catalog URL must not target a private, loopback, link-local or unspecified IP address.");
    }
  }
  return url;
}

function assertSafeDirectory(directory: string): void {
  if (!directory.trim() || directory.includes("\0")) throw new Error("Invalid model directory path.");
}

async function resolveContainedFile(directory: string, filename: string): Promise<{ dirReal: string; target: string }> {
  assertSafeDirectory(directory);
  if (!filename || filename.includes("\0") || filename.includes("/") || filename.includes("\\") || filename === "." || filename === "..") {
    throw new Error("Invalid catalog filename.");
  }
  const dirReal = await realpath(directory);
  const target = join(dirReal, filename);
  if (dirname(target) !== dirReal || relative(dirReal, target) !== filename) {
    throw new Error("Model file path escapes the configured directory.");
  }
  return { dirReal, target };
}

export interface CatalogEntry {
  readonly id: string;
  readonly kind: "chat" | "embedding";
  readonly publisher: string;
  readonly version: string;
  readonly contextLength: number;
  readonly file: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly license: string;
  readonly source: string;
}

export interface ModelProvenance {
  id: string;
  kind: "chat" | "embedding";
  publisher: string;
  version: string;
  license: AllowedModelLicense;
  source: string;
  file: string;
  bytes: number;
  sha256: string;
  contextLength: number;
  fetchedAt: number;
}

export interface ProvenanceDocument {
  schemaVersion: 1;
  models: ModelProvenance[];
}

export const PROVENANCE_FILE = "catalog-provenance.json";

export const catalog: readonly CatalogEntry[] = [
  {
    id: "qwen2.5-0.5b-instruct",
    kind: "chat",
    publisher: "Qwen",
    version: "9217f5db79a29953eb74d5343926648285ec7e67",
    contextLength: 4096,
    file: "qwen2.5-0.5b-instruct-q4_k_m.gguf",
    bytes: 491400032,
    sha256: "74a4da8c9fdbcd15bd1f6d01d621410d31c6fc00986f5eb687824e7b93d7a9db",
    license: "Apache-2.0",
    source: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/9217f5db79a29953eb74d5343926648285ec7e67/qwen2.5-0.5b-instruct-q4_k_m.gguf",
  },
  {
    id: "nomic-embed-text-v1.5",
    kind: "embedding",
    publisher: "nomic-ai",
    version: "0188c9bf409793f810680a5a431e7b899c46104c",
    contextLength: 2048,
    file: "nomic-embed-text-v1.5.Q4_K_M.gguf",
    bytes: 84106624,
    sha256: "d4e388894e09cf3816e8b0896d81d265b55e7a9fff9ab03fe8bf4ef5e11295ac",
    license: "Apache-2.0",
    source: "https://huggingface.co/nomic-ai/nomic-embed-text-v1.5-GGUF/resolve/0188c9bf409793f810680a5a431e7b899c46104c/nomic-embed-text-v1.5.Q4_K_M.gguf",
  },
] as const;

export function isAllowedModelLicense(license: string): license is AllowedModelLicense {
  return (ALLOWED_MODEL_LICENSES as readonly string[]).includes(license);
}

/** Refuses any model whose license forbids commercial use or lacks pinned provenance. */
export function assertCommercialCatalog(entries: readonly CatalogEntry[]): void {
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry.id.trim() || seen.has(entry.id)) throw new Error("Duplicate or empty catalog model id: " + entry.id);
    seen.add(entry.id);
    if (!isAllowedModelLicense(entry.license)) {
      throw new Error(`Model ${entry.id} has license "${entry.license}", which is not in the commercial-use allowlist (${ALLOWED_MODEL_LICENSES.join(", ")}).`);
    }
    if (!entry.version.trim() || !entry.publisher.trim()) throw new Error("Catalog model lacks version or publisher: " + entry.id);
    assertSafeCatalogUrl(entry.source);
    if (!Number.isSafeInteger(entry.bytes) || entry.bytes < 1) throw new Error("Invalid catalog byte count for " + entry.id);
    if (!/^[a-f0-9]{64}$/.test(entry.sha256)) throw new Error("Invalid catalog SHA-256 for " + entry.id);
    if (!Number.isSafeInteger(entry.contextLength) || entry.contextLength < 1) throw new Error("Invalid context length for " + entry.id);
    if (!/^[a-z0-9][a-z0-9._-]*\.gguf$/i.test(entry.file)) throw new Error("Invalid GGUF filename for " + entry.id);
  }
}

assertCommercialCatalog(catalog);

export const catalogEntry = (id: string): CatalogEntry | undefined => catalog.find((entry) => entry.id === id);

async function sha256Of(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const part of createReadStream(path)) hash.update(part);
  return hash.digest("hex");
}

async function verifyExistingFile(directory: string, entry: CatalogEntry): Promise<{ state: "verified"; path: string } | { state: "missing"; path: string }> {
  const { dirReal, target } = await resolveContainedFile(directory, entry.file);
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return { state: "missing", path: target };
  if (info.isSymbolicLink() || !info.isFile()) throw new Error("Refusing symlink or non-regular model file for " + entry.id);
  if (await realpath(target) !== join(dirReal, entry.file)) throw new Error("Model file escapes the configured directory for " + entry.id);
  if (info.size !== entry.bytes) throw new Error("Incorrect model file size for " + entry.id);
  if (await sha256Of(target) !== entry.sha256) throw new Error("Incorrect model checksum for " + entry.id);
  return { state: "verified", path: target };
}

export async function installedModels(directory: string, entries: readonly CatalogEntry[] = catalog) {
  assertSafeDirectory(directory);
  assertCommercialCatalog(entries);
  const installed = [];
  for (const entry of entries) {
    const checked = await verifyExistingFile(directory, entry);
    if (checked.state === "missing") continue;
    installed.push({ ...entry, path: checked.path });
  }
  if (!installed.length) throw new Error("Place a supported GGUF model from the catalog in the models directory.");
  return installed;
}

export async function readProvenance(directory: string): Promise<ProvenanceDocument | undefined> {
  assertSafeDirectory(directory);
  const { dirReal, target } = await resolveContainedFile(directory, PROVENANCE_FILE);
  const info = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return undefined;
  if (info.isSymbolicLink() || !info.isFile()) throw new Error("Refusing symlink or non-regular provenance file.");
  if (await realpath(target) !== join(dirReal, PROVENANCE_FILE)) throw new Error("Provenance file escapes the configured directory.");
  const raw = await readFile(target, "utf8");
  return JSON.parse(raw) as ProvenanceDocument;
}

export async function recordProvenance(directory: string, entries: readonly CatalogEntry[], now: () => number = Date.now): Promise<ProvenanceDocument> {
  assertSafeDirectory(directory);
  assertCommercialCatalog(entries);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const { dirReal, target } = await resolveContainedFile(directory, PROVENANCE_FILE);
  const existingInfo = await lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (existingInfo && (existingInfo.isSymbolicLink() || !existingInfo.isFile())) {
    throw new Error("Refusing symlink or non-regular provenance file.");
  }
  const existing = existingInfo ? await readProvenance(directory).catch(() => undefined) : undefined;
  const byId = new Map<string, ModelProvenance>((existing?.models ?? []).map((entry) => [entry.id, entry]));
  const at = now();
  for (const entry of entries) {
    byId.set(entry.id, {
      id: entry.id,
      kind: entry.kind,
      publisher: entry.publisher,
      version: entry.version,
      license: entry.license as AllowedModelLicense,
      source: entry.source,
      file: entry.file,
      bytes: entry.bytes,
      sha256: entry.sha256,
      contextLength: entry.contextLength,
      fetchedAt: at,
    });
  }
  const document: ProvenanceDocument = {
    schemaVersion: 1,
    models: [...byId.values()].sort((left, right) => left.id.localeCompare(right.id)),
  };
  const temp = join(dirReal, `.${PROVENANCE_FILE}.${randomBytes(8).toString("hex")}.tmp`);
  try {
    await writeFile(temp, JSON.stringify(document, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return document;
}

export interface FetchCatalogOptions {
  ids?: readonly string[];
  entries?: readonly CatalogEntry[];
  sourceUrl?: (entry: CatalogEntry) => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

async function fetchWithSafeRedirects(initialUrl: string, entryId: string, fetcher: typeof fetch): Promise<Response> {
  let current = assertSafeCatalogUrl(initialUrl).toString();
  for (let hops = 0; hops <= MAX_REDIRECTS; hops++) {
    const response = await fetcher(current, { redirect: "manual" });
    if (REDIRECT_STATUSES.has(response.status)) {
      await response.body?.cancel().catch(() => undefined);
      if (hops === MAX_REDIRECTS) throw new Error("Too many redirects while fetching model " + entryId);
      const location = response.headers.get("location");
      if (!location) throw new Error(`Redirect without Location header while fetching model ${entryId}.`);
      let nextUrl: string;
      try { nextUrl = new URL(location, current).toString(); } catch { throw new Error("Invalid redirect URL while fetching model " + entryId); }
      current = assertSafeCatalogUrl(nextUrl).toString();
      continue;
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Failed to fetch model ${entryId} (${response.status}).`);
    }
    return response;
  }
  throw new Error("Too many redirects while fetching model " + entryId);
}

/**
 * Fetches chosen catalog models into `directory`, enforces HTTPS + safe manual redirects + byte count +
 * SHA-256 verification before moving each file into place, and records source, version and commercial-use
 * license in `catalog-provenance.json`.
 */
export async function fetchCatalogModels(directory: string, options: FetchCatalogOptions = {}): Promise<ProvenanceDocument> {
  assertSafeDirectory(directory);
  const entries = options.entries ?? catalog;
  assertCommercialCatalog(entries);
  const selected = options.ids?.length
    ? options.ids.map((id) => {
      const match = entries.find((entry) => entry.id === id);
      if (!match) throw new Error("Unknown catalog model id: " + id);
      return match;
    })
    : [...entries];
  if (!selected.length) throw new Error("Select at least one catalog model to fetch.");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const fetcher = options.fetchImpl ?? fetch;

  for (const entry of selected) {
    const existing = await verifyExistingFile(directory, entry);
    if (existing.state === "verified") continue;

    const { dirReal, target } = await resolveContainedFile(directory, entry.file);
    const url = options.sourceUrl ? options.sourceUrl(entry) : entry.source;
    const response = await fetchWithSafeRedirects(url, entry.id, fetcher);
    const rawLength = response.headers.get("content-length");
    if (rawLength !== null) {
      const trimmed = rawLength.trim();
      if (!/^\d+$/.test(trimmed) || Number(trimmed) !== entry.bytes) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("Incorrect model file size for " + entry.id);
      }
    }
    const temp = join(dirReal, `.${entry.file}.${randomBytes(8).toString("hex")}.tmp`);
    const hash = createHash("sha256");
    let received = 0;
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > entry.bytes) {
          callback(new Error("Incorrect model file size for " + entry.id));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(response.body as never), meter, createWriteStream(temp, { mode: 0o600, flags: "wx" }));
      if (received !== entry.bytes) throw new Error("Incorrect model file size for " + entry.id);
      if (hash.digest("hex") !== entry.sha256) throw new Error("Incorrect model checksum for " + entry.id);
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  return recordProvenance(directory, selected, options.now);
}
