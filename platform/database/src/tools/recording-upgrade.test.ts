import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RecordingRepository, StoredObject } from "@open-workspace/recording-server/repository";
import { openPostgres } from "../postgres/database.ts";
import { postgresRecordings } from "../postgres/recording.ts";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "../sqlite/database.ts";
import { sqliteRecordings } from "../sqlite/recording.ts";
import { removeTestDirectory } from "../testing/directory.ts";
import { startTestPostgres } from "../testing/postgres.ts";

const before = workspaceMigrations.filter(step => step.id < 320);
const original: StoredObject = { track: "mic", name: "microphone.ogg", key: "original", mediaType: "audio/ogg", durationMs: 1_801_000, size: 409_000, sha256: "a".repeat(64) };
const legacyRow = `INSERT INTO recording_recordings (workspace_id, id, call_id, origin_type, origin_id, mode, state, started_by, started_by_name,
  operation_id, requested_at, revision, updated_at, tracks, marks, objects, gaps)
  VALUES ('default', 'historical', 'call', 'meet.meeting', 'meeting', 'audio', 'ready', 'ada', 'Ada', 'capture', 1, 3, 1, '[]', '[]', '${JSON.stringify([original])}', '[]')`;

async function verify(repository: RecordingRepository) {
  const row = (await repository.get("default", "historical"))!;
  assert.deepEqual([row.revision, row.objects], [3, [original]]);
  const window: StoredObject = { ...original, name: "window.flac", key: "derived", mediaType: "audio/flac",
    speech: { historical: true, index: 0, count: 1, startMs: 0, original: original.sha256, sourceDurationMs: original.durationMs } };
  assert.ok(await repository.publishSpeechWindows("default", row.id, row.revision, [], [window]));
  assert.deepEqual((await repository.get("default", row.id))?.objects, [original, window]);
}

test("sqlite: an existing microphone acquires a private manifest and retains its public revision", async t => {
  const directory = await mkdtemp(join(tmpdir(), "recording-upgrade-"));
  t.after(() => removeTestDirectory(directory));
  const legacy = openDatabase(directory, before);
  try { legacy.exec(legacyRow); } finally { legacy.close(); }
  const upgraded = openDatabase(directory, workspaceMigrations);
  try { await verify(sqliteRecordings(upgraded)); } finally { upgraded.close(); }
});

test("postgres: an existing microphone acquires a private manifest and retains its public revision", async t => {
  const pg = await startTestPostgres();
  t.after(() => pg.stop());
  const url = await pg.database();
  const legacy = await openPostgres(url, before);
  try { await legacy.pool.query(legacyRow); } finally { await legacy.close(); }
  const upgraded = await openPostgres(url, workspaceMigrations);
  try { await verify(postgresRecordings(upgraded)); } finally { await upgraded.close(); }
});
