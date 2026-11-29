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
 * Where a finished recording goes and who may see it, with Drive installed (R5; the owner's answer of 2026-11-25:
 * follow Google Meet, support.google.com/meet/answer/9308681). A Meet meeting is recorded against the stand-ins of
 * the media service and the recorder, as apps/api/src/recording.test.ts does, on both databases, and then:
 *
 * - the organizer finds it in their Drive's Meet Recordings folder, owns it, and is told;
 * - a colleague the meeting invites plays it, over HTTP and MCP; whoever started it keeps access;
 * - an invited guest from outside the organization and a member who joined without an invitation cannot;
 * - a recording made outside the meeting's scheduled time is the organizer's alone.
 *
 * A direct link lets an uninvited member ask the file owner for access. Approval and revocation govern later range reads.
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

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a finished recording is saved in its organizer's Meet Recordings in Drive and shared with invited colleagues only, as Google Meet does (R5)`, async (t) => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) t.after(() => pg.stop());
  const mediaSecret = randomBytes(32).toString("hex"), recorderSecret = randomBytes(32).toString("hex");
  const media = await mediaStandIn(t, mediaSecret);
  const recorder = await recorderStandIn(t, recorderSecret);
  const app = await accountsServer(t, {
    WORKSPACE_TESTING: "1", WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-recording-tests",
    WORKSPACE_MODULES: "files,drive,organization,authorization,rtc,recording,meet,notifications",
    WORKSPACE_RTC_MEDIA_URL: media.url, WORKSPACE_RTC_MEDIA_SECRET: mediaSecret, WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
    WORKSPACE_RECORDING_URL: recorder, WORKSPACE_RECORDING_SECRET: recorderSecret, WORKSPACE_RECORDING_ALLOWED: "true",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  });
  await app.server.app.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.app.server.address() as AddressInfo;
  // ada organizes; eve co-hosts and records; bob is an invited colleague; cho an invited guest; dee a colleague nobody invited.
  const ada = await app.person("ada", "member"), eve = await app.person("eve", "member"), bob = await app.person("bob", "member");
  const cho = await app.person("cho", "guest"), dee = await app.person("dee", "member");
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await app.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body;
  };
  const tool = async (name: string, input: object, who: Headers) => (await app.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, who)).body.result;
  const view = async (id: string, who: Headers) => app.capability("recording.recording.get", { recording: id }, who);
  const play = (recording: RecordingView, who: Headers) =>
    app.call("GET", `/workspace-api/recording/recordings/${recording.id}/objects/${encodeURIComponent(recording.objects[0].name)}`, undefined, who);

  /** Holds a meeting's call with ada's microphone, has `starter` record it for a moment, and waits until it is in Drive. */
  async function record(meeting: { id: string }, starter: Headers, others: Headers[]) {
    const { call } = await ok("meet.session.create", { meeting: meeting.id }, ada);
    const joined = await ok("rtc.call.join", { call: call.id }, ada);
    const client = await signalingClient(t, port, ada, { callId: call.id, endpointId: joined.endpoint, mediaEpoch: joined.call.mediaEpoch });
    await client.ok("session.open", { grant: joined.grant });
    const transports = await client.transports(device(opus, vp8));
    await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) });
    for (const who of others) assert.equal((await ok("rtc.call.join", { call: call.id }, who)).admission?.outcome ?? "admit", "admit");
    const id = (await ok("recording.recording.start", { call: call.id }, starter)).recording.id as string;
    await eventually(() => ok("recording.call.get", { call: call.id }, starter), (status) => status.recording?.state === "recording", "recording");
    await wait(300);
    await ok("recording.recording.stop", { call: call.id }, starter);
    const filed = await eventually(async () => (await view(id, ada)).body as RecordingView, (found) => !!found.drive, "the recording reaches Drive");
    await ok("rtc.call.end", { call: call.id }, ada);
    return filed;
  }

  const now = Date.now();
  const { meeting } = await ok("meet.meeting.create", { title: "Design review", timeZone: "Europe/Paris", start: now - 60_000, end: now + 3_600_000, invitees: ["bob", "cho"], cohosts: ["eve"], access: "trusted", guests: true }, ada);
  const filed = await record(meeting, eve, [eve, bob, cho, dee]);

  // The organizer finds it in their Drive, in Meet Recordings, and owns it.
  assert.ok(["ready", "partial"].includes(filed.state), filed.state);
  assert.equal((await app.database.recordings.get("default", filed.id))?.originTimeZone, "Europe/Paris");
  assert.deepEqual(filed.drive, { file: filed.id, owner: "ada", scheduled: true });
  assert.deepEqual(filed.you, { role: "owner", read: true, export: true, share: true, delete: true });
  const files = await ok("drive.file.list", {}, ada) as { id: string; name: string; kind: string; parentId: string | null; mine: boolean }[];
  const folder = files.find((entry) => entry.kind === "folder" && entry.name === "Meet Recordings");
  assert.ok(folder && folder.parentId === null && folder.mine, JSON.stringify(files));
  const entry = files.find((candidate) => candidate.id === filed.drive!.file);
  assert.deepEqual([entry?.kind, entry?.parentId, entry?.mine], ["recording", folder!.id, true]);
  assert.match(entry!.name, /^Design review \(\d{4}-\d{2}-\d{2} \d{2}:\d{2} (GMT|UTC)[^)]*\)$/);
  assert.equal((await play(filed, ada)).status, 200);
  // The organizer and the one who started it are told where it is.
  for (const who of [ada, eve]) {
    const told = (await ok("notifications.notification.list", { app: "recording" }, who)).notifications as { title: string; link?: string }[];
    assert.equal(told.length, 1, JSON.stringify(told));
    assert.match(told[0].title, /Design review/);
    assert.equal(told[0].link, `/#/file/${filed.drive!.file}`);
  }
  const announced = await app.database.work.outbox.list({ workspace: "default", type: "recording.recording.filed", limit: 10 });
  assert.deepEqual(announced.map((event) => (event.data as { owner: string; scheduled: boolean; shared: number })).map(({ owner, scheduled, shared }) => [owner, scheduled, shared]), [["ada", true, 2]]);

  // Whoever started it keeps access as an editor; an invited colleague plays it, over HTTP and MCP, and finds it shared with them in Drive.
  assert.deepEqual((await view(filed.id, eve)).body.you, { role: "editor", read: true, export: true, share: true, delete: false });
  assert.equal((await view(filed.id, bob)).status, 200);
  assert.equal((await view(filed.id, bob)).body.you.role, "viewer");
  assert.equal((await play(filed, bob)).status, 200);
  assert.equal(JSON.parse((await tool("recording.recording.get", { recording: filed.id }, bob)).content[0].text).id, filed.id);
  const shared = (await ok("drive.file.list", {}, bob) as { id: string; role: string; mine: boolean }[]).find((candidate) => candidate.id === filed.drive!.file);
  assert.deepEqual([shared?.role, shared?.mine], ["viewer", false]);
  assert.deepEqual((await ok("recording.recording.list", { origin: { type: "meet.meeting", id: meeting.id } }, bob)).recordings.map((found: RecordingView) => found.id), [filed.id]);
  // A viewer deletes nothing, and shares only as the file's settings let a viewer.
  assert.equal((await app.capability("recording.recording.delete", { recording: filed.id }, bob)).status, 403);

  // An invited guest from outside the organization, and a colleague who joined without an invitation, get nothing.
  for (const who of [cho, dee]) {
    assert.equal((await view(filed.id, who)).status, 404);
    assert.equal((await play(filed, who)).status, 404);
    assert.equal((await tool("recording.recording.get", { recording: filed.id }, who)).isError, true);
    assert.deepEqual((await ok("recording.recording.list", { origin: { type: "meet.meeting", id: meeting.id } }, who)).recordings, []);
    assert.equal((await ok("drive.file.list", {}, who) as { id: string }[]).some((candidate) => candidate.id === filed.drive!.file), false);
  }

  // The same private media address is checked again as Drive access changes.
  const range = () => play(filed, { ...dee, range: "bytes=0-3" });
  const requestTool = await tool("drive.access.request", { id: filed.drive!.file, role: "viewer" }, dee);
  assert.ok(!requestTool.isError, JSON.stringify(requestTool.content));
  const request = JSON.parse(requestTool.content[0].text);
  assert.equal(request.state, "waiting");
  assert.equal((await ok("drive.access.request", { id: filed.drive!.file }, dee)).id, request.id);
  assert.equal((await view(filed.id, dee)).status, 404);
  assert.equal((await range()).status, 404);
  assert.equal((await app.capability("workspace.request.decide", { id: request.id, decision: "approve" }, dee)).status, 404);
  assert.equal((await ok("workspace.request.decide", { id: request.id, decision: "approve" }, ada)).state, "approved");
  assert.equal((await view(filed.id, dee)).body.you.role, "viewer");
  assert.equal((await range()).status, 206);
  assert.equal((await play(filed, cho)).status, 404);
  await ok("drive.access.revoke", { id: filed.drive!.file, subject: { kind: "user", id: "dee" } }, ada);
  assert.equal((await range()).status, 404);
  assert.equal((await tool("recording.recording.get", { recording: filed.id }, dee)).isError, true);

  // The owner can still share the recording explicitly after revoking the approved request.
  await ok("recording.recording.share", { recording: filed.id, user: "dee", role: "viewer" }, ada);
  assert.equal((await play(filed, dee)).status, 200);

  // Recorded outside the meeting's scheduled time, it is the organizer's alone, in the same Meet Recordings folder.
  const { meeting: later } = await ok("meet.meeting.create", { title: "Planning", start: now + 7_200_000, end: now + 10_800_000, invitees: ["bob"] }, ada);
  const outside = await record(later, ada, [bob]);
  assert.deepEqual(outside.drive, { file: outside.id, owner: "ada", scheduled: false });
  assert.equal((await view(outside.id, bob)).status, 404);
  assert.equal((await play(outside, bob)).status, 404);
  assert.equal((await tool("recording.recording.get", { recording: outside.id }, bob)).isError, true);
  const again = await ok("drive.file.list", {}, ada) as { id: string; name: string; kind: string; parentId: string | null }[];
  assert.equal(again.filter((candidate) => candidate.kind === "folder" && candidate.name === "Meet Recordings").length, 1);
  assert.equal(again.find((candidate) => candidate.id === outside.id)?.parentId, folder!.id);
});
