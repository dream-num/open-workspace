import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import Database from "libsql";
import type { Migration } from "../schema/migration.ts";

/*
 * The workspace's own SQLite database: .data/workspace.sqlite, next to the Univer Server SDK's file and apart
 * from it, because the SDK creates, upgrades and backs up its own. The driver is the one the SDK brings.
 *
 * The schema changes only through the numbered steps in `migrations` (schema/), each with its statement for
 * SQLite and for PostgreSQL: each runs once, in order, and a step that has shipped is never edited.
 */

export function openDatabase(directory: string, migrations: Migration[]) {
  mkdirSync(directory, { recursive: true });
  // A separate worker can hold the writer during an API statement. Bound the native wait on this synchronous connection.
  const database = new Database(resolve(directory, "workspace.sqlite"), { timeout: 250 });
  // Readers do not wait for the one writer, and a write survives a crash.
  database.pragma("journal_mode = WAL");
  database.pragma("foreign_keys = ON");
  database.exec("CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  const applied = new Set((database.prepare("SELECT id FROM schema_migrations").all() as { id: number }[]).map((row) => row.id));
  const record = database.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)");
  for (const step of [...migrations].sort((left, right) => left.id - right.id)) {
    if (applied.has(step.id)) continue;
    database.transaction(() => { database.exec(step.sqlite); record.run(step.id, step.name, Date.now()); })();
  }
  return database;
}

export type SqliteDatabase = ReturnType<typeof openDatabase>;

/*
 * The driver answers at once, and a repository answers with a promise, because PostgreSQL can do nothing
 * else. Here one connection serves everything, so the work takes turns. A transaction keeps its turn from
 * BEGIN to COMMIT, whatever it waits for in between, and nothing else reaches the connection until it ends.
 */
const turns = new WeakMap<SqliteDatabase, Promise<unknown>>();
interface Transaction { database: SqliteDatabase; open: boolean }
const transacting = new AsyncLocalStorage<Transaction>();
const reading = new AsyncLocalStorage<{ transaction: Transaction; open: boolean }>();

/** Lets designated repository reads use the current transaction's connection. */
export async function withTransactionReads<T>(database: SqliteDatabase, work: () => Promise<T>): Promise<T> {
  const transaction = transacting.getStore();
  if (transaction?.database !== database || !transaction.open) throw new Error("Transaction reads require an active transaction.");
  const scope = { transaction, open: true };
  try {
    return await reading.run(scope, work);
  } finally {
    scope.open = false;
  }
}

function inTurn<T>(database: SqliteDatabase, work: () => T | Promise<T>): Promise<T> {
  // A turn asked for inside a transaction would wait for that transaction, which is waiting for this.
  if (transacting.getStore()?.database === database) return Promise.reject(new Error("Inside `atomically`, use the repository it hands over."));
  const result = (turns.get(database) ?? Promise.resolve()).then(work);
  turns.set(database, result.catch(() => undefined));
  return result;
}

function transaction<T>(database: SqliteDatabase, work: (state: Transaction) => Promise<T>): Promise<T> {
  return inTurn(database, async () => {
    // The write lock is taken at once. Should another process have the file open, what the work reads still
    // holds when it writes.
    database.exec("BEGIN IMMEDIATE");
    const state = { database, open: true };
    try {
      const result = await transacting.run(state, () => work(state));
      database.exec("COMMIT");
      return result;
    } catch (error) {
      // After some failures SQLite has ended the transaction itself, and there is nothing left to undo.
      try { database.exec("ROLLBACK"); } catch { /* ended already */ }
      throw error;
    } finally {
      state.open = false;
    }
  });
}

/** A repository's methods as the driver runs them: asked once, answered at once. */
/** Only the methods: a field that describes the store, such as `readOnly`, is not a statement. */
type Statements<R> = { [K in keyof R as K extends "atomically" ? never : R[K] extends (...input: never[]) => unknown ? K : never]: R[K] extends (...input: infer I) => Promise<infer O> ? (...input: I) => O : never };
/** `atomically(change)`, or `atomically(parts, change)` for a store whose transactions name the parts they reach. */
interface Atomic { atomically(...input: never[]): Promise<unknown> }
/**
 * The work of `atomically(change)` or `atomically(parts, change)`. The parts a transaction names order PostgreSQL's
 * transactions (decision 0068); here every writer takes turns with every other, so they change nothing.
 */
const changeOf = <R>(input: readonly unknown[]) => input[input.length - 1] as (store: R) => Promise<unknown>;

/**
 * Makes a module's repository from its statements. A call takes a turn of its own. `atomically` takes one turn
 * for a whole transaction and hands `change` the repository that works inside it.
 *
 * `joins`: the platform's own stores (tasks, the outbox, the audit log) take part in whatever transaction of this
 * database they are called in, whichever repository began it, so a module's change and the event it publishes are
 * kept together. Outside every transaction they work as any repository does.
 * `readJoins`: only the named reads may also join inside an explicit transaction read scope.
 */
export function repositoryOf<R extends Atomic>(database: SqliteDatabase, statements: Statements<R>, options: {
  joins?: boolean;
  /** Methods that participate in the calling module’s transaction, e.g. binding a folder created by Drive. */
  joinMethods?: readonly Extract<keyof Statements<R>, string>[];
  readJoins?: readonly Extract<keyof Statements<R>, string>[];
} = {}): R {
  const methods = (run: (name: string, work: () => unknown) => Promise<unknown>) => Object.fromEntries(
    Object.entries(statements as Record<string, (...input: unknown[]) => unknown>)
      .map(([name, statement]) => [name, (...input: unknown[]) => run(name, () => statement(...input))]));
  // Inside a transaction the turn is taken already, and a transaction asked for there is part of it. Kept
  // past its transaction, this repository would write in the middle of someone else's turn, so it refuses.
  function insideOf(transaction: Transaction): R {
    const during = () => {
      if (!transaction.open || transacting.getStore() !== transaction) throw new Error("This repository belongs to a transaction that has ended.");
    };
    const inside: R = {
      ...methods(async (_name, work) => { during(); return work(); }),
      async atomically(...input: unknown[]) { during(); return changeOf<R>(input)(inside); },
    } as unknown as R;
    return inside;
  }
  const begin = (...input: unknown[]) => transaction(database, (state) => changeOf<R>(input)(insideOf(state)));
  if (options.joins) {
    const current = () => {
      const state = transacting.getStore();
      return state?.database === database && state.open ? state : undefined;
    };
    return {
      ...methods((_name, work) => current() ? Promise.resolve().then(work) : inTurn(database, work)),
      atomically: (...input: unknown[]) => {
        const state = current();
        return state ? changeOf<R>(input)(insideOf(state)) : begin(...input);
      },
    } as unknown as R;
  }
  const joins = new Set<string>(options.joinMethods);
  const reads = new Set<string>(options.readJoins);
  const outside = methods(async (name, work) => {
    const transaction = transacting.getStore();
    if (joins.has(name) && transaction?.open && transaction.database === database) return work();
    const scope = reading.getStore();
    if (reads.has(name) && scope?.open && scope.transaction.open && scope.transaction.database === database
      && scope.transaction === transacting.getStore()) return work();
    return inTurn(database, work);
  });
  return { ...outside, atomically: begin } as unknown as R;
}
