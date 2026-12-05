import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

/*
 * A backup set (EN3; ENT-041, decision 0045): one directory holding the database, the originals, the collaboration
 * content, the deployment's configuration and, sealed, its secret key, with a manifest that records every part's size
 * and SHA-256. The manifest is written last, so a set without one was never finished.
 *
 * With a key the customer holds (a passphrase in a file), every part is encrypted with AES-256-GCM under a key derived
 * by scrypt, and the manifest is sealed with an HMAC of the same key; the secret key goes into a set only so. Without
 * one, the set holds no secret key, and the restore needs the deployment's own (WORKSPACE_SECRET_KEY or its file).
 *
 * `verifySet` checks a set without restoring it: every part present, of its size and hash, and, given the key, every
 * part opening under it.
 */

export const BACKUP_FORMAT = "open-workspace-backup";
export const MANIFEST = "manifest.json";

/** What a part of a set holds. */
export type PartRole = "database" | "collaboration" | "originals" | "mail" | "configuration" | "secret-key";

export interface BackupPart {
  /** Its path inside the set, with forward slashes. */
  path: string;
  role: PartRole;
  /** Size and SHA-256 of the bytes as stored in the set: what `verifySet` checks without the key. */
  bytes: number;
  sha256: string;
}

export interface BackupManifest {
  format: typeof BACKUP_FORMAT;
  version: 1;
  id: string;
  /** When the copy of the database began: what the set holds is the state of this moment or later. */
  takenAt: number;
  finishedAt: number;
  database: "sqlite" | "postgres";
  storage: "local" | "s3";
  /** The journal's last entry when the backup began; a restore applies what came after it. */
  journal?: { target: string; last?: { seq: number; at: number } };
  encryption?: { cipher: "aes-256-gcm"; kdf: "scrypt"; salt: string; n: number; r: number; p: number };
  parts: BackupPart[];
  /** What the set leaves out and why, in English. */
  notes: string[];
  /** HMAC-SHA256 of the manifest without it, with the key, for an encrypted set. */
  seal?: string;
}

const SCRYPT = { n: 2 ** 15, r: 8, p: 1 };
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The key a passphrase gives with a set's salt. */
export function backupKey(passphrase: string, salt: Buffer, cost = SCRYPT): Buffer {
  if (passphrase.trim().length < 16) throw new Error("A backup key is at least 16 characters, such as the output of `openssl rand -base64 32`.");
  return scryptSync(passphrase.trim(), salt, 32, { N: cost.n, r: cost.r, p: cost.p, maxmem: 128 * cost.n * cost.r * 2 });
}

/**
 * Resolves a forward-slash relative path strictly inside `root`, rejecting backslashes, NUL bytes,
 * leading/trailing slashes, empty segments, `.` and `..` traversal segments.
 */
export function safeSubpath(root: string, relativePath: string): string {
  if (!relativePath || relativePath.includes("\\") || relativePath.includes("\0") || relativePath.startsWith("/") || relativePath.endsWith("/")) {
    throw new Error(`${relativePath} is not a safe relative path.`);
  }
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    throw new Error(`${relativePath} contains unsafe path traversal segments.`);
  }
  const base = resolve(root);
  const full = resolve(base, ...segments);
  if (!full.startsWith(base + sep)) throw new Error(`${relativePath} escapes ${base}.`);
  return full;
}

/** A path inside a set, refused when it would leave it or contain traversal segments. */
function inside(set: string, path: string): string {
  return safeSubpath(set, path);
}

/** Counts and hashes what passes through. */
function measuring() {
  const hash = createHash("sha256");
  let bytes = 0;
  const stream = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      bytes += chunk.length;
      done(null, chunk);
    },
  });
  return { stream, result: () => ({ bytes, sha256: hash.digest("hex") }) };
}

/** Writes a set, part by part, then its manifest. */
export interface SetWriter {
  readonly directory: string;
  readonly id: string;
  add(path: string, role: PartRole, source: Readable | Buffer | string): Promise<BackupPart>;
  /** Whether the set is encrypted, so that the secret key may go in. */
  readonly encrypted: boolean;
  finish(manifest: Omit<BackupManifest, "format" | "version" | "id" | "encryption" | "parts" | "seal">): Promise<BackupManifest>;
}

