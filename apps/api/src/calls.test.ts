import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { JoinAnswer } from "@open-workspace/core/call";
import { compose } from "./server.ts";
import { accountsServer } from "./testing.ts";
import { readConfig } from "@open-workspace/server-core/config";

/*
 * Calls, Meet and recordings through the workspace server's ways in (R1, R2): each capability over HTTP and MCP, as
 * the page and programs call them, with people of different roles in one organization. The media service is not
 * needed here: without it a call still rings, admits and ends, and says it carries no media.
 */

type Body = Record<string, any>;

/** A stand-in for the recorder service (services/recorder, R5): it answers starts and stops, and keeps what it was told. */
async function recorderStub() {
  const told: { path: string; signed: boolean; body: Body }[] = [];
  const server = createServer(async (request: IncomingMessage, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    told.push({ path: request.url ?? "", signed: typeof request.headers["x-recorder-signature"] === "string", body: JSON.parse(text || "{}") });
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ state: request.url?.endsWith("/stop") ? "finalizing" : "recording" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, told, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("R2: a meeting is made and held; a member comes in, a guest waits and a host lets them in over MCP; leaving is not ending", async (context) => {
  const { capability, mcp, person, app } = await accountsServer(context);
  const ada = await person("ada", "owner"), grace = await person("grace", "member"), gus = await person("gus", "guest");
  const adaApp = await app("Ada's assistant", ada);

  const made = await capability("meet.meeting.create", { title: "Weekly" }, ada);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const meeting = made.body.meeting as Body;
  assert.match(meeting.code, /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  assert.equal(meeting.access, "trusted", "Google Meet's default for an organization");
  assert.equal(meeting.you, "host");

  // Joining by the code starts this time's call; Ada hosts it because the meeting is hers.
  const adaJoin = (await capability("meet.session.join", { code: meeting.code }, ada)).body.join as JoinAnswer;
  assert.deepEqual([adaJoin.admission.outcome, adaJoin.admission.role], ["admit", "host"]);
  assert.equal(adaJoin.media.state, "not_configured", "no media service: said, not faked");
  assert.ok(adaJoin.grant && adaJoin.endpoint);
  const graceJoin = (await capability("meet.session.join", { code: `https://example.com/#/meet/${meeting.code}` }, grace)).body.join as JoinAnswer;
  assert.deepEqual([graceJoin.admission.outcome, graceJoin.admission.role, graceJoin.call.id], ["admit", "participant", adaJoin.call.id]);
  const gusJoin = (await capability("meet.session.join", { code: meeting.code }, gus)).body.join as JoinAnswer;
  assert.equal(gusJoin.admission.outcome, "wait");
  assert.equal(gusJoin.grant, undefined);

  // A participant does not admit; the host does, here through an app over MCP.
  const refused = await capability("rtc.participant.admit", { call: adaJoin.call.id, participant: gusJoin.participant, admit: true }, grace);
  assert.deepEqual([refused.status, refused.body.code], [403, "forbidden"]);
  const admitted = (await mcp("tools/call", { name: "rtc_participant_admit", arguments: { call: adaJoin.call.id, participant: gusJoin.participant, admit: true } }, adaApp.headers)).body.result;
  assert.ok(!admitted.isError, admitted.content?.[0]?.text);
  assert.equal(JSON.parse(admitted.content[0].text).participant.admission, "admitted");
  assert.equal(((await capability("meet.session.join", { code: meeting.code }, gus)).body.join as JoinAnswer).admission.outcome, "admit");

  // The chat of the call is the call's: Grace writes, Gus reads it, nobody outside does.
  assert.equal((await capability("meet.message.post", { call: adaJoin.call.id, text: "Hello all" }, grace)).status, 200);
  assert.deepEqual(((await capability("meet.message.list", { call: adaJoin.call.id }, gus)).body.messages as Body[]).map((message) => message.text), ["Hello all"]);
  const alan = await person("alan", "member");
  assert.equal((await capability("meet.message.list", { call: adaJoin.call.id }, alan)).status, 404);

  // Grace leaves and the meeting goes on; she cannot end it for everyone, Ada can.
  assert.equal((await capability("rtc.call.end", { call: adaJoin.call.id }, grace)).status, 403);
  assert.equal((await capability("rtc.call.leave", { call: adaJoin.call.id }, grace)).body.call.state, "active");
  const ended = (await mcp("tools/call", { name: "rtc_call_end", arguments: { call: adaJoin.call.id } }, adaApp.headers)).body.result;
  assert.equal(JSON.parse(ended.content[0].text).call.state, "ended");
  // The meeting is the business object; each time it is held is a call of its own (RAT-05).
  const again = (await capability("meet.session.join", { meeting: meeting.id }, ada)).body.join as JoinAnswer;
  assert.notEqual(again.call.id, adaJoin.call.id);
  const sessions = (await capability("meet.session.list", { meeting: meeting.id }, ada)).body.calls as Body[];
  assert.deepEqual(sessions.map((call) => call.id), [again.call.id, adaJoin.call.id]);
});

test("RAT-05: a guest who joins by the link gets nothing of the host's files, and a meeting that keeps guests out refuses them", async (context) => {
  const { capability, person, call } = await accountsServer(context);
  const ada = await person("ada", "owner"), gus = await person("gus", "guest");
  const file = (await call("POST", "/workspace-api/files", { kind: "doc", name: "Agenda", parentId: null }, ada)).body as Body;
  const meeting = (await capability("meet.meeting.create", { title: "Review", recurrence: "FREQ=WEEKLY;BYDAY=MO" }, ada)).body.meeting as Body;
  const host = (await capability("meet.session.join", { code: meeting.code }, ada)).body.join as JoinAnswer;
  const waiting = (await capability("meet.session.join", { code: meeting.code }, gus)).body.join as JoinAnswer;
  await capability("rtc.participant.admit", { call: host.call.id, participant: waiting.participant, admit: true }, ada);
  assert.equal(((await capability("meet.session.join", { code: meeting.code }, gus)).body.join as JoinAnswer).admission.outcome, "admit");
  // Being let into the meeting gives no access to anything else of the host's.
  assert.equal((await call("GET", `/workspace-api/files/${file.id}/content`, undefined, gus)).status, 404);
  assert.equal((await capability("meet.meeting.get", { meeting: meeting.id }, gus)).status, 404, "by its id, only the people it names see it");
  // Guests turned off: the guest in the call is removed at once (RTC-025), and asking again is refused.
  assert.equal((await capability("meet.meeting.update", { meeting: meeting.id, guests: false }, ada)).status, 200);
  const snapshot = (await capability("rtc.call.get", { call: host.call.id }, ada)).body as Body;
  assert.equal(snapshot.participants.find((entry: Body) => entry.user.id === "gus"), undefined);
  const refused = await capability("meet.session.join", { code: meeting.code }, gus);
  assert.deepEqual([refused.status, refused.body.code], [403, "forbidden"]);
});

test("RAT-03 and RAT-04 over HTTP and MCP: a call from Meet's Calls rings, is answered on one device, declined, and only those rung join", async (context) => {
  const { capability, mcp, person, app } = await accountsServer(context);
  const ada = await person("ada", "owner"), grace = await person("grace", "member"), alan = await person("alan", "member"), hedy = await person("hedy", "member");
  const graceApp = await app("Grace's phone", grace);
  const direct = (await capability("meet.call.start", { users: ["grace"] }, ada)).body.call as Body;
  assert.deepEqual([direct.mode, direct.state], ["direct", "ringing"]);
  const ringing = (await mcp("tools/call", { name: "rtc_call_ringing", arguments: {} }, graceApp.headers)).body.result;
  assert.deepEqual(JSON.parse(ringing.content[0].text).invitations.map((entry: Body) => entry.call), [direct.id]);
  assert.equal((await capability("rtc.call.join", { call: direct.id }, alan)).status, 403, "Alan was not rung");
  assert.equal((await capability("rtc.call.get", { call: direct.id }, alan)).status, 404, "and learns nothing of the call");
  const declined = (await capability("rtc.call.answer", { call: direct.id, accept: false }, grace)).body as Body;
  assert.equal(declined.call.state, "ended");

  const group = (await capability("meet.call.start", { users: ["grace", "alan", "hedy"] }, ada)).body.call as Body;
  assert.equal(group.mode, "group");
  await capability("rtc.call.join", { call: group.id }, ada);
  await capability("rtc.call.answer", { call: group.id, accept: false }, hedy);
  const answered = (await mcp("tools/call", { name: "rtc_call_answer", arguments: { call: group.id, accept: true, clientKind: "android" } }, graceApp.headers)).body.result;
  assert.equal(JSON.parse(answered.content[0].text).admission.outcome, "admit");
  assert.equal((await capability("rtc.call.answer", { call: group.id, accept: true }, grace)).status, 409, "a second device of Grace's is told she answered");
  assert.equal((await capability("rtc.call.leave", { call: group.id }, ada)).body.call.state, "active", "the starter leaves, the others go on");
  const after = (await capability("rtc.call.get", { call: group.id }, grace)).body as Body;
  assert.deepEqual(Object.fromEntries(after.invitations.map((entry: Body) => [entry.invitee.id, entry.state])), { grace: "accepted", alan: "offered", hedy: "declined" });
  assert.ok(!after.participants.some((entry: Body) => entry.user.id === "hedy"));
  assert.deepEqual(((await capability("rtc.call.list", {}, alan)).body.calls as Body[]).map((call) => call.id), [group.id]);
});

test("RAT-12: a participant asks to record, download or share someone else's recording: each is refused as its own act, and audited", async (context) => {
  const recorder = await recorderStub();
  context.after(recorder.close);
  const { capability, person } = await accountsServer(context, { WORKSPACE_RECORDING_URL: recorder.url, WORKSPACE_RECORDING_SECRET: "a-secret-for-tests" });
  const ada = await person("ada", "owner"), grace = await person("grace", "member");
  const meeting = (await capability("meet.meeting.create", { title: "Board" }, ada)).body.meeting as Body;
  const call = ((await capability("meet.session.join", { code: meeting.code }, ada)).body.join as JoinAnswer).call.id;
  await capability("meet.session.join", { code: meeting.code }, grace);

  const start = await capability("recording.recording.start", { call }, grace);
  assert.deepEqual([start.status, start.body.code], [403, "forbidden"], "recording is a host's act");
  const started = await capability("recording.recording.start", { call }, ada);
  assert.equal(started.status, 200, JSON.stringify(started.body));
  const recording = started.body.recording as Body;
  assert.equal(recording.state, "recording");
  assert.deepEqual(recorder.told.map((entry) => [entry.path, entry.signed]), [["/v1/recordings", true]]);
  assert.equal((await capability("recording.recording.start", { call }, ada)).body.recording.id, recording.id, "started twice, it is one recording");

  // Grace sees that the call is recorded, and reaches nothing of the recording.
  const seen = (await capability("recording.recording.list", { call }, grace)).body.recordings as Body[];
  assert.deepEqual(seen.map((entry) => [entry.state, entry.allowed]), [["recording", { read: false, export: false, share: false, transcribe: false }]]);
  const exported = await capability("recording.recording.export", { recording: recording.id }, grace);
  assert.deepEqual([exported.status, exported.body.code], [403, "forbidden"]);
  const shared = await capability("recording.recording.share", { recording: recording.id, user: "grace", role: "manager" }, grace);
  assert.deepEqual([shared.status, shared.body.code], [403, "forbidden"]);
  const stopped = await capability("recording.recording.stop", { recording: recording.id }, grace);
  assert.deepEqual([stopped.status, stopped.body.code], [403, "forbidden"]);

  // Its owner shares it to be read: reading is not downloading.
  await capability("recording.recording.share", { recording: recording.id, user: "grace", role: "viewer" }, ada);
  assert.deepEqual((await capability("recording.recording.get", { recording: recording.id }, grace)).body.recording.allowed, { read: true, export: false, share: false, transcribe: false });
  assert.equal((await capability("recording.recording.export", { recording: recording.id }, grace)).status, 403);
  assert.equal((await capability("recording.recording.stop", { recording: recording.id }, ada)).body.recording.state, "finalizing");

  // Each refusal is in the audit log, as its own act, with who asked.
  const audit = (await capability("admin.audit.list", { actor: "grace" }, ada)).body as Body[];
  const refusedActs = audit.filter((entry) => entry.outcome === "forbidden").map((entry) => entry.capability).sort();
  assert.deepEqual(refusedActs, ["recording.recording.export", "recording.recording.export", "recording.recording.share", "recording.recording.start", "recording.recording.stop"]);
});

test("RAT-36: a deployment without recording has no recording capabilities, and Meet still holds meetings; RTC without Meet runs alone", async (context) => {
  const { capability, person, call } = await accountsServer(context, { WORKSPACE_MODULES: "files,admin,organization,authorization,localization,rtc,meet" });
  const ada = await person("ada", "owner");
  const catalog = (await call("GET", "/workspace-api/capabilities", undefined, ada)).body as Body[];
  assert.ok(catalog.some((entry) => entry.id === "meet.session.join"));
  assert.ok(!catalog.some((entry) => entry.id.startsWith("recording.")), "recording left out: none of its capabilities");
  const meeting = (await capability("meet.meeting.create", {}, ada)).body.meeting as Body;
  assert.equal(((await capability("meet.session.join", { code: meeting.code }, ada)).body.join as JoinAnswer).admission.outcome, "admit");
  const status = (await call("GET", "/workspace-api/server", undefined, ada)).body as Body;
  assert.ok(status.modules.rtc && status.modules.meet && !status.modules.recording);

  // Meet needs RTC: a deployment that asks for Meet without it does not start, and says why.
  const data = mkdtempSync(join(tmpdir(), "workspace-calls-"));
  context.after(() => rmSync(data, { recursive: true, force: true }));
  await assert.rejects(compose(readConfig({ WORKSPACE_DATA: data, WORKSPACE_MODULES: "files,admin,organization,authorization,localization,meet", WORKSPACE_WORKER: "off" })), /calls/);
  // Without Meet, RTC runs and offers its own capabilities only.
  const alone = await accountsServer(context, { WORKSPACE_MODULES: "files,admin,organization,authorization,localization,rtc" });
  const bob = await alone.person("bob", "owner");
  const ids = ((await alone.call("GET", "/workspace-api/capabilities", undefined, bob)).body as Body[]).map((entry) => entry.id);
  assert.ok(ids.includes("rtc.call.list") && !ids.some((id) => id.startsWith("meet.")));
});

test("every capability of calls, Meet and recording is served over MCP as over HTTP, and the channels left out say why", async (context) => {
  const recorder = await recorderStub();
  context.after(recorder.close);
  const { capability, mcp, person, app, call } = await accountsServer(context, { WORKSPACE_RECORDING_URL: recorder.url, WORKSPACE_RECORDING_SECRET: "a-secret-for-tests" });
  const ada = await person("ada", "owner"), grace = await person("grace", "member");
  const adaApp = (await app("Ada's assistant", ada)).headers, graceApp = (await app("Grace's assistant", grace)).headers;
  const tool = async (name: string, args: object, headers = adaApp) => {
    const result = (await mcp("tools/call", { name, arguments: args }, headers)).body.result;
    assert.ok(!result.isError, `${name}: ${result.content?.[0]?.text}`);
    return JSON.parse(result.content[0].text);
  };
  const meeting = (await tool("meet_meeting_create", { title: "Planning", access: "open" })).meeting;
  assert.equal((await tool("meet_meeting_get", { code: meeting.code }, graceApp)).meeting.id, meeting.id);
  assert.deepEqual((await tool("meet_meeting_list", {})).meetings.map((entry: Body) => entry.id), [meeting.id]);
  assert.equal((await tool("meet_meeting_update", { meeting: meeting.id, title: "Planning 2027", cohosts: ["grace"] })).meeting.title, "Planning 2027");
  const session = (await tool("meet_session_create", { meeting: meeting.id })).call;
  const joined = (await tool("meet_session_join", { code: meeting.code }, graceApp)).join;
  assert.deepEqual([joined.call.id, joined.admission.role], [session.id, "cohost"]);
  await tool("rtc_call_join", { call: session.id });
  assert.equal((await tool("meet_session_list", { meeting: meeting.id })).calls[0].id, session.id);
  await tool("meet_message_post", { call: session.id, text: "Agenda first" });
  assert.equal((await tool("meet_message_list", { call: session.id }, graceApp)).messages[0].text, "Agenda first");
  assert.equal((await tool("rtc_participant_hand", { call: session.id, raised: true }, graceApp)).participant.hand > 0, true);
  assert.equal((await tool("rtc_call_update", { call: session.id, locked: true, publish: { screen: "hosts" } })).call.policy.locked, true);
  const alan = await person("alan", "member");
  assert.equal((await tool("rtc_call_invite", { call: session.id, users: ["alan"] })).invitations[0].invitee.id, "alan");
  assert.equal(((await capability("rtc.call.answer", { call: session.id, accept: true }, alan)).body as JoinAnswer).admission.outcome, "admit", "an invitee comes into a locked call");
  const graceInCall = (await tool("rtc_call_get", { call: session.id })).participants.find((entry: Body) => entry.user.id === "grace");
  assert.deepEqual((await tool("rtc_participant_restrict", { call: session.id, participant: graceInCall.id, stop: ["video"] })).participant.stopped, { audio: false, video: true, screen: false });
  const recording = (await tool("recording_recording_start", { call: session.id })).recording;
  assert.equal((await tool("recording_recording_list", { call: session.id }, graceApp)).recordings[0].id, recording.id);
  assert.equal((await tool("recording_recording_get", { recording: recording.id })).recording.allowed.share, true);
  assert.equal((await tool("recording_recording_share", { recording: recording.id, user: "grace", role: "editor" })).recording.id, recording.id);
  const exported = (await mcp("tools/call", { name: "recording_recording_export", arguments: { recording: recording.id } }, graceApp)).body.result;
  assert.match(exported.content[0].text, /exported once it is ready/, "an editor may export; it is not ready yet");
  assert.equal((await tool("recording_recording_stop", { recording: recording.id })).recording.state, "finalizing");
  assert.equal((await tool("rtc_participant_remove", { call: session.id, participant: graceInCall.id })).participant.admission, "removed");
  assert.equal((await tool("rtc_call_list", {})).calls[0].id, session.id);
  assert.equal((await tool("meet_call_start", { users: ["alan"] })).call.mode, "direct");
  assert.equal((await tool("rtc_call_leave", { call: session.id })).call.id, session.id);

  // The catalog says why each channel a capability leaves out is left out.
  const catalog = (await call("GET", "/workspace-api/capabilities", undefined, ada)).body as { id: string; channels: string[]; leftOut?: Record<string, string> }[];
  for (const entry of catalog.filter((item) => /^(rtc|meet|recording)\./.test(item.id))) {
    for (const channel of ["http", "mcp", "cli", "automation"].filter((name) => !entry.channels.includes(name))) {
      assert.ok((entry.leftOut?.[channel] ?? "").length >= 30, `${entry.id} says why it leaves out ${channel}`);
    }
  }
  // The deployment's check is administration: Ada administers the organization, and the deployment is not hers.
  assert.equal((await capability("rtc.deployment.check", {}, ada)).status, 403);
});

test("the deployment's check says what calls need: no media service and no TURN server here, each with what to set", async (context) => {
  const { capability, person, database } = await accountsServer(context, { WORKSPACE_RTC_TURN_URLS: "stun:127.0.0.1:9" });
  const hedy = await person("hedy", "owner");
  await database.accounts.addAdministrator("hedy@example.com", Date.now());
  await database.accounts.claimAdministrator("hedy@example.com", "hedy");
  const checked = await capability("rtc.deployment.check", {}, hedy);
  assert.equal(checked.status, 200, JSON.stringify(checked.body));
  const byId = Object.fromEntries((checked.body.checks as Body[]).map((entry) => [entry.id, entry]));
  assert.equal(byId.media.state, "not_configured");
  assert.match(byId.media.message, /WORKSPACE_RTC_MEDIA_URL/);
  assert.equal(byId["turn.tcp"].state, "warning", "no TURN over TCP or TLS: networks that allow only web traffic carry no media");
  assert.equal(byId["ice:stun:127.0.0.1:9"].state, "failed");
});
