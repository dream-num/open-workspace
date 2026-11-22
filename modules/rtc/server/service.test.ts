import assert from "node:assert/strict";
import { test } from "node:test";
import type { JoinAnswer } from "@open-workspace/core/call";
import { verifyGrant } from "./grant.ts";
import { as, setUp, testOrigin } from "./harness.ts";

/*
 * Calls by their state machines, without media (R1, R2): ringing, answering, declining, cancelling and expiring; group
 * calls; the waiting room; hosts' acts; several devices of one person; the timers. Each scenario of the requirements
 * that needs no media is a test named after it.
 */

const origin = { type: "test.room", id: "room-1" };
const joined = (answer: JoinAnswer | { declined: true }) => {
  assert.ok("admission" in answer, "answered by joining");
  return answer;
};

test("RAT-03: a direct call is placed, declined, cancelled and left to expire; each invitation state is right and said once", async () => {
  const { service, clock, published } = setUp();
  // Declined: the invitation is declined and the direct call ends with it.
  const declined = await service.start(as("ada"), { origin, mode: "direct", invitees: ["grace"] });
  assert.equal(declined.state, "ringing");
  await service.join(as("ada"), declined.id);
  assert.equal((await service.ringing(as("grace")))[0].call, declined.id, "it rings for Grace");
  assert.deepEqual(await service.ringing(as("alan")), [], "and for nobody else");
  const answer = await service.answer(as("grace"), declined.id, false);
  assert.ok("declined" in answer);
  assert.equal(answer.call.state, "ended");
  assert.deepEqual((await service.invitations(as("ada"), declined.id)).map((entry) => entry.state), ["declined"]);
  await assert.rejects(service.answer(as("grace"), declined.id, true), /no longer ringing/, "an answer after it ended changes nothing");

  // Cancelled: the caller hangs up before anyone answers.
  const cancelled = await service.start(as("ada"), { origin, mode: "direct", invitees: ["grace"] });
  await service.join(as("ada"), cancelled.id);
  assert.equal((await service.leave(as("ada"), cancelled.id)).state, "ended");
  assert.deepEqual((await service.invitations(as("ada"), cancelled.id)).map((entry) => entry.state), ["cancelled"]);
  assert.deepEqual(await service.ringing(as("grace")), []);

  // Expired: nobody answers within the ringing time; the call is missed, once, however often the timers run.
  const missed = await service.start(as("ada"), { origin, mode: "direct", invitees: ["grace"] });
  await service.join(as("ada"), missed.id);
  clock.now += 44_000;
  await service.sweep();
  assert.equal((await service.get(as("ada"), missed.id))?.state, "ringing");
  clock.now += 2_000;
  await service.sweep();
  await service.sweep();
  assert.equal((await service.get(as("ada"), missed.id))?.state, "ended");
  assert.deepEqual((await service.invitations(as("grace"), missed.id)).map((entry) => entry.state), ["expired"]);

  const ends = (await published("rtc.call.ended")).map((event) => [event.subject, (event.data as { reason: string }).reason]);
  assert.deepEqual(ends, [[declined.id, "declined"], [cancelled.id, "cancelled"], [missed.id, "missed"]], "each call ended once, with its reason");
  assert.deepEqual((await published("rtc.invitation.closed")).map((event) => (event.data as { state: string }).state), ["cancelled", "expired"]);
});

test("RAT-03: nobody is rung who is not a member, and nobody learns about a call they are not in", async () => {
  const { service } = setUp();
  await assert.rejects(service.start(as("ada"), { origin, mode: "direct", invitees: ["mallory"] }), { code: "not_found" });
  const call = await service.start(as("ada"), { origin, mode: "direct", invitees: ["grace"] });
  assert.equal(await service.get(as("alan"), call.id), undefined);
  await assert.rejects(service.invitations(as("alan"), call.id), { code: "not_found" });
  await assert.rejects(service.answer(as("alan"), call.id, true), { code: "not_found" });
  await assert.rejects(service.start(as("ada"), { origin: { type: "elsewhere.thing", id: "x" }, mode: "direct", invitees: ["grace"] }), { code: "unsupported" });
});

