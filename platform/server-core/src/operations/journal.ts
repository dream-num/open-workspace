import { createHmac, timingSafeEqual } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import type { EventEnvelope } from "@open-workspace/core/event";
import { isRevocation, JOURNAL_VERSION, type JournalCheck, type JournalEntry, type JournalProblem } from "@open-workspace/core/operations";
import type { AuditRecord } from "../audit.ts";
import type { JournalSettings } from "../config.ts";
import type { BlobStorage } from "../storage.ts";

/*
 * The journal of revocations kept outside the machine (EN3; ENT-042, decision 0045). Every event that takes access
 * away (core/operations.ts says which), and the audit record of the call that made it, is appended as it happens to a
 * place the deployment points at another volume, syslog or an S3-compatible bucket. Entries are numbered without a
 * gap, signed with a key derived from the deployment's secret key, and each names the signature of the one before:
 * a number missing, an entry changed or one moved shows when the journal is read back (`checkJournal`).
 *
 * A restore reads the entries newer than its backup and applies them again (platform/database/src/operations.ts),
 * so that an old backup does not reopen access taken away since.
 */

/** Where entries go. `read` answers every line written, oldest first; a target written elsewhere has none. */
export interface JournalTarget {
  /** Where it is, in words that name no secret. */
  readonly where: string;
  append(line: string, entry: JournalEntry): Promise<void>;
  read?(): Promise<string[]>;
  /** The last number and signature written, for a target that cannot be read back: kept beside the server's data. */
  state?(): Promise<{ seq: number; signature: string } | undefined>;
}

/** The key entries are signed with: derived from the deployment's secret key, so that it is kept with its secrets. */
export function journalKey(secretKey: Buffer): Buffer {
  return createHmac("sha256", secretKey).update("open-workspace journal v1").digest();
}

/** The bytes an entry's signature covers: its fields but the signature, in a fixed order. */
function signed(entry: Omit<JournalEntry, "signature">): string {
  const { v, seq, at, kind, workspace, event, audit, previous } = entry;
  return JSON.stringify({ v, seq, at, kind, workspace, event: event ?? null, audit: audit ?? null, previous });
}

export function signEntry(key: Buffer, entry: Omit<JournalEntry, "signature">): string {
  return createHmac("sha256", key).update(signed(entry)).digest("base64url");
}

/** An entry from a line as a target keeps it: alone, or after a syslog header. */
export function parseEntry(line: string): JournalEntry | undefined {
  const start = line.indexOf("{");
  if (start < 0) return undefined;
  try {
    const entry = JSON.parse(line.slice(start)) as JournalEntry;
    return typeof entry.seq === "number" && typeof entry.signature === "string" && typeof entry.kind === "string" ? entry : undefined;
  } catch {
    return undefined;
  }
}

