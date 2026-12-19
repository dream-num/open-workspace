import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { after, before, test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import pg from "pg";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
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
import { postgresKnowledge } from "./knowledge.ts";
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

test("postgres: outbox batches reserve every subscriber once and roll back together at quota (W7, W14)", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const other = await openPostgres(url, workspaceMigrations);
  opened.push(other);
  const outbox = postgresOutbox(database);
  const queue = postgresTasks(database);
  function worker(on: PostgresDatabase, limit: number) {
    const tasks = createTasks({ repository: postgresTasks(on) });
    const events = createEvents({ outbox: postgresOutbox(on), tasks: {
      ...tasks, defineQueue: definition => tasks.defineQueue({ ...definition, maxWaitingPerOrganization: limit }),
    } });
    for (const name of ["one", "two"]) events.subscribe({ name, types: ["drive.*"], async handle() {} });
    return events;
  }
  for (const id of ["a", "b"]) await outbox.add(event(id), 1);
  const [left, right] = await Promise.all([outbox.get("a"), outbox.get("a")]);
  assert(left && right);
  Object.assign(left.data as object, { changed: true });
  assert.deepEqual(right.data, event("a").data);
  await assert.rejects(worker(database, 3).dispatch(), { code: "rate_limited" });
  assert.equal(await queue.waiting("events"), 0);
  assert.equal((await outbox.undispatched(10)).length, 2);
  await Promise.all([worker(database, 4).dispatch(), worker(other, 4).dispatch()]);
  assert.deepEqual(await outbox.undispatched(10), []);
  const tasks = await queue.list({ queue: "events", limit: 10 });
  assert.deepEqual(tasks.map(t => t.idempotencyKey).sort(), ["a:one", "a:two", "b:one", "b:two"]);
});

test("postgres: competing dispatchers project current state once and preserve immutable facts and overflow (W7, W14)", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const other = await openPostgres(url, workspaceMigrations);
  opened.push(other);
  const outbox = postgresOutbox(database);
  const queue = postgresTasks(database);
  function worker(on: PostgresDatabase) {
    const tasks = createTasks({ repository: postgresTasks(on) });
    tasks.defineQueue({ name: "index", concurrency: 2, organizationShare: 2, maxWaiting: 4, maxWaitingPerOrganization: 3, timeoutMs: 5000 });
    tasks.define({ kind: "index.item", queue: "index", description: "Index one original", async run() {} });
    const events = createEvents({ outbox: postgresOutbox(on), tasks });
    events.subscribe({ name: "index.files", types: ["drive.*"], async handle() {},
      project(e) {
        return { kind: "index.item", key: e.id, input: { id: e.id }, ...(e.id.startsWith("edit") && { replace: "file" }) };
      } });
    events.subscribe({ name: "audit.files", types: ["drive.*"], async handle() {} });
    return events;
  }
  const first = worker(database), second = worker(other);
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  await outbox.add({ ...event("edit3"), workspace: "other", source: "/workspaces/other/modules/drive", requestid: "edit3" }, 1);
  for (const id of ["edit1", "fact1", "edit2", "fact2"]) await outbox.add({ ...event(id), requestid: id }, 1);
  const counts = await Promise.all([first.dispatch(), second.dispatch()]);
  assert.equal(counts[0] + counts[1], 5);
  const projected = await queue.list({ queue: "index", limit: 20 });
  assert.deepEqual(projected.map(row => row.idempotencyKey).sort(), ["edit2", "edit3", "fact1", "fact2"]);
  assert.equal(projected.find(row => row.idempotencyKey === "edit3")?.workspace, "other");
  assert.ok(projected.every(row => row.priority === "interactive" && row.requestId === row.idempotencyKey));
  assert.equal(await queue.waiting("events"), 5);
  for (const id of ["fact3", "fact4"]) await outbox.add(event(id), 2);
  assert.equal(await second.dispatch(), 2);
  assert.equal(await queue.waiting("index"), 4);
  assert.equal(await queue.waiting("events"), 9);
  assert.deepEqual(await outbox.undispatched(10), []);
});

test("postgres: a queued refresh covers a later delivery across pages, then a new lease is required", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const repository = postgresTasks(database);
  const tasks = createTasks({ repository });
  tasks.defineQueue({ name: "index", concurrency: 1, organizationShare: 1, maxWaiting: 1, maxWaitingPerOrganization: 1, timeoutMs: 5000 });
  const reads: string[] = [];
  tasks.define({ kind: "index.item", queue: "index", description: "Read current state",
    async run(input: { id: string }) { reads.push(input.id); } });
  const context: ExecutionContext = { workspace: "default", actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: "index" };
  const refresh = (key: string, trace?: { requestId: string }) => tasks.enqueuePage!("index.item",
    [{ key, input: { id: "original" }, refresh: true, trace }], context, "interactive");
  await refresh("first", { requestId: "projection" });
  await refresh("second");
  assert.equal(await repository.waiting("index"), 1);
  await tasks.tick();
  await tasks.idle();
  await refresh("third");
  await tasks.tick();
  await tasks.idle();
  assert.deepEqual(reads, ["original", "original"]);
});

test("postgres: index pages keep each key, enforce quota and identify failed replays (W14, KAT-01)", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const other = await openPostgres(url, workspaceMigrations);
  opened.push(other);
  const context: ExecutionContext = { workspace: "default", actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: "index" };
  const page = ["a", "b"].map(key => ({ key, input: { id: key } }));
  const worker = (on: PostgresDatabase) => {
    const tasks = createTasks({ repository: postgresTasks(on) });
    tasks.defineQueue({ name: "index", concurrency: 2, organizationShare: 2, maxWaiting: 4, maxWaitingPerOrganization: 2, timeoutMs: 5000 });
    tasks.define({ kind: "index.item", queue: "index", description: "Index one original", maxAttempts: 1,
      async run(input: { id: string }) { if (input.id === "a") throw new Error("Unavailable source"); } });
    return tasks;
  };
  const first = worker(database), second = worker(other);
  const admit = (tasks: typeof first) => tasks.enqueuePage!("index.item", page, context, "batch");
  await assert.rejects(first.enqueuePage!("index.item", page, { ...context, actor: { kind: "person", id: "ada", name: "Ada" } }, "batch"), { code: "forbidden" });
  await assert.rejects(first.enqueuePage!("index.item", [...page, { key: "c", input: {} }], context, "batch"), { code: "rate_limited" });
  const repository = postgresTasks(database);
  assert.equal(await repository.waiting("index"), 0);
  await Promise.all([admit(first), admit(second)]);
  assert.equal(await repository.waiting("index"), 2);
  await first.tick();
  await first.idle();
  const failed = await repository.byKey("default", "index.item", "a");
  assert.equal(failed?.state, "failed");
  assert.equal((await repository.byKey("default", "index.item", "b"))?.state, "done");
  await first.enqueuePage!("index.item", ["c", "d"].map(key => ({ key, input: { id: key } })), context, "batch");
  await assert.rejects(admit(second), { code: "rate_limited" });
  assert.equal((await repository.get(failed.id))?.state, "failed");
  await first.tick();
  await first.idle();
  await admit(second);
  assert.equal((await repository.get(failed.id))?.state, "queued");
  assert.equal(await repository.waiting("index"), 1);
});

