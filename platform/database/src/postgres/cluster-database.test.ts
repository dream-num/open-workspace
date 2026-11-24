import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { isWorkspaceError } from "@open-workspace/core/errors";
import type { TaskRecord } from "@open-workspace/server-core/tasks/repository";
import { workspaceMigrations } from "../schema/index.ts";
import type { Migration } from "../schema/migration.ts";
import { startTestPostgres, type TestPostgres } from "../testing/postgres.ts";
import { postgresAccess } from "./access.ts";
import { postgresAccounts } from "./accounts.ts";
import { compareReleases, openPostgres, type PostgresDatabase, type PostgresOptions } from "./database.ts";
import { postgresFiles } from "./files.ts";
import { postgresModels } from "./models.ts";
import { postgresOrganization } from "./organization.ts";
import { postgresAudit, postgresOutbox, postgresTasks } from "./work.ts";

/*
 * The database for a cluster (N6, docs/design/cluster.md sections 11 and 12), on one PostgreSQL: each store's lock
 * in place of the one lock, one release of difference while machines are upgraded one at a time (CL-05), the steps
 * that remove something, a failover as one server can show it (CL-07), and the reads a replica may answer.
 *
 * A standby cannot run here. What a failover changes for the workspace is shown as the primary's address answers it:
 * every connection is cut, then the address reaches a server that may not write (a standby, simulated by a database
 * whose transactions are read-only), then one that may (the standby promoted).
 */

let server: TestPostgres;
const opened: PostgresDatabase[] = [];
before(async () => { server = await startTestPostgres(); });
after(async () => {
  for (const database of opened) await database.close().catch(() => {});
  await server?.stop();
});

async function fresh(options: PostgresOptions = {}) {
  const url = await server.database();
  const database = await openPostgres(url, workspaceMigrations, options);
  opened.push(database);
  return { url, database };
}

/** Runs a statement as the server's administrator, in the database the server was named with. */
async function administer(url: string, text: string, values: unknown[] = []) {
  const admin = new URL(url);
  admin.pathname = "/postgres";
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  try { return await client.query(text, values); } finally { await client.end(); }
}
const nameOf = (url: string) => new URL(url).pathname.slice(1);
/** Every connection to the database is cut, as when its primary stops. */
const cut = (url: string) => administer(url, "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()", [nameOf(url)]);
/** What answers at the address may not write, as a standby, or may again, as the standby promoted. */
const standby = (url: string, on: boolean) => administer(url, `ALTER DATABASE ${nameOf(url)} ${on ? "SET default_transaction_read_only = on" : "RESET default_transaction_read_only"}`);

const folder = (id: string, more: Partial<WorkspaceFile> = {}): WorkspaceFile => ({ id, name: id, kind: "folder", parentId: null, createdAt: 1, modifiedAt: 1, ...more });
const event = (id: string): EventEnvelope => ({
  specversion: "1.0", id, source: "/workspaces/default/modules/drive", type: "drive.file.created", time: "2026-11-25T10:00:00.000Z",
  datacontenttype: "application/json", data: {}, typeversion: 1, workspace: "default", module: "drive", actorid: "me", actorkind: "person",
  requestid: "r", correlationid: "r",
});
const task = (id: string, more: Partial<TaskRecord> = {}): TaskRecord => ({
  id, workspace: "default", kind: "test.thing.do", queue: "test", priority: "batch", state: "queued", input: { id },
  attempts: 0, maxAttempts: 3, runAfter: 100, actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"],
  requestId: `r-${id}`, correlationId: `c-${id}`, cancelRequested: false, createdAt: 100, ...more,
});
/** A gate a transaction waits at, opened by the test. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
}
/** Whether a promise is still waiting after a while. */
async function pending(promise: Promise<unknown>, after = 300) {
  const marker = Symbol("pending");
  return await Promise.race([promise.then(() => "settled", () => "settled"), wait(after, marker)]) === marker;
}

