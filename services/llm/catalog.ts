import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";

/** Only commercial-use permissive licenses may enter the local model catalog (decision 0019). */
export const ALLOWED_MODEL_LICENSES = ["Apache-2.0", "MIT"] as const;
export type AllowedModelLicense = (typeof ALLOWED_MODEL_LICENSES)[number];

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
    let url: URL;
    try { url = new URL(entry.source); } catch { throw new Error("Invalid catalog source URL for " + entry.id); }
    if (url.protocol !== "https:") throw new Error("Catalog source URL must use HTTPS for " + entry.id);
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

async function verifyExistingFile(path: string, entry: CatalogEntry): Promise<"verified" | "missing"> {
  const info = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (!info) return "missing";
  if (!info.isFile() || info.size !== entry.bytes) throw new Error("Incorrect model file size for " + entry.id);
  if (await sha256Of(path) !== entry.sha256) throw new Error("Incorrect model checksum for " + entry.id);
  return "verified";
}

export async function installedModels(directory: string, entries: readonly CatalogEntry[] = catalog) {
  assertCommercialCatalog(entries);
  const installed = [];
  for (const entry of entries) {
    const path = join(directory, entry.file);
    if (await verifyExistingFile(path, entry) === "missing") continue;
    installed.push({ ...entry, path });
  }
  if (!installed.length) throw new Error("Place a supported GGUF model from the catalog in the models directory.");
  return installed;
}

export async function readProvenance(directory: string): Promise<ProvenanceDocument | undefined> {
  const raw = await readFile(join(directory, PROVENANCE_FILE), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (raw === undefined) return undefined;
  return JSON.parse(raw) as ProvenanceDocument;
}

export async function recordProvenance(directory: string, entries: readonly CatalogEntry[], now: () => number = Date.now): Promise<ProvenanceDocument> {
  assertCommercialCatalog(entries);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const existing = await readProvenance(directory).catch(() => undefined);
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
  const temp = join(directory, `.${PROVENANCE_FILE}.${process.pid}.${Date.now()}.tmp`);
  await writeFile(temp, JSON.stringify(document, null, 2) + "\n", { mode: 0o600 });
  await rename(temp, join(directory, PROVENANCE_FILE));
  return document;
}

export interface FetchCatalogOptions {
  ids?: readonly string[];
  entries?: readonly CatalogEntry[];
  sourceUrl?: (entry: CatalogEntry) => string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/**
 * Fetches chosen catalog models into `directory`, verifies each file's byte count and SHA-256 checksum
 * before moving it into place, and records source, version and commercial-use license in `catalog-provenance.json`.
 */
export async function fetchCatalogModels(directory: string, options: FetchCatalogOptions = {}): Promise<ProvenanceDocument> {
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
    const target = join(directory, entry.file);
    const existing = await verifyExistingFile(target, entry).catch((error) => {
      throw error;
    });
    if (existing === "verified") continue;

    const url = options.sourceUrl ? options.sourceUrl(entry) : entry.source;
    const response = await fetcher(url);
    if (!response.ok || !response.body) {
      throw new Error(`Failed to fetch model ${entry.id} (${response.status}).`);
    }
    const temp = join(directory, `.${entry.file}.${process.pid}.${Date.now()}.tmp`);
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
      await pipeline(Readable.fromWeb(response.body as never), meter, createWriteStream(temp, { mode: 0o600 }));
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
