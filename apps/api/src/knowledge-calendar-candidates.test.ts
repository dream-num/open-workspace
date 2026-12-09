import assert from "node:assert/strict";
import { test } from "node:test";
import type { KnowledgeSearchInput, KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

function appointments(start: number, end: number) {
  const first = Date.parse("2031-04-01T00:00:00Z");
  const stamp = (minute: number) => new Date(first + minute * 60_000).toISOString().replace(/[-:]/g, "").replace(".000", "");
  const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//OWS//Calendar search//EN"];
  for (let i = start; i < end; i++) {
    lines.push("BEGIN:VEVENT", "UID:routine-" + i + "@test.invalid", "DTSTAMP:" + stamp(0), "DTSTART:" + stamp(i),
      "DTEND:" + stamp(i + 1), "SUMMARY:Routine appointment " + i, "END:VEVENT");
  }
  return [...lines, "END:VCALENDAR", ""].join("\r\n");
}

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": Calendar knowledge opens only text candidates and rechecks the current occurrence (KAT-01)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const api = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,localization,calendar,knowledge",
    WORKSPACE_METRICS: "127.0.0.1:0", WORKSPACE_METRICS_TOKEN: "calendar-test-scrape",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await api.person("ada", "member", "default", 300_000), bob = await api.person("bob", "member", "default", 300_000);
  const ok = async (id: string, args: object, who: Headers = ada) => {
    const result = await api.capability(id, args, who);
    assert.equal(result.status, 200, id + " " + JSON.stringify(result.body));
    return result.body;
  };
  const metrics = (await api.server.notes()).map(note => /Metrics for Prometheus at (http:\S+\/metrics)\./.exec(note)?.[1]).find(Boolean);
  assert.ok(metrics);
  async function calls() {
    const response = await fetch(metrics!, { headers: { authorization: "Bearer calendar-test-scrape" } });
    assert.equal(response.status, 200);
    const text = await response.text();
    const totals = { "calendar.list": 0, "event.get": 0, "event.list": 0 };
    for (const match of text.matchAll(/^workspace_capability_calls_total\{capability="calendar\.(calendar\.list|event\.get|event\.list)",[^}]+\} (\d+)$/gm)) {
      totals[match[1] as keyof typeof totals] += Number(match[2]);
    }
    return totals;
  }
  const calendar: string = (await ok("calendar.calendar.list", {}))[0].id;
  const find = async (query: string, filter: Partial<KnowledgeSearchInput> = {}, who = ada) =>
    (await ok("knowledge.search", { query, module: "calendar", ranking: "keyword",
      place: { workspace: "default", type: "calendar.calendar", id: calendar }, ...filter }, who) as KnowledgeSearchPage).passages;
  for (const [start, count] of [[0, 200], [200, 1_000]]) {
    const imported = await ok("calendar.event.import", { calendar, ics: appointments(start, count) });
    assert.equal(imported.created.length, count - start);
    const before = await calls(), started = performance.now();
    assert.deepEqual(await find("Zirconmissing"), []);
    const elapsed = Math.round(performance.now() - started), after = await calls();
    assert.deepEqual(after, { ...before, "calendar.list": before["calendar.list"] + 1 });
    t.diagnostic(count + " unrelated events, " + elapsed + "ms; calendar.list 1, event.get 0, event.list 0");
  }

  const slot = (day: string) => ({ kind: "instant", start: day + "T09:00:00.000Z", end: day + "T09:30:00.000Z" });
  const range = (day: string) => ({ from: Date.parse(day + "T00:00:00Z"), to: Date.parse(day + "T00:00:00Z") + 86_400_000 });
  const initial = await ok("calendar.event.create", { calendar, title: "Original planning", time: slot("2031-05-01"), recurrence: "FREQ=WEEKLY;UNTIL=20310531T235959Z" });
  const firstChanged = slot("2031-05-15").start;
  const { event: following } = await ok("calendar.event.update", { event: initial.id, expectedVersion: initial.version,
    scope: "following", recurrenceId: firstChanged, title: "Café forecast", location: "Juniper room", description: "Notes. ".repeat(260) + "Maple milestone." });
  assert.notEqual(following.id, initial.id);
  await ok("calendar.event.update", { event: following.id, expectedVersion: following.version,
    scope: "this", recurrenceId: firstChanged, time: slot("2031-05-16"), attendees: ["bob"] });
  const current = await calls();
  const [hit] = await find("cafe", { ...range("2031-05-16"), person: "bob" }, bob);
  assert.equal(hit?.resource.id, following.id);
  assert.equal(hit.anchor.kind, "calendarEvent");
  assert.equal(hit.anchor.calendarId, calendar);
  assert.equal(hit.anchor.eventId, following.id);
  assert.equal(hit.anchor.occurrence, slot("2031-05-16").start);
  const opened = await calls();
  // The provider opens the candidate; the aggregate reopens the selected passage before returning its text.
  assert.equal(opened["event.get"] - current["event.get"], 2);
  assert.equal(opened["event.list"] - current["event.list"], 2);
  assert.equal((await ok("knowledge.passage.get", { id: hit.id }, bob)).text, "Café forecast");
  assert.deepEqual(await find("forecast", range("2031-05-15"), bob), []);
  assert.deepEqual(await find("original", range("2031-05-16")), []);
  for (const query of ["Juniper", "Maple"]) assert.equal((await find(query, range("2031-05-16")))[0]?.resource.id, following.id);
  const { event: remaining } = await ok("calendar.event.delete", { event: following.id, scope: "this", recurrenceId: slot("2031-05-22").start });
  assert.deepEqual(await find("forecast", range("2031-05-22")), []);
  await ok("calendar.event.update", { event: following.id, expectedVersion: remaining.version, scope: "this", recurrenceId: firstChanged, attendees: [] });
  assert.deepEqual(await find("forecast", range("2031-05-16"), bob), []);
  assert.equal((await api.capability("knowledge.passage.get", { id: hit.id }, bob)).status, 404);

  await ok("calendar.event.create", { calendar, title: "Private cedar session", visibility: "private", time: slot("2031-06-01") });
  for (const level of ["freeBusy", "read"]) {
    await ok("calendar.access.share", { calendar, level, subject: { kind: "user", id: "bob" } });
    const start = await calls();
    assert.deepEqual(await find("cedar", {}, bob), []);
    assert.deepEqual(await calls(), { ...start, "calendar.list": start["calendar.list"] + 1 });
  }
});
