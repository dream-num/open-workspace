import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openPostgres } from "../postgres/database.ts";
import { postgresTasks } from "../postgres/work.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "../sqlite/database.ts";
import { sqliteTasks } from "../sqlite/work.ts";
import { removeTestDirectory } from "../testing/directory.ts";
import { startTestPostgres } from "../testing/postgres.ts";
import { moveToPostgres } from "./move.ts";

test("an older Office job starts without a checkpoint and keeps its private recovery data across db:move", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "office-task-upgrade-"));
  t.after(() => removeTestDirectory(dir));
  const postgres = await startTestPostgres();
  try {
    const older = workspaceMigrations.filter((step) => step.id !== 162);
    const db = openDatabase(dir, older);
    const fields = "id, workspace_id, kind, queue, priority, state, input, attempts, max_attempts, run_after, actor, scopes, request_id, correlation_id, cancel_requested, created_at";
    const insert = `INSERT INTO tasks (${fields}) VALUES ('old', 'default', 'exchange.file.export', 'exchange', 0, 'queued', '{}', 0, 3, 0, '{"id":"reader","name":"Reader","kind":"person"}', '[]', 'r', 'c', 0, 100)`;
    try { db.prepare(insert).run(); } finally { db.close(); }
    const legacyUrl = await postgres.database();
    const legacy = await openPostgres(legacyUrl, older);
    try { await legacy.pool.query(insert); } finally { await legacy.close(); }
    const upgraded = await openPostgres(legacyUrl, workspaceMigrations);
    try {
      assert.equal((await postgresTasks(upgraded).get("old"))?.checkpoint, undefined);
    } finally { await upgraded.close(); }
    const sqlite = openDatabase(dir, workspaceMigrations);
    const payload = { stage: "submit", revision: 3, output: "retained" };
    try {
      const tasks = sqliteTasks(sqlite);
      assert.equal((await tasks.get("old"))?.state, "queued");
      assert.equal((await tasks.get("old"))?.checkpoint, undefined);
      await tasks.take("old", "original", 100, 150);
      assert.equal(await tasks.saveCheckpoint("old", "original", 125, payload), true);
    } finally { sqlite.close(); }
    const url = await postgres.database();
    await moveToPostgres({ directory: dir, url });
    const moved = await openPostgres(url, workspaceMigrations);
    try {
      const tasks = postgresTasks(moved);
      assert.deepEqual((await tasks.get("old"))?.checkpoint, payload);
      await tasks.take("old", "replacement", 200, 250);
      assert.equal(await tasks.saveCheckpoint("old", "original", 220, {}), false);
      assert.deepEqual((await tasks.get("old"))?.checkpoint, payload);
    } finally { await moved.close(); }
  } finally {
    await postgres.stop();
  }
});