test("postgres: index workers serialize one original and retain all eight facts while backfill progresses", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const other = await openPostgres(url, workspaceMigrations);
  opened.push(other);
  const context: ExecutionContext = { workspace: "default", actor: SYSTEM_ACTOR, scopes: ["read"], channel: "automation", requestId: "serial" };
  const held = gate(), began = gate();
  const facts = new Set<number>();
  let busy = false;
  const worker = (on: PostgresDatabase) => {
    const tasks = createTasks({ repository: postgresTasks(on) });
    tasks.defineQueue({ name: "index", concurrency: 8, organizationShare: 8, maxWaiting: 32, maxWaitingPerOrganization: 16,
      backgroundShare: 1, timeoutMs: 5000, serialKey: (_kind, input) => (input as { id: string }).id });
    tasks.define({ kind: "index.item", queue: "index", description: "Keep event facts", maxAttempts: 1,
      async run(input: { id: string; fact: number }) {
        if (input.id === "other") return;
        assert.equal(busy, false);
        busy = true;
        began.open();
        await held.opened;
        facts.add(input.fact);
        busy = false;
      } });
    return tasks;
  };
  const a = worker(database), b = worker(other);
  const repository = postgresTasks(database);
  await a.enqueuePage!("index.item", Array.from({ length: 8 }, (_, fact) => ({
    input: { id: "one", fact }, key: "event-" + fact,
  })), context, "interactive");
  await a.tick();
  await began.opened;
  try {
    await b.enqueuePage!("index.item", [{ key: "background", input: { id: "other" } }], context, "batch");
    await b.tick();
    await b.idle();
    assert.equal((await repository.byKey("default", "index.item", "background"))?.state, "done");
    assert.equal(await repository.waiting("index"), 7);
  } finally { held.open(); }
  await a.idle();
  for (let i = 0; i < 7; i++) {
    await Promise.all([a.tick(), b.tick()]);
    await Promise.all([a.idle(), b.idle()]);
  }
  assert.equal(facts.size, 8);
  const all = await repository.list({ queue: "index", limit: 10 });
  assert.equal(all.length, 9);
  assert(all.every(item => item.state === "done" && item.attempts === 1));
});

test("postgres: independent queues can advance while a scheduler holds one queue (W14)", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const other = await openPostgres(url, workspaceMigrations);
  opened.push(other);
  const first = postgresTasks(database), second = postgresTasks(other);
  const entered = gate(), held = gate();
  const scheduling = first.inQueue!("events", async store => {
    await store.running("events", 100);
    entered.open();
    await held.opened;
  });
  await entered.opened;
  const same = second.inQueue!("events", store => store.running("events", 101));
  try {
    await second.inQueue!("index", store => store.add(task("item", { queue: "index" })));
    assert.ok(await pending(same));
    await assert.rejects(second.inQueue!("different", store => store.take("item", "wrong", 100, 200, "different")), /missing/);
    assert.equal((await second.get("item"))?.state, "queued");
    const all = second.atomically(store => store.get("item"));
    assert.ok(await pending(all));
    held.open();
    await all;
  } finally {
    held.open();
    await Promise.all([scheduling, same]);
  }
});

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

test("postgres: pooled storage includes trash, drafts and parts exactly once and falls back for mounts", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const files = postgresFiles(database);
  const organization = postgresOrganization(database);
  const members = await organization.members("default");
  assert.equal(await organization.licensedSeats!("default"), members.filter(m => m.state === "active" && m.role !== "guest").length);
  const before = await files.pooledBytes!("default");
  assert.notEqual(before, undefined);
  await files.put("default", "me", folder("folder", { size: 900 }));
  await files.put("default", "me", folder("a", { kind: "sheet", size: 1, trashedAt: 2 }));
  await files.putContent("default", "a", { kind: "snapshot", body: "\u00e9" });
  await files.putDraft("default", { fileId: "a", owner: "me", body: "\u00e9", preview: "", reason: "conflict", keptAt: 3 });
  for (const name of ["one", "two"]) {
    await files.putPart("default", { fileId: "a", name, size: 4, blob: name, sha256: "0".repeat(64),
      mediaType: "text/plain", createdBy: "me", createdAt: 3 });
  }
  await files.put("default", "me", folder("b", { kind: "doc", size: 9 }));
  await files.putContent("default", "b", { kind: "snapshot", body: "{}" });
  assert.equal(await files.pooledBytes!("default"), before! + 2 + 2 + 8 + 9);
  await files.put("default", "me", folder("c", { kind: "doc", source: { provider: "nextcloud", id: "c" } }));
  assert.equal(await files.pooledBytes!("default"), undefined);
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
  try {
    assert.ok(await pending(second));
    assert.equal(database.pool.totalCount - database.pool.idleCount, 1, "a queued whole-store writer owns no connection");
  } finally { held.open(); }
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

test("RT1: batched config lookups keep scope, id and key together", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const store = postgresConfig(database);
  const common = { key: "chat.receipts", lock: "none", version: 1, changedBy: "ada", changedAt: 1 } as const;
  await store.put({ ...common, scope: "organization", scopeId: "default", value: "on" });
  await store.put({ ...common, scope: "user", scopeId: "default", value: "off" });
  await store.put({ ...common, scope: "user", scopeId: "grace", value: "personal" });
  const values = await Promise.all([
    store.get("user", "default", common.key), store.get("organization", "default", common.key),
    store.get("user", "grace", common.key), store.get("organization", "grace", common.key),
    store.get("user", "grace", "other"), store.get("user", "default", common.key),
  ]);
  assert.deepEqual(values.map(value => value?.value), ["off", "on", "personal", undefined, undefined, "off"]);
  assert.notEqual(values[0], values[5]);
  const [mine, yours, missing] = await Promise.all([
    store.listAt({ organization: "default", user: ["default", "default"] }),
    store.listAt({ organization: "default", user: "grace" }),
    store.listAt({ organization: "grace" }),
  ]);
  assert.deepEqual(mine.map(entry => entry.value).sort(), ["off", "on"]);
  assert.deepEqual(yours.map(entry => entry.value).sort(), ["on", "personal"]);
  assert.deepEqual(missing, []);
  assert.notEqual(mine.find(entry => entry.value === "on"), yours.find(entry => entry.value === "on"));
  const [page, overlap, extra, absent] = await Promise.all([
    store.listAt({ organization: "default", user: "default" }),
    store.get("user", "default", common.key), store.get("user", "grace", common.key),
    store.get("user", "default", "another"),
  ]);
  assert.deepEqual(page.map(entry => entry.value).sort(), ["off", "on"]);
  assert.equal(overlap?.value, "off");
  assert.equal(extra?.value, "personal");
  assert.equal(absent, undefined);
  await store.remove("user", "default", common.key);
  assert.equal(await store.get("user", "default", common.key), undefined);
  assert.deepEqual(await store.listAt({ user: "default" }), []);
});