test("postgres: transactions of different stores do not wait for each other; those of one store take turns", { timeout: 15_000 }, async () => {
  const { database } = await fresh();
  const files = postgresFiles(database);
  const accounts = postgresAccounts(database);
  const held = gate();
  const entered = gate();
  const first = files.atomically(async (store) => { await store.put("default", "me", folder("first")); entered.open(); await held.opened; });
  await entered.opened;
  // Identity's transaction is done while Drive's is still open.
  assert.equal(await accounts.atomically((store) => store.countSignedIn()), 0);
  // A second transaction of Drive waits for the first, and then sees what it kept.
  const second = files.atomically(async (store) => (await store.list("default", "me")).map((file) => file.id));
  assert.ok(await pending(second));
  held.open();
  await first;
  assert.deepEqual(await second, ["first"]);
});

test("postgres: a store's reads inside another store's transaction are waited for by that store's own transactions", { timeout: 15_000 }, async () => {
  const { database } = await fresh();
  const files = postgresFiles(database);
  const access = postgresAccess(database);
  const held = gate();
  const read = gate();
  // A move reads the grants while it holds Drive's lock, as the authorization service does (drive/server/access.ts).
  const move = files.atomically(async (store) => {
    await store.put("default", "me", folder("moved"));
    await access.withTransactionReads!(() => access.grants("default", "drive.file", ["moved"]));
    read.open();
    await held.opened;
  });
  await read.opened;
  // A change of grants waits for the move, so the move's check still holds when the move is kept.
  const grant = access.atomically((store) => store.grants("default", "drive.file", ["moved"]));
  assert.ok(await pending(grant));
  held.open();
  await move;
  assert.deepEqual(await grant, []);
});

test("postgres: a change of groups asked for after a move began waits for the move, which answers by the groups it began with (W15)", { timeout: 15_000 }, async () => {
  const { database } = await fresh();
  const files = postgresFiles(database);
  const organization = postgresOrganization(database);
  const held = gate();
  const begun = gate();
  // The move has begun and not read the groups yet, as a move that waits for its connection's turn.
  const move = files.atomically(async () => {
    begun.open();
    await held.opened;
    return organization.withTransactionReads!(() => organization.groupsOf("default", "ada"));
  });
  await begun.opened;
  const change = organization.atomically((store) => store.putGroup({ id: "g", workspace: "default", name: "Archives", createdAt: 1 }));
  assert.ok(await pending(change), "the change of groups waits for the move");
  held.open();
  assert.deepEqual(await move, []);
  await change;
});

test("postgres: a cursor over the outbox never steps past an event whose transaction has not ended", { timeout: 15_000 }, async () => {
  const { database } = await fresh();
  const files = postgresFiles(database);
  const outbox = postgresOutbox(database);
  const following = async () => (await outbox.following({ workspace: "default", since: 0, limit: 10 })).map((entry) => entry.id);
  for (const keep of [true, false]) {
    const held = gate();
    const published = gate();
    const first = `early-${keep}`;
    const later = `later-${keep}`;
    // The first is numbered first and commits last.
    const slow = files.atomically(async (store) => {
      await outbox.add(event(first), 1);
      await store.put("default", "me", folder(first));
      published.open();
      await held.opened;
      if (!keep) throw new Error("changed my mind");
    });
    await published.opened;
    await files.put("default", "me", folder(later));
    await outbox.add(event(later), 2);
    assert.ok(!(await following()).includes(later), "the later event waits behind the one still being published");
    held.open();
    await slow.catch(() => undefined);
    const seen = await following();
    assert.ok(seen.includes(later));
    assert.equal(seen.includes(first), keep);
    if (keep) assert.ok(seen.indexOf(first) < seen.indexOf(later), "in the order they were numbered");
  }
});

