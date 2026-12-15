import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { postgresCollaboration } from "./postgres/collaboration.ts";
import { openPostgres } from "./postgres/database.ts";
import { sqliteCollaboration } from "./sqlite/collaboration.ts";
import { openDatabase } from "./sqlite/database.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres } from "./testing/postgres.ts";

const request = { unitID: "doc", threadIDs: ["root"] };
const actor = { userID: "ada", memberID: "member", customData: {}, request };
const root = { unitID: "doc", threadID: "root", authorUserID: "ada", content: "Where?", mentions: [] };

async function fixture(t: TestContext, engine: "sqlite" | "postgres") {
  if (engine === "postgres") {
    const service = await startTestPostgres();
    t.after(() => service.stop());
    const db = await openPostgres(await service.database(), []);
    t.after(() => db.close());
    return {
      open: () => postgresCollaboration(db), filename: undefined, table: "collaboration.", attachments: "attachments",
      run: async (sql: string) => { await db.pool.query(sql); },
    };
  }
  const directory = await mkdtemp(join(tmpdir(), "ow-comment-schema-"));
  t.after(() => removeTestDirectory(directory));
  const filename = join(directory, "collaboration.sqlite");
  const db = openDatabase(directory, []);
  t.after(() => db.close());
  return {
    open: () => sqliteCollaboration(directory), table: "sdk.collaboration_", attachments: "attachments_json", filename,
    async run(sql: string) {
      db.prepare("ATTACH DATABASE ? AS sdk").run(filename);
      try { db.exec(sql); } finally { db.exec("DETACH DATABASE sdk"); }
    },
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(engine + ": Docs comments survive both Insiders layouts and the SDK v1 migration", async t => {
    const db = await fixture(t, engine);
    const { table, attachments } = db;
    async function populate() {
      const initial = await db.open();
      try {
        await initial.comments.createRoot(root, actor);
        await initial.comments.createReply({ ...root, replyID: "answer", content: "Here", replyToCommentID: "root", attachments: ["image"] }, actor);
        await initial.comments.setCommentReaction({ ...root, replyID: "answer", userID: "ada", emoji: "👍", active: true }, actor);
        return await initial.comments.listThreads(request, actor);
      } finally { await initial.close(); }
    }
    const before = await populate();
    const reopen = async () => {
      const stored = await db.open();
      try { return await stored.comments.listThreads(request, actor); } finally { await stored.close(); }
    };
    const version = (n: number) => `UPDATE ${table}schema_versions SET version = ${n} WHERE component = 'comment';`;
    // Last Insiders schema had the same fields as the release v2, under version 3.
    await db.run(version(3));
    assert.deepEqual(await reopen(), before);
    assert.deepEqual(await reopen(), before);
    if (db.filename) assert.ok(existsSync(db.filename + ".comment-v3.backup"));

    // Earlier v2 had targeted replies only. The same version number alone cannot distinguish it.
    const repliesOnly = `DROP TABLE ${table}comment_reactions; ALTER TABLE ${table}comments DROP COLUMN ${attachments};`;
    await db.run(repliesOnly);
    const rows = await reopen();
    assert.equal(rows.find(row => row.replyID === "answer")?.replyToCommentID, "root");
    assert.deepEqual(await reopen(), rows);

    await db.run(repliesOnly + `ALTER TABLE ${table}comments DROP COLUMN reply_to_comment_id;` + version(1));
    const original = await reopen();
    assert.equal(original.find(row => row.replyID === "answer")?.content, "Here");
    assert.deepEqual(await reopen(), original);
    if (db.filename) assert.ok(existsSync(db.filename + ".comment-v1.backup"));

    await db.run(version(3) + `ALTER TABLE ${table}comments ADD COLUMN future_field TEXT;`);
    await assert.rejects(reopen(), /Unrecognized Univer comment schema/);
    await db.run(`ALTER TABLE ${table}comments DROP COLUMN future_field;` + version(4));
    await assert.rejects(reopen(), /Unrecognized Univer comment schema/);
  });
}
