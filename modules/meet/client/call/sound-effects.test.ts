import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { InvitationView, ParticipantView } from "@open-workspace/core/call";
import { diffCallSoundEvents, shouldPlayRingback, type CallSnapshotLike } from "./sound-effects.ts";

function person(id: string, overrides: Partial<ParticipantView> = {}): ParticipantView {
  return {
    id,
    user: { id: `u-${id}`, name: `User ${id}` },
    role: "participant",
    admission: "admitted",
    endpoints: [],
    stopped: { audio: false, video: false, screen: false },
    ...overrides,
  };
}

function invite(state: InvitationView["state"] = "offered"): InvitationView {
  return {
    call: "c1",
    invitee: { id: "u-2", name: "Grace" },
    invitedBy: "u-1",
    state,
    offeredAt: 1,
    expiresAt: 1000,
  };
}

describe("meet sound-effects state transitions", () => {
  it("emits nothing on the initial snapshot", () => {
    const initial: CallSnapshotLike = { participants: [person("p1"), person("p2")], invitations: [] };
    assert.deepEqual(diffCallSoundEvents(undefined, initial, "p1", true), []);
  });

  it("detects peer join, peer leave, raised hand, and host-only lobby knock", () => {
    const base: CallSnapshotLike = { participants: [person("p1")], invitations: [] };
    const joined: CallSnapshotLike = { participants: [person("p1"), person("p2")], invitations: [] };
    assert.deepEqual(diffCallSoundEvents(base, joined, "p1", true), ["call-peer-join"]);

    const raised: CallSnapshotLike = { participants: [person("p1"), person("p2", { hand: 100 })], invitations: [] };
    assert.deepEqual(diffCallSoundEvents(joined, raised, "p1", false), ["call-hand"]);

    // Self raising hand should not chime.
    const selfRaised: CallSnapshotLike = { participants: [person("p1", { hand: 100 }), person("p2")], invitations: [] };
    assert.deepEqual(diffCallSoundEvents(joined, selfRaised, "p1", false), []);

    // Lobby knock chimes for hosts only.
    const knocked: CallSnapshotLike = { participants: [person("p1"), person("p2"), person("p3", { admission: "waiting" })], invitations: [] };
    assert.deepEqual(diffCallSoundEvents(joined, knocked, "p1", true), ["call-knock"]);
    assert.deepEqual(diffCallSoundEvents(joined, knocked, "p1", false), []);

    // Peer leaving.
    const left: CallSnapshotLike = { participants: [person("p1")], invitations: [] };
    assert.deepEqual(diffCallSoundEvents(joined, left, "p1", true), ["call-peer-leave"]);
  });

  it("suppresses peer join/leave chimes in large meetings over 10 participants", () => {
    const ten = Array.from({ length: 10 }, (_, i) => person(`p${i + 1}`));
    const eleven = [...ten, person("p11")];
    assert.deepEqual(diffCallSoundEvents({ participants: ten, invitations: [] }, { participants: eleven, invitations: [] }, "p1", true), []);
    assert.deepEqual(diffCallSoundEvents({ participants: eleven, invitations: [] }, { participants: ten, invitations: [] }, "p1", true), []);
  });

  it("plays outgoing ringback only for active direct/Chat calls while waiting for an offered invitee", () => {
    const ringing: CallSnapshotLike = { participants: [person("p1")], invitations: [invite("offered")] };
    assert.equal(shouldPlayRingback("call", ringing, true), true);
    assert.equal(shouldPlayRingback("meeting", ringing, true), false);
    assert.equal(shouldPlayRingback("call", ringing, false), false);

    const answered: CallSnapshotLike = { participants: [person("p1"), person("p2")], invitations: [invite("accepted")] };
    assert.equal(shouldPlayRingback("call", answered, true), false);

    const declined: CallSnapshotLike = { participants: [person("p1")], invitations: [invite("declined")] };
    assert.equal(shouldPlayRingback("call", declined, true), false);
  });
});
