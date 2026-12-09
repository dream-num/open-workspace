import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { openPostgres } from "./postgres/database.ts";
import { workspaceMigrations, workspaceTables } from "./schema/index.ts";
import { openDatabase } from "./sqlite/database.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres, type TestPostgres } from "./testing/postgres.ts";

/*
 * Forward-migration and idempotency verification on both SQLite and PostgreSQL (BP45; STB-002, STB-AT-01).
 *
 * Simulates upgrading a real installation from an earlier historical schema checkpoint (migration ID 250,
 * covering organizations, accounts, Drive files/contents, Mail bindings/sends/delivery, and settings)
 * through every subsequent migration to HEAD, asserting zero data loss, queryability across all tables,
 * usability of newly added post-checkpoint schemas, and strictly idempotent re-execution.
 */

const EARLY_CHECKPOINT_ID = 100;
const MID_CHECKPOINT_ID = 250;

const directories: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
let pg: Promise<TestPostgres> | undefined;

after(async () => {
  for (const close of cleanups) await close();
  await (await pg)?.stop();
  for (const dir of directories) removeTestDirectory(dir);
});

const SEED_NOW = 1_765_000_000_000;
const DOC_BODY = JSON.stringify({ id: "file-doc-1", body: "Quarterly stability report" });
const DOC_SHA256 = createHash("sha256").update(DOC_BODY, "utf8").digest("hex");

interface SqlDriver {
  run(sqliteSql: string, postgresSql: string, params: unknown[]): Promise<void>;
  get<T>(sqliteSql: string, postgresSql: string, params?: unknown[]): Promise<T | undefined>;
  all<T>(sqliteSql: string, postgresSql: string, params?: unknown[]): Promise<T[]>;
}

function stripMetadata<T>(row: T): T {
  if (!row || typeof row !== "object") return row;
  const copy = { ...(row as Record<string, unknown>) };
  delete copy._metadata;
  return copy as T;
}

function sqliteDriver(db: ReturnType<typeof openDatabase>): SqlDriver {
  return {
    async run(sqliteSql, _postgresSql, params) {
      db.prepare(sqliteSql).run(...params);
    },
    async get<T>(sqliteSql: string, _postgresSql: string, params: unknown[] = []) {
      const row = db.prepare(sqliteSql).get(...params) as T | undefined;
      return row === undefined ? undefined : stripMetadata(row);
    },
    async all<T>(sqliteSql: string, _postgresSql: string, params: unknown[] = []) {
      return (db.prepare(sqliteSql).all(...params) as T[]).map(stripMetadata);
    },
  };
}

function postgresDriver(db: Awaited<ReturnType<typeof openPostgres>>): SqlDriver {
  return {
    async run(_sqliteSql, postgresSql, params) {
      await db.pool.query(postgresSql, params);
    },
    async get<T>(_sqliteSql: string, postgresSql: string, params: unknown[] = []) {
      const res = await db.pool.query(postgresSql, params);
      return res.rows[0] as T | undefined;
    },
    async all<T>(_sqliteSql: string, postgresSql: string, params: unknown[] = []) {
      const res = await db.pool.query(postgresSql, params);
      return res.rows as T[];
    },
  };
}

