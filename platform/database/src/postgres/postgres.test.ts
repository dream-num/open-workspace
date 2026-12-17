import { legacyFiles } from "../testing/legacy-files.ts";
import assert from "node:assert/strict";
import { after, afterEach, before, test } from "node:test";
import { accessRepositoryContract } from "@open-workspace/authorization-server/testing";
import { filesRepositoryContract } from "@open-workspace/drive-server/testing";
import { accountsRepositoryContract, appsRepositoryContract, browsersRepositoryContract, ssoRepositoryContract } from "@open-workspace/identity-server/testing";
import { organizationRepositoryContract } from "@open-workspace/organization-server/testing";
import { configRepositoryContract } from "@open-workspace/server-core/config/testing";
import { checkingLiveCredentials } from "@open-workspace/server-core/identity";
import { subscriptionRepositoryContract } from "@open-workspace/server-core/subscriptions/testing";
import { clusterRepositoryContract } from "@open-workspace/server-core/cluster/testing";
import { outboxContract } from "@open-workspace/server-core/events/testing";
import { requestRepositoryContract } from "@open-workspace/server-core/requests/testing";
import { taskRepositoryContract } from "@open-workspace/server-core/tasks/testing";
import { auditContract, idempotencyContract } from "@open-workspace/server-core/work/testing";
import { openWorkspaceDatabase } from "../open.ts";
import { driveMigrations } from "../schema/drive.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { startTestPostgres, type TestPostgres } from "../testing/postgres.ts";
import { transactionRules } from "../testing/transactions.ts";
import { postgresFeatureSuites } from "../feature-suites.ts";
import { postgresAccess } from "./access.ts";
import { postgresAccounts } from "./accounts.ts";
import { postgresBrowsers } from "./browsers.ts";
import { postgresSso } from "./sso.ts";
import { postgresApps } from "./apps.ts";
import { postgresCollaboration } from "./collaboration.ts";
import { postgresConfig } from "./config.ts";
import { openPostgres, repositoryOf, type PostgresDatabase, type PostgresOptions } from "./database.ts";
import { postgresFiles } from "./files.ts";
import { postgresOrganization } from "./organization.ts";
import { postgresSubscriptions } from "./subscriptions.ts";
import { postgresCluster } from "./cluster.ts";
import { postgresAudit, postgresIdempotency, postgresOutbox, postgresRequests, postgresTasks } from "./work.ts";
import { automationRepositoryContract } from "@open-workspace/automation-server/testing";
import { calendarRepositoryContract } from "@open-workspace/calendar-server/testing";
import { postgresAutomation } from "./automation.ts";
import { postgresCalendar } from "./calendar.ts";
import { regionRepositoryContract } from "@open-workspace/region-server/testing";
import { postgresRegions } from "./region.ts";
import { copilotRepositoryContract } from "@open-workspace/copilot-server/testing";
import { postgresCopilot } from "./copilot.ts";
import { modelsRepositoryContract, voiceAuditContract } from "@open-workspace/models-server/testing";
import { postgresModels } from "./models.ts";
import { sitesRepositoryContract } from "@open-workspace/sites-server/testing";
import { meetRepositoryContract } from "@open-workspace/meet-server/testing";
import { postgresMeet } from "./meet.ts";
import { postgresSites } from "./sites.ts";
import { notificationsRepositoryContract } from "@open-workspace/notifications-server/testing";
import { postgresNotifications } from "./notifications.ts";

/*
 * The PostgreSQL side of the database layer, against a PostgreSQL started for these tests or the one
 * WORKSPACE_TEST_DATABASE_URL names (testing/postgres.ts). Each case has an empty database of its own. The
 * repositories run the same contracts as SQLite's, and the same rules for transactions.
 */

let server: TestPostgres;
const opened: PostgresDatabase[] = [];
before(async () => { server = await startTestPostgres(); });
// Hundreds of migrated databases otherwise stay on disk until the whole contract suite finishes.
afterEach(async () => {
  for (const database of opened.splice(0)) await database.close();
  await server?.clear();
});
after(async () => { await server?.stop(); });

async function fresh(options: PostgresOptions = {}) {
  const database = await openPostgres(await server.database(), workspaceMigrations, options);
  opened.push(database);
  return database;
}

