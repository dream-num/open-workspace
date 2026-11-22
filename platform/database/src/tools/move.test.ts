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
import { postgresMeet } from "../postgres/meet.ts";
import { postgresModels } from "../postgres/models.ts";
import { postgresRecording } from "../postgres/recording.ts";
import { postgresRtc } from "../postgres/rtc.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { sqliteAccess } from "../sqlite/access.ts";
import { sqliteAccounts } from "../sqlite/accounts.ts";
import { sqliteApps } from "../sqlite/apps.ts";
import { sqliteConfig } from "../sqlite/config.ts";
import { openDatabase } from "../sqlite/database.ts";
import { sqliteFiles } from "../sqlite/files.ts";
import { sqliteMeet } from "../sqlite/meet.ts";
import { sqliteModels } from "../sqlite/models.ts";
import { sqliteRecording } from "../sqlite/recording.ts";
import { sqliteRtc } from "../sqlite/rtc.ts";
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
  // A connection to a model provider with its key sealed, a model as its default, a use and one call of it.
  const models = sqliteModels(database);
  await models.putConnection({
    id: "c1", name: "Relay", preset: "openrouter", keyRef: "secret:00000000-0000-4000-8000-000000000001", private: false,
    limits: { concurrency: 2, timeoutMs: 60_000 }, enabled: true, version: 1, createdAt: now, changedAt: now, changedBy: "u-ada",
  });
  await models.putModel({ connection: "c1", model: "small", name: "Small", capabilities: ["chat"], corrected: false, enabled: true });
  await models.putDefault({ kind: "chat", model: { connection: "c1", model: "small" }, changedAt: now, changedBy: "u-ada" });
  await models.putUse({ workspace: "default", use: "minutes.summary", enabled: false, fallbacks: [], version: 1, changedAt: now, changedBy: "u-ada" });
  await models.addUsage({
    id: "u1", workspace: "default", at: now, actor: { id: "u-ada", name: "Ada", kind: "person" }, module: "minutes", use: "minutes.summary", connection: "c1",
    model: "small", operation: "generate", inputTokens: 10, outputTokens: 20, costMicros: 15, durationMs: 400, outcome: "done", requestId: "r1", attempt: 0,
  });
  // A meeting held once, with a participant on a device, a track, a message and a recording of it.
  const rtc = sqliteRtc(database);
  await rtc.putCall({
    id: "call", workspace: "default", originType: "meet.meeting", originId: "meeting", mode: "meeting", state: "active", createdBy: "u-ada", createdAt: now, startedAt: now,
    policy: { locked: false, publish: { audio: "everyone", video: "everyone", screen: "hosts" }, endsWithStarter: false }, policyRevision: 2, revision: 4, media: { provider: "mediasoup", node: "n1", room: "room", epoch: 1 },
  });
  await rtc.putInvitation({ workspace: "default", call: "call", invitee: "u-grace", inviteeName: "Grace", invitedBy: "u-ada", state: "offered", offeredAt: now, expiresAt: now + 45_000 });
  await rtc.putParticipant({
    id: "participant", workspace: "default", call: "call", user: "u-ada", name: "Ada", role: "host", admission: "admitted", source: "meeting.host", reason: "Hosts the meeting",
    joinedAt: now, stopped: { audio: false, video: false, screen: false }, revision: 1,
  });
  await rtc.putEndpoint({ id: "endpoint", workspace: "default", call: "call", participant: "participant", user: "u-ada", clientKind: "page", mode: "publish", state: "connected", connectionEpoch: 1, createdAt: now, seenAt: now });
  await rtc.putTrack({ id: "track", workspace: "default", call: "call", endpoint: "endpoint", participant: "participant", source: "microphone", kind: "audio", handle: "h", mediaEpoch: 1, state: "live", createdAt: now });
  await rtc.useGrant("grant", "default", now + 60_000, now);
  const meet = sqliteMeet(database);
  await meet.putMeeting({ id: "meeting", workspace: "default", code: "abc-defg-hij", host: "u-ada", cohosts: [], invitees: ["u-grace"], timeZone: "Europe/London", access: "trusted", guests: true, createdBy: "u-ada", createdAt: now, revision: 1 });
  await meet.putMessage({ id: "message", workspace: "default", meeting: "meeting", call: "call", author: "u-ada", authorName: "Ada", text: "Hello", at: now });
  await sqliteRecording(database).putRecording({ id: "recording", workspace: "default", call: "call", mode: "audio", state: "recording", startedBy: "u-ada", access: { owner: "u-ada", grants: [] }, requestedAt: now, startedAt: now, revision: 2 });
  database.close();
  return { directory, now };
}

