import { createHash } from "node:crypto";

/*
 * Idempotency keys (decision 0021). A caller that may send a command twice, a program on a bad connection or an
 * automation tried again, names it with a key: the first call runs and its answer is kept for a day; the same key
 * with the same input answers that again without running it; the same key with another input is refused. Keys
 * are the caller's own, in their organization.
 */

export interface IdempotencyEntry {
  workspace: string;
  actor: string;
  key: string;
  capability: string;
  /** A hash of the input, so that a key reused for something else is told apart. */
  fingerprint: string;
  state: "pending" | "done";
  output?: unknown;
  createdAt: number;
  expiresAt: number;
}

/** An expiring, owner-scoped MCP result kept in the same work store and swept with other short-lived records. */
export interface TemporaryResult { workspace: string; actor: string; key: string; data: string; createdAt: number; expiresAt: number }
export const temporaryResultKind = "workspace.result.continue";
export const resultQuota = { count: 1024, bytes: 32 * 1024 * 1024 };

export interface IdempotencyRepository {
  /** Claims a key for a call. Answers what is kept under it already, or `undefined` when this call has it now. */
  claim(entry: Omit<IdempotencyEntry, "state" | "output">): Promise<IdempotencyEntry | undefined>;
  /**
   * What a key holds now, without claiming it: `undefined` when it holds nothing or ran out. For a look before deciding
   * what to do, where claiming and releasing would make a call that comes meanwhile see a key still running.
   */
  get(workspace: string, actor: string, key: string, now: number): Promise<IdempotencyEntry | undefined>;
  /** Tests an older unscoped key without reading or returning the stored response. */
  active(workspace: string, actor: string, key: string, now: number): Promise<boolean>;
  putResult(row: TemporaryResult): Promise<boolean>;
  readResult(workspace: string, actor: string, key: string, now: number): Promise<string | undefined>;
  /** Keeps a call's answer under its key. */
  complete(workspace: string, actor: string, key: string, output: unknown): Promise<void>;
  /** The call failed: the key may be used again. */
  release(workspace: string, actor: string, key: string): Promise<void>;
  /** Forgets keys that expired. */
  sweep(now: number): Promise<void>;
  atomically<T>(change: (store: IdempotencyRepository) => Promise<T>): Promise<T>;
}

/** The fingerprint of an input: its JSON with the keys in order, hashed. */
export function fingerprintOf(capability: string, input: unknown): string {
  const ordered = (value: unknown): unknown => Array.isArray(value) ? value.map(ordered)
    : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered((value as Record<string, unknown>)[key])])) : value;
  return createHash("sha256").update(capability).update("\u0000").update(JSON.stringify(ordered(input ?? {}))).digest("hex");
}

export function memoryIdempotency(): IdempotencyRepository {
  let entries = new Map<string, IdempotencyEntry>();
  const id = (workspace: string, actor: string, key: string) => [workspace, actor, key].join("\u0000");
  const store: IdempotencyRepository = {
    async putResult(row) {
      const saved = [...entries.values()].filter(e => e.capability === temporaryResultKind && e.workspace === row.workspace && e.expiresAt > row.createdAt);
      const size = Buffer.byteLength(row.data);
      if (saved.length >= resultQuota.count || saved.reduce((total, e) => total + Number(e.fingerprint), size) > resultQuota.bytes) return false;
      entries.set(id(row.workspace, row.actor, row.key), { ...row, capability: temporaryResultKind, fingerprint: String(size), state: "done", output: row.data });
      return true;
    },
    async readResult(workspace, actor, key, now) {
      const row = entries.get(id(workspace, actor, key));
      return row?.capability === temporaryResultKind && row.expiresAt > now ? row.output as string : undefined;
    },
    async get(workspace, actor, key, now) {
      const there = entries.get(id(workspace, actor, key));
      return there && there.expiresAt > now ? structuredClone(there) : undefined;
    },
    async active(workspace, actor, key, now) { return (entries.get(id(workspace, actor, key))?.expiresAt ?? 0) > now; },
    async claim(entry) {
      const there = entries.get(id(entry.workspace, entry.actor, entry.key));
      if (there && there.expiresAt > entry.createdAt) return structuredClone(there);
      entries.set(id(entry.workspace, entry.actor, entry.key), { ...entry, state: "pending" });
      return undefined;
    },
    async complete(workspace, actor, key, output) {
      const there = entries.get(id(workspace, actor, key));
      if (there) Object.assign(there, { state: "done", output: structuredClone(output) });
    },
    async release(workspace, actor, key) { entries.delete(id(workspace, actor, key)); },
    async sweep(now) { for (const [key, entry] of entries) if (entry.expiresAt <= now) entries.delete(key); },
    async atomically(change) {
      const before = structuredClone(entries);
      try { return await change(store); } catch (error) { entries = before; throw error; }
    },
  };
  return store;
}