test("RT1: cached reader rules always see another API's grants, settings and removals without a notice", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  await withOther(database);
  const peer = await openPostgres(url, workspaceMigrations);
  opened.push(peer);
  const access = postgresAccess(database);
  const batch = access.readerRules!;
  const read = (workspace: string, type: string, id: string) => batch(workspace, type, [id]);
  const writer = postgresAccess(peer);
  const type = "chat.conversation", resource = "same";
  const empty = { grants: [], settings: [] };
  assert.deepEqual(await read("default", type, resource), empty);
  const subject = { kind: "user" as const, id: "grace" };
  await writer.putGrant("default", { type, resource, role: "editor", subject, grantedBy: "ada", grantedAt: 1 });
  const first = await read("default", type, resource);
  assert.equal(first.grants[0].role, "editor");
  first.grants[0].role = "manager";
  const [again, other, missing] = await Promise.all([
    read("default", type, resource), read("other", type, resource), read("default", type, "elsewhere"),
  ]);
  assert.equal(again.grants[0].role, "editor");
  assert.deepEqual(other, empty);
  assert.deepEqual(missing, empty);
  await writer.putGrant("default", { type: "drive.file", resource, role: "viewer", subject, grantedBy: "ada", grantedAt: 1 });
  await writer.putGrant("default", { type: "drive.file", resource: "parent", role: "editor", subject, grantedBy: "ada", grantedAt: 2 });
  const [page, folder, chat] = await Promise.all([
    batch("default", "drive.file", [resource, "absent", resource]),
    batch("default", "drive.file", ["parent", "absent"]),
    read("default", type, resource),
  ]);
  assert.deepEqual(page.grants.map(grant => grant.role), ["viewer"]);
  assert.deepEqual(folder.grants.map(grant => grant.resource), ["parent"]);
  assert.deepEqual(chat.grants.map(grant => grant.role), ["editor"]);
  await assert.rejects(access.atomically(async transaction => {
    await transaction.removeGrant("default", "drive.file", resource, subject);
    await access.withTransactionReads!(async () => {
      assert.deepEqual(await read("default", "drive.file", resource), empty);
    });
    throw new Error("Roll back the revocation");
  }), /Roll back the revocation/);
  assert.deepEqual(await read("default", "drive.file", resource), page);
  // Equal timestamps do not imply equal grants. A key change must invalidate
  // the old and new locations, even when a peer bypasses this adapter.
  await writer.putGrant("default", { type: "drive.file", resource, role: "editor", subject, grantedBy: "ada", grantedAt: 1 });
  assert.equal((await read("default", "drive.file", resource)).grants[0].role, "editor");
  assert.deepEqual(await read("default", "drive.file", "renamed"), empty);
  await peer.pool.query("UPDATE grants SET resource_id = 'renamed' WHERE resource_type = 'drive.file' AND resource_id = $1", [resource]);
  assert.deepEqual(await read("default", "drive.file", resource), empty);
  assert.equal((await read("default", "drive.file", "renamed")).grants[0].role, "editor");
  await writer.putGrant("default", { type: "drive.file", resource, role: "viewer", subject, grantedBy: "ada", grantedAt: 1 });
  await writer.removeGrant("default", "drive.file", "parent", subject);
  const ids = Array.from({ length: 129 }, (_, i) => String(i));
  for (const extra of [[], ids]) {
    const current = await batch("default", "drive.file", [resource, "parent", ...extra]);
    assert.deepEqual(current.grants.map(grant => grant.resource), [resource]);
  }
  await writer.putSetting("default", { type, resource, key: "copy", value: "manager", changedBy: "ada", changedAt: 2 }, 0);
  await writer.removeGrant("default", type, resource, subject);
  const revoked = await read("default", type, resource);
  assert.deepEqual(revoked.grants, []);
  assert.equal(revoked.settings[0].value, "manager");
  await writer.forget("default", type, [resource]);
  assert.deepEqual(await read("default", type, resource), empty);
});

test("RT1: concurrent requests behind a different API's stream lock share the append and retry correctly", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const peer = await openPostgres(url, workspaceMigrations);
  opened.push(peer);
  const held = gate(), entered = gate();
  const holder = postgresChat(database).scoped!("default", { kind: "stream", transaction: "hold" }, async () => {
    entered.open();
    await held.opened;
  });
  await entered.opened;
  const send = postgresChat(peer).orderedProviderMessage!;
  const append = (id: string) => send({ workspace: "default", room: "c1", eventId: id, at: 1, txKey: id, payload: { id } });
  const first = append("a");
  const waiting = await pending(first);
  const next = [append("b"), append("c"), append("a")];
  held.open();
  await holder;
  assert.ok(waiting);
  const [a, b, c, retry] = await Promise.all([first, ...next]);
  assert.equal(b.seq, a.seq + 1);
  assert.equal(c.seq, b.seq + 1);
  assert.deepEqual(a, retry);
  // Native atomic calls seal when handed off to libpq, before lock acquisition.
  if (!("nativeBatch" in peer.pool)) {
    const result = await database.pool.query("SELECT count(DISTINCT xmin::text) AS commits FROM chat_provider_events WHERE workspace_id = 'default'");
    assert.equal(Number(result.rows[0].commits), 1);
  }
});

test("RT1: the ordinary writer accepts another room while waiting for pool admission", { timeout: LIMIT }, async () => {
  const { database } = await fresh({ max: 2 });
  const chat = postgresChat(database);
  const workspace = "default";
  for (const room of ["a", "b"]) await chat.putConversation(space(workspace, room));
  const entered = gate(), release = gate();
  const holder = database.withWriter(async () => {
    entered.open();
    await release.opened;
  });
  await entered.opened;
  let calls = 0;
  const publish = async () => { calls++; };
  const post = (room: string) => chat.orderedPost!(workspace,
    { kind: "post", conversation: room, message: room, event: "$" + room }, 100, async () => ({
      entry: { workspace, conversation: room, id: room, eventId: "$" + room, thread: "", sender: "ada", sentAt: 2, mentions: [], everyone: false, files: [] },
      at: 2, alerts: [], publications: () => [],
    }), publish);
  const first = post("a");
  const waiting = await pending(first, 50);
  const second = post("b");
  release.open();
  await holder;
  assert.ok(waiting);
  assert.deepEqual((await Promise.all([first, second])).map(row => row?.message?.position), [1, 2]);
  assert.equal(calls, 1);
});

test("RT1: a room burst commits one range with one cursor per author and the latest activity", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const chat = postgresChat(database);
  const workspace = "default", conversation = "burst";
  await chat.putConversation(space(workspace, conversation));
  let commits = 0;
  const entered = gate(), release = gate();
  const publish = async () => {
    if (++commits === 4) {
      entered.open();
      await release.opened;
    }
  };
  const post = (id: string, sender: string, sentAt: number, target?: string) => chat.orderedPost!(workspace,
    { kind: "post", conversation, message: id, event: "$" + id }, 500, async () => ({
      entry: { workspace, conversation, id, eventId: "$" + id, thread: "", sender, sentAt, mentions: [], everyone: false, files: [] },
      at: sentAt, alerts: target ? [{ workspace, conversation, user: target, id: id + "-alert", message: id, thread: "", reason: "direct", at: sentAt }] : [],
      publications: () => [],
    }), publish);
  const batch = await Promise.all([post("m1", "ada", 10), post("m2", "grace", 12), post("m3", "ada", 11)]);
  assert.equal(commits, 1);
  assert.deepEqual(batch.map(outcome => outcome?.message?.position), [1, 2, 3]);
  const current = await chat.conversation(workspace, conversation);
  assert.equal(current?.lastPosition, 3);
  assert.equal(current?.lastActivityAt, 12);
  assert.equal((await chat.reads(workspace, "ada", conversation))[0]?.position, 3);
  assert.equal((await chat.reads(workspace, "grace", conversation))[0]?.position, 2);
  const conflict = await Promise.all([post("m4", "ada", 13, "grace"), post("m5", "grace", 14)]);
  assert.deepEqual(conflict.map(result => result?.message?.position), [4, 5]);
  assert.equal((await chat.notifications(workspace, "grace", { limit: 1 }))[0]?.readAt, 14);
  assert.equal((await post("m6", "ada", 15))?.message?.position, 6);
  const held = post("m7", "ada", 16);
  await entered.opened;
  const next = post("m8", "ada", 17);
  const waiting = await pending(next, 50);
  const joined = post("m9", "grace", 18);
  release.open();
  assert.ok(waiting);
  assert.deepEqual((await Promise.all([held, next, joined])).map(result => result?.message?.position), [7, 8, 9]);
  assert.equal(commits, 5, "a queued successor can grow until it borrows the writer");
});