async function seedCheckpoint250Data(driver: SqlDriver) {
  await driver.run(
    "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES (?, ?, ?, ?, ?)",
    "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ($1, $2, $3, $4, $5)",
    ["org-stable", "Acme Stable Corp", "invitation", SEED_NOW, "u-ada"],
  );
  await driver.run(
    "INSERT INTO users (id, name, email, picture, created_at, email_verified) VALUES (?, ?, ?, ?, ?, ?)",
    "INSERT INTO users (id, name, email, picture, created_at, email_verified) VALUES ($1, $2, $3, $4, $5, $6)",
    ["u-ada", "Ada Lovelace", "ada@acme.example", null, SEED_NOW, 1],
  );
  await driver.run(
    "INSERT INTO users (id, name, email, picture, created_at, email_verified) VALUES (?, ?, ?, ?, ?, ?)",
    "INSERT INTO users (id, name, email, picture, created_at, email_verified) VALUES ($1, $2, $3, $4, $5, $6)",
    ["u-bob", "Bob Grace", "bob@acme.example", null, SEED_NOW + 1000, 1],
  );
  await driver.run(
    "INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at) VALUES (?, ?, ?, ?, ?, ?)",
    "INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at) VALUES ($1, $2, $3, $4, $5, $6)",
    ["org-stable", "u-ada", "owner", "active", "created", SEED_NOW],
  );
  await driver.run(
    "INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at) VALUES (?, ?, ?, ?, ?, ?)",
    "INSERT INTO memberships (workspace_id, user_id, role, state, source, joined_at) VALUES ($1, $2, $3, $4, $5, $6)",
    ["org-stable", "u-bob", "member", "active", "invitation", SEED_NOW + 2000],
  );
  await driver.run(
    "INSERT INTO files (workspace_id, id, owner, kind, name, parent_id, created_at, modified_at, starred, media_type, size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO files (workspace_id, id, owner, kind, name, parent_id, created_at, modified_at, starred, media_type, size) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
    ["org-stable", "folder-finance", "u-ada", "folder", "Finance", null, SEED_NOW, SEED_NOW, 0, null, null],
  );
  await driver.run(
    "INSERT INTO files (workspace_id, id, owner, kind, name, parent_id, created_at, modified_at, starred, media_type, size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO files (workspace_id, id, owner, kind, name, parent_id, created_at, modified_at, starred, media_type, size) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
    ["org-stable", "file-doc-1", "u-ada", "doc", "Q4 Stability Plan", "folder-finance", SEED_NOW, SEED_NOW + 5000, 1, "application/json", DOC_BODY.length],
  );
  await driver.run(
    "INSERT INTO file_contents (workspace_id, file_id, kind, body, media_type, blob_key, size, sha256) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO file_contents (workspace_id, file_id, kind, body, media_type, blob_key, size, sha256) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    ["org-stable", "file-doc-1", "doc", DOC_BODY, "application/json", null, DOC_BODY.length, DOC_SHA256],
  );
  await driver.run(
    "INSERT INTO mail_bindings (workspace_id, user_id, address, provider, state, created_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO mail_bindings (workspace_id, user_id, address, provider, state, created_at, kind) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    ["org-stable", "u-ada", "ada@acme.example", "stalwart", "active", SEED_NOW, "personal"],
  );
  await driver.run(
    "INSERT INTO mail_sends (workspace_id, id, user_id, mailbox, from_address, message_id, kind, fingerprint, state, outcome, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO mail_sends (workspace_id, id, user_id, mailbox, from_address, message_id, kind, fingerprint, state, outcome, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    ["org-stable", "send-1", "u-ada", "ada@acme.example", "ada@acme.example", "<msg-1@acme.example>", "send", "fp-send-1", "delivered", "ok", SEED_NOW, SEED_NOW + 100],
  );
  await driver.run(
    "INSERT INTO mail_delivery (workspace_id, send_id, recipient, status, reason, attempts, first_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO mail_delivery (workspace_id, send_id, recipient, status, reason, attempts, first_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    ["org-stable", "send-1", "bob@acme.example", "delivered", null, 1, SEED_NOW, SEED_NOW + 100],
  );
  await driver.run(
    "INSERT INTO config_values (scope, scope_id, key, value, lock, version, changed_by, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO config_values (scope, scope_id, key, value, lock, version, changed_by, changed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    ["organization", "org-stable", "workspace.locale", JSON.stringify("en-US"), null, 1, "u-ada", SEED_NOW],
  );
  // Pre-800 Chat direct conversation, member and message to verify CL1 migration 800 preserves direct_key
  // and assigns no deletion deadlines or pin/clear state to existing rows.
  await driver.run(
    "INSERT INTO chat_conversations (workspace_id, id, kind, name, description, room_id, allows_guests, discoverable, settings, direct_key, created_by, created_at, changed_at, last_position, last_activity_at, deleted_at, version, encrypted) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO chat_conversations (workspace_id, id, kind, name, description, room_id, allows_guests, discoverable, settings, direct_key, created_by, created_at, changed_at, last_position, last_activity_at, deleted_at, version, encrypted) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)",
    ["org-stable", "dm-ada-bob", "direct", "", null, "!room-dm-1", 0, 0, JSON.stringify({ membersMayAdd: true, everyone: "members" }), "u-ada|u-bob", "u-ada", SEED_NOW, SEED_NOW, 1, SEED_NOW, null, 1, null],
  );
  await driver.run(
    "INSERT INTO chat_members (workspace_id, conversation_id, user_id, role, state, first_position, history, added_by, added_at, notify, muted, starred, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO chat_members (workspace_id, conversation_id, user_id, role, state, first_position, history, added_by, added_at, notify, muted, starred, changed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)",
    ["org-stable", "dm-ada-bob", "u-ada", "member", "active", 0, JSON.stringify({ mode: "all" }), "u-ada", SEED_NOW, "default", 0, 0, SEED_NOW],
  );
  await driver.run(
    "INSERT INTO chat_messages (workspace_id, id, conversation_id, event_id, position, thread_id, sender, sent_at, edited_at, edit_event, removed_at, removed_by, mentions, everyone, files, meeting, notice, retaining, pending_edits, voice, app, state_sequence) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO chat_messages (workspace_id, id, conversation_id, event_id, position, thread_id, sender, sent_at, edited_at, edit_event, removed_at, removed_by, mentions, everyone, files, meeting, notice, retaining, pending_edits, voice, app, state_sequence) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)",
    ["org-stable", "msg-dm-1", "dm-ada-bob", "$ev-dm-1", 1, "", "u-ada", SEED_NOW, null, null, null, null, "[]", 0, "[]", null, null, 0, "[]", null, null, null],
  );
}

