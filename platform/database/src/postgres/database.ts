import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { checkingLiveCredentials } from "@open-workspace/server-core/identity";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Migration } from "../schema/migration.ts";

/*
 * The workspace's own data in PostgreSQL: the database WORKSPACE_DATABASE_URL names. Its tables are in the
 * schema the connection's search path gives, `public` unless the installation says otherwise; the Univer Server
 * SDK keeps its own in a schema called `collaboration` of the same database (collaboration.ts).
 *
 * The schema changes only through the numbered steps in `migrations` (schema/), the same steps as SQLite's. Two
 * servers starting at once on one database take turns: the steps run under a lock that lasts their transaction.
 *
 * For a cluster (N6, docs/design/cluster.md section 12): each store's transactions take a lock of that store, not
 * one lock of the whole database; a connection keeps nothing between transactions, so a pooler can sit in front;
 * while the primary fails over, a call waits for it rather than failing; and reads a repository names as ones that
 * may be late go to a replica when there is one.
 */

/** A BIGINT, such as a time in milliseconds, comes back as a number: every value the workspace keeps fits. */
const INT8 = 20;
const types = { getTypeParser: ((oid: number, format?: "text" | "binary") => oid === INT8 && format !== "binary" ? Number : pg.types.getTypeParser(oid, format as "text")) as typeof pg.types.getTypeParser };

/** Any number will do, as long as nothing else in this database takes the same advisory locks. */
const MIGRATING = 7_317_001;
/**
 * The one lock every transaction took before N6, exclusively. Transactions now take it shared, so they do not wait
 * for each other but do wait for a machine of the release before, which still takes it exclusively: while a cluster
 * is upgraded one machine at a time, an older machine's transaction and a newer one's never overlap. A release after
 * the last that ran with the one lock stops taking it (docs/design/cluster.md section 11).
 */
const TRANSACTING = 7_317_002;
/** The first key of the stores' locks; the second is the store's name, hashed. */
const STORES = 7_317;

/** The store a repository belongs to when it names none: one lock for all of them, as before N6. */
export const SHARED_STORE = "workspace";

/** A stable 32-bit key for a name, the same on every machine and in every release. */
export function keyOf(name: string): number {
  let hash = 0x811c9dc5;
  for (const byte of Buffer.from(name, "utf8")) hash = Math.imul(hash ^ byte, 0x01000193);
  return hash | 0;
}

/** How a call that cannot reach the primary, or found a standby there, is told to try again. */
const unreachable = (cause: unknown, message = "The database cannot be reached just now. Try again in a moment.") =>
  Object.assign(new WorkspaceError("unavailable", message, { retryable: true, retryAfter: 1 }), { cause });

const lostCodes = new Set(["57P01", "57P02", "57P03", "08000", "08001", "08003", "08004", "08006", "53300", "25006"]);
const lostErrnos = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN"]);
/** The connection to the primary is gone, or what answers is a standby that may not write: a failover, most likely. */
export function lostPrimary(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === "string" && (lostCodes.has(code) || lostErrnos.has(code))) return true;
  return typeof message === "string" && /Connection terminated|connection error|timeout exceeded when trying to connect|Connection ended|not queryable/i.test(message);
}
/** A standby answered: refused before anything was done. */
const readOnly = (error: unknown) => (error as { code?: unknown })?.code === "25006";
/** PostgreSQL stopped this transaction so that another could go on; nothing of it was kept. */
const stopped = (error: unknown) => ["40P01", "40001"].includes((error as { code?: unknown })?.code as string);

/** A refusal callers can act on, for a statement's failure that only a later attempt can mend. */
function translated(error: unknown): unknown {
  if (stopped(error)) return unreachable(error, "This change waited for another that waited for it, and was stopped without being kept. Try again.");
  if (lostPrimary(error)) return unreachable(error);
  return error;
}

/** What a statement is run on: a pool for a call of its own, a transaction's own connection inside it. */
export type Queryable = Pick<pg.Pool, "query"> & { congested?(): boolean };

export interface PostgresOptions {
  /** An offline import checks the destination under the migration lock before creating or upgrading any schema. */
  beforeMigrate?: (client: pg.PoolClient) => Promise<void>;
  /** The connections this process keeps, at most. */
  max?: number;
  /** Carved out of max only in a dedicated Live process. */
  liveDelivery?: boolean;
  /** A read replica's address, for the reads repositories name as ones that may be late. */
  replica?: string;
  /** How long a call waits for the primary while it fails over, in milliseconds. */
  failoverWait?: number;
  /** This machine's id in the cluster's roster, which the steps that remove something do not count as older. */
  self?: string;
  /**
   * What a statement that reaches a part its transaction did not name when it began does (decision 0068): `refuse`,
   * the default, fails it loudly, so that the tests and development find the missing name; `lock` takes the part's
   * lock where it is reached, as before the rule, for a server that would rather go on.
   */
  unnamedParts?: "refuse" | "lock";
}

export interface PostgresDatabase {
  readonly kind: "postgres";
  /** The connections to the primary. The SDK's adapters take the same pool. */
  readonly pool: pg.Pool;
  readonly deliveryPool?: pg.Pool;
  /** Statements outside every transaction, on the primary, waiting through a failover for it. */
  readonly primary: Queryable;
  /** Reads that may be late: the replica when there is one and it answers, the primary otherwise. */
  readonly late: Queryable;
  /** How long a call waits for the primary, in milliseconds. */
  readonly failoverWait: number;
  /** What a statement that reaches a part its transaction did not name does (`PostgresOptions.unnamedParts`). */
  readonly unnamedParts: "refuse" | "lock";
  /** Admit a repository writer while keeping a pool connection available for ordinary reads when possible. */
  withWriter<T>(work: () => Promise<T>, exclusivePart?: string, serial?: boolean): Promise<T>;
  close(): Promise<void>;
}

