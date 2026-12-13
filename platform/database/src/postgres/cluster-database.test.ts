import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import type { EventEnvelope } from "@open-workspace/core/event";
import type { WorkspaceFile } from "@open-workspace/core/files";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { flowEvents } from "@open-workspace/automation-server/flows";
import { startRunner } from "@open-workspace/automation-server/runner";
import { createRegistry } from "@open-workspace/server-core/capabilities";
import { createEvents } from "@open-workspace/server-core/events";
import { createTasks } from "@open-workspace/server-core/tasks";
import type { TaskRecord } from "@open-workspace/server-core/tasks/repository";
import { workspaceMigrations } from "../schema/index.ts";
import type { Migration } from "../schema/migration.ts";
import { startTestPostgres, type TestPostgres } from "../testing/postgres.ts";
import { postgresAccess } from "./access.ts";
import { postgresAccounts } from "./accounts.ts";
import { postgresAutomation } from "./automation.ts";
import { defaultSpaceSettings } from "@open-workspace/chat-contracts";
import type { StoredConversation } from "@open-workspace/chat-server/repository";
import { postgresChat } from "./chat.ts";
import { contactBook } from "@open-workspace/contacts-server/repository";
import { postgresContacts } from "./contacts.ts";
import { postgresConfig } from "./config.ts";
import { compareReleases, openPostgres, repositoryOf, withTransactionReads, type PostgresDatabase, type PostgresOptions, type Queryable } from "./database.ts";
import { postgresFiles } from "./files.ts";
import { postgresModels } from "./models.ts";
import { postgresOrganization } from "./organization.ts";
import { postgresRtc } from "./rtc.ts";
import { postgresAudit, postgresOutbox, postgresTasks } from "./work.ts";

// Each test makes and migrates a fresh database before it measures anything: on a machine running many test files at
// once that alone can take most of 15 seconds, so the bound is a minute. What a test waits for is bounded inside it.
const LIMIT = 60_000;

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

test("postgres: contacts serialize one book across nodes while other owners keep writing", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const other = await openPostgres(url, workspaceMigrations);
  opened.push(other);
  const first = postgresContacts(database);
  const second = postgresContacts(other);
  const book = contactBook("default", "ada");
  const entered = gate();
  const held = gate();
  const writing = first.atomically(book, async store => {
    await store.bumpSyncCtag("default", "ada", "revision", 1);
    entered.open();
    await held.opened;
  });
  await entered.opened;
  const same = second.atomically(book, store => store.getSyncCtag("default", "ada"));
  try {
    await second.atomically(contactBook("default", "bob"), store => store.bumpSyncCtag("default", "bob", "other", 2));
    assert.ok(await pending(same));
    const whole = second.atomically(store => store.listExternal("default"));
    assert.ok(await pending(whole));
    held.open();
    await whole;
  } finally {
    held.open();
    await writing;
  }
  assert.equal(await same, "revision");
  await assert.rejects(first.atomically(book, store => store.list("default", "bob")), /did not name/);
  await assert.rejects(first.atomically(book, store => store.listExternal("default")), /whole of the store/);
  await assert.rejects(first.atomically(book, store => store.listForIndex("default", "ada", "", 1)), /whole of the store/);
  await assert.rejects(first.atomically(book, store => store.sweepTrash(1)), /whole of the store/);
});