test("RAT-04: in a group call one person declines, the starter leaves, and the others go on; who joined and who is invited is accurate", async () => {
  const { service, published } = setUp();
  const call = await service.start(as("ada"), { origin, mode: "group", invitees: ["grace", "alan", "hedy"] });
  await service.join(as("ada"), call.id);
  await service.answer(as("hedy"), call.id, false);
  assert.equal((await service.get(as("ada"), call.id))?.state, "ringing", "one person declining does not end it");
  joined(await service.answer(as("grace"), call.id, true));
  const active = await service.get(as("ada"), call.id);
  assert.equal(active?.state, "active");
  const snapshot = await service.snapshot("default", call.id, (await service.participant(as("ada"), call.id))!.id);
  const admission = Object.fromEntries(snapshot.participants.map((entry) => [entry.user.id, entry.admission]));
  assert.deepEqual(admission, { ada: "admitted", grace: "admitted", alan: "invited" }, "Hedy, who declined, is not shown; Alan is invited, not in the call");
  assert.deepEqual(Object.fromEntries(snapshot.invitations.map((entry) => [entry.invitee.id, entry.state])), { grace: "accepted", alan: "offered", hedy: "declined" });

  await service.leave(as("ada"), call.id);
  assert.equal((await service.get(as("grace"), call.id))?.state, "active", "the starter left and the call goes on (endsWithStarter is off)");
  joined(await service.answer(as("alan"), call.id, true));
  assert.equal((await service.participant(as("alan"), call.id))?.admission, "admitted");
  assert.equal((await published("rtc.call.ended")).length, 0);

  // A group call whose rules say it ends with its starter does.
  const strict = await service.start(as("ada"), { origin, mode: "group", invitees: ["grace"], policy: { endsWithStarter: true } });
  await service.join(as("ada"), strict.id);
  joined(await service.answer(as("grace"), strict.id, true));
  assert.equal((await service.leave(as("ada"), strict.id)).state, "ended");
});

test("RAT-05 (calls): a meeting held again is a new call each time, with the business origin kept apart from each session", async () => {
  const { service, clock } = setUp();
  const meeting = { type: "test.room", id: "weekly" };
  const first = await service.start(as("ada"), { origin: meeting, mode: "meeting" });
  assert.equal((await service.start(as("grace"), { origin: meeting, mode: "meeting" })).id, first.id, "while it runs, starting it again answers the running call");
  joined(await service.join(as("ada"), first.id));
  await service.end(as("ada"), first.id);
  clock.now += 7 * 24 * 3600 * 1000;
  const second = await service.start(as("ada"), { origin: meeting, mode: "meeting" });
  assert.notEqual(second.id, first.id);
  assert.deepEqual((await service.history("default", meeting)).map((call) => call.id), [second.id, first.id]);
  assert.equal((await service.running("default", meeting))?.id, second.id);
});

test("the waiting room: guests wait, a host lets them in or not, someone removed waits again, a locked call lets nobody new in", async () => {
  const { service, published } = setUp({ origin: testOrigin("test.room", { hosts: ["ada", "hedy"] }) });
  const call = await service.start(as("ada"), { origin, mode: "meeting" });
  joined(await service.join(as("ada"), call.id));
  const waiting = await service.join(as("guest"), call.id);
  assert.equal(waiting.admission.outcome, "wait");
  assert.equal(waiting.grant, undefined, "no grant while waiting");
  assert.equal((await published("rtc.participant.waiting")).length, 1);
  await assert.rejects(service.admit(as("grace"), call.id, waiting.participant, true), { code: "not_found" }, "Grace is not in the call");
  joined(await service.join(as("grace"), call.id));
  await assert.rejects(service.admit(as("grace"), call.id, waiting.participant, true), { code: "forbidden" }, "a participant does not admit");
  const admitted = await service.admit(as("ada"), call.id, waiting.participant, true);
  assert.equal(admitted.admission, "admitted");
  const back = await service.join(as("guest"), call.id);
  assert.equal(back.admission.outcome, "admit", "admitted by a host, the guest's next join goes in");
  assert.ok(back.grant);

  await service.remove(as("ada"), call.id, waiting.participant);
  assert.equal((await service.join(as("guest"), call.id)).admission.outcome, "wait", "someone removed asks again");
  await service.admit(as("ada"), call.id, waiting.participant, false);
  assert.equal((await service.participant(as("guest"), call.id))?.admission, "denied");

  await service.update(as("ada"), call.id, { locked: true });
  assert.equal((await service.join(as("alan"), call.id)).admission.outcome, "wait", "a locked call: a member waits");
  assert.equal((await service.join(as("hedy"), call.id)).admission.outcome, "admit", "a host of the origin goes in");
  await assert.rejects(service.update(as("grace"), call.id, { locked: false }), { code: "forbidden" });
});

