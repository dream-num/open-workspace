import assert from "node:assert/strict";
import { test } from "node:test";
import {
  actionsOf, admissionTransitions, artifactAllows, artifactRole, callAllows, callTransitions, defaultCallPolicy, invitationTransitions, isEnd,
  mayMove, mayRecord, meetingCodeOf, readSignalingRequest, SIGNALING_LIMITS, type ArtifactAccess,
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

test("a signaling request is read by its schema: version, ids, method, operation, size (RTC-029)", () => {
  const good = { version: 1, requestId: "r1", operationId: "o1", callId: "c1", endpointId: "e1", mediaEpoch: 2, method: "transport.create", payload: { direction: "send" } };
  assert.deepEqual(readSignalingRequest(JSON.stringify(good)), { request: good });
  const refused = (value: unknown) => { const read = readSignalingRequest(typeof value === "string" ? value : JSON.stringify(value)); return "problem" in read ? read : assert.fail("accepted"); };
  assert.equal(refused({ ...good, version: 2 }).code, "unsupported");
  assert.equal(refused({ ...good, method: "worker.dump" }).code, "unsupported");
  assert.match(refused({ ...good, operationId: undefined }).problem, /operationId/);
  assert.equal(refused({ ...good, userId: "grace" }).code, "invalid_input", "a field the protocol does not have is refused, a user id among them");
  assert.equal(refused({ ...good, mediaEpoch: -1 }).code, "invalid_input");
  assert.equal(refused("x".repeat(SIGNALING_LIMITS.bytes + 1)).code, "invalid_input");
  assert.equal(refused({ ...good, requestId: undefined }).requestId, undefined);
});

test("a meeting code is found in what a person types or pastes", () => {
  assert.equal(meetingCodeOf("abc-defg-hij"), "abc-defg-hij");
  assert.equal(meetingCodeOf(" ABCDEFGHIJ "), "abc-defg-hij");
  assert.equal(meetingCodeOf("https://workspace.example.com/#/meet/abc-defg-hij"), "abc-defg-hij");
  assert.equal(meetingCodeOf("abc-defg-hi1"), undefined);
  assert.equal(meetingCodeOf("hello"), undefined);
});