test("postgres: transactions of different stores do not wait for each other; those of one store take turns", { timeout: LIMIT }, async () => {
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

test("postgres: a store's reads inside another store's transaction are waited for by that store's own transactions", { timeout: LIMIT }, async () => {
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

test("postgres: a change of groups asked for after a move began waits for the move, which answers by the groups it began with (W15)", { timeout: LIMIT }, async () => {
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

/* ---- Finer than a store (CAT-27): Chat's transactions take turns by organization ---- */

const space = (workspace: string, id: string, version = 1): StoredConversation => ({
  workspace, id, kind: "space", name: id, allowsGuests: false, discoverable: false, settings: defaultSpaceSettings,
  createdBy: "ada", createdAt: 1, changedAt: 1, lastPosition: 0, lastActivityAt: 1, version,
});
const withOther = async (database: PostgresDatabase) => {
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
};

test("postgres: Flow transitions run across organizations and remain ordered with whole-store changes (FLW-032, FLW-053)", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  await withOther(database);
  const flows = postgresAutomation(database);
  const held = gate(), entered = gate();
  const first = flows.atomically("default", async store => {
    await store.putDocumentFlow({ id: "f", workspace: "default", owner: { id: "ada", name: "Ada" }, name: "First", createdAt: 1, enabled: false });
    entered.open();
    await held.opened;
  });
  await entered.opened;
  const same = flows.atomically("default", store => store.documentFlow("default", "f"));
  try {
    const other = flows.atomically("other", store => store.documentFlow("other", "f"));
    assert.equal(await pending(other, 2000), false);
    assert.equal(await other, undefined);
    assert.ok(await pending(same));
    await assert.rejects(flows.atomically("other", tx => tx.documentRun("default", "r")), /part "default"/);
    await assert.rejects(flows.atomically("other", tx => tx.scheduledDocuments()), /whole of the store/);
    const whole = flows.atomically(store => store.documentFlow("default", "f"));
    assert.ok(await pending(whole));
    held.open();
    assert.equal((await whole)?.name, "First");
  } finally {
    held.open();
    await first;
  }
  assert.equal((await same)?.name, "First");
});

test("postgres: concurrent Flow starts share the last queue slot and roll back the refused run and event (FLW-053)", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  await withOther(database);
  const repository = postgresAutomation(database);
  const queue = postgresTasks(database);
  const outbox = postgresOutbox(database);
  const tasks = createTasks({ repository: queue });
  tasks.defineQueue({ name: "automation", concurrency: 2, organizationShare: 1, maxWaiting: 1, maxWaitingPerOrganization: 1, timeoutMs: 1000 });
  const events = createEvents({ outbox, tasks });
  events.declare("automation", Object.values(flowEvents));
  const runner = startRunner({ repository, tasks, events, registry: createRegistry(), blocked: async () => [],
    limits: async () => ({ runsPerDay: 30, steps: 50, loop: 20, aiSteps: 0, pauseAfterFailedRuns: 0, pauseAfterFailingDays: 0 }) });
  const held = gate(), entered = gate();
  const first = repository.atomically("default", async () => {
    await tasks.enqueue("automation.run.execute", { run: "first" }, {
      workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" }, scopes: ["read", "write"], requestId: "first", channel: "http",
    });
    entered.open();
    await held.opened;
  });
  await entered.opened;
  const run = { id: "second", workspace: "other", actor: { id: "bea", name: "Bea" }, mode: "live" as const,
    state: "queued" as const, flow: "f", revision: 1, at: 10, correlationId: "second" };
  const refused = runner.start(run, runner.runContext(run));
  try {
    assert.ok(await pending(refused));
  } finally {
    held.open();
    await first;
  }
  await assert.rejects(refused, error => isWorkspaceError(error) && error.code === "rate_limited");
  assert.equal(await repository.documentRun("other", run.id), undefined);
  assert.deepEqual(await outbox.undispatched(10), []);
  const [accepted] = await queue.list({ queue: "automation", limit: 2 });
  assert.equal(await queue.waiting("automation"), 1);
  await tasks.cancel(accepted.id);
  const retry = await runner.start(run, runner.runContext(run));
  assert.equal((await repository.documentRun("other", run.id))?.task, retry.task.id);
  assert.deepEqual((await outbox.undispatched(10)).map(entry => entry.type), [flowEvents.queued.type]);
});

test("postgres: Chat's transactions of two organizations do not wait for each other; those of one organization take turns (CAT-27)", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  await withOther(database);
  const chat = postgresChat(database);
  await chat.putConversation(space("default", "c1"));
  const held = gate();
  const entered = gate();
  const first = chat.atomically("default", async (store) => {
    const position = await store.nextPosition("default");
    await store.putConversation({ ...space("default", "c1", 2), lastPosition: position });
    entered.open();
    await held.opened;
    return position;
  });
  await entered.opened;
  // Another organization's message is ordered and kept while the first is still open: with one lock per store, it waited.
  assert.equal(await chat.atomically("other", async (store) => {
    const position = await store.nextPosition("other");
    await store.putConversation({ ...space("other", "c1"), lastPosition: position });
    return position;
  }), 1);
  // A transaction of the same organization that only reads waits before it reads, and then sees what the first kept.
  const second = chat.atomically("default", (store) => store.conversation("default", "c1"));
  assert.ok(await pending(second), "a reader of the same organization waits for the writer");
  held.open();
  assert.equal(await first, 1);
  assert.deepEqual([(await second)?.version, (await second)?.lastPosition], [2, 1]);
});

test("postgres: a hot part leaves a writer for another organization and drains on rollback", { timeout: LIMIT }, async () => {
  const { database } = await fresh({ max: 3 });
  await withOther(database);
  const chat = postgresChat(database);
  const held = gate();
  const entered = gate();
  const first = chat.atomically("default", async () => {
    entered.open();
    await held.opened;
    throw new Error("roll back");
  });
  await entered.opened;
  const writes = Array.from({ length: 8 }, () => chat.atomically("default", store => store.nextPosition("default")));
  const other = chat.atomically("other", store => store.nextPosition("other"));
  try {
    assert.equal(await pending(other, 2000), false);
    assert.equal(await other, 1);
    assert.equal(database.pool.totalCount - database.pool.idleCount, 1);
  } finally {
    held.open();
    await assert.rejects(first, /roll back/);
    assert.deepEqual(await Promise.all(writes), [1, 2, 3, 4, 5, 6, 7, 8]);
  }
});

test("postgres: what a transaction of Chat read of its organization still holds when it writes, while other organizations go on (CAT-27)", { timeout: 30_000 }, async () => {
  const { database } = await fresh();
  await withOther(database);
  const chat = postgresChat(database);
  await chat.putConversation(space("default", "c1", 0));
  await chat.putConversation(space("other", "c1", 0));
  // Each reads the version, waits, and writes it one higher: without turns within an organization, most would write the same.
  await Promise.all(["default", "other"].flatMap((workspace) => Array.from({ length: 6 }, () => chat.atomically(workspace, async (store) => {
    const found = (await store.conversation(workspace, "c1"))!;
    await wait(5);
    await store.putConversation({ ...found, version: found.version + 1 });
  }))));
  assert.deepEqual([(await chat.conversation("default", "c1"))?.version, (await chat.conversation("other", "c1"))?.version], [6, 6]);
});

/** A store with parts, as Chat's, and another store that reads it in its transactions, on a table of their own. */
interface Tally {
  value(part: string): Promise<number | undefined>;
  set(part: string, value: number): Promise<void>;
  /** Every part's: a statement that names none. */
  total(): Promise<number>;
  withTransactionReads?<T>(work: () => Promise<T>): Promise<T>;
  atomically<T>(change: (store: Tally) => Promise<T>): Promise<T>;
  atomically<T>(parts: string | readonly string[], change: (store: Tally) => Promise<T>): Promise<T>;
}
interface Reader {
  atomically<T>(change: (store: Reader) => Promise<T>): Promise<T>;
  atomically<T>(parts: string | readonly string[], change: (store: Reader) => Promise<T>): Promise<T>;
}
async function tallies(database: PostgresDatabase) {
  await database.pool.query("CREATE TABLE tally (part TEXT PRIMARY KEY, value INTEGER NOT NULL)");
  const tally = repositoryOf<Tally>(database, {
    value: async (on: Queryable, part: string) => (await on.query<{ value: number }>("SELECT value FROM tally WHERE part = $1", [part])).rows[0]?.value,
    set: async (on: Queryable, part: string, value: number) => { await on.query("INSERT INTO tally (part, value) VALUES ($1, $2) ON CONFLICT (part) DO UPDATE SET value = excluded.value", [part, value]); },
    total: async (on: Queryable) => Number((await on.query<{ total: string }>("SELECT COALESCE(SUM(value), 0) AS total FROM tally")).rows[0].total),
  } as never, { lock: "tally", partOf: (method, input) => method === "total" ? undefined : input[0] as string, readJoins: ["value", "total"] });
  tally.withTransactionReads = (work) => withTransactionReads(database, work);
  const reader = repositoryOf<Reader>(database, {} as never, { lock: "reader", reads: ["tally"], readParts: ["tally"] });
  return { tally, reader };
}

test("postgres: a statement of a store with parts that names none waits for every part, and every part waits for it", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const { tally } = await tallies(database);
  const held = gate();
  const entered = gate();
  const writer = tally.atomically("a", async (store) => { await store.set("a", 1); entered.open(); await held.opened; });
  await entered.opened;
  const whole = tally.atomically((store) => store.total());
  assert.ok(await pending(whole), "the whole store waits for a part's writer");
  held.open();
  await writer;
  assert.equal(await whole, 1);
  // And the other way round: a part waits for a transaction that holds the whole store.
  const holding = gate();
  const counted = gate();
  const counting = tally.atomically(async (store) => { const total = await store.total(); counted.open(); await holding.opened; return total; });
  await counted.opened;
  const part = tally.atomically("b", (store) => store.set("b", 2));
  assert.ok(await pending(part), "a part's writer waits for the whole store");
  holding.open();
  assert.equal(await counting, 1);
  await part;
  assert.equal(await tally.total(), 3);
});

test("postgres: another store's transaction that read a part holds up that part's writers, and no other's", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const { tally, reader } = await tallies(database);
  await tally.set("a", 1);
  const held = gate();
  const read = gate();
  // As a move reads the grants it checks: the part read is not changed under it until it ends.
  const reading = reader.atomically("a", async () => {
    const value = await tally.withTransactionReads!(() => tally.value("a"));
    read.open();
    await held.opened;
    return value;
  });
  await read.opened;
  const same = tally.atomically("a", (store) => store.set("a", 5));
  assert.ok(await pending(same), "a writer of the part read waits for the reader");
  await tally.atomically("b", (store) => store.set("b", 7));
  held.open();
  assert.equal(await reading, 1);
  await same;
  assert.deepEqual([await tally.value("a"), await tally.value("b")], [5, 7]);
});

/* ---- Every lock when a transaction begins (decision 0068): parts are named, never reached unannounced ---- */

const member = (workspace: string, user: string) => ({
  workspace, conversation: "c1", user, role: "member", state: "active", firstPosition: 0, history: { mode: "all" },
  addedAt: 1, notify: "default", muted: false, starred: false, changedAt: 1,
}) as const;

test("postgres: two Chat transactions that reach two organizations in opposite orders take turns and do not deadlock", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  await withOther(database);
  const chat = postgresChat(database);
  for (const workspace of ["default", "other"]) await chat.putConversation(space(workspace, "c1", 0));
  const bump = async (store: typeof chat, workspace: string) => {
    const found = (await store.conversation(workspace, "c1"))!;
    await store.putConversation({ ...found, version: found.version + 1 });
  };
  const held = gate();
  const entered = gate();
  // With a part locked as a statement reached it, the first held "default" and waited for "other", the second held
  // "other" and waited for "default": PostgreSQL ended one of them after a second, as `unavailable`.
  const first = chat.atomically(["default", "other"], async (store) => {
    await bump(store, "default");
    entered.open();
    await held.opened;
    await bump(store, "other");
  });
  await entered.opened;
  const second = chat.atomically(["other", "default"], async (store) => {
    await bump(store, "other");
    await bump(store, "default");
  });
  assert.ok(await pending(second), "the second waits when it begins, before it reaches either organization");
  held.open();
  await Promise.all([first, second]);
  assert.deepEqual([(await chat.conversation("default", "c1"))?.version, (await chat.conversation("other", "c1"))?.version], [2, 2]);
});