function sameSignature(left: string, right: string) {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Reads lines back as entries, in the order of their numbers, and says what is wrong: a line that is not an entry, an
 * entry not signed with this key, a number missing, an entry that does not name the one before it. `after` leaves out
 * the entries up to that number, as a restore does with what its backup already holds; the chain is checked from the
 * first entry it keeps.
 */
export function checkJournal(key: Buffer, lines: string[], options: { after?: number } = {}): { entries: JournalEntry[]; problems: JournalProblem[] } {
  const problems: JournalProblem[] = [];
  const bySeq = new Map<number, JournalEntry>();
  for (const line of lines) {
    if (!line.trim()) continue;
    const entry = parseEntry(line);
    if (!entry) {
      problems.push({ kind: "unreadable", message: "A line of the journal is not an entry." });
      continue;
    }
    const { signature, ...rest } = entry;
    if (!sameSignature(signature, signEntry(key, rest))) {
      problems.push({ kind: "signature", seq: entry.seq, message: `Entry ${entry.seq} is not signed with this deployment's key: it was changed, or written by another deployment.` });
      continue;
    }
    // The same entry read twice, as syslog may deliver it, counts once.
    bySeq.set(entry.seq, entry);
  }
  const ordered = [...bySeq.values()].sort((left, right) => left.seq - right.seq);
  let expected = options.after !== undefined ? options.after + 1 : 1;
  let previous: JournalEntry | undefined;
  const kept: JournalEntry[] = [];
  for (const entry of ordered) {
    if (options.after !== undefined && entry.seq <= options.after) {
      previous = entry;
      continue;
    }
    if (entry.seq > expected) {
      problems.push({ kind: "gap", from: expected, to: entry.seq - 1, message: entry.seq - 1 === expected ? `Entry ${expected} is missing.` : `Entries ${expected} to ${entry.seq - 1} are missing.` });
    } else if (previous && previous.seq === entry.seq - 1 && entry.previous !== previous.signature) {
      problems.push({ kind: "chain", seq: entry.seq, message: `Entry ${entry.seq} does not follow entry ${previous.seq}: one of them was replaced.` });
    }
    expected = entry.seq + 1;
    previous = entry;
    kept.push(entry);
  }
  return { entries: kept, problems };
}

export interface Journal {
  /** Where it is written, in words that name no secret; none when the deployment keeps none. */
  readonly where: string | undefined;
  /** Each committed event: one that takes access away becomes an entry. */
  observe(event: EventEnvelope): void;
  /** Each audit record: the record of a call that took access away becomes an entry after it. */
  audited(record: AuditRecord): void;
  /** The journal read back and checked. */
  check(): Promise<JournalCheck>;
  /** The last entry written, as a backup records it so that a restore knows where to start. */
  last(): Promise<{ seq: number; at: number } | undefined>;
  /** Waits until what was handed over is written. */
  flush(): Promise<void>;
}

/** How long the journal waits to pair an event with the audit record of its call, which the pipeline writes after it. */
const PAIRING_MS = 10 * 60_000;
const PAIRING_MOST = 2_000;

/**
 * Writes the journal to `target`. A write that fails is reported to `onError` and the entry is tried again with the
 * next one, so that the numbers stay without a gap; nothing the workspace does waits for it.
 */
export function createJournal(options: { target: JournalTarget; key: Buffer; now?: () => number; onError?(error: unknown): void }): Journal {
  const { target, key } = options;
  const now = options.now ?? Date.now;
  let head: { seq: number; signature: string } | undefined;
  let writing: Promise<void> = Promise.resolve();
  const waiting: Omit<JournalEntry, "v" | "seq" | "previous" | "signature">[] = [];
  // Requests whose call took access away, and audit records that came before their event.
  const revoking = new Map<string, number>();
  const early = new Map<string, { record: AuditRecord; at: number }>();

  async function headOf(): Promise<{ seq: number; signature: string }> {
    if (head) return head;
    if (target.read) {
      const entries = (await target.read()).map(parseEntry).filter((entry): entry is JournalEntry => Boolean(entry));
      const last = entries.reduce<JournalEntry | undefined>((found, entry) => !found || entry.seq > found.seq ? entry : found, undefined);
      return head = last ? { seq: last.seq, signature: last.signature } : { seq: 0, signature: "" };
    }
    return head = await target.state?.() ?? { seq: 0, signature: "" };
  }

  function write() {
    writing = writing.then(async () => {
      while (waiting.length) {
        const current = await headOf();
        const unsigned = { v: JOURNAL_VERSION as typeof JOURNAL_VERSION, seq: current.seq + 1, previous: current.signature, ...waiting[0]! };
        const entry: JournalEntry = { ...unsigned, signature: signEntry(key, unsigned) };
        await target.append(JSON.stringify(entry), entry);
        head = { seq: entry.seq, signature: entry.signature };
        waiting.shift();
      }
    }).catch((error: unknown) => {
      // Read the head again next time: the target may have taken the entry before it failed to answer.
      head = undefined;
      options.onError?.(error);
    });
  }

  function forget(at: number) {
    for (const [request, seen] of revoking) if (at - seen > PAIRING_MS || revoking.size > PAIRING_MOST) revoking.delete(request);
    for (const [request, seen] of early) if (at - seen.at > PAIRING_MS || early.size > PAIRING_MOST) early.delete(request);
  }

  function auditEntry(record: AuditRecord) {
    waiting.push({ at: now(), kind: "audit", workspace: record.workspace, audit: JSON.parse(JSON.stringify(record)) as Record<string, unknown> });
  }

  return {
    where: target.where,
    observe(event) {
      if (!isRevocation(event)) return;
      const at = now();
      forget(at);
      waiting.push({
        at, kind: "revocation", workspace: event.workspace,
        event: {
          id: event.id, type: event.type, ...(event.subject ? { subject: event.subject } : {}), time: event.time, actor: event.actorid, request: event.requestid,
          data: (event.data ?? {}) as Record<string, unknown>,
        },
      });
      revoking.set(event.requestid, at);
      const before = early.get(event.requestid);
      if (before) {
        early.delete(event.requestid);
        auditEntry(before.record);
      }
      write();
    },
    audited(record) {
      const at = now();
      forget(at);
      if (revoking.has(record.requestId)) {
        auditEntry(record);
        write();
      } else if (record.outcome === "done") early.set(record.requestId, { record, at });
    },
    async check() {
      await writing;
      if (!target.read) {
        const state = await target.state?.();
        return { target: target.where, readable: false, entries: state?.seq ?? 0, ...(state?.seq ? { last: { seq: state.seq, at: 0 } } : {}), problems: [] };
      }
      const { entries, problems } = checkJournal(key, await target.read());
      const last = entries.at(-1);
      return { target: target.where, readable: true, entries: entries.length, ...(last ? { last: { seq: last.seq, at: last.at } } : {}), problems };
    },
    async last() {
      await writing;
      if (!target.read) {
        const state = await target.state?.();
        return state?.seq ? { seq: state.seq, at: now() } : undefined;
      }
      const entries = (await target.read()).map(parseEntry).filter((entry): entry is JournalEntry => Boolean(entry));
      const last = entries.reduce<JournalEntry | undefined>((found, entry) => !found || entry.seq > found.seq ? entry : found, undefined);
      return last && { seq: last.seq, at: last.at };
    },
    flush: () => writing,
  };
}

/** The file a directory keeps the journal in: one entry per line, appended. */
export const JOURNAL_FILE = "journal.jsonl";

/**
 * A directory, meant to be on another volume than the server's data: one file of lines, each written and flushed to
 * the disk before the next.
 */
export function directoryTarget(directory: string): JournalTarget {
  const file = join(resolve(directory), JOURNAL_FILE);
  return {
    where: resolve(directory),
    async append(line) {
      await mkdir(resolve(directory), { recursive: true });
      const handle = await open(file, "a", 0o600);
      try {
        await handle.write(`${line}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
    },
    async read() {
      try {
        return (await readFile(file, "utf8")).split("\n").filter((line) => line.trim());
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw error;
      }
    },
  };
}

/** An S3-compatible bucket, or any store of bytes: one object per entry, named by its number. */
export function storeTarget(store: BlobStorage, where: string): JournalTarget {
  const keyOf = (seq: number) => `${String(seq).padStart(12, "0")}.json`;
  return {
    where,
    async append(line, entry) {
      const pending = await store.begin(keyOf(entry.seq));
      try {
        await pending.write([Buffer.from(line)], { final: true });
        await pending.commit();
      } catch (error) {
        await pending.abort().catch(() => undefined);
        throw error;
      }
    },
    async read() {
      const keys: string[] = [];
      for await (const { key } of store.list()) if (/^\d{12}\.json$/.test(key)) keys.push(key);
      keys.sort();
      const lines: string[] = [];
      for (const key of keys) {
        const chunks: Buffer[] = [];
        for await (const chunk of await store.read(key)) chunks.push(Buffer.from(chunk as Uint8Array));
        lines.push(Buffer.concat(chunks).toString("utf8"));
      }
      return lines;
    },
  };
}

/** Facility `authpriv` (10) at severity `notice` (5), as RFC 5424 counts them: where security messages go. */
const SYSLOG_PRIORITY = 10 * 8 + 5;

/**
 * Syslog (RFC 5424), over UDP (`syslog://host:514`) or TCP with octet counting (`syslog+tcp://host:601`, RFC 6587).
 * The collector keeps the entries and is where they are read; the last number and signature are kept in `stateFile`
 * so that the numbers go on after a restart.
 */
export function syslogTarget(address: string, stateFile: string): JournalTarget {
  const url = new URL(address);
  const tcp = url.protocol === "syslog+tcp:";
  const port = Number(url.port || (tcp ? 601 : 514));
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const machine = hostname().replace(/\s+/g, "-") || "-";
  return {
    where: `${tcp ? "syslog over TCP" : "syslog"} at ${host}:${port}`,
    async append(line, entry) {
      const message = Buffer.from(`<${SYSLOG_PRIORITY}>1 ${new Date(entry.at).toISOString()} ${machine} open-workspace - journal - ${line}`);
      if (tcp) {
        await new Promise<void>((done, fail) => {
          const socket = connect({ host, port }, () => socket.end(Buffer.concat([Buffer.from(`${message.length} `), message]), () => done()));
          socket.on("error", fail);
        });
      } else {
        await new Promise<void>((done, fail) => {
          const socket = createSocket(host.includes(":") ? "udp6" : "udp4");
          socket.send(message, port, host, (error) => {
            socket.close();
            if (error) fail(error); else done();
          });
        });
      }
      await writeFile(stateFile, JSON.stringify({ seq: entry.seq, signature: entry.signature }), { mode: 0o600 });
    },
    async state() {
      try {
        const state = JSON.parse(await readFile(stateFile, "utf8")) as { seq: number; signature: string };
        return typeof state.seq === "number" ? state : undefined;
      } catch {
        return undefined;
      }
    },
  };
}

/** The file a syslog journal keeps its last number in, beside the server's data. */
export const SYSLOG_STATE_FILE = "journal.syslog.json";

/**
 * Lines of a journal exported from wherever it is kept, for a restore: a directory's file, a syslog collector's file
 * of messages, or a directory of an S3 bucket's objects copied down.
 */
export async function readJournalExport(path: string): Promise<string[]> {
  const { stat, readdir } = await import("node:fs/promises");
  const facts = await stat(path);
  if (!facts.isDirectory()) return (await readFile(path, "utf8")).split("\n").filter((line) => line.trim());
  const names = (await readdir(path)).sort();
  if (names.includes(JOURNAL_FILE)) return (await readFile(join(path, JOURNAL_FILE), "utf8")).split("\n").filter((line) => line.trim());
  const lines: string[] = [];
  for (const name of names) if (/^\d{12}\.json$/.test(name)) lines.push(await readFile(join(path, name), "utf8"));
  return lines;
}

/**
 * The target WORKSPACE_JOURNAL names. A bucket is reached through `bucket`, which the entry that has the object store's
 * client hands in; without it an `s3://` journal is refused with what to set.
 */
export function journalTarget(settings: JournalSettings, data: string, bucket?: (name: string, prefix: string | undefined) => BlobStorage): JournalTarget {
  if (settings.kind === "directory") return directoryTarget(settings.path);
  if (settings.kind === "syslog") return syslogTarget(settings.address, join(data, SYSLOG_STATE_FILE));
  if (!bucket) throw new Error("WORKSPACE_JOURNAL=s3://… reaches the bucket with the object store's settings: set WORKSPACE_STORAGE=s3 and its WORKSPACE_S3_ settings, or write the journal to a directory or syslog.");
  return storeTarget(bucket(settings.bucket, settings.prefix), `s3://${settings.bucket}${settings.prefix ? `/${settings.prefix}` : ""}`);
}