test("RT1: a dedicated Live primary serves foreground reads while every regular slot is busy", { timeout: 30000 }, async () => {
  const database = await fresh({ max: 4, liveDelivery: true });
  assert.equal(database.pool.options.max, 3);
  assert.equal(database.deliveryPool?.options.max, 1);
  const held = await Promise.all(Array.from({ length: 3 }, () => database.pool.connect()));
  try {
    const result = await checkingLiveCredentials.run("delivery", () => database.primary.query("SELECT 42 AS n"));
    assert.equal(result.rows[0].n, 42);
    assert.equal(database.deliveryPool?.idleCount, 1);
    assert.equal(database.pool.idleCount, 0);
  } finally {
    for (const connection of held) connection.release();
  }
});

test("live credential batches preserve expiry, membership and fresh revocation reads", async () => {
  const database = await fresh();
  const accounts = postgresAccounts(database);
  const organization = postgresOrganization(database);
  for (const user of ["ada", "bea"]) {
    await accounts.putUser({ id: user, name: user }, 1, true);
    await accounts.putSession(user, user, 1, 100);
    await organization.putMember("default", user, "member", "active", "test", 1);
  }
  // An unselected session can use a sign-out proof only in its named workspace.
  await accounts.setSessionWorkspace("bea", "default");
  await accounts.addAdministrator("bea@example.test", 1);
  await accounts.claimAdministrator("bea@example.test", "bea");
  await accounts.signOut("default", "ada", 20);
  await checkingLiveCredentials.run(true, async () => {
    const holders = await Promise.all([accounts.session("ada", 99), accounts.session("ada", 100), accounts.session("bea", 99)]);
    assert.deepEqual(holders.map(holder => holder?.user.id), ["ada", undefined, "bea"]);
    assert.equal(holders[0]?.webAccess, undefined);
    const [ada, bea] = await Promise.all([accounts.session("ada", 99, true), accounts.session("bea", 99, true)]);
    assert.deepEqual(ada?.webAccess, { workspace: "default", administrator: false, signedOutAt: 20 });
    assert.deepEqual(bea?.webAccess, { workspace: "default", administrator: true });
    await accounts.removeAdministrator("bea@example.test");
    assert.deepEqual((await accounts.session("bea", 99, true))?.webAccess, { workspace: "default", administrator: false });
    const members = await Promise.all(["bea", "absent", "ada"].map(user => organization.membershipsOf(user)));
    assert.deepEqual(members.map(rows => rows.map(row => row.workspace)), [["default"], [], ["default"]]);
    assert.deepEqual(await Promise.all(["ada", "bea"].map(user => accounts.signedOutAt("default", user))), [20, undefined]);
    await Promise.all([accounts.touchSession("ada", 4), accounts.touchSession("bea", 7), accounts.touchSession("bea", 5)]);
    assert.equal((await accounts.session("ada", 99))?.seenAt, 4);
    await accounts.removeSession("ada");
    await Promise.all([accounts.touchSession("ada", 8), accounts.touchSession("bea", 6)]);
    assert.equal((await accounts.session("bea", 99))?.seenAt, 7);
    assert.equal(await accounts.session("ada", 99), undefined);
    assert.equal((await accounts.session("bea", 99))?.user.id, "bea");
  });
});

test("RT1: batched organization inputs isolate nested groups and department assignments", async () => {
  const database = await fresh();
  const organization = postgresOrganization(database);
  const accounts = postgresAccounts(database);
  for (const user of ["ada", "bea"]) {
    await accounts.putUser({ id: user, name: user }, 1, true);
    await organization.putMember("default", user, "member", "active", "test", 1);
  }
  for (const id of ["a", "b"]) {
    await organization.putGroup({ id, workspace: "default", name: id, createdAt: 1 });
    await organization.createDepartment({
      id, name: id, workspaceId: "default", path: "/" + id, parentId: null, sortOrder: 0,
      state: "active", createdAt: 1, updatedAt: 1, version: 1,
    });
  }
  await organization.addGroupMember("default", "a", "user", "ada");
  await organization.addGroupMember("default", "b", "group", "a");
  await organization.addGroupMember("default", "b", "user", "bea");
  await organization.setMemberDepartments("default", "ada", "a", ["b"], 1);
  const read = (user: string) => Promise.all([
    organization.groupsOf("default", user), organization.memberDepartments("default", user),
  ]);
  const [ada, bea, again] = await Promise.all([read("ada"), read("bea"), read("ada")]);
  assert.deepEqual(ada, [["a", "b"], { primaryDepartmentId: "a", secondaryDepartmentIds: ["b"] }]);
  assert.deepEqual(bea, [["b"], { primaryDepartmentId: null, secondaryDepartmentIds: [] }]);
  ada[0].pop();
  ada[1].secondaryDepartmentIds.pop();
  assert.deepEqual(again[0], ["a", "b"]);
  assert.deepEqual(again[1].secondaryDepartmentIds, ["b"]);
  await organization.setGroupUserMembers("default", "a", []);
  await organization.setMemberDepartments("default", "ada", null, [], 2);
  assert.deepEqual(await read("ada"), [[], { primaryDepartmentId: null, secondaryDepartmentIds: [] }]);
});

