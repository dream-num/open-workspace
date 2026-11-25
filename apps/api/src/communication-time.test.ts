import assert from "node:assert/strict";
import { test } from "node:test";
import type { NotificationPage } from "@open-workspace/core/notification";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Communication on the time types (G7; GLB-025, GLB-028, GLB-050), through the server as it is put together, on both
 * databases. GAT-12: one event sent to invitees of different languages and time zones is rendered for each of them, the
 * event itself stays as it was, and a retry or a change that does not move it tells nobody twice. Meet: a meeting keeps
 * its organizer's zone and its own languages, whoever reads it and in whatever zone, over HTTP and MCP alike.
 */

const plain = (text: string | undefined) => (text ?? "").replace(/[  ]/g, " ");
const preferences = (uiLocale: string, timeZone: string) => ({ changes: {
  uiLocale: { value: uiLocale, expectedVersion: 0 }, formatLocale: { value: uiLocale, expectedVersion: 0 }, timeZone: { value: timeZone, expectedVersion: 0 },
} });

for (const engine of ["sqlite", "postgres"] as const) {
  const start = async (t: Parameters<typeof accountsServer>[0], modules: string, more: Record<string, string> = {}) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const app = await accountsServer(t, { WORKSPACE_MODULES: modules, WORKSPACE_TESTING: "1", ...more, ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }) });
    if (pg) t.after(() => pg.stop());
    const http = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
      const answer = await app.capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const mcp = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
      const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who);
      assert.ok(body.result && !body.result.isError, `${id}: ${JSON.stringify(body)}`);
      return JSON.parse(body.result.content[0].text) as T;
    };
    return { app, http, mcp };
  };

  test(`${engine}: one invitation reaches invitees of different languages and zones, each rendered for them, the event unchanged, and nobody told twice (GAT-12)`, async (t) => {
    const { app, http, mcp } = await start(t, "files,drive,organization,authorization,admin,localization,notifications,calendar");
    await app.person("hedy", "owner");
    const ada = await app.person("ada", "member");
    const bob = await app.person("bob", "member");
    const cleo = await app.person("cleo", "member");
    // Ada plans in London; Bob reads Chinese in Shanghai; Cleo reads English in New York, through a program of hers over MCP.
    await http("localization.preferences.update", preferences("en-US", "Europe/London"), ada);
    await http("localization.preferences.update", preferences("zh-CN", "Asia/Shanghai"), bob);
    await http("localization.preferences.update", preferences("en-US", "America/New_York"), cleo);
    const program = (await app.app("Cleo's assistant", cleo)).headers;
    const inbox = (who: Headers) => http<NotificationPage>("notifications.notification.list", {}, who);

    const made = await http<{ id: string; version: number; time: object }>("calendar.event.create", {
      title: "Review", time: { kind: "zoned", start: "2026-12-03T09:00", end: "2026-12-03T10:00", timeZone: "Europe/London" }, attendees: ["bob", "cleo"],
    }, ada);
    const [forBob] = (await inbox(bob)).notifications;
    assert.deepEqual([forBob.app, forBob.category, forBob.title, forBob.link], ["calendar", "invitation", "ada邀请您参加“Review”", "/#/calendar/day/2026-12-03"]);
    assert.match(plain(forBob.body), /12月3日.*17:00.*GMT.*9:00/, "Bob reads 17:00 on his clock, with London's 9:00 named");
    const forCleo = (await mcp<NotificationPage>("notifications.notification.list", {}, program)).notifications;
    assert.equal(forCleo.length, 1);
    assert.equal(forCleo[0].title, "ada invited you to “Review”");
    assert.match(plain(forCleo[0].body), /Thu, Dec 3, 4:00 AM \(9:00 AM GMT\)/, "Cleo reads 4:00 AM on her clock, with London's 9:00 named");
    assert.equal((await inbox(ada)).notifications.length, 0, "the organizer is not told of their own invitation");
    // The original event is the same for everyone and nothing of the sending was written into it.
    assert.deepEqual(await http("calendar.event.get", { event: made.id }, bob), await http("calendar.event.get", { event: made.id }, cleo));
    assert.deepEqual((await http<{ version: number; time: object }>("calendar.event.get", { event: made.id }, ada)).time, made.time);

    // A change that does not move it tells nobody; the same change refused as a retry tells nobody either.
    const described = (await http<{ event: { version: number } }>("calendar.event.update", { event: made.id, expectedVersion: 1, description: "Agenda inside" }, ada)).event;
    assert.equal((await inbox(bob)).notifications.length, 1);
    const moved = { event: made.id, expectedVersion: described.version, time: { kind: "zoned", start: "2026-12-03T14:00", end: "2026-12-03T15:00", timeZone: "Europe/London" } };
    await http("calendar.event.update", moved, ada);
    assert.equal((await app.capability("calendar.event.update", moved, ada)).status, 409, "a retry of the same change is refused, not sent again");
    const afterMove = (await inbox(bob)).notifications;
    assert.deepEqual(afterMove.map((entry) => entry.title), ["ada更改了“Review”的时间", "ada邀请您参加“Review”"]);
    assert.match(plain(afterMove[0].body), /22:00/);
    assert.match(plain((await inbox(cleo)).notifications[0].body), /9:00 AM \(2:00 PM GMT\)/);

    // Someone added later is invited once, in their own terms; those invited before hear nothing new.
    const dan = await app.person("dan", "member");
    await http("localization.preferences.update", preferences("en-US", "Asia/Tokyo"), dan);
    await http("calendar.event.update", { event: made.id, expectedVersion: described.version + 1, attendees: ["bob", "cleo", "dan"] }, ada);
    assert.equal((await inbox(dan)).notifications.length, 1);
    assert.match(plain((await inbox(dan)).notifications[0].body), /11:00 PM \(2:00 PM GMT\)/);
    assert.equal((await inbox(bob)).notifications.length, 2);

    // An all-day event is the same date for all of them, never moved through midnight somewhere (GLB-029).
    await http("calendar.event.create", { title: "Offsite", time: { kind: "allDay", start: "2026-12-10", end: "2026-12-11" }, attendees: ["bob", "cleo", "dan"] }, ada);
    assert.match(plain((await inbox(bob)).notifications[0].body), /^12月10日周四，全天$/);
    assert.match(plain((await inbox(cleo)).notifications[0].body), /^Thu, Dec 10, all day$/);
    assert.match(plain((await inbox(dan)).notifications[0].body), /^Thu, Dec 10, all day$/);

    // Cancelled: an unread invitation is taken back, and the cancellation told once.
    await http("calendar.event.delete", { event: made.id }, ada);
    const danNow = (await inbox(dan)).notifications.map((entry) => entry.title);
    assert.deepEqual(danNow, ["ada cancelled “Review”", "ada invited you to “Offsite”"]);
  });

  test(`${engine}: a meeting keeps its organizer's zone and its own languages, the same for every reader over HTTP and MCP (GLB-050)`, async (t) => {
    const { app, http, mcp } = await start(t, "files,drive,organization,authorization,admin,localization,rtc,meet");
    await app.person("hedy", "owner");
    const ada = await app.person("ada", "member");
    const bob = await app.person("bob", "member");
    await http("localization.preferences.update", preferences("en-US", "Asia/Shanghai"), ada);
    await http("localization.preferences.update", preferences("zh-CN", "America/New_York"), bob);
    const { meeting } = await http<{ meeting: Record<string, unknown> & { id: string; code: string } }>("meet.meeting.create", {
      title: "Planning", start: Date.parse("2026-12-03T01:00:00Z"), end: Date.parse("2026-12-03T02:00:00Z"), invitees: ["bob"], languages: { caption: "en-US", transcription: "zh-CN" },
    }, ada);
    assert.deepEqual([meeting.timeZone, meeting.startAt, meeting.local, meeting.languages], [
      "Asia/Shanghai", "2026-12-03T01:00:00.000Z", { start: "2026-12-03T09:00:00", end: "2026-12-03T10:00:00" }, { caption: "en-US", transcription: "zh-CN" },
    ]);
    const program = (await app.app("Bob's assistant", bob)).headers;
    const seen = (await mcp<{ meeting: Record<string, unknown> }>("meet.meeting.get", { meeting: meeting.id }, program)).meeting;
    assert.deepEqual([seen.timeZone, seen.startAt, seen.local, seen.occurrence, seen.languages], [meeting.timeZone, meeting.startAt, meeting.local, meeting.occurrence, meeting.languages],
      "Bob, in another zone and language, reads the same meeting");
    // Bob moving to Tokyo moves no meeting.
    await http("localization.preferences.update", { changes: { timeZone: { value: "Asia/Tokyo", expectedVersion: 1 } } }, bob);
    assert.equal((await http<{ meeting: { startAt: string } }>("meet.meeting.get", { meeting: meeting.id }, bob)).meeting.startAt, meeting.startAt);
    assert.equal((await app.capability("meet.meeting.update", { meeting: meeting.id, timeZone: "Mars/Olympus" }, ada)).status, 400);
    const changed = (await mcp<{ meeting: { languages: object; revision: number } }>("meet.meeting.update", { meeting: meeting.id, languages: { caption: "ja-JP" } }, (await app.app("Ada's assistant", ada)).headers)).meeting;
    assert.deepEqual(changed.languages, { caption: "ja-JP" }, "given languages replace both");
    assert.deepEqual((await http<{ meeting: { languages: object } }>("meet.meeting.get", { meeting: meeting.id }, bob)).meeting.languages, { caption: "ja-JP" }, "kept on the database");
  });

  test(`${engine}: one occurrence of a repeating event: invited to it alone by mail in each guest's language and zone, changed and cancelled alone, and a reply that answers only it (G7)`, async (t) => {
    const { app, http, mcp } = await start(t, "files,drive,organization,authorization,admin,localization,notifications,notificationsfixture,calendar",
      { WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50" });
    await app.person("hedy", "owner");
    const ada = await app.person("ada", "member");
    const bob = await app.person("bob", "member");
    const dan = await app.person("dan", "member");
    await http("localization.preferences.update", preferences("en-US", "Europe/London"), ada);
    await http("localization.preferences.update", preferences("zh-CN", "Asia/Shanghai"), bob);
    await http("localization.preferences.update", preferences("en-US", "Asia/Tokyo"), dan);
    const dansProgram = (await app.app("Dan's mail program", dan)).headers;
    await http("notificationsfixture.mail.catch", {}, ada);
    type Mail = { to: string; subject: string; text: string; language?: string; calendar?: { method: string; content: string } };
    const mail = () => http<{ sent: Mail[] }>("notificationsfixture.mail.list", {}, ada).then((answer) => answer.sent);
    const until = async (count: number) => {
      for (let tries = 0; tries < 100; tries += 1) { if ((await mail()).length >= count) break; await new Promise((resolve) => setTimeout(resolve, 50)); }
      return mail();
    };
    const inbox = (who: Headers) => http<NotificationPage>("notifications.notification.list", {}, who);
    const unfold = (text: string | undefined) => (text ?? "").replace(/\r\n /g, "");
    const december = { from: "2026-12-01T00:00:00Z", to: "2027-01-01T00:00:00Z" };
    type Listed = { occurrences: { recurrenceId: string; response?: string }[] };

    // Ada's weekly review, on Thursdays at 9:00 London time; Bob is invited to all of it.
    const made = await http<{ id: string; version: number }>("calendar.event.create", {
      title: "Review", time: { kind: "zoned", start: "2026-12-03T09:00", end: "2026-12-03T10:00", timeZone: "Europe/London" }, recurrence: "FREQ=WEEKLY;BYDAY=TH;COUNT=4", attendees: ["bob"],
    }, ada);
    const [toBob] = await until(1);
    assert.deepEqual([toBob.to, toBob.subject, toBob.language, toBob.calendar?.method], ["bob@example.com", "ada邀请您参加“Review”", "zh-CN", "REQUEST"]);
    assert.match(plain(toBob.text), /12月3日.*17:00.*，重复/, "Bob's mail is in Chinese on Shanghai's clock");
    assert.match(unfold(toBob.calendar?.content), /RRULE:FREQ=WEEKLY;BYDAY=TH;COUNT=4\r\n/);

    // Dan is invited to the second occurrence alone, by a program of Ada's over MCP.
    const occurrence = "2026-12-10T09:00:00";
    const adasProgram = (await app.app("Ada's assistant", ada)).headers;
    const invited = (await mcp<{ event: { version: number; occurrences: { recurrenceId: string; attendees: { id: string }[] }[] } }>("calendar.event.update", {
      event: made.id, expectedVersion: made.version, scope: "this", recurrenceId: occurrence, attendees: ["bob", "dan"],
    }, adasProgram)).event;
    assert.deepEqual(invited.occurrences, [{ recurrenceId: occurrence, attendees: [{ id: "dan", name: "dan" }] }]);
    const [forDan] = (await inbox(dan)).notifications;
    assert.equal(forDan.title, "ada invited you to one occurrence of “Review”");
    assert.match(plain(forDan.body), /^Thu, Dec 10, 6:00 PM \(9:00 AM GMT(\+0)?\)$/, "Dan reads 6:00 PM on Tokyo's clock, with London's time named, and no repetition");
    assert.equal((await inbox(bob)).notifications.length, 1, "Bob, invited to all of it, hears nothing new");
    const toDan = (await until(2)).find((entry) => entry.to === "dan@example.com")!;
    assert.deepEqual([toDan.subject, toDan.language], ["ada invited you to one occurrence of “Review”", "en-US"]);
    assert.match(unfold(toDan.calendar?.content), /METHOD:REQUEST\r\n/);
    assert.match(unfold(toDan.calendar?.content), /RECURRENCE-ID;TZID=Europe\/London:20261210T090000\r\nDTSTART;TZID=Europe\/London:20261210T090000\r\n/);
    assert.equal(/RRULE/.test(toDan.calendar!.content), false, "Dan is offered that occurrence and no other");
    // Dan's calendar has that occurrence and no other.
    assert.deepEqual((await http<Listed>("calendar.event.list", december, dan)).occurrences.map((entry) => entry.recurrenceId), [occurrence]);

    // Dan's mail program answers the invitation it was sent, on Tokyo's clock: only that occurrence is answered.
    const reply = (attendee: string, recurrence?: string) => ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Mail//EN", "METHOD:REPLY", "BEGIN:VEVENT", `UID:${made.id}@open-workspace`,
      "DTSTAMP:20261201T000000Z", ...(recurrence ? [recurrence] : []), `ATTENDEE;PARTSTAT=ACCEPTED:mailto:${attendee}`, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");
    const answered = await mcp<{ recurrenceId: string; response: string; event: { responses: object[] } }>("calendar.event.respond",
      { ics: reply("dan@example.com", "RECURRENCE-ID;TZID=Asia/Tokyo:20261210T180000") }, dansProgram);
    assert.deepEqual([answered.recurrenceId, answered.response, answered.event.responses], [occurrence, "accepted", [{ person: "dan", recurrenceId: occurrence, response: "accepted" }]]);
    assert.equal((await app.capability("calendar.event.respond", { ics: reply("dan@example.com") }, dan)).status, 400, "Dan is not invited to the whole event");
    assert.equal((await app.capability("calendar.event.respond", { ics: reply("bob@example.com", "RECURRENCE-ID;TZID=Asia/Tokyo:20261210T180000") }, dan)).status, 403, "nobody answers for someone else");
    // Bob declines one occurrence, then accepts the rest: his answer for that one still holds there.
    await http("calendar.event.respond", { event: made.id, recurrenceId: "2026-12-17T09:00:00", response: "declined" }, bob);
    await http("calendar.event.respond", { event: made.id, response: "accepted" }, bob);
    const bobs = (await http<Listed>("calendar.event.list", december, bob)).occurrences;
    assert.deepEqual(bobs.map((entry) => entry.response), ["accepted", "accepted", "declined", "accepted"]);
    assert.equal((await http<Listed>("calendar.event.list", december, dan)).occurrences[0].response, "accepted");

    // The occurrence moves to 14:00 London: both hear of that occurrence alone, each on their own clock.
    const now = await http<{ version: number }>("calendar.event.get", { event: made.id }, ada);
    const moved = (await http<{ event: { version: number } }>("calendar.event.update", {
      event: made.id, expectedVersion: now.version, scope: "this", recurrenceId: occurrence, time: { kind: "zoned", start: "2026-12-10T14:00", end: "2026-12-10T15:00", timeZone: "Europe/London" },
    }, ada)).event;
    assert.equal((await inbox(dan)).notifications[0].title, "ada changed the time of one occurrence of “Review”");
    assert.match(plain((await inbox(dan)).notifications[0].body), /11:00 PM/);
    assert.equal((await inbox(bob)).notifications[0].title, "ada更改了“Review”中一次的时间");
    const changes = (await until(4)).slice(2);
    assert.deepEqual(changes.map((entry) => entry.to).sort(), ["bob@example.com", "dan@example.com"]);
    for (const change of changes) assert.match(unfold(change.calendar?.content), /RECURRENCE-ID;TZID=Europe\/London:20261210T090000\r\nDTSTART;TZID=Europe\/London:20261210T140000\r\n/);

    // Cancelled alone: a CANCEL for that occurrence, and Dan's calendar is empty again; the rest of the series stays.
    await http("calendar.event.delete", { event: made.id, scope: "this", recurrenceId: occurrence, expectedVersion: moved.version }, ada);
    assert.equal((await inbox(dan)).notifications[0].title, "ada cancelled one occurrence of “Review”");
    const cancels = (await until(6)).slice(4);
    assert.deepEqual(cancels.map((entry) => [entry.to, entry.calendar?.method]).sort(), [["bob@example.com", "CANCEL"], ["dan@example.com", "CANCEL"]]);
    for (const cancel of cancels) assert.match(unfold(cancel.calendar?.content), /RECURRENCE-ID;TZID=Europe\/London:20261210T090000\r\n[\s\S]*STATUS:CANCELLED\r\n/);
    assert.deepEqual((await http<Listed>("calendar.event.list", december, dan)).occurrences, []);
    assert.equal((await http<Listed>("calendar.event.list", december, bob)).occurrences.length, 3);
    // Nobody was mailed twice for anything.
    await new Promise((resolve) => setTimeout(resolve, 300));
    const all = await mail();
    assert.equal(new Set(all.map((entry) => `${entry.to} ${entry.subject} ${entry.calendar?.method}`)).size, all.length);
    assert.equal(all.length, 6);
  });
}