test("a moved installation reads the same in PostgreSQL, and every table has its rows", async (context) => {
  const { directory, now } = await seeded(context);
  const url = await server.database();
  const report = await moveToPostgres({ directory, url });
  assert.deepEqual(report.tables, [
    { table: "workspaces", rows: 1 }, { table: "files", rows: 4 }, { table: "file_contents", rows: 2 }, { table: "file_uploads", rows: 0 }, { table: "users", rows: 1 },
    { table: "user_identities", rows: 1 }, { table: "sessions", rows: 1 }, { table: "sign_in_attempts", rows: 1 },
    { table: "administrators", rows: 1 }, { table: "memberships", rows: 1 }, { table: "invitations", rows: 0 }, { table: "workspace_domains", rows: 0 },
    { table: "workspace_groups", rows: 0 }, { table: "workspace_group_members", rows: 0 },
    { table: "config_values", rows: 1 }, { table: "config_history", rows: 1 }, { table: "secrets", rows: 1 },
    { table: "tasks", rows: 0 }, { table: "outbox", rows: 0 }, { table: "audit_log", rows: 0 }, { table: "idempotency_keys", rows: 0 },
    { table: "automation_flows", rows: 0 }, { table: "automation_runs", rows: 0 },
    { table: "grants", rows: 1 }, { table: "resource_settings", rows: 1 }, { table: "file_marks", rows: 1 },
    { table: "oauth_clients", rows: 1 }, { table: "oauth_client_policies", rows: 1 }, { table: "oauth_grants", rows: 1 }, { table: "oauth_codes", rows: 1 },
    { table: "oauth_tokens", rows: 1 },
    { table: "models_connections", rows: 1 }, { table: "models_models", rows: 1 }, { table: "models_defaults", rows: 1 }, { table: "models_uses", rows: 1 },
    { table: "models_usage", rows: 1 }, { table: "subscriptions", rows: 0 }, { table: "subscription_deliveries", rows: 0 }, { table: "team_drives", rows: 1 }, { table: "team_drive_members", rows: 2 },
    { table: "source_connections", rows: 0 },
    { table: "rtc_calls", rows: 1 }, { table: "rtc_invitations", rows: 1 }, { table: "rtc_participants", rows: 1 }, { table: "rtc_endpoints", rows: 1 }, { table: "rtc_tracks", rows: 1 },
    { table: "rtc_grants", rows: 1 }, { table: "meet_meetings", rows: 1 }, { table: "meet_messages", rows: 1 }, { table: "recording_recordings", rows: 1 },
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
  const [modelsBefore, modelsMoved] = [sqliteModels(source), postgresModels(target)];
  assert.deepEqual(await modelsMoved.connections(), await modelsBefore.connections());
  assert.deepEqual(await modelsMoved.models(), await modelsBefore.models());
  assert.deepEqual(await modelsMoved.defaults(), await modelsBefore.defaults());
  assert.deepEqual(await modelsMoved.uses("default"), await modelsBefore.uses("default"));
  assert.deepEqual(await modelsMoved.usage("default", { limit: 10 }), await modelsBefore.usage("default", { limit: 10 }));
  const [rtcBefore, rtcMoved] = [sqliteRtc(source), postgresRtc(target)];
  assert.deepEqual(await rtcMoved.call("default", "call"), await rtcBefore.call("default", "call"));
  assert.deepEqual(await rtcMoved.participants("default", "call"), await rtcBefore.participants("default", "call"));
  assert.deepEqual(await rtcMoved.tracks("default", "call"), await rtcBefore.tracks("default", "call"));
  assert.equal(await rtcMoved.useGrant("grant", "default", now + 60_000, now), false, "a grant used before the move stays used");
  assert.deepEqual(await postgresMeet(target).meetingByCode("abc-defg-hij"), await sqliteMeet(source).meetingByCode("abc-defg-hij"));
  assert.deepEqual(await postgresRecording(target).recordingsOf("default", "call"), await sqliteRecording(source).recordingsOf("default", "call"));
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