test("RT1: primary batches isolate organizations, resource types and revocations", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  const access = postgresAccess(database);
  const suites = postgresFeatureSuites(database);
  const grant = { type: "drive.file", resource: "f1", subject: { kind: "user", id: "ada" }, role: "viewer", grantedBy: "bea", grantedAt: 1 } as const;
  const setting = { type: grant.type, resource: grant.resource, key: "take_out", value: "editor", changedBy: "bea", changedAt: 2 } as const;
  const suite = { suiteId: "automation.flows", enabled: false, updatedBy: "bea", updatedAt: 3 } as const;
  await access.putGrant("default", grant);
  await access.putSetting("default", setting, 0);
  await suites.putMany("default", [suite]);
  const read = (workspace: string, type: string, resource: string) => Promise.all([
    access.grants(workspace, type, [resource]), access.settings(workspace, type, [resource]), suites.list(workspace),
  ]);
  assert.deepEqual(await Promise.all([
    read("default", grant.type, "f1"), read("default", grant.type, "f2"),
    read("other", grant.type, "f1"), read("default", "chat.conversation", "f1"),
  ]), [
    [[grant], [{ ...setting, version: 1 }], [suite]], [[], [], [suite]], [[], [], []], [[], [], [suite]],
  ]);
  await access.removeGrant("default", grant.type, "f1", grant.subject);
  await suites.putMany("default", [{ ...suite, enabled: true }]);
  assert.deepEqual(await read("default", grant.type, "f1"), [[], [{ ...setting, version: 1 }], [{ ...suite, enabled: true }]]);
});

meetRepositoryContract("postgres", async () => postgresMeet(await fresh()));
filesRepositoryContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresFiles(database);
});
accessRepositoryContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresAccess(database);
});
organizationRepositoryContract("postgres", async (people) => {
  const database = await fresh();
  for (const person of people) await database.pool.query("INSERT INTO users (id, name, email, created_at) VALUES ($1, $2, $3, 1)", [person.id, person.name, person.email ?? null]);
  return postgresOrganization(database);
});
accountsRepositoryContract("postgres", async () => postgresAccounts(await fresh()));
browsersRepositoryContract("postgres", async () => { const database = await fresh(); return { accounts: postgresAccounts(database), browsers: postgresBrowsers(database) }; });
ssoRepositoryContract("postgres", async () => postgresSso(await fresh()));
appsRepositoryContract("postgres", async () => { const database = await fresh(); return { apps: postgresApps(database), accounts: postgresAccounts(database) }; });
configRepositoryContract("postgres", async () => postgresConfig(await fresh()));
transactionRules("postgres", async () => {
  const database = await fresh();
  return {
    files: postgresFiles(database), accounts: postgresAccounts(database), outbox: postgresOutbox(database),
    access: postgresAccess(database), organization: postgresOrganization(database), config: postgresConfig(database),
  };
});
taskRepositoryContract("postgres", async () => {
  // A single pool connection puts the worker's reschedule immediately after cancel's first statement.
  const database = await fresh({ max: 1 });
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresTasks(database);
});
requestRepositoryContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresRequests(database);
});
outboxContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresOutbox(database);
});
automationRepositoryContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresAutomation(database);
});
calendarRepositoryContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresCalendar(database);
});
regionRepositoryContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresRegions(database);
});
voiceAuditContract("postgres", async () => postgresAudit(await fresh()));
modelsRepositoryContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresModels(database);
});
sitesRepositoryContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresSites(database);
});
copilotRepositoryContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresCopilot(database);
});
notificationsRepositoryContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresNotifications(database);
});
auditContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresAudit(database);
});
subscriptionRepositoryContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresSubscriptions(database);
});
clusterRepositoryContract("postgres", async () => postgresCluster(await fresh()));
idempotencyContract("postgres", async () => {
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresIdempotency(database);
});

