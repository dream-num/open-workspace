import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { OriginSchedule } from "@open-workspace/server-core/calls";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { driveFiling, recordingName, RECORDINGS_FOLDER, stableId } from "./drive.ts";
import type { RecordingRecord } from "./repository.ts";

/*
 * Who a filed recording belongs to and whom it is shared with (R5, drive.ts), against stand-ins of Drive, the
 * authorization service and the organization: what the API test cannot set up, an organizer who left.
 */

const start = Date.parse("2026-11-25T09:00:00Z");
const recording = { workspace: "default", id: "r1", origin: { type: "meet.meeting", id: "m1" }, title: "Review", startedAt: start + 60_000, requestedAt: start + 59_000,
  startedBy: { id: "eve", name: "Eve" } } as RecordingRecord;

function standIns(roles: Record<string, WorkspaceRole>, schedule: OriginSchedule | undefined) {
  const files = new Map<string, { kind: string; name: string; parentId: string | null; owner: string }>();
  const grants: [string, string, string][] = [];
  const documents = {
    async entry(_workspace: string, id: string) { const file = files.get(id); return file && { ...file, id, accessOwner: file.owner, inTrash: false }; },
    async create(caller: { user: string }, file: { id: string; kind: string; name: string; parentId: string | null }) { files.set(file.id, { ...file, owner: caller.user }); return file; },
    async allowed() { return true; },
  } as unknown as Documents;
  const authorization = { async grant(context: { actor: { id: string } }, resource: { id: string }, subject: { id: string }, role: string) { grants.push([context.actor.id, subject.id, role]); } } as unknown as Authorization;
  const memberships = { async roles(_workspace: string, users: string[]) { return new Map(users.filter((user) => roles[user]).map((user) => [user, roles[user]])); }, async people() { return []; } } as unknown as Memberships;
  const filing = driveFiling({ documents, authorization, memberships, now: () => 0, schedule: async () => schedule });
  return { filing, files, grants };
}
const members = { ada: "member", eve: "member", bob: "admin", cho: "guest" } as const;
const meeting = (organizer?: string): OriginSchedule => ({ ...(organizer ? { organizer } : {}), invitees: ["eve", "bob", "cho", "zed"], scheduled: { start, end: start + 3_600_000, timeZone: "Europe/Paris" } });

test("within the scheduled time the organizer owns it in Meet Recordings, the starter edits, invited colleagues view, guests and strangers get nothing", async () => {
  const { filing, files, grants } = standIns(members, meeting("ada"));
  const filed = await filing.file(recording);
  assert.deepEqual([filed.owner, filed.scheduled, filed.shared], ["ada", true, [{ user: "eve", role: "editor" }, { user: "bob", role: "viewer" }]]);
  assert.deepEqual(files.get(filed.folder), { id: filed.folder, kind: "folder", name: RECORDINGS_FOLDER, parentId: null, owner: "ada" });
  assert.deepEqual(files.get("r1"), { id: "r1", kind: "recording", name: "Review (2026-11-25 10:01 GMT+1)", parentId: filed.folder, owner: "ada" });
  assert.deepEqual(grants, [["ada", "eve", "editor"], ["ada", "bob", "viewer"]]);
  // Asked again, as a retried task does, it makes nothing twice and finds the same folder.
  const again = await filing.file(recording);
  assert.deepEqual([again.folder, files.size], [filed.folder, 2]);
});

test("outside the scheduled time, or unscheduled, nobody but the organizer and the starter has it", async () => {
  const late = standIns(members, meeting("ada"));
  const outside = await late.filing.file({ ...recording, startedAt: start + 3_600_000 });
  assert.deepEqual([outside.owner, outside.scheduled, outside.shared], ["ada", false, [{ user: "eve", role: "editor" }]]);
  const instant = standIns(members, { organizer: "ada", invitees: ["bob"] });
  assert.deepEqual((await instant.filing.file(recording)).shared, [{ user: "eve", role: "editor" }]);
});

test("an organizer who left the organization, or an origin that names none, leaves it with whoever started it", async () => {
  const left = standIns({ eve: "member", bob: "member" }, meeting("ada"));
  const filed = await left.filing.file(recording);
  assert.deepEqual([filed.owner, filed.shared], ["eve", [{ user: "bob", role: "viewer" }]]);
  assert.equal(left.files.get("r1")?.owner, "eve");
  const nobody = standIns(members, undefined);
  assert.deepEqual([(await nobody.filing.file(recording)).owner, nobody.grants], ["eve", []]);
});

test("names and ids", () => {
  // Without a zone, UTC, named as the runtime's ICU names its offset.
  assert.match(recordingName({ requestedAt: Date.parse("2026-01-02T03:04:00Z") }), /^Meeting \(2026-01-02 03:04 GMT(\+0)?\)$/);
  assert.equal(stableId("a", "b"), stableId("a", "b"));
  assert.match(stableId("a", "b"), /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