test("postgres: a statement that reaches an organization its transaction did not name is refused, and nothing of it is kept", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  await withOther(database);
  const chat = postgresChat(database);
  await assert.rejects(chat.atomically("default", async (store) => {
    await store.putConversation(space("default", "c1"));
    await store.putConversation(space("other", "c1"));
  }), /reaches the part "other" of the store "chat", which this transaction did not name when it began/);
  assert.equal(await chat.conversation("default", "c1"), undefined);
  // The whole store is a part of its own: a statement that names none needs a transaction that named none.
  await assert.rejects(chat.atomically("default", (store) => store.workspaces()), /reaches the whole of the store "chat"/);
  assert.deepEqual(await chat.atomically([], (store) => store.workspaces()), []);
  // A transaction asked for inside one cannot name more than the outer one did.
  await assert.rejects(chat.atomically("default", (store) => store.atomically("other", async () => undefined)), /part "other"/);
  // Another store's read of a part it said it reads, and did not name, is refused the same way.
  const { tally, reader } = await tallies(database);
  await tally.set("b", 1);
  await assert.rejects(reader.atomically("a", () => tally.withTransactionReads!(() => tally.value("b"))), /part "b" of the store "tally"/);
  // A server that would rather go on takes the part where it is reached, as before the rule.
  const { database: lenient } = await fresh({ unnamedParts: "lock" });
  await withOther(lenient);
  const lax = postgresChat(lenient);
  await lax.atomically("default", async (store) => { await store.putConversation(space("other", "c1")); });
  assert.equal((await lax.conversation("other", "c1"))?.id, "c1");
});