/**
 * A connection the server ends while it is checked out, as when the primary stops, tells it as an event; unheard,
 * that would end the process. Its next statement fails instead, and is seen there as a lost primary.
 */
const heard = new WeakSet<pg.PoolClient>();
const ignore = () => {};

/** The deadline uses elapsed time. A clock correction must never prolong a failover during shutdown.
 * Nothing has been sent on this connection yet. */
async function connectBy(pool: pg.Pool, deadline: number): Promise<pg.PoolClient> {
  for (let pause = 100; ; pause = Math.min(pause * 2, 2_000)) {
    try {
      const client = await pool.connect();
      if (!heard.has(client)) { heard.add(client); client.on("error", ignore); }
      return client;
    } catch (error) {
      if (!lostPrimary(error) || performance.now() >= deadline) throw lostPrimary(error) ? unreachable(error) : error;
      await sleep(pause);
    }
  }
}

/** The connection could not be had, or was found dead before the statement went: nothing was sent. */
const unsent = (error: unknown) => {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return (typeof code === "string" && (lostErrnos.has(code) || code === "57P03" || code === "53300"))
    || (typeof message === "string" && /timeout exceeded when trying to connect|not queryable/i.test(message));
};

/**
 * The primary for calls of their own. A connection that cannot be had yet is waited for; a statement a standby
 * refused did nothing and is sent again, and so is a read whose connection was lost. A write whose connection was
 * lost may or may not have been kept, so it is refused as one to try again. The pool's own `query` sends it, which
 * gives back a connection that failed rather than keeping it.
 */
function waiting(pool: pg.Pool, failoverWait: number, reserved?: pg.Pool): Queryable {
  // Background checks cannot take the last delivery connection. A burst
  // of readers can still use idle capacity on the regular primary.
  function target() {
    const lane = checkingLiveCredentials.getStore();
    if (!reserved || (lane !== "delivery" && lane !== "audience")) return pool;
    return reserved.idleCount || reserved.totalCount < reserved.options.max! || !pool.idleCount ? reserved : pool;
  }
  return {
    // Writers and the SDK share this pool with primary read collectors.
    congested: () => target().waitingCount > 0,
    async query(text: string, values?: unknown[]) {
      const deadline = performance.now() + failoverWait;
      const read = /^\s*SELECT\b/i.test(text) && !/\bFOR\s+(UPDATE|SHARE|NO KEY|KEY)\b/i.test(text);
      for (let pause = 100; ; pause = Math.min(pause * 2, 2_000)) {
        try {
          return await target().query(text, values);
        } catch (error) {
          const again = lostPrimary(error) && (unsent(error) || readOnly(error) || read);
          if (!again || performance.now() >= deadline) throw translated(error);
          await sleep(pause);
        }
      }
    },
  } as Queryable;
}

/** Compares two releases by their numbers, `1.10.0` after `1.9.2`. */
export function compareReleases(left: string, right: string): number {
  const parts = (version: string) => version.split(/[.+-]/).map((part) => Number.parseInt(part, 10));
  const [a, b] = [parts(left), parts(right)];
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const [x, y] = [a[index] ?? 0, b[index] ?? 0];
    if (Number.isNaN(x) || Number.isNaN(y)) return left.localeCompare(right);
    if (x !== y) return x - y;
  }
  return 0;
}

/**
 * A step that removes what an earlier release reads runs only once every other machine of the cluster runs the
 * release that stopped reading it, or a later one: with one release of difference between machines, the step of
 * release N+1 that removes what release N-1 read runs at once. A machine further behind refuses the start, saying
 * which, so that nothing still running reads what is gone.
 */
async function checkRemovals(client: pg.PoolClient, step: Migration, self: string | undefined) {
  if (!step.removes) return;
  const roster = (await client.query<{ found: string | null }>("SELECT to_regclass('cluster_nodes')::text AS found")).rows[0].found;
  if (!roster) return;
  const nodes = (await client.query<{ id: string; name: string; version: string }>(
    "SELECT id, name, version FROM cluster_nodes WHERE state IN ('active', 'draining') AND id <> $1", [self ?? ""])).rows;
  const behind = nodes.filter((node) => compareReleases(node.version, step.removes!.since) < 0);
  if (behind.length) {
    throw new Error(`Step ${step.id} (${step.name}) removes what releases before ${step.removes.since} still read, and ${behind.map((node) => `${node.name} runs ${node.version}`).join(", ")}. Upgrade or remove ${behind.length === 1 ? "that machine" : "those machines"} first, then start this one again.`);
  }
}