test("postgres: the queues, the outbox and the audit log joined in a transaction hold up none of their own", { timeout: 15_000 }, async () => {
  const { database } = await fresh();
  const files = postgresFiles(database);
  const tasks = postgresTasks(database);
  const outbox = postgresOutbox(database);
  const held = gate();
  const added = gate();
  const change = files.atomically(async (store) => {
    await store.put("default", "me", folder("kept"));
    await tasks.add(task("t-joined"));
    await outbox.add(event("e-joined"), 1);
    added.open();
    await held.opened;
  });
  await added.opened;
  // A worker's pass takes what is due meanwhile: the task added in the open transaction is not there yet.
  assert.deepEqual((await tasks.atomically((store) => store.due("test", 1_000, 10))).map((entry) => entry.id), []);
  assert.deepEqual(await outbox.atomically((store) => store.undispatched(10)), []);
  held.open();
  await change;
  assert.deepEqual((await tasks.due("test", 1_000, 10)).map((entry) => entry.id), ["t-joined"]);
});

test("postgres: an event asked for by its id is answered once the transaction that published it has ended", { timeout: 15_000 }, async () => {
  const { database } = await fresh();
  const files = postgresFiles(database);
  const outbox = postgresOutbox(database);
  for (const [id, keep] of [["e-kept", true], ["e-dropped", false]] as const) {
    const held = gate();
    const published = gate();
    const change = files.atomically(async (store) => {
      await store.put("default", "me", folder(id));
      await outbox.add(event(id), 1);
      published.open();
      await held.opened;
      if (!keep) throw new Error("changed my mind");
    });
    await published.opened;
    // As the events' listeners confirm what was published (server-core's events/bus.ts): in a transaction of the outbox's own.
    const confirmed = outbox.atomically((store) => store.get(id));
    assert.ok(await pending(confirmed));
    held.open();
    await change.catch(() => undefined);
    assert.equal((await confirmed)?.id, keep ? id : undefined);
  }
});

test("postgres: while machines are upgraded one at a time, the release before's transactions and this one's never overlap (CL-05)", { timeout: 30_000 }, async () => {
  const { url, database } = await fresh();
  const files = postgresFiles(database);
  await files.put("default", "me", folder("counter", { size: 0 }));
  // The release before took one lock, exclusively, in every transaction (decision 0010).
  const before = new pg.Pool({ connectionString: url, max: 4 });
  try {
    const older = async () => {
      const client = await before.connect();
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        await client.query("SELECT pg_advisory_xact_lock($1)", [7_317_002]);
        const { rows } = await client.query<{ size: string }>("SELECT size FROM files WHERE id = 'counter'");
        await wait(3);
        await client.query("UPDATE files SET size = $1 WHERE id = 'counter'", [Number(rows[0].size) + 1]);
        await client.query("COMMIT");
      } finally { client.release(); }
    };
    const newer = () => files.atomically(async (store) => {
      const counter = (await store.list("default", "me")).find((file) => file.id === "counter")!;
      await wait(3);
      await store.put("default", "me", { ...counter, size: (counter.size ?? 0) + 1 });
    });
    // Each reads the count, waits, and writes it one higher: without turns between the two releases, some are lost.
    await Promise.all(Array.from({ length: 16 }, (_, index) => index % 2 ? older() : newer()));
    assert.equal((await files.list("default", "me")).find((file) => file.id === "counter")?.size, 16);
  } finally { await before.end(); }
});