test("postgres: a call's transaction holds the organization's Chat from when it begins, and answers by the members it began with (3b)", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  await withOther(database);
  const chat = postgresChat(database);
  const rtc = postgresRtc(database);
  for (const workspace of ["default", "other"]) await chat.putConversation(space(workspace, "c1"));
  const held = gate();
  const begun = gate();
  // Admission to a call from a conversation reads its members in the call's transaction (rtc/server/call-service.ts).
  const admit = rtc.atomically("default", async (store) => {
    begun.open();
    await held.opened;
    return (await store.readRules(() => chat.memberships("default", "ada"))).map((entry) => entry.conversation);
  });
  await begun.opened;
  // Ada joins after the call's transaction began and before it read: she waits for it, as a change of groups waits for a move (W15).
  const joining = chat.atomically("default", (store) => store.putMember(member("default", "ada")));
  assert.ok(await pending(joining), "a change of the organization's members waits for the call's transaction");
  // Another organization's Chat goes on.
  await chat.atomically("other", (store) => store.putMember(member("other", "ada")));
  held.open();
  assert.deepEqual(await admit, []);
  await joining;
  assert.deepEqual((await chat.memberships("default", "ada")).map((entry) => entry.conversation), ["c1"]);
});

test("postgres: a cursor over the outbox never steps past an event whose transaction has not ended", { timeout: LIMIT }, async () => {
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

test("postgres: admission counts delayed work but ranks only due tasks and expired leases", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  await withOther(database);
  const tasks = postgresTasks(database);
  const target = await tasks.add(task("target", { createdAt: 200 }));
  await tasks.add(task("later", { runAfter: 600 }));
  await tasks.add(task("retry", { state: "retrying", runAfter: 500 }));
  await tasks.add(task("lease", { workspace: "other", state: "running", leaseUntil: 500, leaseOwner: "w" }));
  await tasks.add(task("wait", { workspace: "other", state: "waiting", runAfter: 501 }));
  await tasks.add(task("priority", { workspace: "other", priority: "interactive", createdAt: 300 }));
  await tasks.add(task("done", { state: "done", endedAt: 300 }));
  await tasks.add(task("different", { queue: "another" }));
  for (const at of [499, 500, 501, 600]) {
    for (const share of [1, 2, 4]) {
      const position = await tasks.ahead(target, at, share);
      assert.deepEqual(await tasks.admission!(target, at, share), { total: 5, own: 3, position });
    }
  }
});

test("postgres: a batch of leases retains separate owners and rejects stale completions", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const tasks = postgresTasks(database);
  await tasks.add(task("first", { state: "running", leaseOwner: "old", attempts: 1, startedAt: 200, leaseUntil: 300 }));
  await tasks.add(task("second", { state: "waiting", waitingFor: "a service" }));
  await tasks.atomically(async store => {
    await store.takeMany!([{ id: "first", owner: "one" }, { id: "second", owner: "two" }], 301, 600);
  });
  const first = await tasks.get("first");
  const second = await tasks.get("second");
  assert.deepEqual([first?.startedAt, first?.attempts, first?.leaseUntil], [200, 2, 600]);
  assert.deepEqual([second?.startedAt, second?.attempts, second?.waitingFor], [301, 1, undefined]);
  const end = { state: "done" as const, at: 400, output: { answer: 42 } };
  assert.equal(await tasks.finishAndGet!("first", "old", end), undefined);
  assert.equal(await tasks.finishAndGet!("second", "one", end), undefined);
  assert.equal((await tasks.finishAndGet!("first", "one", end))?.state, "done");
  assert.deepEqual(await tasks.finishAndGet!("second", "two", end), await tasks.get("second"));
  assert.equal(await tasks.finishAndGet!("second", "two", end), undefined);
});