export async function openPostgres(url: string, migrations: Migration[], options: PostgresOptions = {}): Promise<PostgresDatabase> {
  const budget = options.max ?? 10;
  const reserved = options.liveDelivery && budget >= 4 ? Math.floor(budget / 3) : 0;
  const max = budget - reserved;
  const failoverWait = options.failoverWait ?? 60_000;
  const unnamedParts = options.unnamedParts ?? "refuse";
  // Bounded, and nothing kept on a connection between transactions: a connection is dropped after a while, so that
  // one to a primary that was replaced does not live on, and one that does not answer is given up.
  const settings = { types, max, connectionTimeoutMillis: 10_000, idleTimeoutMillis: 30_000, maxLifetimeSeconds: 30 * 60, keepAlive: true };
  const pool = new pg.Pool({ connectionString: url, ...settings });
  // A connection the server dropped is taken out of the pool; the error is not the process's end.
  pool.on("error", () => {});
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATING]);
      await options.beforeMigrate?.(client);
      await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at BIGINT NOT NULL)");
      const applied = new Set((await client.query<{ id: number }>("SELECT id FROM schema_migrations")).rows.map((row) => row.id));
      for (const step of [...migrations].sort((left, right) => left.id - right.id)) {
        if (applied.has(step.id)) continue;
        await checkRemovals(client, step, options.self);
        await client.query(step.postgres);
        await client.query("INSERT INTO schema_migrations (id, name, applied_at) VALUES ($1, $2, $3)", [step.id, step.name, Date.now()]);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    await pool.end();
    throw error;
  }
  const replica = options.replica ? new pg.Pool({ connectionString: options.replica, ...settings, connectionTimeoutMillis: 2_000 }) : undefined;
  replica?.on("error", () => {});
  const deliveryPool = reserved ? new pg.Pool({ connectionString: url, ...settings, max: reserved }) : undefined;
  deliveryPool?.on("error", () => {});
  const primary = waiting(pool, failoverWait, deliveryPool);
  // A replica that failed is left alone for a while, and its reads are the primary's meanwhile.
  let replicaRestsUntil = 0;
  const late: Queryable = !replica ? primary : {
    async query(text: string, values?: unknown[]) {
      if (Date.now() >= replicaRestsUntil) {
        try {
          return await replica.query(text, values);
        } catch (error) {
          if (!lostPrimary(error)) throw error;
          replicaRestsUntil = Date.now() + 30_000;
        }
      }
      return primary.query(text, values);
    },
  } as Queryable;
  // The stores' locks order writers across processes. In this pool, leave a connection for ordinary reads instead
  // of filling every slot with transactions that wait for a lock.
  const writerLimit = Math.max(1, max - 1);
  const queued: (() => void)[] = [];
  // Overlap checkout and BEGIN with earlier commits, keeping room for an unrelated writer.
  // Four slots kept the send rate close to an uncapped pool in the RT1 deployment probe.
  const perPart = Math.min(4, Math.max(1, writerLimit - 1));
  const waitingForPart = new Map<string, { active: number; waiting: (() => void)[] }>();
  let writers = 0;
  let drained: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  return {
    kind: "postgres", pool, ...(deliveryPool ? { deliveryPool } : {}), primary, late, failoverWait, unnamedParts,
    async withWriter(work, exclusivePart, serial) {
      if (closing) throw new Error("The PostgreSQL database is closing.");
      const part = exclusivePart ? waitingForPart.get(exclusivePart) ?? { active: 0, waiting: [] } : undefined;
      if (part && part.active >= (serial ? 1 : perPart)) await new Promise<void>(resolve => part.waiting.push(resolve));
      else {
        if (part && exclusivePart) {
          part.active++;
          waitingForPart.set(exclusivePart, part);
        }
        if (writers < writerLimit) writers++;
        else await new Promise<void>(resolve => queued.push(resolve));
      }
      try {
        return await work();
      } finally {
        if (part && exclusivePart) {
          const following = part.waiting.shift();
          // Rejoin at the tail, behind unrelated writers. Hand the slot on even during close().
          if (following) queued.push(following);
          else if (--part.active === 0) waitingForPart.delete(exclusivePart);
        }
        const next = queued.shift();
        if (next) next();
        else if (--writers === 0) drained?.();
      }
    },
    close() {
      if (closing) return closing;
      const finished = writers ? new Promise<void>(resolve => { drained = resolve; }) : Promise.resolve();
      closing = finished.then(() => Promise.all([pool.end(), deliveryPool?.end(), replica?.end()])).then(() => undefined);
      return closing;
    },
  };
}

/**
 * The transaction the running code is inside of, with the database it belongs to, the store that began it, its
 * connection and its locks: a store's name for its lock, `partKey` and `wholeKey` for a part's and a whole store's.
 */
interface Transaction {
  outcome?: { promise: Promise<boolean | undefined>; finish(result: boolean | undefined): void };
  database: PostgresDatabase; store: string; open: boolean; client: Queryable; held: Map<string, Promise<unknown>>;
  /** The stores with parts whose parts this transaction named when it began: its own, and those of `readParts`. */
  naming: ReadonlySet<string>;
}
const transacting = new AsyncLocalStorage<Transaction>();
/** Observe only the caller's own transaction. An uncertain commit needs a fresh outbox read. */
export function commitOutcome(database: PostgresDatabase) {
  const state = transacting.getStore();
  if (!state?.open || state.database !== database) return undefined;
  if (!state.outcome) {
    let finish!: (result: boolean | undefined) => void;
    const promise = new Promise<boolean | undefined>(resolve => { finish = resolve; });
    state.outcome = { promise, finish };
  }
  return state.outcome.promise;
}

const reading = new AsyncLocalStorage<{ transaction: Transaction; open: boolean }>();
const refusal = () => new Error("Inside `atomically`, use the repository it hands over.");
const ended = () => new Error("This repository belongs to a transaction that has ended.");

/** Joined stores share one checked-out connection. Only that connection must run one
 * statement at a time. Even when Promise.all rejects early, drain admitted queries
 * before rollback or release, and refuse new work from escaped callbacks. */
function transactionQueries(connection: pg.PoolClient) {
  let tail = Promise.resolve();
  let open = true;
  const client = {
    query(text: string, values?: unknown[]) {
      if (!open) return Promise.reject(ended());
      const result = tail.then(() => connection.query(text, values));
      tail = result.then(ignore, ignore);
      return result;
    },
  } as Queryable;
  return { client, drain() { open = false; return tail; } };
}

/** A part's lock as `held` keeps it: `!` exclusive, `?` shared. Parts are never empty, so a whole store's never meets one. */
const partKey = (store: string, part: string, exclusive: boolean) => `${store}\u0000${part}${exclusive ? "!" : "?"}`;
/** The whole lock of a store with parts, exclusive: every part of it. */
const wholeKey = (store: string) => `${store}\u0000!`;

