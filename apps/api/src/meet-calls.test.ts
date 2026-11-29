import assert from "node:assert/strict";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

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