test("postgres: expired leases stay available from the share count through takeover (CL-04)", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const tasks = postgresTasks(database);
  for (const id of ["late", "retry", "live"]) {
    await tasks.add(task(id, { state: "running", leaseOwner: "old", leaseUntil: id === "live" ? 501 : 500 }));
  }
  const counted = gate(), claim = gate();
  const takeover = tasks.atomically(async store => {
    const running = await store.running("test", 501);
    counted.open();
    await claim.opened;
    assert.deepEqual(running, { default: 1 });
    const due = await store.due("test", 501, 3);
    assert.deepEqual(due.map(entry => entry.id), ["late", "retry"]);
    await store.takeMany!(due.map(entry => ({ id: entry.id, owner: `next-${entry.id}` })), 501, 900);
  });
  await counted.opened;
  // Standalone heartbeats and retries do not take the scheduler's store lock.
  const renewal = tasks.renew("late", "old", 800);
  const retry = tasks.reschedule("retry", "old", { state: "retrying", runAfter: 850 });
  const heartbeat = tasks.renew("live", "old", 800);
  try {
    assert.ok(await pending(Promise.race([renewal, retry])));
    assert.equal(await pending(heartbeat, 2000), false);
  } finally {
    claim.open();
    await takeover;
  }
  assert.equal((await heartbeat).held, true);
  assert.equal((await renewal).held, false);
  assert.equal(await retry, false);
  assert.deepEqual(await tasks.running("test", 502), { default: 3 });
});

