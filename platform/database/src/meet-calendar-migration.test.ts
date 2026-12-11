import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openPostgres } from "./postgres/database.ts";
import { workspaceMigrations } from "./schema/index.ts";
import { meetingRow, type MeetingRow } from "./schema/meet.ts";
import { openDatabase } from "./sqlite/database.ts";
import { removeTestDirectory } from "./testing/directory.ts";
import { startTestPostgres } from "./testing/postgres.ts";

const previous = workspaceMigrations.filter(step => step.id < 832);
const migration = workspaceMigrations.find(step => step.id === 832)!;
const series = { uid: "legacy", time: { kind: "zoned", timeZone: "Asia/Tokyo", start: "2026-12-11T10:00:00", end: "2026-12-11T10:30:00", dst: { skipped: "shiftForward", repeated: "earlier" } } };
const event = JSON.stringify({ series, title: "New time", attendees: ["bob"], attachments: [{ type: "meet.meeting", id: "room" }] });
const seed = `
  INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('test', 'Test', 'invitation', 1, 'ada');
  INSERT INTO calendar_calendars (workspace_id,id,owner_id,is_primary,data,version,created_at,updated_at) VALUES ('test','cal','ada',1,'{}',1,1,1);
  INSERT INTO meet_meetings (id,workspace_id,code,title,host,cohosts,invitees,start_at,end_at,time_zone,access,guests,created_by,created_at,revision)
    VALUES ('room','test','abc-defg-hij','Old time','ada','["bob","carol"]','["carol"]',10,20,'UTC','restricted',0,'ada',1,1);
  INSERT INTO calendar_events (workspace_id,id,calendar_id,uid,data,first_at,version,created_by,created_at,updated_at)
    VALUES ('test','copy','cal','copy','${event}',1,1,'carol',1,1), ('test','canonical','cal','canonical','${event}',1,2,'ada',2,2);`;

function check(row: MeetingRow) {
  const room = meetingRow(row);
  assert.equal(room.calendarSchedule?.event, "canonical");
  assert.equal(room.title, "New time");
  assert.deepEqual(room.invitees, ["bob"]);
  assert.deepEqual(room.cohosts, ["bob"]);
  assert.equal(room.timeZone, "Asia/Tokyo");
  assert.equal(room.start, Date.parse("2026-12-11T01:00:00Z"));
  assert.equal(room.end, Date.parse("2026-12-11T01:30:00Z"));
}

test("SQLite upgrades a previously rescheduled room from the organizer event", () => {
  const directory = mkdtempSync(join(tmpdir(), "meet-calendar-"));
  const db = openDatabase(directory, previous);
  try {
    db.exec(seed);
    db.exec(migration.sqlite);
    check(db.prepare("SELECT * FROM meet_meetings WHERE id = 'room'").get() as MeetingRow);
  } finally { db.close(); removeTestDirectory(directory); }
});

test("PostgreSQL upgrades a previously rescheduled room from the organizer event", async () => {
  const pg = await startTestPostgres();
  try {
    const db = await openPostgres(await pg.database(), previous);
    try {
      await db.pool.query(seed);
      await db.pool.query(migration.postgres);
      check((await db.pool.query<MeetingRow>("SELECT * FROM meet_meetings WHERE id = 'room'")).rows[0]!);
    } finally { await db.close(); }
  } finally { await pg.stop(); }
});
