import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultCallPolicy } from "@open-workspace/core/call";
import type { CallRecord, EndpointRecord, InvitationRecord, ParticipantRecord, RtcRepository, TrackRecord } from "./repository.ts";

/* What every store of the RTC module does, run against each (memory here, both databases in platform/database). */

export const callRecord = (id: string, change: Partial<CallRecord> = {}): CallRecord => ({
  id, workspace: "default", originType: "meet.meeting", originId: "m1", mode: "meeting", state: "active", title: "Weekly", createdBy: "ada", createdAt: 100,
  startedAt: 110, policy: defaultCallPolicy, policyRevision: 1, revision: 3, operationId: `op-${id}`, media: { provider: "mediasoup", node: "n1", room: "r1", epoch: 2, leaseUntil: 500 },
  ...change,
});
const participant = (id: string, change: Partial<ParticipantRecord> = {}): ParticipantRecord => ({
  id, workspace: "default", call: "c1", user: id.replace("p-", ""), name: "Ada", role: "host", admission: "admitted", source: "meeting.host", reason: "Holds the meeting",
  joinedAt: 120, hand: 130, stopped: { audio: true, video: false, screen: false }, revision: 2, ...change,
});
const invitation = (invitee: string, change: Partial<InvitationRecord> = {}): InvitationRecord => ({
  workspace: "default", call: "c1", invitee, inviteeName: invitee.toUpperCase(), invitedBy: "ada", state: "offered", offeredAt: 100, expiresAt: 145, ...change,
});
const endpoint = (id: string, change: Partial<EndpointRecord> = {}): EndpointRecord => ({
  id, workspace: "default", call: "c1", participant: "p-ada", user: "ada", clientKind: "page", mode: "publish", state: "connected", connectionEpoch: 1,
  createdAt: 120, seenAt: 125, ...change,
});
const track = (id: string, change: Partial<TrackRecord> = {}): TrackRecord => ({
  id, workspace: "default", call: "c1", endpoint: "e1", participant: "p-ada", source: "microphone", kind: "audio", handle: "h1", mediaEpoch: 2, state: "live", createdAt: 121, ...change,
});

