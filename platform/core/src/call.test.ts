import assert from "node:assert/strict";
import { test } from "node:test";
import {
  actionsOf, admissionTransitions, artifactAllows, artifactRole, callAllows, callTransitions, defaultCallPolicy, invitationTransitions, isEnd,
  mayMove, mayRecord, type ArtifactAccess,
} from "./call.ts";

test("a call, an invitation and an admission move only along their state machines (RTC-017)", () => {
  assert.equal(mayMove(callTransitions, "ringing", "active"), true);
  assert.equal(mayMove(callTransitions, "ended", "active"), false);
  assert.equal(mayMove(callTransitions, "active", "ringing"), false);
  assert.equal(isEnd(callTransitions, "failed"), true);
  // An invitation is answered once: declined stays declined, and it never ends the call by itself.
  assert.equal(mayMove(invitationTransitions, "offered", "declined"), true);
  assert.equal(mayMove(invitationTransitions, "declined", "accepted"), false);
  assert.equal(mayMove(admissionTransitions, "removed", "admitted"), false, "someone removed asks again, and waits");
  assert.equal(mayMove(admissionTransitions, "removed", "waiting"), true);
});

test("hosts run the call, a participant publishes by its rules, a guest neither invites nor manages (section 5.1)", () => {
  assert.equal(callAllows("cohost", "call.end"), true);
  assert.equal(callAllows("participant", "call.end"), false, "leaving and ending for everyone are different acts");
  assert.equal(callAllows("participant", "call.remove"), false);
  assert.equal(callAllows("participant", "media.publishAudio"), true);
  const hostsOnly = { ...defaultCallPolicy, publish: { ...defaultCallPolicy.publish, screen: "hosts" as const } };
  assert.equal(callAllows("participant", "media.publishScreen", hostsOnly), false);
  assert.equal(callAllows("host", "media.publishScreen", hostsOnly), true);
  assert.equal(callAllows("guest", "call.invite"), false);
  assert.deepEqual(actionsOf("guest").filter((action) => action.startsWith("call.")), ["call.join"]);
});

test("an artifact is reached by its owner and its grants, and by no role of the call or the organization (RTC-027, RAT-12)", () => {
  const access: ArtifactAccess = { owner: "hedy", grants: [{ user: "ada", role: "editor", grantedBy: "hedy", grantedAt: 1 }, { user: "ada", role: "viewer", grantedBy: "hedy", grantedAt: 2 }] };
  assert.equal(artifactRole(access, "ada"), "editor", "the highest grant counts");
  assert.equal(artifactAllows(access, "hedy", "recording.share"), true);
  assert.equal(artifactAllows(access, "ada", "recording.export"), true);
  assert.equal(artifactAllows(access, "ada", "recording.share"), false);
  for (const action of ["recording.read", "recording.export", "recording.share", "transcript.create", "minutes.share"] as const) {
    assert.equal(artifactAllows(access, "grace", action), false, `${action} by someone with no grant`);
  }
  assert.equal(artifactAllows(access, "hedy", "recording.start"), false, "starting is an act on the call, not on the artifact");
  assert.equal(mayRecord("participant", true), false);
  assert.equal(mayRecord("host", false), false, "where the organization lets nobody record, not even a host");
  assert.equal(mayRecord("cohost", true), true);
});