test("postgres: a step that removes something runs only once no other machine runs a release that reads it", { timeout: 30_000 }, async () => {
  const url = await server.database();
  const base = await openPostgres(url, workspaceMigrations);
  const node = (id: string, version: string, state = "active") => base.pool.query(`INSERT INTO cluster_nodes (id, name, roles, address, version, features, state, load, serial, certificate, expires_at, joined_at, changed_at)
    VALUES ($1, $1, '["api"]', 'https://10.0.0.1:3011', $2, '[]', $3, '{}', $1, 'certificate', 1, 1, 1)`, [id, version, state]);
  try {
    await node("old", "1.4.0");
    await node("this", "1.4.0");
    await node("gone", "1.0.0", "removed");
  } finally { await base.close(); }
  const removal: Migration = { id: 9_000_001, name: "legacy column removed", sqlite: "", postgres: "ALTER TABLE files DROP COLUMN IF EXISTS legacy_note", removes: { since: "1.5.0" } };
  const expansion: Migration = { id: 9_000_000, name: "legacy column", sqlite: "", postgres: "ALTER TABLE files ADD COLUMN legacy_note TEXT" };
  // Another machine still runs 1.4.0, which reads the column: this machine of a later release does not start.
  await assert.rejects(openPostgres(url, [...workspaceMigrations, expansion, removal], { self: "this" }), /removes what releases before 1\.5\.0 still read, and old runs 1\.4\.0/);
  // Nothing of that start was kept: the step before it is not recorded either.
  const steps = async () => {
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try { return (await client.query<{ id: number }>("SELECT id FROM schema_migrations WHERE id >= 9000000 ORDER BY id")).rows.map((row) => row.id); } finally { await client.end(); }
  };
  assert.deepEqual(await steps(), []);
  // The expansion alone, the first of the two releases, starts beside it.
  opened.push(await openPostgres(url, [...workspaceMigrations, expansion], { self: "this" }));
  assert.deepEqual(await steps(), [9_000_000]);
  // Once that machine runs 1.5.0, the removal runs; this machine's own row is not counted, nor a removed machine's.
  await opened.at(-1)!.pool.query("UPDATE cluster_nodes SET version = '1.5.0' WHERE id = 'old'");
  opened.push(await openPostgres(url, [...workspaceMigrations, expansion, removal], { self: "this" }));
  assert.deepEqual(await steps(), [9_000_000, 9_000_001]);
  assert.ok(compareReleases("1.10.0", "1.9.2") > 0 && compareReleases("2.0.0", "2.0.0") === 0 && compareReleases("0.9", "1.0.0") < 0);
});

test("schema: from N6 on, a step that removes or renames what an earlier release reads says so", () => {
  // Steps before 211 shipped before the rule; a shipped step is never edited.
  const removing = /\bDROP\s+(TABLE|COLUMN|INDEX|CONSTRAINT|VIEW)\b|\bRENAME\b|\bALTER\s+COLUMN\b[^;]*\b(TYPE|SET\s+NOT\s+NULL)\b/i;
  const unmarked = workspaceMigrations.filter((step) => step.id >= 211 && removing.test(step.postgres) && !step.removes).map((step) => `${step.id} ${step.name}`);
  assert.deepEqual(unmarked, []);
  for (const step of workspaceMigrations.filter((entry) => entry.removes)) assert.match(step.removes!.since, /^\d+\.\d+\.\d+/);
});

test("postgres: while the primary fails over, writes wait and then resume, each kept once (CL-07)", { timeout: 60_000 }, async () => {
  const { url, database } = await fresh({ failoverWait: 30_000 });
  const files = postgresFiles(database);
  await files.put("default", "me", folder("before"));
  try {
    // The primary stops, and its address reaches a standby that is not yet promoted.
    await standby(url, true);
    await cut(url);
    const transaction = files.atomically((store) => store.put("default", "me", folder("in-a-transaction")));
    const alone = files.put("default", "me", folder("alone"));
    const read = files.list("default", "me");
    assert.ok(await pending(transaction, 600), "a transaction waits for a primary that may write");
    assert.ok(await pending(alone, 10), "a write of its own waits too");
    // The standby is promoted.
    await standby(url, false);
    await cut(url);
    await Promise.all([transaction, alone, read]);
  } finally { await standby(url, false); }
  assert.deepEqual((await files.list("default", "me")).map((file) => file.id).sort(), ["alone", "before", "in-a-transaction"]);
  // Connections cut while idle are replaced by the next call.
  await cut(url);
  await files.atomically((store) => store.put("default", "me", folder("after")));
  assert.equal((await files.list("default", "me")).length, 4);
});