export async function createSet(directory: string, options: { passphrase?: string; cost?: typeof SCRYPT } = {}): Promise<SetWriter> {
  const set = resolve(directory);
  await mkdir(set, { recursive: true });
  try {
    await stat(join(set, MANIFEST));
    throw new Error(`${set} already holds a backup set. Choose an empty directory.`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const cost = options.cost ?? SCRYPT;
  const salt = randomBytes(16);
  const key = options.passphrase ? backupKey(options.passphrase, salt, cost) : undefined;
  const parts: BackupPart[] = [];
  const id = randomUUID();
  return {
    directory: set, id, encrypted: Boolean(key),
    async add(path, role, source) {
      const target = inside(set, path);
      await mkdir(dirname(target), { recursive: true });
      const input = typeof source === "string" || Buffer.isBuffer(source) ? Readable.from([Buffer.from(source)]) : source;
      const measure = measuring();
      if (key) {
        const iv = randomBytes(IV_BYTES);
        const cipher = createCipheriv("aes-256-gcm", key, iv);
        // The initialization vector first, then the ciphertext, then the tag, which is known only at the end.
        async function* sealed() {
          yield iv;
          for await (const chunk of input.pipe(cipher)) yield chunk as Buffer;
          yield cipher.getAuthTag();
        }
        await pipeline(Readable.from(sealed()), measure.stream, createWriteStream(target, { mode: 0o600 }));
      } else {
        await pipeline(input, measure.stream, createWriteStream(target, { mode: 0o600 }));
      }
      const part: BackupPart = { path: path.split(sep).join("/"), role, ...measure.result() };
      parts.push(part);
      return part;
    },
    async finish(facts) {
      const manifest: BackupManifest = {
        format: BACKUP_FORMAT, version: 1, id, ...facts,
        ...(key ? { encryption: { cipher: "aes-256-gcm", kdf: "scrypt", salt: salt.toString("base64"), ...cost } } : {}),
        parts,
      };
      if (key) manifest.seal = sealOf(key, manifest);
      await writeFile(join(set, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
      return manifest;
    },
  };
}

function sealOf(key: Buffer, manifest: BackupManifest): string {
  const { seal: _seal, ...rest } = manifest;
  return createHmac("sha256", key).update(JSON.stringify(rest)).digest("base64url");
}

export async function readManifest(directory: string): Promise<BackupManifest> {
  let text: string;
  try {
    text = await readFile(join(resolve(directory), MANIFEST), "utf8");
  } catch {
    throw new Error(`${resolve(directory)} holds no finished backup set: its ${MANIFEST} is missing.`);
  }
  const manifest = JSON.parse(text) as BackupManifest;
  if (manifest.format !== BACKUP_FORMAT || manifest.version !== 1) throw new Error(`${resolve(directory)} is not a backup set this version reads.`);
  return manifest;
}

/** The key of an encrypted set, checked against its seal. */
export function openSet(manifest: BackupManifest, passphrase: string | undefined): Buffer | undefined {
  if (!manifest.encryption) return undefined;
  if (!passphrase) throw new Error("This backup set is encrypted: give the file that holds its key.");
  const { salt, n, r, p } = manifest.encryption;
  const key = backupKey(passphrase, Buffer.from(salt, "base64"), { n, r, p });
  const expected = Buffer.from(sealOf(key, manifest));
  const given = Buffer.from(manifest.seal ?? "");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw new Error("This key does not open the backup set, or its manifest was changed.");
  return key;
}

/** A part's bytes as they were before they went into the set. */
export async function readPart(directory: string, part: BackupPart, key: Buffer | undefined): Promise<Readable> {
  const file = inside(resolve(directory), part.path);
  if (!key) return createReadStream(file);
  const { size } = await stat(file);
  if (size < IV_BYTES + TAG_BYTES) throw new Error(`${part.path} is too short to be an encrypted part.`);
  const head = await readSlice(file, 0, IV_BYTES);
  const tag = await readSlice(file, size - TAG_BYTES, TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, head);
  decipher.setAuthTag(tag);
  return createReadStream(file, { start: IV_BYTES, end: size - TAG_BYTES - 1 }).pipe(decipher);
}

async function readSlice(file: string, start: number, length: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of createReadStream(file, { start, end: start + length - 1 })) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** Copies a part out of the set to a file. */
export async function extractPart(directory: string, part: BackupPart, key: Buffer | undefined, to: string): Promise<void> {
  await mkdir(dirname(to), { recursive: true });
  await pipeline(await readPart(directory, part, key), createWriteStream(to, { mode: 0o600 }));
}

export interface SetCheck {
  ok: boolean;
  id?: string;
  takenAt?: number;
  parts: number;
  bytes: number;
  encrypted: boolean;
  /** Whether every part was also opened with the key. */
  opened: boolean;
  problems: string[];
}

/** Checks a set without restoring it (`backup verify`). */
export async function verifySet(directory: string, passphrase?: string): Promise<SetCheck> {
  const problems: string[] = [];
  let manifest: BackupManifest;
  try {
    manifest = await readManifest(directory);
  } catch (error) {
    return { ok: false, parts: 0, bytes: 0, encrypted: false, opened: false, problems: [error instanceof Error ? error.message : String(error)] };
  }
  let key: Buffer | undefined;
  if (manifest.encryption && passphrase) {
    try { key = openSet(manifest, passphrase); } catch (error) { problems.push(error instanceof Error ? error.message : String(error)); }
  }
  let bytes = 0;
  for (const part of manifest.parts) {
    const file = inside(resolve(directory), part.path);
    try {
      const hash = createHash("sha256");
      let size = 0;
      for await (const chunk of createReadStream(file)) {
        hash.update(chunk as Buffer);
        size += (chunk as Buffer).length;
      }
      if (size !== part.bytes) problems.push(`${part.path} has ${size} bytes; the manifest says ${part.bytes}.`);
      else if (hash.digest("hex") !== part.sha256) problems.push(`${part.path} does not match its SHA-256 in the manifest.`);
      bytes += size;
    } catch {
      problems.push(`${part.path} is missing.`);
      continue;
    }
    if (key) {
      try {
        for await (const _chunk of await readPart(directory, part, key)) { /* Reading it through checks its tag. */ }
      } catch {
        problems.push(`${part.path} does not open with the key: it was changed.`);
      }
    }
  }
  if (!manifest.parts.some((part) => part.role === "database")) problems.push("The set holds no database.");
  return { ok: problems.length === 0, id: manifest.id, takenAt: manifest.takenAt, parts: manifest.parts.length, bytes, encrypted: Boolean(manifest.encryption), opened: Boolean(key), problems };
}

/** The deployment's variables a set keeps: none that holds a secret, which the customer keeps in their own store. */
export function configurationOf(variables: Readonly<Record<string, string>>): Record<string, string> {
  const secret = /SECRET|PASSWORD|TOKEN|_KEY$|KEY_ID$|DATABASE_URL|LICENSE/;
  return Object.fromEntries(Object.entries(variables).filter(([name]) => name.startsWith("WORKSPACE_") && !secret.test(name)).sort(([left], [right]) => left.localeCompare(right)));
}