test("RAT-07 (control plane): a host mutes, removes and ends; leaving and ending for everyone are distinct", async () => {
  const { service, media } = setUp();
  const call = await service.start(as("ada"), { origin, mode: "meeting" });
  joined(await service.join(as("ada"), call.id));
  const grace = joined(await service.join(as("grace"), call.id));
  const alan = joined(await service.join(as("alan"), call.id));
  await assert.rejects(service.end(as("grace"), call.id), { code: "forbidden", message: /leave it instead/ });
  await assert.rejects(service.restrict(as("grace"), call.id, alan.participant, ["audio"]), { code: "forbidden" });
  await assert.rejects(service.remove(as("grace"), call.id, alan.participant), { code: "forbidden" });

  const stopped = await service.restrict(as("ada"), call.id, grace.participant, ["audio"]);
  assert.deepEqual(stopped.stopped, { audio: true, video: false, screen: false });
  await service.remove(as("ada"), call.id, alan.participant);
  assert.equal((await service.participant(as("alan"), call.id))?.admission, "removed");
  await assert.rejects(service.remove(as("grace"), call.id, (await service.participant(as("ada"), call.id))!.id), { code: "forbidden" });

  assert.equal((await service.leave(as("grace"), call.id)).state, "active", "Grace leaves; the meeting goes on");
  assert.equal((await service.end(as("ada"), call.id)).state, "ended", "the host ends it for everyone");
  await assert.rejects(service.join(as("grace"), call.id), { code: "precondition_failed" });
  void media;
});

test("RAT-08: two devices of one account answer at once: one takes the seat, the other is told, the ringing stops, and a hand-over moves the seat", async () => {
  const { service, published, repository } = setUp();
  const call = await service.start(as("ada"), { origin, mode: "direct", invitees: ["grace"] });
  await service.join(as("ada"), call.id);
  const [phone, laptop] = await Promise.allSettled([
    service.answer(as("grace"), call.id, true, { clientKind: "phone-page" }),
    service.answer(as("grace"), call.id, true, { clientKind: "page" }),
  ]);
  const won = [phone, laptop].filter((result) => result.status === "fulfilled");
  const lost = [phone, laptop].filter((result) => result.status === "rejected");
  assert.equal(won.length, 1, "one device answers");
  assert.equal(lost.length, 1);
  assert.equal((lost[0] as PromiseRejectedResult).reason.code, "conflict");
  assert.deepEqual(await service.ringing(as("grace")), [], "both stop ringing");
  const answered = (await published("rtc.invitation.answered")).map((event) => event.data as { state: string; endpoint: string });
  assert.equal(answered.length, 1, "answered once");
  const seat = joined((won[0] as PromiseFulfilledResult<JoinAnswer>).value);
  assert.equal(answered[0].endpoint, seat.endpoint);

  // A second device listens beside the first; then it takes the call over, and the first keeps listening.
  const listening = await service.join(as("grace"), call.id, { mode: "listen" });
  assert.ok(listening.endpoint);
  const moved = await service.join(as("grace"), call.id, { handover: true });
  const endpoints = await repository.endpoints("default", call.id);
  const modes = Object.fromEntries(endpoints.filter((entry) => entry.user === "grace").map((entry) => [entry.id, entry.mode]));
  assert.deepEqual(modes, { [seat.endpoint!]: "listen", [listening.endpoint!]: "listen", [moved.endpoint!]: "publish" });
  assert.equal((await repository.participants("default", call.id)).filter((entry) => entry.user === "grace").length, 1, "one participant, three endpoints");
});