test("postgres: a renewal that wins before takeover still counts against the organization share (CL-04)", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const tasks = postgresTasks(database);
  await tasks.add(task("busy", { state: "running", leaseOwner: "worker", leaseUntil: 500 }));
  const renewed = gate(), commit = gate();
  // Hold the row independently of the scheduler while its statement takes a snapshot.
  const writer = postgresFiles(database).atomically(async () => {
    assert.equal((await tasks.renew("busy", "worker", 800)).held, true);
    renewed.open();
    await commit.opened;
  });
  await renewed.opened;
  const counts = tasks.atomically(store => store.running("test", 501));
  try {
    assert.ok(await pending(counts));
  } finally {
    commit.open();
    await writer;
  }
  assert.deepEqual(await counts, { default: 1 });
  assert.deepEqual(await tasks.due("test", 501, 1), []);
});

test("postgres: a queue poll includes due retries, waits and expired leases at their exact boundaries", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const tasks = postgresTasks(database);
  const names = ["test", "later", "retry", "wait", "leased", "done", "empty"];
  await tasks.add(task("ready"));
  await tasks.add(task("later", { queue: "later", runAfter: 501 }));
  await tasks.add(task("retry", { queue: "retry", state: "retrying", runAfter: 500 }));
  await tasks.add(task("wait", { queue: "wait", state: "waiting", runAfter: 500 }));
  await tasks.add(task("leased", { queue: "leased", state: "running", leaseOwner: "worker", leaseUntil: 500 }));
  await tasks.add(task("done", { queue: "done", state: "done", endedAt: 400 }));
  await tasks.add(task("unknown", { queue: "other" }));
  assert.deepEqual([...await tasks.dueQueues!(names, 500)].sort(), ["retry", "test", "wait"]);
  assert.deepEqual([...await tasks.dueQueues!(names, 501)].sort(), ["later", "leased", "retry", "test", "wait"]);
});

