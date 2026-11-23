import { AsyncLocalStorage } from "node:async_hooks";
import pg from "pg";
import type { Migration } from "../schema/migration.ts";

/*
 * The workspace's own data in PostgreSQL: the database WORKSPACE_DATABASE_URL names. Its tables are in the
 * schema the connection's search path gives, `public` unless the installation says otherwise; the Univer Server
 * SDK keeps its own in a schema called `collaboration` of the same database (collaboration.ts).
 *
 * The schema changes only through the numbered steps in `migrations` (schema/), the same steps as SQLite's. Two
 * servers starting at once on one database take turns: the steps run under a lock that lasts their transaction.
 */

/** A BIGINT, such as a time in milliseconds, comes back as a number: every value the workspace keeps fits. */
const INT8 = 20;
const types = { getTypeParser: ((oid: number, format?: "text" | "binary") => oid === INT8 && format !== "binary" ? Number : pg.types.getTypeParser(oid, format as "text")) as typeof pg.types.getTypeParser };

/** Any number will do, as long as nothing else in this database takes the same advisory locks. */
const MIGRATING = 7_317_001;
const TRANSACTING = 7_317_002;

export interface PostgresDatabase {
  readonly kind: "postgres";
  /** The connections. The SDK's adapters take the same pool. */
  readonly pool: pg.Pool;
  /** Admit a repository writer while keeping a pool connection available for ordinary reads when possible. */
  withWriter<T>(work: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export async function openPostgres(url: string, migrations: Migration[], options: { max?: number } = {}): Promise<PostgresDatabase> {
  const max = options.max ?? 10;
  const pool = new pg.Pool({ connectionString: url, types, max });
  // A connection the server dropped is taken out of the pool; the error is not the process's end.
  pool.on("error", () => {});
  try {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock($1)", [MIGRATING]);
      await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at BIGINT NOT NULL)");
      const applied = new Set((await client.query<{ id: number }>("SELECT id FROM schema_migrations")).rows.map((row) => row.id));
      for (const step of [...migrations].sort((left, right) => left.id - right.id)) {
        if (applied.has(step.id)) continue;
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
  // The database advisory lock serializes writers across processes. In this pool, leave a connection for
  // ordinary reads instead of filling every slot with transactions waiting for the same lock.
  const writerLimit = Math.max(1, max - 1);
  const waiting: (() => void)[] = [];
  let writers = 0;
  let drained: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  return {
    kind: "postgres", pool,
    async withWriter(work) {
      if (closing) throw new Error("The PostgreSQL database is closing.");
      if (writers < writerLimit) writers++;
      else await new Promise<void>(resolve => waiting.push(resolve));
      try {
        return await work();
      } finally {
        const next = waiting.shift();
        if (next) next();
        else if (--writers === 0) drained?.();
      }
    },
    close() {
      if (closing) return closing;
      const finished = writers ? new Promise<void>(resolve => { drained = resolve; }) : Promise.resolve();
      closing = finished.then(() => pool.end());
      return closing;
    },
  };
}

/** What a statement is run on: the pool for a call of its own, a transaction's own connection inside it. */
export type Queryable = Pick<pg.Pool, "query">;

/** The transaction the running code is inside of, with the database it belongs to and its connection. */
interface Transaction { database: PostgresDatabase; open: boolean; client: Queryable }
const transacting = new AsyncLocalStorage<Transaction>();
const reading = new AsyncLocalStorage<{ transaction: Transaction; open: boolean }>();
const refusal = () => new Error("Inside `atomically`, use the repository it hands over.");
const ended = () => new Error("This repository belongs to a transaction that has ended.");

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

/** Only the methods: a field that describes the store, such as `readOnly`, is not a statement. */
type Statements<R> = { [K in keyof R as K extends "atomically" ? never : R[K] extends (...input: never[]) => unknown ? K : never]: R[K] extends (...input: infer I) => Promise<infer O> ? (on: Queryable, ...input: I) => Promise<O> : never };
interface Atomic<R> { atomically<T>(change: (store: R) => Promise<T>): Promise<T> }

/**
 * Makes a module's repository from its statements, with the rules SQLite's has (sqlite/database.ts), so a module
 * cannot tell the two apart:
 *
 * - `atomically` runs its work in a transaction on a connection of its own, and hands it the repository that
 *   works there. The transactions of this database take turns, as SQLite's writers do: each takes one lock when
 *   it begins and keeps it to its end. So what a transaction read still holds when it writes, which is what a
 *   save that names its revision relies on. A call outside every transaction does not wait for them.
 * - Inside a transaction, a repository of the same database used from outside it refuses, and so does the
 *   transaction's own repository once the transaction has ended. A transaction asked for inside one is part of it.
 * - `joins`: the platform's own stores (tasks, the outbox, the audit log) take part in whatever transaction of this
 *   database they are called in, on its connection, so a module's change and the event it publishes are kept together.
 * - `readJoins`: only the named reads may also join inside an explicit transaction read scope.
 */
export function repositoryOf<R extends Atomic<R>>(database: PostgresDatabase, statements: Statements<R>, options: {
  joins?: boolean;
  /** Methods that participate in the calling module’s transaction, e.g. binding a folder created by Drive. */
  joinMethods?: readonly Extract<keyof Statements<R>, string>[];
  readJoins?: readonly Extract<keyof Statements<R>, string>[];
} = {}): R {
  const methods = (on: Queryable, check: () => void) => Object.fromEntries(
    Object.entries(statements as Record<string, (on: Queryable, ...input: unknown[]) => Promise<unknown>>)
      .map(([name, statement]) => [name, async (...input: unknown[]) => { check(); return statement(on, ...input); }]));
  const outside = () => { if (transacting.getStore()?.database === database) throw refusal(); };

  async function transaction<T>(change: (store: R) => Promise<T>): Promise<T> {
    outside();
    return database.withWriter(() => runTransaction(change));
  }

  async function runTransaction<T>(change: (store: R) => Promise<T>): Promise<T> {
    const client = await database.pool.connect();
    const state = { database, open: true, client };
    const during = () => { if (!state.open) throw ended(); };
    const inside: R = { ...methods(client, during), atomically: async (inner: (store: R) => Promise<unknown>) => { during(); return inner(inside); } } as unknown as R;
    try {
      // The advisory-lock statement may wait, so reads after it need a fresh snapshot.
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query("SELECT pg_advisory_xact_lock($1)", [TRANSACTING]);
      const result = await transacting.run(state, () => change(inside));
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      state.open = false;
      client.release();
    }
  }
  if (options.joins) {
    const current = () => { const state = transacting.getStore(); return state?.database === database && state.open ? state : undefined; };
    const joining = Object.fromEntries(
      Object.entries(statements as Record<string, (on: Queryable, ...input: unknown[]) => Promise<unknown>>)
        .map(([name, statement]) => [name, async (...input: unknown[]) => statement(current()?.client ?? database.pool, ...input)]));
    const store: R = {
      ...joining,
      atomically: async (change: (store: R) => Promise<unknown>) => current() ? change(store) : transaction(change),
    } as unknown as R;
    return store;
  }
  const joins = new Set<string>(options.joinMethods);
  const reads = new Set<string>(options.readJoins);
  const guarded = Object.fromEntries(
    Object.entries(statements as Record<string, (on: Queryable, ...input: unknown[]) => Promise<unknown>>)
      .map(([name, statement]) => [name, async (...input: unknown[]) => {
        const transaction = transacting.getStore();
        if (joins.has(name) && transaction?.open && transaction.database === database) return statement(transaction.client, ...input);
        const scope = reading.getStore();
        if (reads.has(name) && scope?.open && scope.transaction.open && scope.transaction.database === database
          && scope.transaction === transacting.getStore()) return statement(scope.transaction.client, ...input);
        outside();
        return statement(database.pool, ...input);
      }]));
  return { ...guarded, atomically: transaction } as unknown as R;
}