/** Takes a store's lock shared for the rest of the transaction, once: its own transactions wait for this one. */
function share(transaction: Transaction, store: string) {
  let taken = transaction.held.get(store);
  if (!taken) transaction.held.set(store, taken = transaction.client.query("SELECT pg_advisory_xact_lock_shared($1, $2)", [STORES, keyOf(store)]));
  return taken;
}

/** The lock the transaction holds that covers a part (or, for `undefined`, the whole store), as asked or stronger. */
function holding(transaction: Transaction, store: string, part: string | undefined, exclusive: boolean) {
  const { held } = transaction;
  return held.get(wholeKey(store)) ?? (part === undefined ? undefined
    : held.get(partKey(store, part, true)) ?? (exclusive ? undefined : held.get(partKey(store, part, false))));
}

/**
 * A part of a store (CAT-27): its lock is the store's name and the part's, hashed, as `lockResource` keys a resource,
 * so a part's lock and the store's never meet. Taken where a statement reaches it only by a write handed to another
 * store's transaction, or under `unnamedParts: "lock"`; otherwise when the transaction begins (`plan`). An exclusive
 * lock taken where the shared one is held already is the same process's, which PostgreSQL never makes wait for itself.
 */
function claimPart(transaction: Transaction, store: string, part: string, exclusive: boolean) {
  const taken = holding(transaction, store, part, exclusive);
  if (taken) return taken;
  const lock = exclusive ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared";
  const claimed = transaction.client.query(`SELECT ${lock}($1, $2)`, [keyOf(`${store}:`), keyOf(part)]);
  transaction.held.set(partKey(store, part, exclusive), claimed);
  return claimed;
}

/** Takes the whole store's lock exclusively, once, for a statement of a store with parts that names none. */
function claimStore(transaction: Transaction, store: string) {
  let taken = transaction.held.get(wholeKey(store));
  if (!taken) transaction.held.set(wholeKey(store), taken = transaction.client.query("SELECT pg_advisory_xact_lock($1, $2)", [STORES, keyOf(store)]));
  return taken;
}

/** A statement reached a part its transaction did not name when it began: a mistake of the code (decision 0068). */
const unnamed = (store: string, method: string, part: string | undefined) => new Error(part === undefined
  ? `${method} reaches the whole of the store "${store}", which this transaction did not name when it began (decision 0068).`
  : `${method} reaches the part "${part}" of the store "${store}", which this transaction did not name when it began: name it in \`atomically\` (decision 0068).`);

/**
 * Before a statement that reaches a part, or the whole store for `undefined`: the transaction holds its lock since it
 * began, or the statement is refused; under `unnamedParts: "lock"` the lock is taken here instead.
 */
function reach(transaction: Transaction, store: string, method: string, part: string | undefined, exclusive: boolean) {
  const taken = holding(transaction, store, part, exclusive);
  if (taken) return taken;
  if (transaction.database.unnamedParts === "refuse") throw unnamed(store, method, part);
  return part === undefined ? claimStore(transaction, store) : claimPart(transaction, store, part, exclusive);
}

/** The first key of a resource lock, also used by statements that lock several resources. */
export function resourceSpace(store: string) {
  return keyOf(`${store}:`);
}

/**
 * Takes the lock of one resource of a store, such as one event of the outbox, to the end of the transaction it is
 * called in: another transaction that takes it waits for this one to end. Taken outside every transaction, it waits
 * for whichever holds it and is let go at once. Statements after it see what that transaction committed.
 */
export async function lockResource(on: Queryable, store: string, id: string) {
  await on.query("SELECT pg_advisory_xact_lock($1, $2)", [resourceSpace(store), keyOf(id)]);
}

/** Lets designated repository reads use the current transaction's connection. */
export async function withTransactionReads<T>(database: PostgresDatabase, work: () => Promise<T>): Promise<T> {
  const transaction = transacting.getStore();
  if (transaction?.database !== database || !transaction.open) throw new Error("Transaction reads require an active transaction.");
  const scope = { transaction, open: true };
  try {
    return await reading.run(scope, work);
  } finally {
    scope.open = false;
  }
}

/** Give the native editor its application's pool, routing only a guarded final statement to the existing Drive transaction. */
export function checklistPool(database: PostgresDatabase) {
  const bound = new AsyncLocalStorage<{ active: boolean; transaction: Transaction }>();
  const pool = new Proxy(database.pool, {
    get(target, key) {
      const scope = bound.getStore();
      if (!scope) {
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      }
      // The released adapters take an application-owned Pool. Their final CAS needs only query, never another connection.
      if (key !== "query") throw new Error("A checklist statement must use its authorizing transaction.");
      return (query: pg.QueryConfig) => {
        if (!scope.active || !scope.transaction.open || scope.transaction !== transacting.getStore()) throw ended();
        // Bound parameters use the extended protocol, which permits one statement. A future adapter cannot independently
        // begin or commit a transaction while Drive holds these locks. No vendor table or prepared statement name is used.
        if (!query || typeof query.text !== "string" || !/^\s*(?:WITH|SELECT)\b/i.test(query.text) || !query.values?.length) {
          throw new Error("The checklist adapter must issue a single parameterized compare-and-swap or read.");
        }
        return scope.transaction.client.query(query);
      };
    },
  });
  async function inside<T>(work: () => Promise<T>): Promise<T> {
    const transaction = transacting.getStore();
    const reads = reading.getStore();
    if (!transaction?.open || transaction.database !== database || transaction.store !== "drive" || reads?.transaction !== transaction || !reads.open ||
        !["access", "organization", "identity", "models", "setup", "config"].every(name => transaction.held.has(name))) {
      throw new Error("The checklist commit requires the active private Drive and setup transaction.");
    }
    const scope = { transaction, active: true };
    try {
      return await bound.run(scope, work);
    } finally {
      scope.active = false;
    }
  }
  return { pool, inside };
}

