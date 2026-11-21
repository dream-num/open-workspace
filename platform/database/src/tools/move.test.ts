import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import Database from "libsql";
import { postgresAccess } from "../postgres/access.ts";
import { postgresAccounts } from "../postgres/accounts.ts";
import { postgresApps } from "../postgres/apps.ts";
import { postgresConfig } from "../postgres/config.ts";
import { openPostgres } from "../postgres/database.ts";
import { postgresFiles } from "../postgres/files.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { sqliteAccess } from "../sqlite/access.ts";
import { sqliteAccounts } from "../sqlite/accounts.ts";
import { sqliteApps } from "../sqlite/apps.ts";
import { sqliteConfig } from "../sqlite/config.ts";
import { openDatabase } from "../sqlite/database.ts";
import { sqliteFiles } from "../sqlite/files.ts";
import { startTestPostgres, type TestPostgres } from "../testing/postgres.ts";
import { moveToPostgres } from "./move.ts";

/* Moving an installation from SQLite to PostgreSQL (move.ts): what was kept is there afterwards, read the same way. */

let server: TestPostgres;
before(async () => { server = await startTestPostgres(); });
after(async () => { await server?.stop(); });

async function seeded(context: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "workspace-move-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const database = openDatabase(directory, workspaceMigrations);
  const files = sqliteFiles(database);
  const accounts = sqliteAccounts(database);
  const now = 1_795_178_678_700;
  await files.put("default", "u-ada", { id: "folder", name: "Studio", kind: "folder", parentId: null, createdAt: now, modifiedAt: now, starred: true });
  await files.put("default", "u-ada", { id: "sheet", name: "Budget", kind: "sheet", parentId: "folder", createdAt: now + 1, modifiedAt: now + 2, savedAt: now + 2, preview: "Item\tCost" });
  await files.putContent("default", "sheet", { kind: "snapshot", body: '{"id":"sheet"}' });
  await files.put("default", "u-grace", { id: "upload", name: "notes.txt", kind: "upload", parentId: null, createdAt: now, modifiedAt: now, mediaType: "text/plain", size: 12 });
  await files.putContent("default", "upload", { kind: "bytes", mediaType: "text/plain" });
  await files.atomically(async (store) => {
    await store.put("default", "u-ada", { id: "project", name: "Team", kind: "project", parentId: null, createdAt: now + 3, modifiedAt: now + 3 });
    await store.createTeamDrive("default", "project", "u-ada");
    await store.putTeamDriveMember("default", "project", "u-grace", null);
    const [drive] = await store.teamDrives("default", "u-ada");
    await store.putTeamDriveSettings("default", { ...drive, settings: { ...drive.settings, allowViewerCopies: false } });
  });
  // Ada shares her folder with Grace, who stars it; Ada keeps its people's list to editors.
  const access = sqliteAccess(database);
  await access.putGrant("default", { type: "drive.file", resource: "folder", subject: { kind: "user", id: "u-grace" }, role: "commenter", grantedBy: "u-ada", grantedAt: now });
  await access.putSetting("default", { type: "drive.file", resource: "folder", key: "collaborators.view", value: "editor", changedBy: "u-ada", changedAt: now }, 0);
  await files.putMark("default", "u-grace", "folder", { starred: true });
  await accounts.putUser({ id: "u-ada", name: "Ada", email: "ada@example.com" }, now);
  await accounts.link("https://issuer", "ada", "u-ada");
  database.prepare("INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at) VALUES ('default', 'u-ada', 'owner', 'active', 'first', ?)").run(now);
  await accounts.putSession("session", "u-ada", now, now + 1000);
  await accounts.putAttempt({ state: "state", method: "oidc", memo: "{}", returnTo: "", createdAt: now });
  await accounts.addAdministrator("ada@example.com", now);
  await accounts.claimAdministrator("ada@example.com", "u-ada");
  // Ada let an app act for her, which the organization trusts.
  const apps = sqliteApps(database);
  await apps.putClient({ id: "app", name: "Notes app", redirectUris: ["http://127.0.0.1/callback"], createdAt: now });
  await apps.setPolicy("default", "app", "trusted", "u-ada", now);
  await apps.putGrant({ id: "grant", workspace: "default", userId: "u-ada", clientId: "app", scopes: ["read"], createdAt: now });
  await apps.putCode({ id: "code", kind: "code", clientId: "app", scopes: ["read"], state: "approved", grantId: "grant", createdAt: now, expiresAt: now + 1000 });
  await apps.putToken("token", "grant", "access", now, now + 1000);
  const config = sqliteConfig(database);
  const change = { scope: "organization" as const, scopeId: "default", key: "files.maxUploadMegabytes", value: "16", lock: null, version: 1, changedBy: "u-ada", changedAt: now };
  await config.put(change);
  await config.record(change);
  await config.putSecret("s", "sealed", 1, now);
  database.close();
  return { directory, now };
}

