import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { openPostgres } from "../../platform/database/src/postgres/database.ts";
import type { ChatFixture } from "./fixture.ts";

const run = promisify(execFile);
// Only the benchmark's synthetic records cross runners. Sessions, configuration, audit payloads and signing keys stay local.
const tables = ["schema_migrations", "workspaces", "users", "memberships", "grants", "files", "file_contents", "file_sent_places",
  "chat_conversations", "chat_counters", "chat_files", "chat_members", "chat_messages", "chat_provider_counters", "chat_provider_events", "chat_reads"];
const pngHash = "7bd5c966c8adf024397f7066bcd55ac3ea0de81327846bbd7d1d40c11a73a413";

function clientEnvironment(address: string) {
  const url = new URL(address);
  assert.ok(["postgres:", "postgresql:"].includes(url.protocol) && ["localhost", "127.0.0.1"].includes(url.hostname));
  assert.ok(!url.search && !url.hash && /^\/workspace_test_[a-f0-9]{12}$/.test(url.pathname), "only a database allocated by startTestPostgres can be snapshotted");
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PG")));
  return { ...env, PGHOST: url.hostname, PGPORT: url.port || "5432", PGDATABASE: url.pathname.slice(1),
    PGUSER: decodeURIComponent(url.username), PGPASSWORD: decodeURIComponent(url.password) };
}

function imageKey(fixture: ChatFixture, key: string) {
  assert.match(key, /^[0-9a-f-]{36}\.[0-9a-f-]{36}$/);
  assert.ok(key.startsWith(fixture.imageId + "."), "the blob must belong to the benchmark's single image");
  return key;
}

async function imageBytes(path: string) {
  const bytes = await readFile(path);
  assert.equal(createHash("sha256").update(bytes).digest("hex"), pngHash, "only the benchmark PNG may be transferred");
  return bytes;
}

export async function saveSnapshot(directory: string, url: string, data: string, fixture: ChatFixture) {
  const env = clientEnvironment(url);
  await mkdir(directory, { recursive: true });
  const db = await openPostgres(url, []);
  let blobKey: string;
  try {
    const { rows } = await db.pool.query("SELECT file_id, blob_key, sha256 FROM file_contents");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].file_id, fixture.imageId);
    assert.equal(rows[0].sha256, pngHash);
    blobKey = imageKey(fixture, rows[0].blob_key);
  } finally { await db.close(); }
  await writeFile(join(directory, "fixture.png"), await imageBytes(join(data, "blobs", blobKey)));
  const common = ["--format=custom", "--no-owner", "--no-privileges", "--compress=1"];
  await run("pg_dump", [...common, "--schema-only", "--file", join(directory, "schema.dump")], { env });
  await run("pg_dump", [...common, "--data-only", ...tables.map(table => "--table=public." + table), "--file", join(directory, "corpus.dump")], { env });
  await writeFile(join(directory, "fixture.json"), JSON.stringify({ fixture, blobKey }));
}

export async function restoreSnapshot(directory: string, url: string, data: string): Promise<ChatFixture> {
  const env = clientEnvironment(url);
  const { fixture, blobKey } = JSON.parse(await readFile(join(directory, "fixture.json"), "utf8")) as { fixture: ChatFixture; blobKey: string };
  const name = imageKey(fixture, blobKey);
  const bytes = await imageBytes(join(directory, "fixture.png"));
  await mkdir(join(data, "blobs"), { recursive: true });
  await writeFile(join(data, "blobs", name), bytes, { flag: "wx" });
  const restore = ["--exit-on-error", "--no-owner", "--no-privileges", "--dbname", env.PGDATABASE];
  const schema = join(directory, "schema.dump");
  await run("pg_restore", [...restore, "--section=pre-data", schema], { env });
  await run("pg_restore", [...restore, "--jobs=3", join(directory, "corpus.dump")], { env });
  await run("pg_restore", [...restore, "--section=post-data", "--jobs=3", schema], { env });
  const db = await openPostgres(url, []);
  try {
    await db.pool.query("ANALYZE");
    const { rows } = await db.pool.query(`SELECT conversation_id, count(*)::int AS messages FROM chat_messages
      WHERE workspace_id='default' AND conversation_id = ANY($1::text[]) AND notice IS NULL GROUP BY conversation_id`, [fixture.conversations]);
    assert.equal(rows.length, fixture.conversations.length);
    assert.ok(rows.every(row => row.messages === fixture.perRoom), "the restored rooms must have the complete history");
  } finally { await db.close(); }
  return fixture;
}
