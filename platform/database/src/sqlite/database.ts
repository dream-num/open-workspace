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
  const database = new Database(resolve(directory, "workspace.sqlite"));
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
/** The database whose transaction the running code is inside of. */
const transacting = new AsyncLocalStorage<SqliteDatabase>();

function inTurn<T>(database: SqliteDatabase, work: () => T | Promise<T>): Promise<T> {
  // A turn asked for inside a transaction would wait for that transaction, which is waiting for this.
  if (transacting.getStore() === database) return Promise.reject(new Error("Inside `atomically`, use the repository it hands over."));
  const result = (turns.get(database) ?? Promise.resolve()).then(work);
  turns.set(database, result.catch(() => undefined));
  return result;
}

function transaction<T>(database: SqliteDatabase, work: () => Promise<T>): Promise<T> {
  return inTurn(database, async () => {
    // The write lock is taken at once. Should another process have the file open, what the work reads still
    // holds when it writes.
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = await transacting.run(database, work);
      database.exec("COMMIT");
      return result;
    } catch (error) {
      // After some failures SQLite has ended the transaction itself, and there is nothing left to undo.
      try { database.exec("ROLLBACK"); } catch { /* ended already */ }
      throw error;
    }
  });
}

/** A repository's methods as the driver runs them: asked once, answered at once. */
/** Only the methods: a field that describes the store, such as `readOnly`, is not a statement. */
type Statements<R> = { [K in keyof R as K extends "atomically" ? never : R[K] extends (...input: never[]) => unknown ? K : never]: R[K] extends (...input: infer I) => Promise<infer O> ? (...input: I) => O : never };
interface Atomic<R> { atomically<T>(change: (store: R) => Promise<T>): Promise<T> }

/**
 * Makes a module's repository from its statements. A call takes a turn of its own. `atomically` takes one turn
 * for a whole transaction and hands `change` the repository that works inside it.
 *
 * `joins`: the platform's own stores (tasks, the outbox, the audit log) take part in whatever transaction of this
 * database they are called in, whichever repository began it, so a module's change and the event it publishes are
 * kept together. Outside every transaction they work as any repository does.
 */
export function repositoryOf<R extends Atomic<R>>(database: SqliteDatabase, statements: Statements<R>, options: { joins?: boolean } = {}): R {
  const methods = (run: (work: () => unknown) => Promise<unknown>) => Object.fromEntries(
    Object.entries(statements as Record<string, (...input: unknown[]) => unknown>)
      .map(([name, statement]) => [name, (...input: unknown[]) => run(() => statement(...input))]));
  // Inside a transaction the turn is taken already, and a transaction asked for there is part of it. Kept
  // past its transaction, this repository would write in the middle of someone else's turn, so it refuses.
  const during = async (work: () => unknown) => {
    if (transacting.getStore() !== database) throw new Error("This repository belongs to a transaction that has ended.");
    return work();
  };
  const inside: R = { ...methods(during), atomically: (change: (store: R) => unknown) => change(inside) } as unknown as R;
  if (options.joins) {
    const joined = () => transacting.getStore() === database;
    return {
      ...methods((work) => joined() ? Promise.resolve().then(work) : inTurn(database, work)),
      atomically: (change: (store: R) => Promise<unknown>) => joined() ? change(inside) : transaction(database, () => change(inside)),
    } as unknown as R;
  }
  return { ...methods((work) => inTurn(database, work)), atomically: (change: (store: R) => Promise<unknown>) => transaction(database, () => change(inside)) } as unknown as R;
}