test("wire schemas require scoped bindings and preserve the source of each independent artifact", async () => {
  const { Ajv } = await import("ajv");
  const { joinGrantSchema, mediaObjectBindingSchema, participantViewSchema } = await import("./call.ts");
  const { recordingSchema, transcriptSchema, summarySchema } = await import("./call-artifacts.ts");
  const ajv = new Ajv();
  const grant = { v: 1, aud: "rtc.signaling", org: "ws", call: "c", participant: "p", endpoint: "e", sub: "u",
    actions: ["media.subscribe"], iat: 100, exp: 160, jti: "g", policy: 2, epoch: 3 };
  assert.equal(ajv.validate(joinGrantSchema, grant), true);
  assert.equal(ajv.validate(joinGrantSchema, { ...grant, aud: "recorder" }), false);
  assert.equal(ajv.validate(joinGrantSchema, { ...grant, actions: ["recording.start"] }), false);
  assert.equal(ajv.validate(mediaObjectBindingSchema, { workspace: "ws", call: "c", endpoint: "e", epoch: 1, kind: "producer", active: true }), true);
  assert.equal(ajv.validate(participantViewSchema, { id: "p", user: {}, role: "host", admission: "admitted", endpoints: [], stopped: {} }), false);
  const recording = { id: "r", callId: "c", mode: "composed", state: "finalizing", timeline: { startedAt: 0, gaps: [] }, revision: 1 };
  assert.equal(ajv.validate(recordingSchema, recording), true);
  assert.equal(ajv.validate(recordingSchema, { ...recording, state: "cancelled" }), false);
  const recordingRef = { workspace: "ws", type: "recording.recording", id: "r" };
  const transcript = { id: "t", recordingRef, sourceRevision: 1, state: "partial", language: "en", revision: 1, segments: [] };
  assert.equal(ajv.validate(transcriptSchema, transcript), true);
  assert.equal(ajv.validate(transcriptSchema, { ...transcript, recordingRef: { id: "r" } }), false);
  const liveTranscript = { id: "t2", source: "live", liveSource: { call: "c", origin: { type: "meet.meeting", id: "m" }, owner: "ada", delegation: "d1", startedAt: 100 }, sourceRevision: 1, state: "ready", language: "en", revision: 1, segments: [] };
  assert.equal(ajv.validate(transcriptSchema, liveTranscript), true);
  assert.equal(ajv.validate(transcriptSchema, { id: "t3", sourceRevision: 1, state: "ready", language: "en", revision: 1, segments: [] }), false);
  const summary = { id: "s", transcriptRef: { ...recordingRef, type: "transcription.transcript", id: "t" }, sourceRevision: 1, revision: 1, state: "ready",
    structuredResult: [{ kind: "action", text: "Report the result", evidence: [{ transcriptRevision: 1, segmentId: "seg", startMs: 0, endMs: 15 }] }] };
  assert.equal(ajv.validate(summarySchema, summary), true);
  const point = summary.structuredResult[0];
  const withSuggestion = (suggestedDue: unknown) => ({ ...summary, structuredResult: [{ ...point, suggestedDue }] });
  assert.equal(ajv.validate(summarySchema, withSuggestion({ phrase: "tomorrow", segmentId: "seg", date: "2026-01-03" })), true);
  assert.equal(ajv.validate(summarySchema, withSuggestion({ phrase: "when ready", segmentId: "seg" })), true);
  assert.equal(ajv.validate(summarySchema, withSuggestion({ phrase: "tomorrow", date: "2026-01-03" })), false);
  assert.equal(ajv.validate(summarySchema, { ...summary, structuredResult: [{ kind: "action", text: "Report the result", evidence: [] }] }), false);
});

test("permission decisions refuse unknown roles and actions from a different wire version", () => {
  const access = { owner: "owner", grants: [{ user: "reader", role: "viewer", grantedBy: "owner", grantedAt: 1 }] } as ArtifactAccess;
  const unknown = JSON.parse('"future.action"');
  for (const action of [unknown, JSON.parse('"constructor"'), JSON.parse('"__proto__"')]) {
    assert.equal(artifactAllows(access, "owner", action), false);
    assert.equal(artifactAllows(access, "reader", action), false);
    assert.equal(callAllows("host", action), false);
  }
  assert.equal(callAllows(unknown, "call.join"), false);
  assert.equal(artifactAllows({ owner: "owner", grants: [{ user: "reader", role: unknown, grantedBy: "owner", grantedAt: 1 }] }, "reader", "recording.read"), false);
});