test("RT1: a notification chunk can end inside a second room without shifting its positions", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const chat = postgresChat(database);
  const workspace = "default";
  for (const room of ["a", "b"]) await chat.putConversation(space(workspace, room));
  let commits = 0;
  const publish = async () => { commits++; };
  const post = (conversation: string, count: number) => chat.orderedPost!(workspace,
    { kind: "post", conversation, message: conversation, event: "$" + conversation }, 500, async () => ({
      entry: { workspace, conversation, id: conversation, eventId: "$" + conversation, thread: "", sender: "ada",
        sentAt: 1, mentions: [], everyone: false, files: [] },
      at: 2,
      alerts: Array.from({ length: count }, (_, i) => ({
        workspace, conversation, id: conversation + "-" + i, user: "user-" + i, thread: "", message: conversation,
        reason: "direct" as const, at: 2,
      })),
      publications: () => [],
    }), publish);
  const pair = await Promise.all([post("a", 99), post("b", 2)]);
  assert.equal(commits, 1);
  assert.deepEqual(pair.map(result => result?.message?.position), [1, 2]);
  for (const user of ["user-0", "user-1"]) {
    const alerts = await chat.notifications(workspace, user, { limit: 3 });
    assert.deepEqual(alerts.map(alert => [alert.message, alert.position]), [["b", 2], ["a", 1]]);
  }
  assert.equal((await chat.notifications(workspace, "user-98", { limit: 3 }))[0]?.position, 1);
});

test("RT1: a single room shares a committed range without losing sender reads, alerts or the newest activity", { timeout: LIMIT }, async t => {
  const { database } = await fresh();
  const workspace = "default", conversation = "burst";
  const chat = postgresChat(database);
  await chat.putConversation(space(workspace, conversation));
  const outbox = postgresOutbox(database);
  const events = createEvents({ outbox, tasks: createTasks({ repository: postgresTasks(database) }) });
  events.declare("chat", ["chat.message.created", "chat.notification.created"].map(type => ({
    type, version: 1, description: "Burst", data: { type: "object" },
  })));
  const send = (id: string, sender: string, at: number, sentAt = at) => chat.orderedPost!(workspace,
    { kind: "post", conversation, message: id, event: "$" + id }, 500, async () => {
      const context: ExecutionContext = { workspace, actor: { id: sender, name: sender, kind: "person" },
        requestId: id, role: "member", channel: "http", scopes: ["write"] };
      const user = sender === "ada" ? "bob" : "ada";
      return {
        entry: { workspace, conversation, id, eventId: "$" + id, thread: "", sender, sentAt, mentions: [], everyone: false, files: [] },
        at, alerts: [{ workspace, conversation, id: "alert-" + id, user, thread: "", message: id, reason: "direct", at }],
        publications: added => [
          { context, type: "chat.message.created", subject: conversation, data: { message: id } },
          ...added.map(row => ({ context, type: "chat.notification.created", subject: user, data: { notification: row.id } })),
        ],
      };
    }, events.publishOrdered!);
  await send("old", "bob", 1);
  const measured = channel("open-workspace.chat.post-batch");
  const samples: Record<string, number>[] = [];
  const collect = (value: unknown) => { samples.push(value as Record<string, number>); };
  measured.subscribe(collect);
  t.after(() => { measured.unsubscribe(collect); });
  const posted = await Promise.all([send("one", "ada", 2), send("two", "bob", 3, 99), send("three", "ada", 4)]);
  assert.equal(samples.length, 1);
  const [sample] = samples;
  assert.equal(sample.size, 3);
  assert.equal(sample.rooms, 1);
  assert.equal(sample.publications, 6);
  for (const field of ["admission", "checkout", "locks", "prepare", "write", "commit", "local", "total"]) {
    assert.ok(sample[field] >= 0 && sample[field] <= sample.total, field);
  }
  assert.deepEqual(posted.map(result => result?.message?.position), [2, 3, 4]);
  const rows = await database.pool.query("SELECT count(DISTINCT xmin::text) AS commits FROM chat_messages WHERE conversation_id = $1 AND position > 1", [conversation]);
  assert.equal(Number(rows.rows[0].commits), 1);
  const current = await chat.conversation(workspace, conversation);
  assert.equal(current?.lastPosition, 4);
  assert.equal(current?.lastActivityAt, 99);
  assert.equal((await chat.message(workspace, "three"))?.sentAt, 4);
  const reads = await database.pool.query("SELECT user_id, position FROM chat_reads WHERE conversation_id = $1 ORDER BY user_id", [conversation]);
  assert.deepEqual(reads.rows.map(row => [row.user_id, Number(row.position)]), [["ada", 4], ["bob", 3]]);
  const alerts = async (user: string) => (await chat.notifications(workspace, user, { limit: 5 })).map(row => [row.message, row.readAt]);
  assert.deepEqual(await alerts("ada"), [["two", 4], ["old", 2]]);
  assert.deepEqual(await alerts("bob"), [["three", undefined], ["one", 3]]);
  assert.equal((await send("two", "bob", 5))?.message, undefined);
  assert.equal((await outbox.undispatched(10)).length, 8);
});