test("postgres: repository transactions use read committed regardless of the session default", async () => {
  const database = await openPostgres(await server.database(), workspaceMigrations, { max: 1 });
  opened.push(database);
  await database.pool.query("SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL REPEATABLE READ");
  interface IsolationRepository {
    isolation(): Promise<string>;
    atomically<T>(change: (store: IsolationRepository) => Promise<T>): Promise<T>;
  }
  const repository = repositoryOf<IsolationRepository>(database, {
    isolation: async (on) => (await on.query<{ transaction_isolation: string }>("SHOW transaction_isolation")).rows[0].transaction_isolation,
  });
  assert.equal(await repository.isolation(), "repeatable read");
  assert.equal(await repository.atomically((store) => store.isolation()), "read committed");
});

test("postgres: queued repository writers leave connections for readers, and close drains accepted work", { timeout: 15_000 }, async (context) => {
  const url = await server.database();
  const database = await openPostgres(url, workspaceMigrations, { max: 2 });
  opened.push(database);
  const files = postgresFiles(database);
  const accounts = postgresAccounts(database);
  let release!: () => void;
  let started!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  context.signal.addEventListener("abort", release, { once: true });
  const first = files.atomically(async () => { started(); await hold; });
  await ready;
  const failed = assert.rejects(accounts.atomically(async () => { throw new Error("discard this write"); }), /discard this write/);
  const next = files.atomically(store => store.put("default", "me", { id: "kept", name: "Kept", kind: "folder", parentId: null, createdAt: 1, modifiedAt: 1 }));
  try {
    assert.deepEqual(await files.list("default", "me"), []);
    const closed = database.close();
    await assert.rejects(files.atomically(store => store.list("default", "me")), /closing/);
    release();
    await Promise.all([first, failed, next, closed]);
    await assert.rejects(database.pool.query("SELECT 1"));
    const reopened = await openPostgres(url, workspaceMigrations);
    opened.push(reopened);
    assert.deepEqual((await postgresFiles(reopened).list("default", "me")).map(file => file.id), ["kept"]);
  } finally { release(); }
});

test("postgres: independent pools on one database keep the advisory lock and another database can write", { timeout: 15_000 }, async () => {
  const url = await server.database();
  const [first, second, other] = await Promise.all([openPostgres(url, workspaceMigrations), openPostgres(url, workspaceMigrations), fresh()]);
  opened.push(first, second);
  const stores = [postgresFiles(first), postgresFiles(second)];
  await stores[0].put("default", "me", { id: "counter", name: "Counter", kind: "folder", parentId: null, createdAt: 1, modifiedAt: 1, size: 0 });
  await Promise.all(Array.from({ length: 8 }, (_, i) => stores[i % 2].atomically(async (store) => {
    const [counter] = await store.list("default", "me");
    await postgresAccounts(other).atomically(inside => inside.countSignedIn());
    await store.put("default", "me", { ...counter, size: counter.size! + 1 });
  })));
  assert.equal((await stores[0].list("default", "me"))[0].size, 8);
});

test("postgres: two API nodes share a model budget and can settle each other's reservations", async () => {
  const url = await server.database();
  const [first, second] = await Promise.all([openPostgres(url, workspaceMigrations, { max: 1 }), openPostgres(url, workspaceMigrations, { max: 1 })]);
  opened.push(first, second);
  const stores = [postgresModels(first), postgresModels(second)];
  const hold = { workspace: "default", actor: "ada", meter: "conversation" as const, month: 0, at: 5, expiresAt: 100, estimateMicros: 5 };
  const attempts = await Promise.all(Array.from({ length: 6 }, async (_, i) => {
    const id = "attempt-" + i;
    const denied = await stores[i % 2].reserveBudget({ ...hold, id }, { line: 10 });
    return { i, id, denied };
  }));
  const admitted = attempts.filter(attempt => attempt.denied === undefined);
  assert.equal(admitted.length, 2);
  assert.equal(attempts.filter(attempt => attempt.denied === "line").length, 4);
  for (const { i, id } of admitted) {
    const usage = { id: "usage-" + i, workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" as const },
      at: hold.at, meter: hold.meter, use: "copilot.chat", module: "copilot", operation: "generate" as const,
      connection: "c1", model: "small", durationMs: 4, outcome: "done" as const, attempt: 0, requestId: "request-" + i, costMicros: 3 };
    await stores[(i + 1) % 2].settleBudget(id, usage);
    await stores[i % 2].settleBudget(id, usage);
  }
  assert.equal(await stores[1].spent("default", 0, "ada", "conversation"), 6);
  assert.equal(await stores[0].reserveBudget({ ...hold, id: "last", estimateMicros: 4 }, { line: 10 }), undefined);
  assert.equal(await stores[1].reserveBudget({ ...hold, id: "past-cap", estimateMicros: 0 }, { line: 10 }), "line");
});