async function verifyUpgradedDatabase(driver: SqlDriver) {
  // 1. Every migration in workspaceMigrations is recorded in order.
  const applied = await driver.all<{ id: number; name: string }>(
    "SELECT id, name FROM schema_migrations ORDER BY id ASC",
    "SELECT id, name FROM schema_migrations ORDER BY id ASC",
  );
  assert.equal(applied.length, workspaceMigrations.length);
  for (let i = 0; i < workspaceMigrations.length; i++) {
    assert.equal(Number(applied[i].id), workspaceMigrations[i].id);
    assert.equal(applied[i].name, workspaceMigrations[i].name);
  }

  // 2. Every seeded row survived intact with zero data loss.
  const org = await driver.get<{ id: string; name: string; join_policy: string; created_by: string }>(
    "SELECT id, name, join_policy, created_by FROM workspaces WHERE id = ?",
    "SELECT id, name, join_policy, created_by FROM workspaces WHERE id = $1",
    ["org-stable"],
  );
  assert.deepEqual(org, { id: "org-stable", name: "Acme Stable Corp", join_policy: "invitation", created_by: "u-ada" });

  const users = await driver.all<{ id: string; name: string; email: string }>(
    "SELECT id, name, email FROM users WHERE id IN (?, ?) ORDER BY id ASC",
    "SELECT id, name, email FROM users WHERE id IN ($1, $2) ORDER BY id ASC",
    ["u-ada", "u-bob"],
  );
  assert.deepEqual(users, [
    { id: "u-ada", name: "Ada Lovelace", email: "ada@acme.example" },
    { id: "u-bob", name: "Bob Grace", email: "bob@acme.example" },
  ]);

  const members = await driver.all<{ user_id: string; role: string; state: string; title: string | null }>(
    "SELECT user_id, role, state, title FROM memberships WHERE workspace_id = ? ORDER BY user_id ASC",
    "SELECT user_id, role, state, title FROM memberships WHERE workspace_id = $1 ORDER BY user_id ASC",
    ["org-stable"],
  );
  assert.deepEqual(members, [
    { user_id: "u-ada", role: "owner", state: "active", title: null },
    { user_id: "u-bob", role: "member", state: "active", title: null },
  ]);

  const file = await driver.get<{ id: string; name: string; parent_id: string; starred: number }>(
    "SELECT id, name, parent_id, starred FROM files WHERE workspace_id = ? AND id = ?",
    "SELECT id, name, parent_id, starred FROM files WHERE workspace_id = $1 AND id = $2",
    ["org-stable", "file-doc-1"],
  );
  assert.deepEqual(file, { id: "file-doc-1", name: "Q4 Stability Plan", parent_id: "folder-finance", starred: 1 });

  const content = await driver.get<{ body: string; sha256: string }>(
    "SELECT body, sha256 FROM file_contents WHERE workspace_id = ? AND file_id = ?",
    "SELECT body, sha256 FROM file_contents WHERE workspace_id = $1 AND file_id = $2",
    ["org-stable", "file-doc-1"],
  );
  assert.deepEqual(content, { body: DOC_BODY, sha256: DOC_SHA256 });

  const mailBinding = await driver.get<{ address: string; provider: string; state: string }>(
    "SELECT address, provider, state FROM mail_bindings WHERE workspace_id = ? AND user_id = ?",
    "SELECT address, provider, state FROM mail_bindings WHERE workspace_id = $1 AND user_id = $2",
    ["org-stable", "u-ada"],
  );
  assert.deepEqual(mailBinding, { address: "ada@acme.example", provider: "stalwart", state: "active" });

  const mailSend = await driver.get<{ id: string; message_id: string; state: string }>(
    "SELECT id, message_id, state FROM mail_sends WHERE workspace_id = ? AND id = ?",
    "SELECT id, message_id, state FROM mail_sends WHERE workspace_id = $1 AND id = $2",
    ["org-stable", "send-1"],
  );
  assert.deepEqual(mailSend, { id: "send-1", message_id: "<msg-1@acme.example>", state: "delivered" });

  const mailDelivery = await driver.get<{ recipient: string; status: string; attempts: number }>(
    "SELECT recipient, status, attempts FROM mail_delivery WHERE workspace_id = ? AND send_id = ?",
    "SELECT recipient, status, attempts FROM mail_delivery WHERE workspace_id = $1 AND send_id = $2",
    ["org-stable", "send-1"],
  );
  assert.deepEqual(mailDelivery, { recipient: "bob@acme.example", status: "delivered", attempts: 1 });

  const setting = await driver.get<{ value: string; version: number }>(
    "SELECT value, version FROM config_values WHERE scope = ? AND scope_id = ? AND key = ?",
    "SELECT value, version FROM config_values WHERE scope = $1 AND scope_id = $2 AND key = $3",
    ["organization", "org-stable", "workspace.locale"],
  );
  assert.deepEqual(setting, { value: JSON.stringify("en-US"), version: 1 });

  // 2b. Pre-800 Chat direct conversation, member and message survive migration 800 intact with no deletion deadlines.
  const chatConv = await driver.get<{ direct_key: string; ephemeral_config: string | null; ephemeral_ended_at: number | null; ephemeral_ended_by: string | null }>(
    "SELECT direct_key, ephemeral_config, ephemeral_ended_at, ephemeral_ended_by FROM chat_conversations WHERE workspace_id = ? AND id = ?",
    "SELECT direct_key, ephemeral_config, ephemeral_ended_at, ephemeral_ended_by FROM chat_conversations WHERE workspace_id = $1 AND id = $2",
    ["org-stable", "dm-ada-bob"],
  );
  assert.deepEqual(chatConv, { direct_key: "u-ada|u-bob", ephemeral_config: null, ephemeral_ended_at: null, ephemeral_ended_by: null });

  const chatMember = await driver.get<{ pinned_at: number | null; cleared_before_position: number | string }>(
    "SELECT pinned_at, cleared_before_position FROM chat_members WHERE workspace_id = ? AND conversation_id = ? AND user_id = ?",
    "SELECT pinned_at, cleared_before_position FROM chat_members WHERE workspace_id = $1 AND conversation_id = $2 AND user_id = $3",
    ["org-stable", "dm-ada-bob", "u-ada"],
  );
  assert.equal(chatMember?.pinned_at, null);
  assert.equal(Number(chatMember?.cleared_before_position), 0);

  const chatMsg = await driver.get<{
    history_enabled: number | null; expires_at: number | null; unread_expires_at: number | null; read_triggered_at: number | null;
    has_image: number; has_video: number; has_link: number; has_file: number; classified_at: number | null;
  }>(
    "SELECT history_enabled, expires_at, unread_expires_at, read_triggered_at, has_image, has_video, has_link, has_file, classified_at FROM chat_messages WHERE workspace_id = ? AND id = ?",
    "SELECT history_enabled, expires_at, unread_expires_at, read_triggered_at, has_image, has_video, has_link, has_file, classified_at FROM chat_messages WHERE workspace_id = $1 AND id = $2",
    ["org-stable", "msg-dm-1"],
  );
  assert.deepEqual(chatMsg, {
    history_enabled: null, expires_at: null, unread_expires_at: null, read_triggered_at: null,
    has_image: 0, has_video: 0, has_link: 0, has_file: 0, classified_at: null,
  });

  // 3. Every table declared in workspaceTables is queryable after upgrade.
  for (const table of workspaceTables) {
    const row = await driver.get<{ count: number | string }>(
      `SELECT COUNT(*) AS count FROM "${table}"`,
      `SELECT COUNT(*) AS count FROM "${table}"`,
    );
    assert.ok(row !== undefined && Number(row.count) >= 0, `table ${table} must be queryable after upgrade`);
  }

  // 4. Post-checkpoint tables and columns (migrations 450, 470) accept writes referencing the pre-existing workspace.
  await driver.run(
    "UPDATE memberships SET title = ? WHERE workspace_id = ? AND user_id = ?",
    "UPDATE memberships SET title = $1 WHERE workspace_id = $2 AND user_id = $3",
    ["Chief Architect", "org-stable", "u-ada"],
  );
  const updatedMember = await driver.get<{ title: string }>(
    "SELECT title FROM memberships WHERE workspace_id = ? AND user_id = ?",
    "SELECT title FROM memberships WHERE workspace_id = $1 AND user_id = $2",
    ["org-stable", "u-ada"],
  );
  assert.equal(updatedMember?.title, "Chief Architect");

  await driver.run(
    "INSERT INTO workspace_retention_rules (workspace_id, id, app, name, retention_days, action, enabled, scope, created_by, created_at, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    "INSERT INTO workspace_retention_rules (workspace_id, id, app, name, retention_days, action, enabled, scope, created_by, created_at, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    ["org-stable", "ret-1", "chat", "30-day retention", 30, "expire", 1, null, "u-ada", SEED_NOW + 10_000, "u-ada", SEED_NOW + 10_000],
  );
  const rule = await driver.get<{ id: string; retention_days: number }>(
    "SELECT id, retention_days FROM workspace_retention_rules WHERE workspace_id = ? AND id = ?",
    "SELECT id, retention_days FROM workspace_retention_rules WHERE workspace_id = $1 AND id = $2",
    ["org-stable", "ret-1"],
  );
  assert.deepEqual(rule, { id: "ret-1", retention_days: 30 });
}

test("SQLite forward-migrates from checkpoint 250 with real data to HEAD and re-migrates idempotently (STB-002)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "workspace-stability-sqlite-"));
  directories.push(dir);

  const earlyMigrations = workspaceMigrations.filter((m) => m.id <= EARLY_CHECKPOINT_ID);
  const checkpointMigrations = workspaceMigrations.filter((m) => m.id <= MID_CHECKPOINT_ID);
  assert.ok(earlyMigrations.length > 0 && checkpointMigrations.length > earlyMigrations.length);
  assert.ok(workspaceMigrations.length > checkpointMigrations.length);

  // Step 1: Start at an earlier checkpoint (ID 100), then upgrade to checkpoint 250.
  const dbEarly = openDatabase(dir, earlyMigrations);
  try {
    // Migrations up to ID 100 applied cleanly.
  } finally {
    dbEarly.close();
  }

  const dbMid = openDatabase(dir, checkpointMigrations);
  try {
    await seedCheckpoint250Data(sqliteDriver(dbMid));
  } finally {
    dbMid.close();
  }

  // Step 2: Upgrade in place through all remaining migrations to HEAD.
  let beforeReopen: { id: number; applied_at: number }[];
  const dbHead = openDatabase(dir, workspaceMigrations);
  try {
    const driver = sqliteDriver(dbHead);
    await verifyUpgradedDatabase(driver);
    beforeReopen = await driver.all<{ id: number; applied_at: number }>(
      "SELECT id, applied_at FROM schema_migrations ORDER BY id ASC",
      "SELECT id, applied_at FROM schema_migrations ORDER BY id ASC",
    );
  } finally {
    dbHead.close();
  }

  // Step 3: Re-run migrations twice on the already-migrated database (idempotency check).
  const dbReopen1 = openDatabase(dir, workspaceMigrations);
  try {
    // First idempotent re-execution.
  } finally {
    dbReopen1.close();
  }
  const dbReopen2 = openDatabase(dir, workspaceMigrations);
  cleanups.push(() => { dbReopen2.close(); });

  const afterReopen = await sqliteDriver(dbReopen2).all<{ id: number; applied_at: number }>(
    "SELECT id, applied_at FROM schema_migrations ORDER BY id ASC",
    "SELECT id, applied_at FROM schema_migrations ORDER BY id ASC",
  );
  assert.deepEqual(afterReopen, beforeReopen);

  const survivingDoc = await sqliteDriver(dbReopen2).get<{ body: string; sha256: string }>(
    "SELECT body, sha256 FROM file_contents WHERE workspace_id = ? AND file_id = ?",
    "SELECT body, sha256 FROM file_contents WHERE workspace_id = $1 AND file_id = $2",
    ["org-stable", "file-doc-1"],
  );
  assert.deepEqual(survivingDoc, { body: DOC_BODY, sha256: DOC_SHA256 });
});

