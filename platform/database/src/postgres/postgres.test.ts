import { legacyFiles } from "../testing/legacy-files.ts";
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { accessRepositoryContract } from "@open-workspace/authorization-server/testing";
import { filesRepositoryContract } from "@open-workspace/drive-server/testing";
import { accountsRepositoryContract, appsRepositoryContract } from "@open-workspace/identity-server/testing";
import { organizationRepositoryContract } from "@open-workspace/organization-server/testing";
import { configRepositoryContract } from "@open-workspace/server-core/config/testing";
import { subscriptionRepositoryContract } from "@open-workspace/server-core/subscriptions/testing";
import { outboxContract } from "@open-workspace/server-core/events/testing";
import { taskRepositoryContract } from "@open-workspace/server-core/tasks/testing";
import { auditContract, idempotencyContract } from "@open-workspace/server-core/work/testing";
import { openWorkspaceDatabase } from "../open.ts";
import { driveMigrations } from "../schema/drive.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { startTestPostgres, type TestPostgres } from "../testing/postgres.ts";
import { transactionRules } from "../testing/transactions.ts";
import { postgresAccess } from "./access.ts";
import { postgresAccounts } from "./accounts.ts";
import { postgresApps } from "./apps.ts";
import { postgresCollaboration } from "./collaboration.ts";
import { postgresConfig } from "./config.ts";
import { openPostgres, repositoryOf, type PostgresDatabase } from "./database.ts";
import { postgresFiles } from "./files.ts";
import { postgresOrganization } from "./organization.ts";
import { postgresSubscriptions } from "./subscriptions.ts";
import { postgresAudit, postgresIdempotency, postgresOutbox, postgresTasks } from "./work.ts";
import { automationRepositoryContract } from "@open-workspace/automation-server/testing";
import { postgresAutomation } from "./automation.ts";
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
after(async () => {
  for (const database of opened) await database.close();
  await server?.stop();
});

async function fresh() {
  const database = await openPostgres(await server.database(), workspaceMigrations);
  opened.push(database);
  return database;
}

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
  const database = await fresh();
  await database.pool.query("INSERT INTO workspaces (id, name, created_at, created_by) VALUES ('other', 'Other', 1, 'test')");
  return postgresTasks(database);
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