test("RT1: a projected commit filters paused recipients, rolls back the outbox and fences competing APIs", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const other = await openPostgres(url, workspaceMigrations);
  opened.push(other);
  const delivered: string[] = [];
  const workspace = "default";
  const context: import("@open-workspace/core/context").ExecutionContext = { workspace, actor: { id: "ada", kind: "person", name: "Ada" }, requestId: "ordered",
    role: "member", channel: "http", scopes: ["write"] };
  function api(db: PostgresDatabase) {
    // Exercise the standard PostgreSQL client's projection, with a single lane for the fencing case.
    Object.assign(db.pool, { projectionLanes: 1 });
    const store = postgresChat(db);
    const outbox = postgresOutbox(db);
    assert.ok(outbox.project);
    const events = createEvents({ outbox, tasks: createTasks({ repository: postgresTasks(db) }) });
    events.declare("chat", ["chat.message.created", "chat.notification.created", "chat.read.changed"].map(type => ({
      type, version: 1, description: "Projected event", data: { type: "object" },
    })));
    events.listen(event => { delivered.push(event.subject!); });
    const send = (room: string, id: string, pause?: () => Promise<void>) => store.orderedPost!(workspace,
      { kind: "post", conversation: room, message: id, event: "$" + id }, 500, async () => {
        await pause?.();
        const alerts = ["paused", "reader"].map(user => ({
          workspace, conversation: room, id: id + "-" + user, user, thread: "", message: id, reason: "direct" as const, at: 2,
        }));
        return {
          entry: { workspace, conversation: room, id, eventId: "$" + id, thread: "", sender: "ada", sentAt: 2, mentions: [], everyone: false, files: [] },
          at: 2, alerts, publications: added => [
            { context, type: "chat.message.created", subject: room, data: { message: id } },
            ...added.map(row => ({ context, type: "chat.notification.created", subject: row.user, data: { notification: row.id } })),
          ],
        };
      }, events.publishOrdered!);
    const mark = (user: string, position: number) => store.orderedRead!({
      entry: { workspace, conversation: "a", user, thread: "", position, at: position },
      receipt: { personal: true, policy: "test", joined: 1, floor: 1 },
      publication: {
        context: { ...context, actor: { ...context.actor, id: user } },
        subject: user, type: "chat.read.changed", data: { conversation: "a", thread: null },
      },
    }, events.publishOrdered!);
    return { store, send, outbox, mark };
  }
  const first = api(database), second = api(other);
  for (const id of ["a", "b"]) await first.store.putConversation(space(workspace, id));
  await first.store.putPause(workspace, "paused", 3);
  await database.pool.query("ALTER TABLE outbox ADD CONSTRAINT reject_projection CHECK (type <> 'chat.notification.created')");
  await assert.rejects(first.send("a", "one"));
  assert.equal(await first.store.message(workspace, "one"), undefined);
  assert.deepEqual(await first.outbox.undispatched(10), []);
  await database.pool.query("ALTER TABLE outbox DROP CONSTRAINT reject_projection");
  const entered = gate(), held = gate();
  const a = first.send("a", "one", async () => { entered.open(); await held.opened; });
  await Promise.race([entered.opened, a.then(() => { throw new Error("Missing projection"); })]);
  const b = second.send("b", "two");
  try {
    assert.ok(await pending(b));
    assert.deepEqual(await second.outbox.undispatched(10), []);
  } finally { held.open(); }
  assert.deepEqual((await Promise.all([a, b])).map(row => row?.message?.position), [1, 2]);
  assert.equal((await second.send("a", "one"))?.message, undefined);
  assert.deepEqual((await first.outbox.undispatched(10)).map(row => row.subject), ["a", "reader", "b", "reader"]);
  assert.deepEqual(await second.store.notifications(workspace, "paused", { limit: 5 }), []);
  for (let i = 0; i < 50 && delivered.length < 4; i++) await wait(10);
  assert.deepEqual(delivered.sort(), ["a", "b", "reader", "reader"]);
  await first.store.setReceiptPreference(workspace, "paused", false);
  await database.pool.query("ALTER TABLE outbox ADD CONSTRAINT reject_read CHECK (type <> 'chat.read.changed')");
  await assert.rejects(first.mark("reader", 1));
  assert.deepEqual(await second.store.reads(workspace, "reader", "a"), []);
  await database.pool.query("ALTER TABLE outbox DROP CONSTRAINT reject_read");
  assert.deepEqual(await Promise.all([first.mark("reader", 1), first.mark("paused", 1)]), [true, true]);
  assert.deepEqual(await Promise.all([second.mark("reader", 1), second.mark("paused", 1)]), [false, false]);
  const changes = (await second.outbox.undispatched(10)).filter(event => event.type === "chat.read.changed");
  assert.deepEqual(changes.map(row => row.subject), ["reader", "paused"]);
});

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

test("postgres: RT1 an independent pool cannot publish past an uncommitted range", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const peer = await openPostgres(url, workspaceMigrations);
  opened.push(peer);
  const chat = postgresChat(database), other = postgresChat(peer);
  const workspace = "default";
  for (const id of ["one", "two", "three"]) await chat.putConversation(space(workspace, id));
  const scope = (id: string) => ({ kind: "post" as const, conversation: id, message: id, event: "$" + id });
  const draft = (id: string) => ({
    workspace, conversation: id, id, eventId: "$" + id, thread: "", sender: "grace", sentAt: 42,
    mentions: [], everyone: false, files: [],
  });
  const allocated = gate(), release = gate(), prepared = gate();
  const hold = async () => {
    allocated.open();
    await release.opened;
    throw new Error("reject publication");
  };
  const stage = (id: string) => chat.orderedPost!(workspace, scope(id), 500,
    async () => ({ entry: draft(id), at: 43, alerts: [], publications: () => [] }), hold);
  const rejected = Promise.all([stage("two"), stage("one")].map(p => assert.rejects(p, /reject publication/)));
  await Promise.race([allocated.opened, rejected.then(() => { throw new Error("No range allocated."); })]);
  const next = other.scoped!(workspace, scope("three"), async store => {
    prepared.open();
    return store.appendPlainMessage(draft("three"), 43);
  });
  try {
    await prepared.opened;
    assert.ok(await pending(next));
    for (const id of ["one", "two", "three"]) assert.equal(await other.message(workspace, id), undefined);
  } finally { release.open(); }
  await rejected;
  assert.equal(await next, 1);
  assert.equal((await chat.message(workspace, "three"))?.position, 1);
});