test("postgres: a transaction under way when the primary is lost is refused as one to try again, and keeps nothing (CL-07)", { timeout: 60_000 }, async () => {
  const { url, database } = await fresh({ failoverWait: 2_000 });
  const files = postgresFiles(database);
  const held = gate();
  const wrote = gate();
  const change = files.atomically(async (store) => {
    await store.put("default", "me", folder("half"));
    wrote.open();
    await held.opened;
    await store.put("default", "me", folder("other-half"));
  });
  await wrote.opened;
  await cut(url);
  held.open();
  const refusal = await change.then(() => undefined, (error: unknown) => error);
  assert.ok(isWorkspaceError(refusal) && refusal.code === "unavailable", `refused as unavailable, not ${String(refusal)}`);
  assert.equal(refusal.toBody().retryable, true);
  assert.deepEqual(await files.list("default", "me"), []);
  // Tried again, it is kept.
  await files.atomically(async (store) => { await store.put("default", "me", folder("half")); await store.put("default", "me", folder("other-half")); });
  assert.equal((await files.list("default", "me")).length, 2);
  // A failover that lasts longer than the wait is refused the same way, once the wait is over.
  try {
    await standby(url, true);
    await cut(url);
    const started = Date.now();
    const late = await files.atomically((store) => store.put("default", "me", folder("late"))).then(() => undefined, (error: unknown) => error);
    assert.ok(isWorkspaceError(late) && late.code === "unavailable" && late.toBody().retryable);
    assert.ok(Date.now() - started >= 1_900, "it waited first");
  } finally { await standby(url, false); }
});

test("postgres: after a failover, a task's lease held before it is refused once another machine took the task (CL-07)", { timeout: 60_000 }, async () => {
  const { url, database } = await fresh({ failoverWait: 30_000 });
  const tasks = postgresTasks(database);
  await tasks.add(task("convert"));
  // Machine A takes the task, with a lease until 1 000.
  await tasks.atomically((store) => store.take("convert", "machine-a:1", 500, 1_000));
  await cut(url);
  // A was cut off past its lease; B finds the task due and takes it under an owner of its own.
  const due = await tasks.atomically(async (store) => {
    const found = await store.due("test", 1_500, 10);
    for (const entry of found) await store.take(entry.id, "machine-b:1", 1_500, 3_000);
    return found.map((entry) => entry.id);
  });
  assert.deepEqual(due, ["convert"]);
  // A comes back and writes with the lease it had: refused, whatever the database it reaches.
  assert.equal(await tasks.renew("convert", "machine-a:1", 4_000).then((answer) => answer.held), false);
  assert.equal(await tasks.finish("convert", "machine-a:1", { state: "done", output: { by: "a" }, at: 1_600 }), false);
  assert.equal(await tasks.finish("convert", "machine-b:1", { state: "done", output: { by: "b" }, at: 1_700 }), true);
  const done = await tasks.get("convert");
  assert.deepEqual([done?.state, done?.output], ["done", { by: "b" }]);
});

test("postgres: reads a repository names as ones that may be late go to the replica, and to the primary when it is away", { timeout: 30_000 }, async () => {
  const replica = await server.database();
  // The replica is another database here, so that where each read went can be seen; a real one holds the same rows.
  opened.push(await openPostgres(replica, workspaceMigrations));
  const { database } = await fresh({ replica });
  const audit = postgresAudit(database);
  const models = postgresModels(database);
  const record = { id: "a-1", workspace: "default", at: 1, actor: { id: "ada", name: "Ada", kind: "person" as const }, channel: "http" as const, capability: "drive.file.create", outcome: "done" as const, requestId: "r" };
  await audit.add(record);
  // The audit's list is a report: the replica answers it, and it has not caught up.
  assert.deepEqual(await audit.list({ workspace: "default", limit: 10 }), []);
  assert.deepEqual(await models.usage("default", { limit: 10 }), []);
  // Inside a transaction every read is the primary's.
  assert.deepEqual((await audit.atomically((store) => store.list({ workspace: "default", limit: 10 }))).map((entry) => entry.id), ["a-1"]);
  // A replica that cannot be reached leaves its reads to the primary.
  const { database: alone } = await fresh({ replica: "postgres://workspace@127.0.0.1:1/none" });
  await postgresAudit(alone).add(record);
  assert.deepEqual((await postgresAudit(alone).list({ workspace: "default", limit: 10 })).map((entry) => entry.id), ["a-1"]);
});
