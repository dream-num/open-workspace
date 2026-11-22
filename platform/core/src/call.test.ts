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