test("postgres: Chat locks only the named conversation until the ordered publication step", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const peer = await openPostgres(url, workspaceMigrations);
  opened.push(peer);
  const chat = postgresChat(database);
  const other = postgresChat(peer);
  const post = (conversation: string, message: string) => ({ kind: "post" as const, conversation, message, event: "$" + message });
  const read = (conversation: string) => ({ kind: "read" as const, conversation, user: "grace" });
  await chat.putConversation(space("default", "one"));
  const draft = (id: string) => ({
    workspace: "default", conversation: "one", id, eventId: "$" + id, thread: "", sender: "grace", sentAt: 42,
    mentions: [], everyone: false, files: [],
  });
  const entered = gate(), release = gate();
  const first = chat.scoped!("default", post("one", "a"), async store => {
    const position = await store.appendPlainMessage(draft("a"), 43);
    entered.open();
    await release.opened;
    return position;
  });
  await entered.opened;
  const same = other.scoped!("default", read("one"), async () => true);
  const duplicate = other.scoped!("default", post("other", "a"), async () => true);
  const prepared = gate();
  const next = other.scoped!("default", post("two", "b"), async store => {
    prepared.open();
    return store.nextPosition("default");
  });
  try {
    await prepared.opened;
    assert.equal(await other.message("default", "a"), undefined);
    assert.equal(await chat.scoped!("default", read("three"), async () => true), true);
    assert.ok(await pending(same), "same conversation waits");
    assert.ok(await pending(duplicate), "same id in another room waits");
    assert.ok(await pending(next), "the higher position cannot commit first");
  } finally { release.open(); }
  assert.deepEqual(await Promise.all([first, next, same, duplicate]), [1, 2, true, true]);

  const reading = gate(), finish = gate();
  const busy = chat.scoped!("default", read("one"), async () => { reading.open(); await finish.opened; });
  await reading.opened;
  const device = other.scoped!("default", read("one"), async () => true);
  try {
    const another = other.scoped!("default", { ...read("one"), user: "ada" }, async () => true);
    assert.ok(!await pending(another, 3000), "different members mark the same conversation concurrently");
    assert.equal(await another, true);
    assert.ok(await pending(device), "a second device of the same reader waits");
  } finally { finish.open(); }
  await Promise.all([busy, device]);

  const holding = gate(), resume = gate();
  const marking = chat.scoped!("default", read("one"), async () => { holding.open(); await resume.opened; });
  await holding.opened;
  const writing = other.scoped!("default", post("one", "d"), async () => true);
  const general = other.atomically("default", async () => true);
  try {
    assert.ok(await pending(writing), "a post waits for pending marks");
    assert.ok(await pending(general), "a membership change waits for the scoped writer");
  } finally { resume.open(); }
  await Promise.all([marking, writing, general]);
  await assert.rejects(chat.scoped!("default", read("one"), store => store.acknowledgeRead({
    workspace: "default", conversation: "one", user: "ada", thread: "", position: 1, at: 5,
  })), /outside the declared write scope/);
  await assert.rejects(chat.scoped!("default", read("one"), store =>
    store.readNotifications("default", "grace", "another", "", 1, 1)), /outside the declared write scope/);
  await assert.rejects(chat.scoped!("default", post("one", "a"), store =>
    store.nextPosition("other")), /outside the declared write scope/);
  await assert.rejects(chat.scoped!("default", read("one"), store =>
    store.atomically("default", async () => true)), /Cannot widen/);
  await chat.putNotification({
    workspace: "default", id: "pending", user: "grace", conversation: "one", thread: "", message: "a",
    position: 1, reason: "mention", at: 43,
  });
  await assert.rejects(chat.scoped!("default", post("one", "c"), store =>
    store.appendPlainMessage(draft("another"), 44)), /outside the declared write scope/);
  await assert.rejects(chat.scoped!("default", post("one", "c"), async store => {
    assert.equal(await store.appendPlainMessage(draft("c"), 44), 3);
    throw new Error("abort post");
  }), /abort post/);
  assert.equal(await other.message("default", "c"), undefined);
  assert.equal((await other.notification("default", "pending"))?.readAt, undefined);
  assert.equal((await other.message("default", "a"))?.position, 1);
  assert.equal((await other.conversation("default", "one"))?.lastPosition, 1);
  assert.equal((await other.reads("default", "grace", "one"))[0]?.position, 1);
  assert.equal(await other.scoped!("default", post("one", "c"), store => store.appendPlainMessage(draft("c"), 45)), 3);
  assert.equal((await chat.message("default", "c"))?.position, 3);
  assert.equal((await chat.notification("default", "pending"))?.readAt, 45);
  assert.equal((await chat.conversation("default", "one"))?.lastPosition, 3);
  assert.equal((await chat.reads("default", "grace", "one"))[0]?.position, 3);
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

test("RT1: a uniform live audience stops matching on removal, suspension or role change", { timeout: LIMIT }, async context => {
  const { database, url } = await fresh();
  const peer = await openPostgres(url, workspaceMigrations);
  opened.push(peer);
  const workspace = "default", room = "c1";
  const users = Array.from({ length: 40 }, (_, i) => "reader-" + i);
  const chat = postgresChat(database), organization = postgresOrganization(database);
  await database.pool.query("INSERT INTO users (id, name, created_at) SELECT id, id, 1 FROM unnest($1::text[]) AS t(id)", [users]);
  await chat.putConversation(space(workspace, room));
  for (const id of users) {
    await organization.putMember(workspace, id, "member", "active", "open", 1);
    await chat.putMember(member(workspace, id));
  }
  const readers = postgresChat(peer), memberships = postgresOrganization(peer);
  const active = async (ids: string[]) => new Map((await memberships.activeRoles(workspace, ids)).map(r => [r.userId, r.role]));
  const all = new Map(users.map(id => [id, "member"]));
  assert.deepEqual(await readers.readerRoles(workspace, room, users), all);
  assert.deepEqual(await active(users), all);
  const subset = users.slice(4).reverse();
  const selected = new Map(subset.map(id => [id, "member"]));
  const access = postgresAccess(peer);
  const rules = () => access.readerRules!(workspace, "chat.conversation", [room]);
  await rules();
  const proofs = context.mock.method(peer.primary, "query");
  const returned = await readers.readerRoles(workspace, room, subset);
  assert.deepEqual(returned, selected);
  returned.clear();
  assert.deepEqual(await readers.readerRoles(workspace, room, subset), selected);
  assert.deepEqual(await active(subset), selected);
  assert.deepEqual(proofs.mock.calls.map(call => call.arguments[1]), [
    [workspace, ["conversation"], [room]], [workspace, ["conversation"], [room]], [workspace, ["organization"], [null]],
  ]);
  const joint = await Promise.all([readers.readerRoles(workspace, room, subset), active(subset), rules()]);
  assert.deepEqual(joint, [selected, selected, { grants: [], settings: [] }]);
  assert.equal(proofs.mock.callCount(), 4, "the three fresh primary proofs share a statement");
  const parallel = await Promise.all([readers.readerRoles(workspace, room, subset), readers.readerRoles(workspace, room, users),
    active(users), active(subset)]);
  assert.deepEqual(parallel, [selected, all, all, selected]);
  assert.equal(proofs.mock.calls.length, 5, "overlapping readers and scopes share one new primary statement");
  proofs.mock.restore();
  const versions = async () => (await database.pool.query(
    "SELECT kind, slot, revision FROM authorization_revisions WHERE workspace_id = $1 ORDER BY kind, slot", [workspace])).rows;
  const initial = await versions();
  await chat.putMember({ ...member(workspace, users[0]), muted: true, changedAt: 2 });
  assert.deepEqual(await versions(), initial, "notification edits cannot invalidate reader roles");
  await assert.rejects(organization.atomically(async store => {
    await store.putMember(workspace, users[0], "member", "suspended", "open", 2);
    assert.equal((await store.activeRoles(workspace, users)).length, users.length - 1);
    assert.deepEqual(await active(users), all);
    throw new Error("Undo the suspension");
  }), /Undo the suspension/);
  assert.deepEqual(await versions(), initial);
  assert.deepEqual(await active(users), all);
  await chat.putMember({ ...member(workspace, users[0]), state: "left" });
  await organization.putMember(workspace, users[0], "member", "suspended", "open", 2);
  all.delete(users[0]);
  assert.deepEqual(await readers.readerRoles(workspace, room, users), all);
  assert.deepEqual(await active(users), all);
  await chat.putMember({ ...member(workspace, users[1]), role: "manager" });
  await organization.putMember(workspace, users[1], "owner", "active", "open", 3);
  const repeated = [...users, users[2], "unknown"];
  assert.deepEqual(await readers.readerRoles(workspace, room, repeated), all.set(users[1], "manager"));
  assert.deepEqual(await active(repeated), all.set(users[1], "owner"));
});

test("RT1: concurrent activity snapshots and provider reads follow commits from another API", { timeout: LIMIT }, async () => {
  const { database, url } = await fresh();
  const peer = await openPostgres(url, workspaceMigrations);
  opened.push(peer);
  const chat = postgresChat(database), writer = postgresChat(peer);
  const workspace = "default", room = "c1";
  await writer.putConversation(space(workspace, room));
  for (const user of ["ada", "grace"]) await writer.putMember(member(workspace, user));
  for (const position of [1, 2]) {
    const id = "post" + position;
    await writer.putMessage({ workspace, conversation: room, id, eventId: id, position, thread: "", sender: "grace",
      mentions: [], everyone: false, files: [], sentAt: 5, ...(position === 2 ? { expiresAt: 100 } : {}) });
    await writer.putProviderEvent({ workspace, room, seq: position, eventId: id, type: "message", at: 5, payload: { id } });
  }
  await writer.putRead({ workspace, conversation: room, thread: "", user: "ada", at: 9, position: 1 });
  await writer.putConversation(space(workspace, "different"));
  await writer.putMessage({ workspace, conversation: "different", id: "elsewhere", eventId: "elsewhere",
    position: 3, thread: "", sender: "grace", mentions: [], everyone: false, files: [], sentAt: 5 });
  const [first, second, absent, outsider, wrongRoom] = await Promise.all([
    chat.conversationMembership(workspace, room, "ada", "post1"),
    chat.conversationMembership(workspace, room, "ada", "post2"),
    chat.conversationMembership(workspace, room, "grace", "missing"),
    chat.conversationMembership(workspace, room, "outsider", "post1"),
    chat.conversationMembership(workspace, room, "ada", "elsewhere"),
  ]);
  assert.deepEqual(first?.message, await chat.message(workspace, "post1"));
  assert.deepEqual(second?.message, await chat.message(workspace, "post2"));
  assert.equal(absent?.member.user, "grace");
  assert.equal(absent?.message, undefined);
  assert.equal(outsider, undefined);
  assert.equal(wrongRoom?.member.user, "ada");
  assert.equal(wrongRoom?.message, undefined);
  assert.equal(wrongRoom?.messageMissing, undefined);
  assert.equal(first?.messageMissing, undefined);
  assert.equal(absent?.messageMissing, true);
  const snapshot = (user: string, at = 10) => chat.activitySnapshot!(workspace, user, [room], at);
  const compare = async (user: string, at: number) => {
    const actual = await snapshot(user, at);
    assert.deepEqual(actual.details, await chat.conversationDetails(workspace, user, [room], at, false));
    assert.deepEqual(actual.unread, await chat.unread(workspace, user, at, [room]));
  };
  await Promise.all([compare("ada", 10), compare("grace", 10), compare("ada", 100)]);
  const timeline = (now: number, from = 1) => chat.timeline(workspace, room, { from, now, thread: "", after: 1, order: "asc", limit: 1 });
  const [early, late, restricted] = await Promise.all([timeline(10), timeline(100), timeline(10, 3)]);
  assert.deepEqual(early.map(row => row.id), ["post2"]);
  assert.deepEqual(late, []);
  assert.deepEqual(restricted, []);
  await writer.starMessage({ workspace, personId: "ada", conversationId: room, messageId: "post2", starredAt: 10 });
  const flags = (user: string, ids: string[]) => chat.pageFeatures!(workspace, room, user, ids);
  const pages = await Promise.all([flags("ada", ["post1", "post2"]), flags("grace", ["post2"]), flags("ada", ["post1"])]);
  assert.deepEqual(pages.map(item => item.stars), [true, false, false]);
  assert.deepEqual(pages.map(item => item.replies), [false, false, false]);
  await writer.unstarMessage(workspace, "ada", "post2");
  assert.equal((await flags("ada", ["post2"])).stars, false);
  const fetch = () => chat.providerEventsByIds(workspace, room, ["post1", "post2"]);
  const preview = () => chat.providerPreviews(workspace, new Map([["post1", "other"], ["post2", room]]));
  const [page, previews, wrong] = await Promise.all([fetch(), preview(), chat.providerEventsByIds(workspace, "other", ["post2"])]);
  assert.deepEqual(page.map(row => row.eventId), ["post1", "post2"]);
  assert.deepEqual(previews, [page[1]]);
  assert.deepEqual(wrong, []);
  page[1].payload.id = "changed";
  assert.equal(previews[0].payload.id, "post2");
  await writer.redactProviderEvent(workspace, room, "post2", 11);
  assert.deepEqual(await preview(), []);
  assert.deepEqual(await fetch(), [page[0]]);
  await writer.clearHistory(workspace, room, "ada", 2, 12);
  assert.equal((await chat.conversationMembership(workspace, room, "ada", "post2"))?.member.clearedBeforePosition, 2);
  await compare("ada", 13);
  assert.equal((await snapshot("ada", 13)).details.get(room)?.last, undefined);
  await writer.putMessage({ workspace, conversation: room, id: "reply", eventId: "reply", position: 3,
    thread: "post1", sender: "grace", mentions: [], everyone: false, files: [], sentAt: 13 });
  const changed = await Promise.all([flags("grace", ["post2", "post1"]), flags("grace", ["post2"]), flags("grace", [""])]);
  assert.deepEqual(changed.map(item => item.replies), [true, false, false]);
  await writer.putMember({ ...member(workspace, "ada"), state: "left" });
  assert.deepEqual(await snapshot("ada", 14), { details: new Map(), unread: [] });
});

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
      await outbox.addBatch!([{ event: event(first), at: 1 }, { event: event(first + "-second"), at: 1 }]);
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
    assert.equal(seen.includes(first + "-second"), keep);
    if (keep) assert.deepEqual(seen.slice(seen.indexOf(first), seen.indexOf(later) + 1), [first, first + "-second", later]);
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

test("postgres: a completion page updates only running tasks in its queue with matching leases (W14)", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const tasks = postgresTasks(database);
  for (const id of ["a", "b", "c"]) await tasks.add(task(id, { state: "running", leaseOwner: id, leaseUntil: 900 }));
  const complete = (queue: string) => tasks.inQueue!(queue, store => store.completeMany!(queue, [
    { id: "a", owner: "before" }, { id: "a", owner: "a", output: { delivered: true } }, { id: "b", owner: "old" }, { id: "c", owner: "c" },
  ], 400));
  const empty = [undefined, undefined, undefined, undefined];
  assert.deepEqual(await complete("another"), empty);
  const done = await complete("test");
  assert.deepEqual(done.map(t => t?.id), [undefined, "a", undefined, "c"]);
  assert.deepEqual((await tasks.get("a"))?.output, { delivered: true });
  assert.equal((await tasks.get("b"))?.state, "running");
  assert.deepEqual(await complete("test"), empty);
});

