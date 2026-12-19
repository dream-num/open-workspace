import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseKinds } from "./open.ts";
import { postgresFiles } from "./postgres/files.ts";
import { openPostgres } from "./postgres/database.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { openDatabase } from "./sqlite/database.ts";
import { sqliteFiles } from "./sqlite/files.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres } from "./testing/postgres.ts";

/*
 * Migration 840 (OD3, decision 0093): Chat's upload folders made before become Drive's, as the app `chat`, so they and
 * their files stay where they are and Drive's port finds them. Chat's own table is left as it was.
 */
const MIGRATION = 840;

for (const engine of databaseKinds) {
  test(`${engine}: Chat's upload folders made before migration ${MIGRATION} are found by Drive as the app chat`, async (t) => {
    const before = workspaceMigrations.filter((step) => step.id < MIGRATION);
    const seed = [
      "INSERT INTO chat_upload_folders (workspace_id, user_id, conversation_id, folder_id) VALUES ('default', 'ada', '', 'chat-top')",
      "INSERT INTO chat_upload_folders (workspace_id, user_id, conversation_id, folder_id) VALUES ('default', 'ada', 'c1', 'chat-c1')",
      "INSERT INTO chat_upload_folders (workspace_id, user_id, conversation_id, folder_id) VALUES ('default', 'grace', 'c1', 'grace-c1')",
      // A row of an organization that is gone has nowhere to go.
      "INSERT INTO chat_upload_folders (workspace_id, user_id, conversation_id, folder_id) VALUES ('gone', 'ada', 'c2', 'orphan')",
    ];
    const expected = [
      ["ada", "", "chat-top"], ["ada", "c1", "chat-c1"], ["grace", "c1", "grace-c1"],
    ];
    if (engine === "sqlite") {
      const directory = await mkdtemp(join(tmpdir(), "workspace-file-sending-"));
      t.after(() => removeTestDirectory(directory));
      const old = openDatabase(directory, before);
      try {
        for (const statement of seed) old.exec(statement);
      } finally {
        old.close();
      }
      const migrated = openDatabase(directory, workspaceMigrations);
      try {
        const files = sqliteFiles(migrated);
        for (const [user, place, folder] of expected) assert.equal(await files.uploadFolder("default", user, "chat", place), folder);
        assert.equal(await files.uploadFolder("gone", "ada", "chat", "c2"), undefined);
        assert.equal((migrated.prepare("SELECT COUNT(*) AS count FROM chat_upload_folders").get() as { count: number }).count, 4, "Chat's table is left as it was");
      } finally {
        migrated.close();
      }
    } else {
      const postgres = await startTestPostgres();
      t.after(() => postgres.stop());
      const url = await postgres.database();
      const old = await openPostgres(url, before);
      for (const statement of seed) await old.pool.query(statement);
      await old.close();
      const migrated = await openPostgres(url, workspaceMigrations);
      const files = postgresFiles(migrated);
      for (const [user, place, folder] of expected) assert.equal(await files.uploadFolder("default", user, "chat", place), folder);
      assert.equal(await files.uploadFolder("gone", "ada", "chat", "c2"), undefined);
      assert.equal(Number((await migrated.pool.query<{ count: string }>("SELECT COUNT(*) AS count FROM chat_upload_folders")).rows[0].count), 4);
      await migrated.close();
    }
  });
}