test("control-plane sessions and leased media bindings retain distinct identities and revisions", async () => {
  const { Ajv } = await import("ajv");
  const { rtcRoomBindingSchema, endpointSessionSchema, participantSchema, callInvitationSchema, trackRefSchema } = await import("./call.ts");
  const ajv = new Ajv();
  const binding = { callId: "c", providerId: "media", nodeId: "n", roomHandle: "internal-room", mediaEpoch: 1, leaseExpiresAt: 1500 };
  const endpoint = { id: "e", clientKind: "page", mode: "publish", state: "connected", participantId: "p", deviceRef: "d", protocolVersion: 1, connectionEpoch: 2, publishSeat: true };
  const track = { id: "t", endpointId: "e", source: "camera", kind: "video", providerHandle: "internal-track", mediaEpoch: 2, state: "live" };
  assert.ok(ajv.validate(rtcRoomBindingSchema, binding));
  assert.equal(ajv.validate(rtcRoomBindingSchema, { ...binding, leaseExpiresAt: -1 }), false);
  assert.ok(ajv.validate(endpointSessionSchema, endpoint));
  assert.equal(ajv.validate(endpointSessionSchema, { ...endpoint, participantId: "" }), false);
  assert.ok(ajv.validate(trackRefSchema, track));
  assert.equal(ajv.validate(trackRefSchema, { ...track, source: "microphone" }), false);
  const member = { id: "p", user: { id: "u", name: "User" }, role: "participant", admission: "admitted", endpoints: [], stopped: { audio: false, video: false, screen: false }, callId: "c", permissionRevision: 2 };
  assert.ok(ajv.validate(participantSchema, member));
  assert.equal(ajv.validate(participantSchema, { ...member, permissionRevision: -1 }), false);
  assert.ok(ajv.validate(callInvitationSchema, { call: "c", invitee: member.user, invitedBy: "h", state: "offered", offeredAt: 1, expiresAt: 5, revision: 1 }));
});

test("a participant may be an agent, marked as one, and a call says when an agent listens (docs/design/agent-host.md, section 2)", async () => {
  const { Ajv } = await import("ajv");
  const { listeningStateSchema, participantKinds, participantViewSchema } = await import("./call.ts");
  const ajv = new Ajv();
  const participant = ajv.compile(participantViewSchema);
  const person = { id: "p1", user: { id: "ada", name: "Ada" }, role: "host", admission: "admitted", endpoints: [], stopped: { audio: false, video: false, screen: false } };
  assert.ok(participant(person), "a view without a kind is a person's, as before");
  const agent = { ...person, id: "p2", user: { id: "agent-ada", name: "Mochi · Ada's agent" }, role: "participant", kind: "agent", agent: { of: "ada", hosting: true, face: { shape: "cloud", color: "#1a73e8", eyes: "#ffffff" } } };
  assert.ok(participant(agent), JSON.stringify(participant.errors));
  assert.ok(participant({ ...agent, agent: { of: "ada", hosting: false } }));
  assert.equal(participant({ ...agent, kind: "robot" }), false);
  assert.equal(participant({ ...agent, agent: { hosting: true } }), false, "an agent names its person");
  assert.deepEqual([...participantKinds], ["person", "agent"]);
  const listening = ajv.compile(listeningStateSchema);
  assert.ok(listening({ participant: "p2", by: "ada", since: 1, notes: true }));
  assert.equal(listening({ participant: "p2", since: 1, notes: false }), false, "who turned hearing on is always said");
  assert.equal(listening({ participant: "p2", by: "ada", since: 1 }), false, "whether notes are taken is always said (AGH-114)");
  // The kind `agent` of an endpoint is shown and never taken: joining offers the devices' kinds alone (AGH-100).
  const { callInvitationCapabilities } = await import("./call-invitations.ts");
  const { callViewSchema, endpointViewSchema } = await import("./call.ts");
  assert.ok(ajv.validate(endpointViewSchema, { id: "e1", clientKind: "agent", mode: "publish", state: "connected" }));
  assert.equal(ajv.validate(callInvitationCapabilities.join.input, { call: "c", clientKind: "agent" }), false);
  assert.ok(ajv.validate(callInvitationCapabilities.join.input, { call: "c", clientKind: "page" }));
  assert.ok(ajv.compile(callViewSchema)({ id: "c", workspace: "w", origin: { type: "meet.meeting", id: "m" }, mode: "meeting", state: "active", createdBy: "ada", createdAt: 1,
    policy: { locked: false, publish: { audio: "everyone", video: "everyone", screen: "everyone" }, endsWithStarter: false }, policyRevision: 1, revision: 1, mediaEpoch: 1,
    listening: [{ participant: "p2", by: "ada", since: 1, notes: false }] }), "a call's view says who hears the room, before joining too (AGH-111)");
});