type ResourceLock = string | { shared: string };

/** What a transaction locks when it begins (decision 0068). */
interface Plan {
  store: string;
  readOnly?: boolean;
  resources?: readonly ResourceLock[];
  /** The stores its transactions read in a scope, locked shared. */
  reads: readonly string[];
  /** Whether its own store has parts, and so is locked shared, with its parts' locks exclusive. */
  parted: boolean;
  /** The parts the transaction named; none, for a store with parts, means the whole store, exclusively. */
  parts: readonly string[];
  /** The stores among `reads` that have parts: the parts named are read of them, their locks shared. */
  readParts: readonly string[];
}

/**
 * Every lock a transaction takes when it begins, in one fixed order, so that two transactions never wait for each
 * other in a cycle through them: the one lock of before shared, then the stores' locks in the order of their names,
 * then the parts' in the order of their stores' names and their own. Answers the statement, its values, and the keys
 * of the locks for `held`.
 */
function plan({ store, readOnly, reads, parted, parts, readParts, resources }: Plan) {
  if (resources && (!resources.length || !parted || parts.length !== 1)) throw new Error("A scoped writer needs one named part and at least one resource.");
  const whole = parted && !parts.length;
  const values: number[] = [TRANSACTING, STORES];
  const held = new Map<string, Promise<unknown>>();
  const taken = Promise.resolve();
  const locks = ["pg_advisory_xact_lock_shared($1)"];
  for (const name of [...new Set([store, ...reads])].sort()) {
    values.push(keyOf(name));
    held.set(name, taken);
    // A store with parts takes its own lock shared: its parts' locks make its transactions take turns (CAT-27).
    const exclusive = name === store && (parted ? whole : !readOnly);
    if (name === store && whole) held.set(wholeKey(store), taken);
    locks.push(`${exclusive ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared"}($2, $${values.length})`);
  }
  const named = [...new Set(parts)].sort();
  const partedReads = readParts.filter((name) => name !== store && reads.includes(name));
  const partLocks: [string, string, boolean][] = [
    ...(parted && !whole ? named.map((part): [string, string, boolean] => [store, part, !resources]) : []),
    ...partedReads.flatMap((name) => named.map((part): [string, string, boolean] => [name, part, false])),
  ].sort(([a, x], [b, y]) => a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1);
  for (const [name, part, exclusive] of partLocks) {
    values.push(keyOf(`${name}:`), keyOf(part));
    held.set(partKey(name, part, exclusive), taken);
    locks.push(`${exclusive ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared"}($${values.length - 1}, $${values.length})`);
  }
  if (resources) {
    // The shared parent excludes general writers, including older servers. Sort the actual
    // keys, so even a hash collision can only add contention, never reverse the lock order.
    const keys = new Map<number, boolean>();
    for (const resource of resources) {
      const exclusive = typeof resource === "string";
      const key = keyOf(JSON.stringify([parts[0], exclusive ? resource : resource.shared]));
      // On a collision take the stronger mode once. Never upgrade a held shared lock.
      if (exclusive || !keys.has(key)) keys.set(key, exclusive);
    }
    for (const [key, exclusive] of [...keys].sort(([a], [b]) => a - b)) {
      values.push(keyOf(`${store}:resource:`), key);
      locks.push(`${exclusive ? "pg_advisory_xact_lock" : "pg_advisory_xact_lock_shared"}($${values.length - 1}, $${values.length})`);
    }
  }
  const text = `SELECT ${locks.join(", ")}`;
  // The simple protocol can carry BEGIN and the writer's lock plan in one trip.
  // Only signed 32-bit hashes and internal lock constants can enter this SQL.
  const start = readOnly ? undefined : text.replace(/\$(\d+)/g, (_, index) => {
    const key = values[Number(index) - 1];
    if ((key | 0) !== key) throw new Error("Expected an integer lock key.");
    return String(key);
  });
  return { text, start, values, readOnly, held, naming: new Set([...parted ? [store] : [], ...partedReads]) };
}

/** Elapsed milliseconds for a sampled projection. The lock phase includes BEGIN and any lane gate. */
export interface ProjectionTimings {
  admission?: number;
  checkout?: number;
  locks?: number;
  write?: number;
  commit?: number;
}

export type FinalStatement = (sql: string, values: unknown[]) => Promise<pg.QueryResultRow[]>;

/** A scoped projection has a read phase under the ordinary locks followed by
 * exactly one terminal statement. The outbox is part of that statement. No
 * repository callback can widen the lock set or write after this commit. */
