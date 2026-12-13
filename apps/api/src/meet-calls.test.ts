import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: Meet links and invitations use the installed RTC service`, async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,rtc,meet",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  });
  if (pg) t.after(() => pg.stop());
  const host = await app.person("host", "member");
  const guest = await app.person("invited", "member");
  const other = await app.person("other", "member");
  const later = await app.capability("meet.meeting.create", {}, host);
  assert.equal(later.status, 200);
  const { id, code } = later.body.meeting;
  assert.match(code, /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
  const meetings = await app.capability("meet.meeting.list", {}, host);
  assert.ok(meetings.body.meetings.some((meeting: { id: string }) => meeting.id === id));
  const ordinary = await app.capability("meet.session.join", { code, clientKind: "page" }, host);
  assert.equal(ordinary.status, 200);
  assert.equal(ordinary.body.join.admission.role, "host");

  const direct = await app.capability("meet.call.start", { users: ["invited"] }, host);
  assert.equal(direct.status, 200);
  const call = direct.body.call.id;
  const ringing = await app.capability("rtc.call.ringing", {}, guest);
  assert.ok(ringing.body.invitations.some((invite: { call: string }) => invite.call === call));
  const accepted = await app.capability("rtc.call.answer", { call, accept: true, clientKind: "phone-page" }, guest);
  assert.equal(accepted.status, 200);
  assert.equal(accepted.body.admission.role, "participant");
  const raise = await app.capability("rtc.participant.hand", { call, raised: true }, guest);
  assert.equal(typeof raise.body.participant.hand, "number");
  const repeated = await app.capability("rtc.participant.hand", { call, raised: true }, guest);
  assert.equal(repeated.body.participant.hand, raise.body.participant.hand);
  assert.equal((await app.capability("rtc.participant.hand", { call, raised: true }, other)).status, 404);
  assert.equal((await app.capability("rtc.participant.hand", { call, raised: false }, guest)).body.participant.hand, undefined);
  assert.equal((await app.capability("rtc.call.get", { call }, other)).status, 404);
  assert.equal((await app.capability("rtc.call.join", { call, clientKind: "page" }, other)).status, 404);
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: one person takes the last meeting place and another device keeps its owner's place`, async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,rtc,meet", WORKSPACE_RTC_MEETING_PARTICIPANTS: "2",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  });
  if (pg) t.after(() => pg.stop());
  const members = await Promise.all(["host", "first", "second"].map(id => app.person(id, "member")));
  const { body: { meeting } } = await app.capability("meet.meeting.create", { access: "trusted" }, members[0]);
  const join = (person: number, input: object = {}) => app.capability("meet.session.join", { code: meeting.code, ...input }, members[person]);
  const initial = await join(0);
  assert.equal(initial.status, 200);
  const attempts = await Promise.all([join(1), join(2)]);
  assert.deepEqual(attempts.map(a => a.status).sort(), [200, 409]);
  const winner = 1 + attempts.findIndex(a => a.status === 200), remaining = 3 - winner;
  assert.match(attempts[remaining - 1].body.message, /meeting is full/i);
  assert.equal((await join(0, { mode: "listen" })).status, 200);
  assert.equal((await join(0, { endpoint: initial.body.join.endpoint })).status, 200);
  assert.equal((await join(remaining)).status, 409);
  assert.equal((await app.capability("rtc.call.leave", { call: initial.body.join.call.id, endpoint: attempts[winner - 1].body.join.endpoint }, members[winner])).status, 200);
  assert.equal((await join(remaining)).status, 200);
});