test("a moved installation reads the same in PostgreSQL, and every table has its rows", async (context) => {
  const { directory, now } = await seeded(context);
  const url = await server.database();
  const report = await moveToPostgres({ directory, url });
  assert.deepEqual(report.tables, [
    { table: "workspaces", rows: 1 }, { table: "files", rows: 4 }, { table: "file_contents", rows: 2 }, { table: "users", rows: 1 },
    { table: "user_identities", rows: 1 }, { table: "sessions", rows: 1 }, { table: "sign_in_attempts", rows: 1 },
    { table: "administrators", rows: 1 }, { table: "memberships", rows: 1 }, { table: "invitations", rows: 0 }, { table: "workspace_domains", rows: 0 },
    { table: "workspace_groups", rows: 0 }, { table: "workspace_group_members", rows: 0 },
    { table: "config_values", rows: 1 }, { table: "config_history", rows: 1 }, { table: "secrets", rows: 1 },
    { table: "tasks", rows: 0 }, { table: "outbox", rows: 0 }, { table: "audit_log", rows: 0 }, { table: "idempotency_keys", rows: 0 },
    { table: "automation_flows", rows: 0 }, { table: "automation_runs", rows: 0 },
    { table: "grants", rows: 1 }, { table: "resource_settings", rows: 1 }, { table: "file_marks", rows: 1 },
    { table: "oauth_clients", rows: 1 }, { table: "oauth_client_policies", rows: 1 }, { table: "oauth_grants", rows: 1 }, { table: "oauth_codes", rows: 1 },
    { table: "oauth_tokens", rows: 1 }, { table: "team_drives", rows: 1 }, { table: "team_drive_members", rows: 2 },
  ]);

  const source = openDatabase(directory, workspaceMigrations);
  const target = await openPostgres(url, workspaceMigrations);
  context.after(async () => { source.close(); await target.close(); });
  const [before, moved] = [sqliteFiles(source), postgresFiles(target)];
  for (const owner of ["u-ada", "u-grace"]) assert.deepEqual(await moved.list("default", owner), await before.list("default", owner));
  assert.deepEqual(await moved.content("default", "sheet"), await before.content("default", "sheet"));
  assert.deepEqual(await moved.content("default", "upload"), await before.content("default", "upload"));
  for (const user of ["u-ada", "u-grace"]) assert.deepEqual(await moved.teamDrives("default", user), await before.teamDrives("default", user));
  assert.deepEqual(await moved.marks("default", "u-grace"), { folder: { starred: true } });
  const [accessBefore, accessMoved] = [sqliteAccess(source), postgresAccess(target)];
  assert.deepEqual(await accessMoved.grants("default", "drive.file", ["folder"]), await accessBefore.grants("default", "drive.file", ["folder"]));
  assert.deepEqual(await accessMoved.settings("default", "drive.file", ["folder"]), await accessBefore.settings("default", "drive.file", ["folder"]));
  const accounts = postgresAccounts(target);
  assert.equal((await accounts.userOf("https://issuer", "ada"))?.name, "Ada");
  assert.equal((await accounts.session("session", now))?.user.id, "u-ada");
  assert.equal((await accounts.takeAttempt("state"))?.method, "oidc");
  assert.equal(await accounts.isAdministrator("u-ada"), true);
  const appsMoved = postgresApps(target);
  assert.deepEqual(await appsMoved.token("token"), await sqliteApps(source).token("token"));
  assert.equal(await appsMoved.policy("default", "app"), "trusted");
  // The history goes on numbering after what was moved.
  const config = postgresConfig(target);
  await config.record({ scope: "organization", scopeId: "default", key: "files.maxUploadMegabytes", value: "8", lock: null, version: 2, changedBy: "u-ada", changedAt: now + 1 });
  assert.deepEqual((await config.history("organization", "default", "files.maxUploadMegabytes")).map((entry) => entry.value), ["8", "16"]);
  assert.deepEqual(await config.secret("s"), { sealed: "sealed", version: 1 });
});

test("a move goes only into an empty database, and leaves it as it was when it is refused", async (context) => {
  const { directory } = await seeded(context);
  const url = await server.database();
  await moveToPostgres({ directory, url });
  await assert.rejects(moveToPostgres({ directory, url }), /already holds workspace data \(in files\)/);
});

test("collaborative documents the SDK keeps stop the move, before anything is written", async (context) => {
  const { directory } = await seeded(context);
  const sdk = new Database(join(directory, "collaboration.sqlite"));
  sdk.exec("CREATE TABLE collaboration_units (unit_id TEXT PRIMARY KEY); INSERT INTO collaboration_units VALUES ('doc')");
  sdk.close();
  const url = await server.database();
  await assert.rejects(moveToPostgres({ directory, url }), /keeps 1 collaborative document here, which this command cannot move yet/);
  const target = await openPostgres(url, workspaceMigrations);
  context.after(() => target.close());
  assert.deepEqual(await postgresFiles(target).list("default", "u-ada"), []);
});

test("a data directory without a workspace says so", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-move-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  await assert.rejects(moveToPostgres({ directory, url: await server.database() }), /There is no workspace.sqlite/);
});