export function rtcRepositoryContract(name: string, make: () => RtcRepository | Promise<RtcRepository>) {
  test(`${name}: calls are kept as given, found by their key, their origin and the people in them`, async () => {
    const store = await make();
    const bare: CallRecord = { id: "c2", workspace: "default", originType: "meet.call", originId: "x", mode: "direct", state: "ringing", createdBy: "ada", createdAt: 200, policy: defaultCallPolicy, policyRevision: 1, revision: 1, media: { epoch: 0 } };
    await store.putCall(callRecord("c1"));
    await store.putCall(bare);
    await store.putCall(callRecord("c3", { createdAt: 300, state: "ended", endedAt: 400, endReason: "ended", originId: "m1", workspace: "other" }));
    assert.deepEqual(await store.call("default", "c1"), callRecord("c1"));
    assert.deepEqual(await store.call("default", "c2"), bare);
    assert.equal(await store.call("other", "c1"), undefined, "a call is its organization's");
    assert.deepEqual((await store.callByOperation("default", "op-c1"))?.id, "c1");
    assert.equal(await store.callByOperation("other", "op-c1"), undefined);
    await store.putCall(callRecord("c4", { createdAt: 150 }));
    assert.deepEqual((await store.callsOf("default", "meet.meeting", "m1", 10)).map((call) => call.id), ["c4", "c1"]);
    assert.deepEqual((await store.unfinished(10)).map((call) => call.id), ["c1", "c4", "c2"]);
    await store.putCall({ ...callRecord("c1"), state: "ended", endedAt: 600, emptySince: 550, media: { epoch: 3 } });
    assert.deepEqual((await store.call("default", "c1"))?.media, { epoch: 3 });
    assert.equal((await store.call("default", "c1"))?.emptySince, 550);

    await store.putParticipant(participant("p-ada", { call: "c4" }));
    await store.putInvitation(invitation("grace", { call: "c2" }));
    assert.deepEqual((await store.callsWith("default", "ada", 10)).map((call) => call.id), ["c4"]);
    assert.deepEqual((await store.callsWith("default", "grace", 10)).map((call) => call.id), ["c2"]);
  });

  test(`${name}: invitations, participants, endpoints and tracks belong to their call, one participant per person`, async () => {
    const store = await make();
    await store.putCall(callRecord("c1"));
    await store.putInvitation(invitation("grace"));
    await store.putInvitation(invitation("alan", { offeredAt: 90 }));
    await store.putInvitation({ ...invitation("grace"), state: "accepted", answeredAt: 130, answeredEndpoint: "e2" });
    assert.deepEqual((await store.invitations("default", "c1")).map((entry) => [entry.invitee, entry.state]), [["alan", "offered"], ["grace", "accepted"]]);
    assert.deepEqual((await store.invitationsFor("default", "grace", ["accepted"]))[0], { ...invitation("grace"), state: "accepted", answeredAt: 130, answeredEndpoint: "e2" });
    assert.deepEqual(await store.invitationsFor("default", "grace", ["offered"]), []);

    const bare: ParticipantRecord = { id: "p-grace", workspace: "default", call: "c1", user: "grace", name: "Grace", role: "guest", admission: "waiting", source: "meeting.guest", reason: "Guests ask", stopped: { audio: false, video: false, screen: false }, revision: 1 };
    await store.putParticipant(participant("p-ada"));
    await store.putParticipant(bare);
    assert.deepEqual(await store.participant("default", "p-ada"), participant("p-ada"));
    assert.deepEqual(await store.participantOf("default", "c1", "grace"), bare);
    assert.deepEqual((await store.participants("default", "c1")).map((entry) => entry.id), ["p-ada", "p-grace"]);
    await assert.rejects(store.putParticipant({ ...bare, id: "p-grace-2" }), "one participant per person and call");
    await store.putParticipant({ ...bare, admission: "admitted", joinedAt: 140, revision: 2 });
    assert.equal((await store.participant("default", "p-grace"))?.admission, "admitted");

    await store.putEndpoint(endpoint("e1"));
    await store.putEndpoint(endpoint("e2", { participant: "p-grace", user: "grace", clientKind: "phone-page", mode: "listen", state: "joining", createdAt: 130 }));
    await store.putEndpoint({ ...endpoint("e1"), state: "left", leftAt: 200, connectionEpoch: 4 });
    assert.deepEqual((await store.endpoint("default", "e1")), { ...endpoint("e1"), state: "left", leftAt: 200, connectionEpoch: 4 });
    assert.deepEqual((await store.endpoints("default", "c1")).map((entry) => entry.id), ["e1", "e2"]);
    assert.equal(await store.endpoint("other", "e1"), undefined);

    await store.putTrack(track("t1"));
    await store.putTrack(track("t2", { source: "screen", kind: "video", handle: "h2", createdAt: 122 }));
    await store.putTrack({ ...track("t1"), state: "closed" });
    assert.deepEqual((await store.tracks("default", "c1")).map((entry) => [entry.id, entry.state]), [["t1", "closed"], ["t2", "live"]]);
  });

  test(`${name}: a join grant is used once, and old ones are forgotten`, async () => {
    const store = await make();
    assert.equal(await store.useGrant("g1", "default", 160, 100), true);
    assert.equal(await store.useGrant("g1", "default", 160, 110), false);
    assert.equal(await store.useGrant("g2", "default", 170, 110), true);
    assert.equal(await store.useGrant("g1", "default", 260, 200), true, "past its expiry a grant is refused by its own time, and its record goes");
  });

  test(`${name}: what is changed inside atomically is kept together, or not at all`, async () => {
    const store = await make();
    await store.putCall(callRecord("c1"));
    await assert.rejects(store.atomically(async (inside) => {
      await inside.putCall(callRecord("c1", { state: "ended" }));
      await inside.putInvitation(invitation("grace"));
      throw new Error("refused");
    }));
    assert.equal((await store.call("default", "c1"))?.state, "active");
    assert.deepEqual(await store.invitations("default", "c1"), []);
    await store.atomically(async (inside) => { await inside.putCall(callRecord("c1", { state: "ending" })); });
    assert.equal((await store.call("default", "c1"))?.state, "ending");
  });
}