for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: a host lowers observed hands without clearing a later raise`, async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,rtc,meet",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) });
  if (pg) t.after(() => pg.stop());
  const [host, cohost, member, outsider] = await Promise.all(["Host", "Co-host", "Member", "Outside"].map(id => app.person(id, "member")));
  const ok = async (id: string, input: object, who: Headers) => {
    const answer = await app.capability(id, input, who);
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const { meeting } = await ok("meet.meeting.create", { cohosts: ["Co-host"] }, host);
  const join = (who: Headers, extra = {}) => ok("meet.session.join", { code: meeting.code, ...extra }, who);
  const call = (await join(host)).join.call.id;
  await join(cohost);
  await join(member);
  assert.equal((await app.capability("rtc.call.get", { call, stage: true }, outsider)).status, 404);
  assert.deepEqual(await ok("rtc.call.get", { call, stage: true }, member), await ok("rtc.call.get", { call }, member));
  const hand = async (who: Headers, raised: boolean) => {
    const { participant } = await ok("rtc.participant.hand", { call, raised }, who);
    return { user: participant.user.id as string, revision: participant.handRevision as number };
  };
  const revision = async () => (await ok("rtc.call.get", { call }, host)).call.revision;
  const beforeRaise = await revision();
  const first = await hand(member, true);
  assert.equal(await revision(), beforeRaise + 1, "the signaling watcher sees the raised hand");
  await join(member, { mode: "listen" });
  const afterJoin = await ok("rtc.call.get", { call }, member);
  const current = afterJoin.participants.find((p: { user: { id: string } }) => p.user.id === first.user);
  assert.equal(typeof current.hand, "number", "a second device retains its person's raised hand");
  const observed = { user: current.user.id as string, revision: current.handRevision as number };
  const other = await hand(cohost, true);
  const request = { call, hands: [other, observed] };
  assert.equal((await app.capability("rtc.hand.lower", request, member)).status, 403);
  assert.equal((await app.capability("rtc.hand.lower", request, outsider)).status, 404);
  await hand(member, false);
  const latest = await hand(member, true);
  assert.notEqual(latest.revision, observed.revision);
  assert.equal((await app.capability("rtc.hand.lower", request, host)).status, 409);
  assert.deepEqual(await hand(cohost, true), other, "a stale selection changes no other raised hand");
  const grant = kindGrant("rtc.call", "host");
  const delegate = await app.app("Moderation", cohost, { items: [{ ...grant, audience: ["Member", "Host"], resource: { ...grant.resource, id: call } }] });
  const mcp = async (hands: typeof request.hands) => (await app.mcp("tools/call", { name: "rtc_hand_lower", arguments: { call, hands } }, delegate.headers)).body.result;
  assert.ok((await mcp([other])).isError, "the grant excludes the co-host’s own raised hand");
  const done = await mcp([latest]);
  assert.ok(!done.isError, JSON.stringify(done));
  assert.equal(JSON.parse(done.content[0].text).lowered, 1);
  assert.equal(JSON.parse((await mcp([latest])).content[0].text).lowered, 0);
  const newlyRaised = await hand(host, true);
  assert.deepEqual(await ok("rtc.hand.lower", { call, hands: [other] }, host), { lowered: 1 });
  assert.deepEqual(await hand(host, true), newlyRaised, "a selection from before this raise cannot clear it");
  await hand(cohost, true);
  await ok("meet.meeting.update", { meeting: meeting.id, cohosts: [] }, host);
  assert.ok((await mcp([newlyRaised])).isError, "a revoked co-host loses moderation even with the earlier program grant");
  const finalRoster = await ok("rtc.call.get", { call }, host);
  const remaining = finalRoster.participants.filter((p: { hand?: number }) => p.hand !== undefined)
    .map((p: { user: { id: string }; handRevision: number }) => ({ user: p.user.id, revision: p.handRevision }));
  assert.deepEqual(remaining.map((p: { user: string }) => p.user).sort(), ["Co-host", "Host"]);
  assert.deepEqual(await ok("rtc.hand.lower", { call, hands: remaining }, host), { lowered: 2 });
  assert.equal(await revision(), finalRoster.call.revision + 1, "the watcher sees one change for the whole batch");
});
