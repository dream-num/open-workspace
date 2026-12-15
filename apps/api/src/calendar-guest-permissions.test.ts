import assert from "node:assert/strict";
import { test } from "node:test";
import { accountsServer, type Headers } from "./testing.ts";

test("event guest options allow only the selected changes and protect a hidden roster", async t => {
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "admin,organization,authorization,files,drive,calendar,knowledge" });
  const owner = await app.person("ada", "owner"), guest = await app.person("grace", "member");
  await app.person("bob", "member");
  await app.person("cleo", "member");
  const call = async (id: string, input: object, who: Headers) => {
    const response = await app.capability("calendar." + id, input, who);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const time = { kind: "zoned", timeZone: "UTC", start: "2036-05-10T10:00", end: "2036-05-10T11:00" };
  const permissions = { modify: false, invite: true, seeList: false };
  const made = await call("event.create", { title: "Review", time, attendees: ["grace", "bob"], guestPermissions: permissions }, owner);
  const event = made.id;
  const get = (who: Headers) => call("event.get", { event }, who);
  assert.deepEqual((await get(guest)).attendees.map(({ id }: { id: string }) => id), ["grace"]);
  const search = { from: "2036-05-10T00:00:00Z", to: "2036-05-11T00:00:00Z", timeZone: "UTC", search: { person: "bob" } };
  assert.deepEqual((await call("event.list", search, guest)).occurrences, []);
  const collaborators = async () => (await call("insights.get", { from: search.from, to: search.to, timeZone: "UTC" }, guest))
    .topCollaborators.map(({ id }: { id: string }) => id);
  const find = async (person: string, who: Headers) => {
    const response = await app.capability("knowledge.search", { query: "Review", module: "calendar", ranking: "keyword", person }, who);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body.passages.map(({ resource }: { resource: { id: string } }) => resource.id);
  };
  assert.deepEqual(await collaborators(), ["ada"]);
  assert.deepEqual(await find("bob", guest), []);
  assert.deepEqual(await find("ada", guest), [event]);
  assert.deepEqual(await find("bob", owner), [event]);
  const denied = async (expectedVersion: number, change: object) => {
    const response = await app.capability("calendar.event.update", { event, expectedVersion, ...change }, guest);
    assert.equal(response.status, 403, JSON.stringify(response.body));
  };
  await denied(1, { title: "Changed" });
  await denied(1, { guestPermissions: { ...permissions, modify: true } });
  await call("event.update", { event, expectedVersion: 1, attendees: ["cleo"] }, guest);
  assert.deepEqual((await get(owner)).attendees.map(({ id }: { id: string }) => id).sort(), ["bob", "cleo", "grace"]);
  await call("event.update", { event, expectedVersion: 2, guestPermissions: { modify: true, invite: false, seeList: true } }, owner);
  assert.equal((await get(guest)).attendees.length, 3);
  assert.deepEqual(await collaborators(), ["ada", "bob", "cleo"]);
  await denied(3, { attendees: [] });
  await denied(3, { calendar: "primary:grace" });
  await call("event.update", { event, expectedVersion: 3, location: "Room 4" }, guest);
  assert.equal((await get(owner)).location, "Room 4");
  assert.equal((await app.capability("calendar.event.delete", { event }, guest)).status, 403);
  await call("event.update", { event, expectedVersion: 4, guestPermissions: { ...permissions, invite: false } }, owner);
  await denied(5, { title: "No longer permitted" });
});

test("automatic declines attach the matching note only to the organizer's and respondent's copy of each reply", async t => {
  const app = await accountsServer(t, { WORKSPACE_TESTING: "1", WORKSPACE_MODULES: "admin,organization,authorization,files,drive,calendar" });
  const organizer = await app.person("ada", "owner"), guest = await app.person("grace", "member"), other = await app.person("bob", "member");
  const call = async (action: string, input: object, who: Headers) => {
    const response = await app.capability("calendar.event." + action, input, who);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const at = (day: string) => ({ kind: "zoned", timeZone: "UTC", start: day + "T10:00", end: day + "T11:00" });
  const meeting = { title: "Review", time: at("2036-06-16"), attendees: ["grace", "bob"] };
  const existing = await call("create", meeting, organizer);
  const repeat = { ...meeting, recurrence: "FREQ=DAILY;UNTIL=20360618T235959Z" };
  const series = await call("create", repeat, organizer);
  const note = "Please contact the team.";
  await call("create", { time: meeting.time, title: "Away", eventKind: "outOfOffice", autoDecline: true, declineMessage: note }, guest);
  const get = (event: string, who: Headers) => call("get", { event }, who);
  for (const event of [existing.id, series.id]) {
    const reply = (await get(event, organizer)).responses[0];
    assert.equal(reply.response, "declined");
    assert.equal(reply.declineMessage, note);
    assert.equal((await get(event, guest)).responses[0].declineMessage, note);
    assert.equal((await get(event, other)).responses[0].declineMessage, undefined);
  }
  await call("create", { time: at("2036-06-17"), title: "Writing", eventKind: "focusTime", autoDecline: true, declineMessage: "Writing until 11." }, guest);
  await call("create", { time: at("2036-06-18"), title: "Reading", eventKind: "focusTime", autoDecline: false, declineMessage: "Do not send" }, guest);
  const later = await call("create", repeat, organizer);
  for (const event of [later.id, series.id]) {
    const { responses } = await get(event, organizer);
    assert.deepEqual(responses.map((reply: { recurrenceId: string; declineMessage: string }) => [reply.recurrenceId.slice(0, 10), reply.declineMessage]),
      [["2036-06-16", note], ["2036-06-17", "Writing until 11."]]);
  }
  const share = await app.capability("calendar.access.share", { calendar: series.calendar, subject: { kind: "user", id: "bob" }, level: "write" }, organizer);
  assert.equal(share.status, 200);
  const split = await call("update", { event: series.id, expectedVersion: (await get(series.id, other)).version,
    scope: "following", recurrenceId: "2036-06-17T10:00:00", title: "Continued review" }, other);
  assert.equal(split.event.responses[0].response, "declined");
  assert.equal(split.event.responses[0].declineMessage, undefined);
  assert.equal((await get(series.id, organizer)).responses[0].declineMessage, note);
  const next = await call("create", meeting, organizer);
  assert.equal(next.responses[0].declineMessage, note);
  await call("respond", { event: next.id, response: "accepted" }, guest);
  assert.equal((await get(next.id, organizer)).responses[0].declineMessage, undefined);
});