test("postgres: the queues, the outbox and the audit log joined in a transaction hold up none of their own", { timeout: LIMIT }, async () => {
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

test("postgres: batch outbox confirmation waits for a transaction and omits its rolled back events", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const outbox = postgresOutbox(database);
  const files = postgresFiles(database);
  await outbox.add(event("kept"), 1);
  for (const keep of [true, false]) {
    const held = gate(), published = gate();
    const ids = [`first-${keep}`, `second-${keep}`];
    const change = files.atomically(async () => {
      for (const id of ids) await outbox.add(event(id), 2);
      published.open();
      await held.opened;
      if (!keep) throw new Error("roll back");
    });
    await published.opened;
    const found = outbox.atomically(store => store.confirmed!(["kept", ...ids, "missing"]));
    try { assert.ok(await pending(found)); }
    finally { held.open(); }
    if (keep) await change;
    else await assert.rejects(change, /roll back/);
    assert.deepEqual([...(await found)].sort(), keep ? [ids[0], "kept", ids[1]] : ["kept"]);
  }
});

test("postgres: an event asked for by its id is answered once the transaction that published it has ended", { timeout: LIMIT }, async () => {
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

test("postgres: cancellation survives a busy worker rescheduling 200 tasks", { timeout: 30_000 }, async () => {
  const { database } = await fresh();
  const tasks = postgresTasks(database);
  for (let round = 0; round < 200; round++) {
    const id = `cancel-${round}`;
    await tasks.add(task(id));
    await tasks.take(id, "worker", 1000, 2000);
    const [answer, rescheduled] = await Promise.all([
      tasks.cancel(id, 1100),
      tasks.reschedule(id, "worker", { state: "waiting", runAfter: 3000, waitingFor: "a reply" }),
    ]);
    assert.ok(rescheduled, id);
    const saved = await tasks.get(id);
    assert.ok(answer && saved, id);
    if (answer.state === "cancelled") {
      assert.equal(answer.endedAt, 1100, id);
      assert.equal(answer.waitingFor, undefined, id);
      assert.deepEqual(saved, answer, id);
    } else {
      assert.deepEqual([answer.state, answer.cancelRequested], ["running", true], id);
      assert.deepEqual([saved.state, saved.cancelRequested], ["waiting", true], id);
    }
  }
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

test("postgres: concurrent organization and config transactions that cross-read each other do not deadlock", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const organization = postgresOrganization(database);
  const config = postgresConfig(database);
  const entered = gate();
  const release = gate();
  const configTx = config.atomically(async (store) => {
    await store.put({ scope: "organization", scopeId: "default", key: "org.seats.limit", value: "50", lock: "none", version: 1, changedBy: "ada", changedAt: 1 });
    entered.open();
    await release.opened;
    return await organization.withTransactionReads!(() => organization.members("default"));
  });
  await entered.opened;
  // Organization transactions read config (seat limits, policy exception locks) inside atomically():
  // declaring reads: ["config"] orders both stores as (config, organization) so neither waits in a cycle.
  const orgTx = organization.atomically(async (store) => {
    const limit = await config.get("organization", "default", "org.seats.limit");
    const members = await store.members("default");
    return { limit: limit?.value, count: members.length };
  });
  assert.ok(await pending(orgTx), "organization waits for the in-flight config writer before entering");
  release.open();
  const [, orgResult] = await Promise.all([configTx, orgTx]);
  assert.deepEqual(orgResult, { limit: "50", count: 0 });
});

test("postgres: configuration snapshots overlap but hold settings and membership writers until the last read", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const first = postgresConfig(database);
  const other = await openPostgres(url, workspaceMigrations);
  opened.push(other);
  const second = postgresConfig(other);
  const entered = gate();
  const release = gate();
  const snapshot = first.readSnapshot!(async store => {
    await store.listAt({ organization: "default" });
    entered.open();
    await release.opened;
    return store.listAt({ organization: "default" });
  });
  await entered.opened;
  try {
    const simultaneous = second.readSnapshot!(store => store.listExceptionOrders("default"));
    assert.equal(await pending(simultaneous, 2000), false);
    assert.deepEqual(await simultaneous, []);
    const writer = second.atomically(store => store.put({
      scope: "organization", scopeId: "default", key: "name", value: '"Team"', lock: null, version: 1, changedBy: "ada", changedAt: 1,
    }));
    const membership = postgresOrganization(other).atomically(store => store.members("default"));
    assert.ok(await pending(writer));
    assert.ok(await pending(membership));
    release.open();
    assert.deepEqual(await snapshot, []);
    await Promise.all([writer, membership]);
    const read = () => first.readSnapshot!(store => store.listAt({ organization: "default" }));
    assert.equal((await read())[0].value, '"Team"');
    await assert.rejects(first.readSnapshot!(() => first.remove("organization", "default", "name")));
    assert.equal((await read())[0].value, '"Team"');
    await first.atomically(async store => {
      await store.remove("organization", "default", "name");
      assert.deepEqual(await read(), [], "a snapshot inside a change sees its transaction's writes");
    });
  } finally {
    release.open();
  }
});