export function scopedProjection<T>(database: PostgresDatabase, store: string, workspace: string, lane: number | undefined,
  seal: () => ResourceLock[],
  project: (reader: Queryable, finish: FinalStatement) => Promise<T>, shared = false, timings?: ProjectionTimings) {
  if (transacting.getStore()?.database === database) throw refusal();
  const sealPlan = () => plan({ store, resources: seal(), reads: [], parted: true, parts: [workspace], readParts: [] });
  const submitted = timings ? performance.now() : 0;
  return database.withWriter(async () => {
    if (timings) timings.admission = performance.now() - submitted;
    // A writer waiting for its lane owns no business locks. No ordinary
    // transaction ever requests this gate. A dropped lease releases it.
    const gate = lane === undefined ? undefined
      : `SELECT pg_advisory_xact_lock(${resourceSpace("projection-admission")}, ${keyOf(JSON.stringify([store, workspace, lane]))})`;
    let locks = gate ? undefined : sealPlan();
    const client = await begin(database, locks ?? { start: gate!, text: "", values: [] }, false, timings);
    let scope: Transaction | undefined;
    let closed = false;
    let discard = false;
    const finish: FinalStatement = async (sql, values) => {
      if (closed) throw ended();
      closed = true;
      const lease = client as pg.PoolClient & { nativeFinish?: FinalStatement };
      if (lease.nativeFinish) return lease.nativeFinish(sql, values);
      const writing = timings ? performance.now() : 0;
      const { rows } = await client.query(sql, values);
      const written = timings ? performance.now() : 0;
      if ((await client.query("COMMIT")).command !== "COMMIT") throw new Error("Projection was rolled back.");
      if (timings) {
        timings.write = written - writing;
        timings.commit = performance.now() - written;
      }
      return rows;
    };
    try {
      if (!locks) {
        locks = sealPlan();
        const locking = timings ? performance.now() : 0;
        await client.query(locks.text, locks.values);
        if (timings) timings.locks = (timings.locks ?? 0) + performance.now() - locking;
      }
      scope = { database, store, client, open: true, held: locks.held, naming: locks.naming };
      const result = await transacting.run(scope, () => project(client, finish));
      if (!closed) await client.query("ROLLBACK");
      scope.outcome?.finish(closed);
      return result;
    } catch (error) {
      // A lost COMMIT cannot be replayed blindly. The existing retry keys
      // and durable outbox resolve ambiguous results on the next request.
      discard = true;
      scope?.outcome?.finish(closed ? undefined : false);
      throw translated(error);
    } finally {
      closed = true;
      if (scope) scope.open = false;
      client.release(discard);
    }
  }, partKey(store, workspace, !shared));
}

/** A test transport can run a complete, single-statement resource write in
 * one native call. Never use this for a change needing a host callback or
 * publication before commit. Admission and lock order match repositoryOf. */
export function scopedBatch(database: PostgresDatabase, store: string, workspace: string, resource: string,
  statement: () => { text: string; values: unknown[] }) {
  const pool = database.pool as pg.Pool & {
    nativeBatch?(locks: string, text: string, values: unknown[]): Promise<pg.QueryResultRow[]>;
  };
  if (!pool.nativeBatch) return;
  if (transacting.getStore()?.database === database) throw refusal();
  const locks = plan({ store, resources: [resource], reads: [], parted: true, parts: [workspace], readParts: [] });
  return database.withWriter(async () => {
    const { text, values } = statement();
    try {
      return await pool.nativeBatch!(locks.start!, text, values);
    } catch (error) {
      // A broken link can conceal a successful commit. Only callers holding
      // their original idempotency keys can retry after a fresh lookup.
      throw translated(error);
    }
  }, partKey(store, workspace, true));
}

/**
 * Begins a transaction on a connection of its own and takes every lock of its plan, in their order, before anything
 * else: waits through a failover for a primary that may write, since nothing has been done yet. The lock statement
 * may wait, so the reads after it see what the transaction before committed.
 */
async function begin(database: PostgresDatabase, locks: { text: string; values: number[]; start?: string; readOnly?: boolean }, bounded = false, timings?: ProjectionTimings): Promise<pg.PoolClient> {
  const deadline = performance.now() + database.failoverWait;
  for (let pause = 100; ; pause = Math.min(pause * 2, 2_000)) {
    const queued = timings ? performance.now() : 0;
    const client = await connectBy(database.pool, deadline);
    const checkedOut = timings ? performance.now() : 0;
    if (timings) timings.checkout = checkedOut - queued;
    try {
      const begin = "BEGIN ISOLATION LEVEL READ COMMITTED";
      if (!bounded && !locks.readOnly && locks.start) {
        // On a standby the WHERE clause suppresses every lock. Keep business
        // reads in the next statement so they see commits made while waiting.
        const [, locked] = await client.query(`${begin}; ${locks.start} WHERE current_setting('transaction_read_only') = 'off'`) as unknown as pg.QueryResult[];
        if (timings) timings.locks = performance.now() - checkedOut;
        if (!locked.rowCount) throw Object.assign(new Error("A standby answered: the primary is failing over."), { code: "25006" });
        return client;
      }
      // Check the primary before explicitly restricting a snapshot to reads.
      const start = begin + "; SELECT current_setting('transaction_read_only') AS ro";
      const [, check] = await client.query(locks.readOnly ? start + "; SET TRANSACTION READ ONLY" : start) as unknown as pg.QueryResult<{ ro: string }>[];
      if (check.rows[0].ro === "on") throw Object.assign(new Error("A standby answered: the primary is failing over."), { code: "25006" });
      if (bounded) {
        // Bound the lock wait and stalled clients before taking the first lock. Preserve any shorter deployment timeout.
        // transaction_timeout is also available from PostgreSQL 17; older releases bound each statement and idle gap.
        await client.query(`SELECT set_config(name, LEAST(COALESCE(NULLIF(setting::integer, 0), $1), $1)::text, true)
          FROM pg_settings WHERE name IN ('transaction_timeout', 'statement_timeout', 'idle_in_transaction_session_timeout')`, [database.pool.options.connectionTimeoutMillis]);
      }
      // A target list is evaluated in its order: the locks are taken one after the other, as listed.
      await client.query(locks.text, locks.values);
      return client;
    } catch (error) {
      const lost = lostPrimary(error);
      if (!lost) await client.query("ROLLBACK").catch(() => {});
      client.release(lost ? error as Error : undefined);
      if (!lost || performance.now() >= deadline) throw translated(error);
      await sleep(pause);
    }
  }
}

/**
 * `atomically(change)` or `atomically(parts, change)`: the parts a transaction names when it begins, one or several,
 * and the work it does. Naming none is naming the whole store, for a store with parts.
 */