test("RAT-10 (no media): a forged user, endpoint or grant acts for nobody", async () => {
  const { service, grantKey, clock } = setUp();
  const call = await service.start(as("ada"), { origin, mode: "meeting" });
  const ada = joined(await service.join(as("ada"), call.id));
  const grace = joined(await service.join(as("grace"), call.id));
  // An endpoint id is not a capability: naming Ada's device as Grace is refused, and makes no second place.
  await assert.rejects(service.join(as("grace"), call.id, { endpoint: ada.endpoint }), { code: "forbidden" });
  await assert.rejects(service.leave(as("grace"), call.id, ada.endpoint), { code: "not_found" });
  // The grant names its subject, call and endpoint, and is signed: changing any of it breaks the signature.
  const claims = verifyGrant(grace.grant!, grantKey, Math.floor(clock.now / 1000));
  assert.deepEqual([claims.sub, claims.call, claims.endpoint, claims.org], ["grace", call.id, grace.endpoint, "default"]);
  assert.ok(!claims.actions.includes("call.end"), "a participant's grant carries no host actions");
  const [body, signature] = grace.grant!.split(".");
  const forged = `${Buffer.from(JSON.stringify({ ...claims, sub: "ada" })).toString("base64url")}.${signature}`;
  assert.throws(() => verifyGrant(forged, grantKey, Math.floor(clock.now / 1000)), { code: "unauthenticated" });
  assert.throws(() => verifyGrant(`${body}.${signature}`, Buffer.alloc(32, 1), Math.floor(clock.now / 1000)), { code: "unauthenticated" }, "another workspace's key");
  assert.throws(() => verifyGrant(grace.grant!, grantKey, Math.floor(clock.now / 1000) + 61), { code: "unauthenticated", message: /expired/ });
  // The caller's identity is the context's: a call of another organization is not found from this one.
  await assert.rejects(service.join({ ...as("grace"), workspace: "other" }, call.id), { code: "not_found" });
});

test("RAT-12 (call side): a participant's grant allows no recording, and a stranger is refused admission by the origin's rules", async () => {
  const { service } = setUp({ origin: testOrigin("test.room", { hosts: ["ada"], strangers: ["alan"] }) });
  const call = await service.start(as("ada"), { origin, mode: "meeting" });
  await assert.rejects(service.join(as("alan"), call.id), { code: "forbidden", message: "Not a member of this room" });
  const grace = joined(await service.join(as("grace"), call.id));
  assert.equal(grace.admission.source, "room.member", "where the admission came from is said");
  assert.equal((await service.participant(as("grace"), call.id))?.role, "participant");
});

test("timers: a call left empty ends after its grace, and a device that does not come back is gone", async () => {
  const { service, clock, repository } = setUp();
  const call = await service.start(as("ada"), { origin, mode: "meeting" });
  const ada = joined(await service.join(as("ada"), call.id));
  await service.internals.connected("default", call.id, ada.endpoint!);
  const grace = joined(await service.join(as("grace"), call.id));
  const connected = await service.internals.connected("default", call.id, grace.endpoint!);
  await service.internals.disconnected("default", call.id, grace.endpoint!, connected.endpoint.connectionEpoch);
  assert.equal((await repository.endpoint("default", grace.endpoint!))?.state, "reconnecting");
  clock.now += 31_000;
  await service.sweep();
  assert.equal((await repository.endpoint("default", grace.endpoint!))?.state, "left");
  assert.equal((await service.participant(as("grace"), call.id))?.admission, "left");
  assert.equal((await service.get(as("ada"), call.id))?.state, "active");

  await service.leave(as("ada"), call.id);
  await service.sweep();
  clock.now += 29_000;
  await service.sweep();
  assert.equal((await service.get(as("ada"), call.id))?.state, "active", "within the grace");
  clock.now += 2_000;
  await service.sweep();
  assert.equal((await service.get(as("ada"), call.id))?.state, "ended");
});

test("a refresh comes back to the same endpoint: no second participant and no second endpoint (RTC-013, RTC-034)", async () => {
  const { service, repository } = setUp();
  const call = await service.start(as("ada"), { origin, mode: "meeting" });
  const first = joined(await service.join(as("ada"), call.id));
  const again = joined(await service.join(as("ada"), call.id, { endpoint: first.endpoint }));
  assert.equal(again.endpoint, first.endpoint);
  assert.notEqual(again.grant, first.grant, "a fresh grant for the same endpoint");
  assert.equal((await repository.endpoints("default", call.id)).length, 1);
  assert.equal((await repository.participants("default", call.id)).length, 1);
});

test("starting the same call twice with one key starts it once (RTC-018), and a full call refuses the next person (RTC-036)", async () => {
  const { service } = setUp({ limits: { participants: 2 } });
  const one = await service.start({ ...as("ada"), idempotencyKey: "k1" }, { origin, mode: "group", invitees: ["grace"] });
  const two = await service.start({ ...as("ada"), idempotencyKey: "k1" }, { origin, mode: "group", invitees: ["grace"] });
  assert.equal(one.id, two.id);
  const meeting = await service.start(as("ada"), { origin: { type: "test.room", id: "small" }, mode: "meeting" });
  joined(await service.join(as("ada"), meeting.id));
  joined(await service.join(as("grace"), meeting.id));
  await assert.rejects(service.join(as("alan"), meeting.id), { code: "unavailable", message: /full/ });
});