test("PostgreSQL forward-migrates from checkpoint 250 with real data to HEAD and re-migrates idempotently (STB-002)", async () => {
  pg ??= startTestPostgres();
  const url = await (await pg).database();

  const earlyMigrations = workspaceMigrations.filter((m) => m.id <= EARLY_CHECKPOINT_ID);
  const checkpointMigrations = workspaceMigrations.filter((m) => m.id <= MID_CHECKPOINT_ID);

  // Step 1: Start at an earlier checkpoint (ID 100), then upgrade to checkpoint 250 and seed real data.
  const dbEarly = await openPostgres(url, earlyMigrations);
  try {
    // Migrations up to ID 100 applied cleanly.
  } finally {
    await dbEarly.close();
  }

  const dbMid = await openPostgres(url, checkpointMigrations);
  try {
    await seedCheckpoint250Data(postgresDriver(dbMid));
  } finally {
    await dbMid.close();
  }

  // Step 2: Upgrade in place through all remaining migrations to HEAD.
  let beforeReopen: { id: number; applied_at: number }[];
  const dbHead = await openPostgres(url, workspaceMigrations);
  try {
    const driver = postgresDriver(dbHead);
    await verifyUpgradedDatabase(driver);
    beforeReopen = await driver.all<{ id: number; applied_at: number }>(
      "SELECT id, applied_at FROM schema_migrations ORDER BY id ASC",
      "SELECT id, applied_at FROM schema_migrations ORDER BY id ASC",
    );
  } finally {
    await dbHead.close();
  }

  // Step 3: Re-run migrations twice on the already-migrated PostgreSQL database (idempotency check).
  const dbReopen1 = await openPostgres(url, workspaceMigrations);
  try {
    // First idempotent re-execution.
  } finally {
    await dbReopen1.close();
  }
  const dbReopen2 = await openPostgres(url, workspaceMigrations);
  cleanups.push(() => dbReopen2.close());

  const afterReopen = await postgresDriver(dbReopen2).all<{ id: number; applied_at: number }>(
    "SELECT id, applied_at FROM schema_migrations ORDER BY id ASC",
    "SELECT id, applied_at FROM schema_migrations ORDER BY id ASC",
  );
  assert.deepEqual(afterReopen, beforeReopen);

  const survivingDoc = await postgresDriver(dbReopen2).get<{ body: string; sha256: string }>(
    "SELECT body, sha256 FROM file_contents WHERE workspace_id = ? AND file_id = ?",
    "SELECT body, sha256 FROM file_contents WHERE workspace_id = $1 AND file_id = $2",
    ["org-stable", "file-doc-1"],
  );
  assert.deepEqual(survivingDoc, { body: DOC_BODY, sha256: DOC_SHA256 });
});