function atomicInput(input: readonly unknown[]): { parts: readonly string[]; change: (store: never) => Promise<unknown> } {
  if (input.length < 2) return { parts: [], change: input[0] as (store: never) => Promise<unknown> };
  const [named, change] = input;
  return { parts: typeof named === "string" ? [named] : [...named as readonly string[]], change: change as (store: never) => Promise<unknown> };
}

/** Only the methods: a field that describes the store, such as `readOnly`, is not a statement. */
type Statements<R> = { [K in keyof R as K extends "atomically" ? never : R[K] extends (...input: never[]) => unknown ? K : never]: R[K] extends (...input: infer I) => Promise<infer O> ? (on: Queryable, ...input: I) => Promise<O> : never };
/** `atomically(change)`, or `atomically(parts, change)` for a store whose transactions name the parts they reach. */
interface Atomic { atomically(...input: never[]): Promise<unknown> }

/**
 * Makes a module's repository from its statements, with the rules SQLite's has (sqlite/database.ts), so a module
 * cannot tell the two apart:
 *
 * - `atomically` runs its work in a transaction on a connection of its own, and hands it the repository that
 *   works there. Each transaction takes the lock of its store, `lock`, when it begins and keeps it to its end, so the
 *   transactions of one store take turns, as SQLite's writers do, and what a transaction read of its store still
 *   holds when it writes. Transactions of different stores do not wait for each other. A call outside every
 *   transaction does not wait.
 * - Inside a transaction, a repository of the same database used from outside it refuses, and so does the
 *   transaction's own repository once the transaction has ended. A transaction asked for inside one is part of it.
 * - `joins`: the platform's own stores (tasks, the outbox, the audit log) take part in whatever transaction of this
 *   database they are called in, on its connection, so a module's change and the event it publishes are kept together.
 * - `readJoins`: only the named reads may also join inside an explicit transaction read scope.
 * - A store's statements that run inside another store's transaction (`joins`, `joinMethods`, `readJoins`) take the
 *   store's lock shared, so that a transaction of that store waits for them and they for it; with `joined: "none"`
 *   they take none, for a store whose every statement is safe on its own (the queues, the outbox, the audit log).
 * - `late`: reads that may be a little late, which go to the replica when they are called outside every transaction.
 * - `reads`: the stores this store's transactions read in a transaction read scope, such as the grants and the groups
 *   a move checks. Their locks are taken shared when the transaction begins, so a change of grants or groups asked for
 *   after it began waits for it: the transaction answers by the permissions held when it started, as with one lock.
 * - `partOf`: the part of the store a statement touches, such as its organization, for a store whose rules each hold
 *   within one part (CAT-27, finer than a store; decision 0068). A transaction names its parts when it begins,
 *   `atomically(parts, change)`, and takes the store's lock shared and each named part's exclusively then, with every
 *   other lock, in one fixed order, so that no two transactions wait for each other in a cycle: transactions of
 *   different parts run at once, those of one part take turns, and what a transaction read of a part still holds when
 *   it writes. One that names none takes the whole store exclusively. A statement that reaches a part, or the whole
 *   store, its transaction did not name is refused (`unnamedParts`), so that a missing name shows in the tests.
 * - `readParts`: the stores among `reads` that have parts. A transaction of this store names the parts it will read
 *   of them, `atomically(parts, change)`, and takes their locks shared when it begins; its scope's read of a part it
 *   did not name is refused as above. A transaction of a store that does not name them, and reaches a store with parts
 *   only through a write handed to it (`joinMethods`, Chat's upload folder inside Drive's creation) or a read it did
 *   not plan (Chat's members, through the conversations Drive's access checks ask about), takes the part's lock shared
 *   where it reaches it: the store with parts' own transactions take no lock of the store that reaches it, so no
 *   cycle forms through it.
 */
