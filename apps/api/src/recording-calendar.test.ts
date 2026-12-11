import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { RecordingView } from "@open-workspace/core/call-artifacts";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { device, mediaStandIn, opus, signalingClient, track, vp8 } from "./rtc-media.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * A finished recording attached to its meeting's Calendar event, with Drive and Calendar installed (R5): Google Meet
 * attaches a recording "started at the scheduled meeting time" to the meeting's Calendar event ("Record a Hangouts Meet
 * meeting and save it to Google Drive", Google Workspace Updates, 31 October 2017). An event holds the meeting when it
 * links it among its attachments, in the organizer's own calendar (modules/calendar/server/attachments.ts). On both
 * databases, against the stand-ins of the media service and the recorder, as recording-drive.test.ts records:
 *
 * - the organizer's event that is on when the recording starts gets its Drive file, once, said by calendar.event.updated;
 * - its guests see the attachment over HTTP and MCP, and open the file only as Drive lets them: an invited colleague
 *   plays it, a guest of the event the meeting did not invite does not;
 * - an event that is not on when it starts, and another person's event that links the meeting, get nothing.
 *
 * Without the calendar nothing is attached and the rest holds: recording-drive.test.ts runs without it.
 */

const recorderScript = fileURLToPath(new URL("../../../tests/support/recorder.ts", import.meta.url));

async function recorderStandIn(t: TestContext, secret: string) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", recorderScript], {
    env: { ...process.env, PORT: "0", WORKSPACE_RECORDING_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => new Promise<void>((resolve) => { if (child.exitCode !== null) return resolve(); child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /listens on port (\d+)/.exec(chunk.toString()); if (found) resolve(`http://127.0.0.1:${found[1]}`); });
    child.once("exit", (code) => reject(new Error(`The recorder stand-in stopped with ${code}.`)));
  });
}

async function eventually<T>(read: () => Promise<T>, holds: (value: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (holds(value)) return value;
    assert.ok(Date.now() < end, `${what}: ${JSON.stringify(value)}`);
    await wait(50);
  }
}

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a recording started while its meeting's Calendar event is on is attached to the event, for its guests to open as Drive lets them (R5)`, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const mediaSecret = randomBytes(32).toString("hex"), recorderSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, mediaSecret);
  const recorder = await recorderStandIn(t, recorderSecret);
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-recording-tests",
    WORKSPACE_MODULES: "files,drive,organization,authorization,rtc,recording,meet,calendar",
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: mediaSecret, WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RECORDING_URL: recorder, WORKSPACE_RECORDING_SECRET: recorderSecret, WORKSPACE_RECORDING_ALLOWED: "true",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  // ada organizes and records; bob is invited to the meeting and to its event; dee only to the event.
  const ada = await app.person("ada", "member"), bob = await app.person("bob", "member"), dee = await app.person("dee", "member");
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await app.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const tool = async (name: string, input: object, who: Headers) => (await app.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who)).body.result;
  const play = (recording: RecordingView, who: Headers) =>
    app.call("GET", `/workspace-api/recording/recordings/${recording.id}/objects/${encodeURIComponent(recording.objects[0].name)}`, undefined, who);
  const attachments = async (event: string, who: Headers) => (await ok("calendar.event.get", { event }, who)).attachments as { type: string; id: string }[];

  /** Holds a meeting's call with ada's microphone, records it for a moment, and waits until it is in Drive. */
  async function record(meeting: { id: string }) {
    const { call } = await ok("meet.session.create", { meeting: meeting.id }, ada);
    const joined = await ok("rtc.call.join", { call: call.id }, ada);
    const client = await signalingClient(t, port, ada, { callId: call.id, endpointId: joined.endpoint, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant });
    const transports = await client.transports(device(opus, vp8));
    await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) });
    const id = (await ok("recording.recording.start", { call: call.id }, ada)).recording.id as string;
    await eventually(() => ok("recording.call.get", { call: call.id }, ada), (status) => status.recording?.state === "recording", "recording");
    await wait(300);
    await ok("recording.recording.stop", { call: call.id }, ada);
    const filed = await eventually(async () => (await app.capability("recording.recording.get", { recording: id }, ada)).body as RecordingView, (found) => !!found.drive, "the recording reaches Drive");
    await ok("rtc.call.end", { call: call.id }, ada);
    return filed;
  }

  const now = Date.now();
  const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  const { meeting } = await ok("meet.meeting.create", { title: "Design review", start: now - 60_000, end: now + 3_600_000, invitees: ["bob"] }, ada);
  const linked = [{ type: "meet.meeting", id: meeting.id }];
  // The event the meeting is held at, on now; one of the same meeting tomorrow; and bob's own event that links it too.
  const event = await ok("calendar.event.create", { title: "Design review", time: { kind: "instant", start: at(now - 60_000), end: at(now + 3_600_000) }, attendees: ["bob", "dee"], attachments: linked }, ada);
  const tomorrow = await ok("calendar.event.create", { title: "Design review", time: { kind: "instant", start: at(now + 86_400_000), end: at(now + 90_000_000) }, attachments: linked }, ada);
  const bobs = await ok("calendar.event.create", { title: "Watch the review", time: { kind: "instant", start: at(now - 60_000), end: at(now + 3_600_000) }, attachments: linked }, bob);

  const filed = await record(meeting);
  const file = { type: "drive.file", id: filed.drive!.file };
  // The organizer's event that was on gets the Drive file, once, beside the meeting it links.
  await eventually(() => attachments(event.id, ada), (found) => found.some((entry) => entry.id === file.id), "the recording is attached to the event");
  assert.deepEqual(await attachments(event.id, ada), [...linked, file]);
  assert.deepEqual(await attachments(tomorrow.id, ada), linked);
  assert.deepEqual(await attachments(bobs.id, bob), linked);
  const announced = await app.database.work.outbox.list({ workspace: "default", type: "calendar.event.updated", limit: 10 });
  // Both current organizer events receive the attachment once, including the schedule created by Meet.
  assert.deepEqual(await attachments(meeting.calendarEventId, ada), [...linked, file]);
  const expected = [event.id, meeting.calendarEventId].map(id => ({
    calendar: event.calendar, event: id, version: 2, scope: "all", fields: ["attachments"],
  }));
  assert.deepEqual(new Set(announced.map(entry => entry.data)), new Set(expected));

  // Its guests see it, over HTTP and MCP; being invited opens nothing: bob, whom the meeting invites, plays it, and dee does not.
  for (const who of [bob, dee]) {
    assert.deepEqual(await attachments(event.id, who), [...linked, file]);
    assert.deepEqual(JSON.parse((await tool("calendar.event.get", { event: event.id }, who)).content[0].text).attachments, [...linked, file]);
  }
  assert.equal((await play(filed, bob)).status, 200);
  assert.equal((await play(filed, dee)).status, 404);
  assert.equal((await app.capability("recording.recording.get", { recording: filed.id }, dee)).status, 404);
});