test("postgres: the steps run once, also when two servers start on one database at the same moment", async () => {
  const url = await server.database();
  const [first, second] = await Promise.all([openPostgres(url, workspaceMigrations), openPostgres(url, workspaceMigrations)]);
  opened.push(first, second);
  const third = await openPostgres(url, workspaceMigrations);
  opened.push(third);
  const steps = (await third.pool.query<{ id: number; name: string }>("SELECT id, name FROM schema_migrations ORDER BY id")).rows;
  assert.deepEqual(steps, [...workspaceMigrations].sort((left, right) => left.id - right.id).map(({ id, name }) => ({ id, name })));
});

test("postgres: W15 registers legacy projects without changing files or content", async () => {
  const url = await server.database();
  const original = await openPostgres(url, workspaceMigrations.filter(({ id }) => id < driveMigrations[0].id));
  try {
    await original.pool.query(legacyFiles);
  } finally {
    await original.close();
  }
  const migrated = await openPostgres(url, workspaceMigrations);
  try {
    const files = postgresFiles(migrated);
    const ada = await files.teamDrives("default", "ada");
    const grace = await files.teamDrives("default", "grace");
    assert.equal(ada.find(({ id }) => id === "team")?.role, "manager");
    assert.equal(ada.find(({ id }) => id === "transferred")?.role, undefined);
    assert.equal(grace.find(({ id }) => id === "transferred")?.role, "manager");
    assert.deepEqual((await files.catalog("default")).map(({ id, parentId }) => ({ id, parentId })), [
      { id: "sheet", parentId: "team" }, { id: "team", parentId: null }, { id: "transferred", parentId: null }, { id: "upload", parentId: "team" },
    ]);
    assert.equal((await files.content("default", "sheet"))?.body, "{}");
    const upload = await files.content("default", "upload");
    assert.equal(upload?.mediaType, "text/plain");
    assert.equal(upload?.blob, undefined);
    assert.deepEqual(await files.referencedBlobs(["upload"]), ["upload"]);
  } finally {
    await migrated.close();
  }
});

test("postgres: times in milliseconds come back as numbers, and an entry as the page keeps it", async () => {
  const files = postgresFiles(await fresh());
  const now = 1_795_178_678_700;
  await files.put("default", "me", { id: "f", name: "Budget", kind: "sheet", parentId: null, createdAt: now, modifiedAt: now, size: 3_000_000_000 });
  assert.deepEqual(await files.list("default", "me"), [{
    id: "f", name: "Budget", kind: "sheet", parentId: null, createdAt: now, modifiedAt: now,
    openedAt: undefined, trashedAt: undefined, savedAt: undefined, starred: undefined, templateId: undefined, watermark: undefined,
    importName: undefined, preview: undefined, mediaType: undefined, size: 3_000_000_000,
  }]);
});

test("postgres: the Univer Server SDK keeps its tables beside the workspace's, and opens them again", async () => {
  const database = await fresh();
  await postgresCollaboration(database);
  const schemas = (await database.pool.query<{ table_schema: string; table_name: string }>(
    "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema IN ('public', 'collaboration') ORDER BY 1, 2")).rows;
  assert.ok(schemas.some((row) => row.table_schema === "collaboration" && row.table_name === "units"));
  assert.ok(schemas.some((row) => row.table_schema === "collaboration" && row.table_name === "files"));
  assert.ok(schemas.some((row) => row.table_schema === "public" && row.table_name === "files"));
  // A second start finds the schema and checks it.
  await postgresCollaboration(database);
});

test("postgres: the database answers a ping while it is open, and not once it is closed", async () => {
  const database = await openWorkspaceDatabase("postgres", { directory: "", url: await server.database() });
  await database.ping();
  await database.close();
  await assert.rejects(database.ping());
});