export function repositoryOf<R extends Atomic>(database: PostgresDatabase, statements: Statements<R>, options: {
  /** The store this repository's transactions lock: one name per module's data. Without it, the one shared by all. */
  lock?: string;
  /** A restricted writer holds the named part shared. Resource locks are exclusive unless explicitly shared.
   * Its partOf must reject any statement outside that scope, even when unnamedParts is "lock".
   * An exclusive batch may close at pool admission, before planning any locks. */
  resources?: readonly ResourceLock[] | (() => readonly string[]);
  /** Limit lock waits, statement time and idle gaps to the pool deadline for short conditional writes. */
  bounded?: boolean;
  /** Standalone snapshots take a shared store lock. PostgreSQL also refuses writes in that transaction. */
  readOnly?: boolean;
  joins?: boolean;
  /** Whether this store's statements inside another store's transaction take its lock shared (the default) or none. */
  joined?: "shared" | "none";
  /** Methods that participate in the calling module’s transaction, e.g. binding a folder created by Drive. */
  joinMethods?: readonly Extract<keyof Statements<R>, string>[];
  readJoins?: readonly Extract<keyof Statements<R>, string>[];
  /** Reads that may be a little late: search, reports, listings a person did not just change. */
  late?: readonly Extract<keyof Statements<R>, string>[];
  /** The stores this store's transactions read in a transaction read scope, locked shared from their beginning. */
  reads?: readonly string[];
  /** The part of the store a statement touches, from its name and input; `undefined` for the whole store. */
  partOf?: (method: string, input: readonly unknown[]) => string | undefined;
  /** The stores among `reads` that have parts: the parts a transaction names are locked shared in them when it begins. */
  readParts?: readonly string[];
} = {}): R {
  const store = options.lock ?? SHARED_STORE;
  const { partOf } = options;
  const lateReads = new Set<string>(options.late);
  const run = async (name: string, on: Queryable, input: unknown[]) => {
    try {
      return await (statements as Record<string, (on: Queryable, ...input: unknown[]) => Promise<unknown>>)[name](on, ...input);
    } catch (error) { throw translated(error); }
  };
  /**
   * A statement of this store inside a transaction another store may have begun. A transaction that names this
   * store's parts reaches only those it named. One that does not, which reaches the store only through a write handed
   * to it (`joinMethods`) or a read it did not plan (`reads`), takes the part's lock shared where it reaches it.
   */
  const within = async (transaction: Transaction, name: string, input: unknown[]) => {
    if (options.joined === "none") return run(name, transaction.client, input);
    const own = transaction.store === store;
    if (!own && !transaction.held.has(store)) await share(transaction, store);
    if (partOf) {
      // A store with parts has its own transactions hold its lock shared: only a part's lock orders them with this.
      const part = partOf(name, input);
      await (transaction.naming.has(store) ? reach(transaction, store, name, part, own)
        : part === undefined ? claimStore(transaction, store) : claimPart(transaction, store, part, false));
    }
    return run(name, transaction.client, input);
  };
  const standalone = (name: string) => lateReads.has(name) ? database.late : database.primary;
  const names = Object.keys(statements as object);
  const outside = () => { if (transacting.getStore()?.database === database) throw refusal(); };

  async function transaction(...input: unknown[]): Promise<unknown> {
    outside();
    const { parts, change } = atomicInput(input);
    // A burst of independent read marks must not occupy every admission slot for posts.
    // Both queues remain bounded by the same pool-wide writer limit.
    const usesSharedResource = typeof options.resources !== "function" && options.resources?.some(resource => typeof resource !== "string");
    const run = () => runTransaction(parts, change as (store: R) => Promise<unknown>);
    // Writers taking the same whole-store exclusive lock cannot run together.
    // Queue locally before checkout. Each node still takes the database lock.
    if (!partOf && !options.readOnly) return database.withWriter(run, wholeKey(store), true);
    const admission = partOf && parts.length === 1 ? partKey(store, parts[0], !usesSharedResource) : undefined;
    return database.withWriter(run, admission);
  }
  /** A transaction asked for inside one is part of it, and reaches only what the outer one named. */
  const nested = async (state: Transaction, parts: readonly string[]) => {
    for (const part of parts) {
      if (partOf) await reach(state, store, "atomically", part, true);
      for (const read of options.readParts ?? []) if (read !== store) await reach(state, read, "atomically", part, false);
    }
  };

  async function runTransaction<T>(parts: readonly string[], change: (store: R) => Promise<T>): Promise<T> {
    const resources = typeof options.resources === "function" ? options.resources() : options.resources;
    const locks = plan({ store, resources, readOnly: options.readOnly, reads: options.reads ?? [], parted: Boolean(partOf), parts, readParts: options.readParts ?? [] });
    const client = await begin(database, locks, options.bounded);
    const queries = transactionQueries(client);
    const state: Transaction = { database, store, open: true, client: queries.client, held: locks.held, naming: locks.naming };
    const during = () => { if (!state.open) throw ended(); };
    const inside: R = {
      ...Object.fromEntries(names.map((name) => [name, async (...input: unknown[]) => {
        during();
        if (partOf) await reach(state, store, name, partOf(name, input), !resources);
        return run(name, state.client, input);
      }])),
      atomically: async (...input: unknown[]) => {
        during();
        if (resources) throw new Error("Cannot widen a scoped transaction.");
        const { parts: more, change: inner } = atomicInput(input);
        await nested(state, more);
        return (inner as (store: R) => Promise<unknown>)(inside);
      },
    } as unknown as R;
    let lost: unknown;
    try {
      const result = await transacting.run(state, () => change(inside));
      await queries.drain();
      try {
        const result = await client.query("COMMIT");
        // PostgreSQL can answer COMMIT with ROLLBACK after a caught statement error.
        state.outcome?.finish(result.command === "COMMIT");
      } catch (error) {
        if (!lostPrimary(error)) throw error;
        lost = error;
        throw unreachable(error, "The database was lost while this change was being kept, and whether it was is not known. Repeat it with the same idempotency key.");
      }
      return result;
    } catch (error) {
      await queries.drain();
      if (lostPrimary(error)) lost = error;
      state.outcome?.finish(lost ? undefined : false);
      if (!lost) await client.query("ROLLBACK").catch(() => {});
      throw translated(error);
    } finally {
      state.open = false;
      client.release(lost ? lost as Error : undefined);
    }
  }
  if (options.joins) {
    const current = () => { const state = transacting.getStore(); return state?.database === database && state.open ? state : undefined; };
    const joining = Object.fromEntries(names.map((name) => [name, async (...input: unknown[]) => {
      const state = current();
      return state ? within(state, name, input) : run(name, standalone(name), input);
    }]));
    const joined: R = {
      ...joining,
      atomically: async (...input: unknown[]) => current() ? (atomicInput(input).change as (store: R) => Promise<unknown>)(joined) : transaction(...input),
    } as unknown as R;
    return joined;
  }
  const joins = new Set<string>(options.joinMethods);
  const reads = new Set<string>(options.readJoins);
  const guarded = Object.fromEntries(names.map((name) => [name, async (...input: unknown[]) => {
    const transaction = transacting.getStore();
    if (joins.has(name) && transaction?.open && transaction.database === database) return within(transaction, name, input);
    const scope = reading.getStore();
    if (reads.has(name) && scope?.open && scope.transaction.open && scope.transaction.database === database
      && scope.transaction === transacting.getStore()) return within(scope.transaction, name, input);
    outside();
    return run(name, standalone(name), input);
  }]));
  return { ...guarded, atomically: transaction } as unknown as R;
}