test("postgres: fresh index pages fence duplicate reservations and scope changes per original (KAT-01)", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  const index = postgresKnowledge(database);
  const ref = (id: string) => ({ workspace: "default", type: "chat.message", id });
  const place = { ...ref("room"), type: "chat.conversation" };
  const publish = (id: string, generation: number, room = place) => {
    const resource = ref(id);
    const passage = { id, revision: "one", updatedAt: 100, resource, text: id, language: "und",
      anchor: { kind: "message" as const, conversation: room.id } };
    return index.publish!(resource, generation, { resource, module: "chat", places: [room], passages: [{ passage, words: [id] }] });
  };
  const [stale, a, b, c] = await Promise.all(["a", "a", "b", "c"].map(id => index.reserve!(ref(id))));
  assert.ok(stale.generation < a.generation);
  await index.setEnabled({ workspace: "default", module: "chat", place }, false);
  await index.setEnabled({ workspace: "default", module: "chat", place }, true);
  const other = { ...place, id: "other" };
  assert.deepEqual(await Promise.all([publish("a", stale.generation, other), publish("a", a.generation, other),
    publish("b", b.generation), publish("c", c.generation, other)]), [false, true, false, true]);
  assert.equal(await index.passage("default", "b"), undefined);
  assert.equal((await index.passage("default", "a"))?.text, "a");
  assert.equal((await index.passage("default", "c"))?.text, "c");
});

