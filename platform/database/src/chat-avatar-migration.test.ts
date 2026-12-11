import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { workspaceMigrations } from "./schema/index.ts";
import { sqliteChat } from "./sqlite/chat.ts";
import { openDatabase } from "./sqlite/database.ts";
import { removeTestDirectory } from "./testing/directory.ts";

/*
 * Forward-migration and persistence test for migration 833 (`chat_conversations.avatar_key`).
 * Upgrades a pre-833 database with an existing group conversation, verifies zero data loss,
 * and verifies setting, updating, and clearing `avatarKey` through `sqliteChat`.
 */

const directories: string[] = [];

after(() => {
  for (const dir of directories) removeTestDirectory(dir);
});

test("migration 833 adds chat_conversations.avatar_key without data loss and persists set/clear", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ow-chat-avatar-833-"));
  directories.push(dir);
  const now = 1_765_000_000_000;
  // 1. Open through migration 832 and seed an existing group conversation.
  const pre = openDatabase(
    dir,
    workspaceMigrations.filter((migration) => migration.id <= 832),
  );
  pre.prepare(
    "INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES (?, ?, ?, ?, ?)",
  ).run("ws-833", "Avatar Org", "invitation", now, "ada");
  pre.prepare(
    `INSERT INTO chat_conversations
       (workspace_id, id, kind, name, description, room_id, allows_guests, discoverable, settings, direct_key, created_by, created_at, changed_at, last_position, last_activity_at, deleted_at, version, encrypted, history_enabled)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run("ws-833", "conv-1", "group", "", null, "!room:test", 0, 0, "{}", null, "ada", now, now, 0, now, null, 1, 0, 1);
  pre.close();

  // 2. Upgrade through all migrations including 833.
  const db = openDatabase(dir, workspaceMigrations);
  try {
    const repo = sqliteChat(db);
    const existing = await repo.conversation("ws-833", "conv-1");
    assert.ok(existing);
    assert.equal(existing.kind, "group");
    assert.equal(existing.avatarKey, undefined);

    // 3. Persist a custom cover key.
    const key1 = `${"a".repeat(64)}.png`;
    await repo.putConversation({ ...existing, avatarKey: key1, changedAt: now + 10, version: 2 });
    const withCover = await repo.conversation("ws-833", "conv-1");
    assert.equal(withCover?.avatarKey, key1);

    // 4. Clear the custom cover key back to undefined (NULL in SQL).
    const { avatarKey: _removed, ...rest } = withCover!;
    await repo.putConversation({ ...rest, changedAt: now + 20, version: 3 });
    const cleared = await repo.conversation("ws-833", "conv-1");
    assert.equal(cleared?.avatarKey, undefined);
  } finally {
    db.close();
  }
});