test("RT1: the last slot skips a saturated workspace and fences an expired owner", { timeout: LIMIT }, async () => {
  const { database } = await fresh();
  await withOther(database);
  const tasks = postgresTasks(database);
  await tasks.add(task("due", { state: "queued", runAfter: 500 }));
  await tasks.add(task("expired", { state: "running", workspace: "other", leaseOwner: "old", leaseUntil: 500 }));
  await tasks.inQueue!("test", async store => {
    await store.running("test", 501);
    const claimed = await store.takeNext!("test", 501, ["default"], "next", 900);
    assert.equal(claimed?.id, "expired");
    assert.equal(claimed?.leaseOwner, "next");
    assert.equal(claimed?.state, "running");
    assert.equal(await store.takeNext!("test", 501, ["default"], "another", 900), undefined);
  });
  assert.equal((await tasks.renew("expired", "old", 1000)).held, false);
  assert.deepEqual((await tasks.due("test", 502, 2)).map(item => item.id), ["due"]);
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
  assert.deepEqual([...(await tasks.dueQueues!(["empty", "test"], 1_000))], []);
  assert.deepEqual((await tasks.atomically((store) => store.due("test", 1_000, 10))).map((entry) => entry.id), []);
  assert.deepEqual(await outbox.atomically((store) => store.undispatched(10)), []);
  held.open();
  await change;
  assert.deepEqual((await tasks.due("test", 1_000, 10)).map((entry) => entry.id), ["t-joined"]);
  const ready = async (at: number) => [...await tasks.dueQueues!(["empty", "test"], at)];
  assert.deepEqual(await ready(99), []);
  assert.deepEqual(await ready(100), ["test"]);
  await tasks.atomically(store => store.take("t-joined", "worker", 100, 200));
  assert.deepEqual(await ready(200), []);
  assert.deepEqual(await ready(201), ["test"]);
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
    assert.equal(outbox.commitOutcome!(), undefined);
    let outcome!: Promise<boolean | undefined>;
    const change = files.atomically(async (store) => {
      await store.put("default", "me", folder(id));
      await outbox.add(event(id), 1);
      outcome = outbox.commitOutcome!()!;
      await outbox.addBatch!([{ event: event(id + "-a"), at: 2 }, { event: event(id + "-b"), at: 3 }]);
      assert.equal(outbox.commitOutcome!(), outcome);
      published.open();
      await held.opened;
      if (!keep) throw new Error("changed my mind");
    });
    await published.opened;
    assert.ok(await pending(outcome));
    // As the events' listeners confirm what was published (server-core's events/bus.ts): in a transaction of the outbox's own.
    const batch = outbox.atomically(store => store.confirmed!([id, "absent", id, id + "-b"]));
    assert.ok(await pending(batch));
    const confirmed = outbox.atomically((store) => store.get(id));
    assert.ok(await pending(confirmed));
    held.open();
    await change.catch(() => undefined);
    assert.equal(await outcome, keep);
    assert.deepEqual([...(await batch)].sort(), keep ? [id, id + "-b"] : []);
    assert.equal((await confirmed)?.id, keep ? id : undefined);
  }
  // A caller can catch a statement error inside a transaction, in which case COMMIT returns ROLLBACK.
  let aborted!: Promise<boolean | undefined>;
  await files.atomically(async () => {
    await outbox.add(event("e-aborted"), 1);
    aborted = outbox.commitOutcome!()!;
    await assert.rejects(outbox.add(event("e-aborted"), 2));
  });
  assert.equal(await aborted, false);
  assert.equal(await outbox.get("e-aborted"), undefined);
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
    let entered = 0;
    const scoped = postgresChat(database).scoped!("default", { kind: "read", conversation: "one", user: "grace" }, async () => ++entered);
    const read = files.list("default", "me");
    assert.ok(await pending(transaction, 600), "a transaction waits for a primary that may write");
    assert.ok(await pending(alone, 10), "a write of its own waits too");
    assert.equal(entered, 0, "a scoped transaction cannot begin on a standby");
    // The standby is promoted.
    await standby(url, false);
    await cut(url);
    await Promise.all([transaction, alone, read]);
    assert.equal(await scoped, 1, "the scoped transaction runs once after promotion");
  } finally { await standby(url, false); }
  assert.deepEqual((await files.list("default", "me")).map((file) => file.id).sort(), ["alone", "before", "in-a-transaction"]);
  // Connections cut while idle are replaced by the next call.
  await cut(url);
  await files.atomically((store) => store.put("default", "me", folder("after")));
  assert.equal((await files.list("default", "me")).length, 4);
});

test("postgres: a stalled wall clock cannot extend the failover wait for standalone and scoped writes (CL-07)", { timeout: LIMIT }, async context => {
  const { url, database } = await fresh({ failoverWait: 250 });
  const files = postgresFiles(database);
  const frozen = Date.now();
  const clock = context.mock.method(Date, "now", () => frozen);
  try {
    await standby(url, true);
    await cut(url);
    const refused = (error: unknown) => isWorkspaceError(error) && error.code === "unavailable" && error.toBody().retryable === true;
    const writes = Promise.all([
      assert.rejects(files.put("default", "me", folder("alone")), refused),
      assert.rejects(postgresChat(database).scoped!("default", { kind: "read", conversation: "one", user: "grace" },
        async () => assert.fail("A standby cannot admit a writer")), refused),
    ]);
    assert.equal(await pending(writes, 3_000), false, "retrying must stop even with a frozen wall clock");
    await writes;
  } finally {
    clock.mock.restore();
    await standby(url, false);
  }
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

test("postgres: one transaction serializes joined reads and drains pending writes on rollback", { timeout: LIMIT }, async context => {
  const { database } = await fresh({ max: 1 });
  const { tally } = await tallies(database);
  const client = await database.pool.connect();
  const send = client.query.bind(client);
  let active = 0;
  let peak = 0;
  const observed = context.mock.method(client, "query", async (text: string, values?: unknown[]) => {
    peak = Math.max(peak, ++active);
    try {
      return await send(text, values);
    } finally {
      active--;
    }
  });
  client.release();
  await tally.atomically(async store => {
    await store.set("a", 5);
    const reads = await tally.withTransactionReads!(() =>
      Promise.all([store.value("a"), tally.value("a"), store.total()]));
    assert.deepEqual(reads, [5, 5, 5]);
  });
  await assert.rejects(tally.atomically(async store => {
    await Promise.all([store.set("a", 7), store.set("b", 8), Promise.reject(new Error("cancel change"))]);
  }), /cancel change/);
  assert.equal(active, 0);
  assert.equal(peak, 1);
  observed.mock.restore();
  assert.equal(await tally.total(), 5);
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
