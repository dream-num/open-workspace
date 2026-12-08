import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { instant } from "@open-workspace/intl/time";
import { memoryCalendar } from "../memory.ts";
import {
  caldavCalendarProvider,
  calendarProviderCatalog,
  googleCalendarProvider,
  microsoftCalendarProvider,
  workspaceCalendarProvider,
} from "./index.ts";

const T0 = Date.UTC(2026, 11, 8, 9, 0, 0);
const T1 = Date.UTC(2026, 11, 8, 10, 0, 0);
const T2 = Date.UTC(2026, 11, 8, 11, 0, 0);
const T3 = Date.UTC(2026, 11, 8, 12, 0, 0);
const T4 = Date.UTC(2026, 11, 8, 14, 0, 0);

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("calendarProviderCatalog declares all four providers with their six abilities", () => {
  const catalog = calendarProviderCatalog();
  assert.deepEqual(catalog.map((p) => p.kind), ["workspace", "google", "microsoft", "caldav"]);
  for (const entry of catalog) {
    assert.equal(typeof entry.abilities.readEvents, "boolean");
    assert.equal(typeof entry.abilities.writeEvents, "boolean");
    assert.equal(typeof entry.abilities.freeBusy, "boolean");
    assert.equal(typeof entry.abilities.invitations, "boolean");
    assert.equal(typeof entry.abilities.rooms, "boolean");
    assert.equal(typeof entry.abilities.changeNotifications, "boolean");
  }
  const caldav = catalog.find((p) => p.kind === "caldav")!;
  assert.equal(caldav.abilities.freeBusy, true);
  assert.equal(caldav.abilities.writeEvents, true);
  assert.equal(caldav.abilities.rooms, false);
});

test("workspaceCalendarProvider projects native events into minimal spans without titles and supports writeEvent", async () => {
  const repo = memoryCalendar();
  const provider = workspaceCalendarProvider({ repository: repo });
  assert.equal(provider.kind, "workspace");
  assert.equal((await provider.testConnection({ workspace: "w1", userId: "ada", accountLabel: "ada" })).ok, true);

  const created = await provider.writeEvent(
    { workspace: "w1", userId: "ada", accountLabel: "Ada" },
    { title: "Private Strategy Review", startAt: T1, endAt: T2 },
  );
  assert.ok(created.externalEventId);

  const spans = await provider.listWindowBusy(
    { workspace: "w1", userId: "ada", accountLabel: "Ada" },
    { from: T0, to: T4 },
  );
  assert.deepEqual(spans, [{ startAt: T1, endAt: T2, busyKind: "meeting" }]);
  assert.equal(JSON.stringify(spans).includes("Private Strategy Review"), false);

  const fb = await provider.fetchFreeBusy(
    { workspace: "w1", userId: "ada", accountLabel: "Ada" },
    { from: T0, to: T4 },
  );
  assert.deepEqual(fb, [{ startAt: T1, endAt: T2, busyKind: "busy" }]);
});

test("googleCalendarProvider requests narrow fields, strips titles, falls back to freeBusy, and supports writeEvent", async () => {
  const calls: { url: string; method: string; body?: string; auth?: string | null }[] = [];
  let forbidEventsList = false;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined, auth: headers.get("authorization") });
    if (url.includes("/calendarList")) return jsonResponse({ items: [{ id: "primary" }] });
    if (url.includes("/calendar/v3/freeBusy")) {
      return jsonResponse({
        calendars: { "bob@example.com": { busy: [{ start: instant(T1), end: instant(T2) }] } },
      });
    }
    if (url.includes("/calendars/primary/events") && method === "GET") {
      if (forbidEventsList) return jsonResponse({ error: { message: "Forbidden" } }, 403);
      return jsonResponse({
        items: [
          { status: "confirmed", eventType: "default", summary: "SECRET_GOOGLE_TITLE", start: { dateTime: instant(T1) }, end: { dateTime: instant(T2) } },
          { status: "confirmed", eventType: "focusTime", summary: "DEEP_WORK_SECRET", start: { dateTime: instant(T2) }, end: { dateTime: instant(T3) } },
          { status: "confirmed", eventType: "outOfOffice", summary: "DOCTOR_SECRET", start: { dateTime: instant(T3) }, end: { dateTime: instant(T4) } },
          { status: "cancelled", eventType: "default", start: { dateTime: instant(T0) }, end: { dateTime: instant(T1) } },
          { status: "confirmed", transparency: "transparent", start: { dateTime: instant(T0) }, end: { dateTime: instant(T1) } },
        ],
      });
    }
    if (url.includes("/calendars/primary/events") && method === "POST") {
      return jsonResponse({ id: "g-evt-1", iCalUID: "uid-g-1@open-workspace" });
    }
    return jsonResponse({}, 404);
  };

  const provider = googleCalendarProvider({ fetch: mockFetch, baseUrl: "https://google.standin.test" });
  const ctx = { workspace: "w1", userId: "bob", accountLabel: "bob@example.com", credential: { accessToken: "g-tok" } };

  assert.equal((await provider.testConnection(ctx)).ok, true);
  const spans = await provider.listWindowBusy(ctx, { from: T0, to: T4 });
  assert.deepEqual(spans, [
    { startAt: T1, endAt: T2, busyKind: "meeting" },
    { startAt: T2, endAt: T3, busyKind: "focus_time" },
    { startAt: T3, endAt: T4, busyKind: "out_of_office" },
  ]);
  assert.equal(JSON.stringify(spans).includes("SECRET"), false);
  const listCall = calls.find((c) => c.url.includes("/calendars/primary/events") && c.method === "GET");
  assert.ok(listCall?.url.includes("fields=items%28status%2Ctransparency%2CeventType%2Cstart%2Cend%29"));

  forbidEventsList = true;
  const fallback = await provider.listWindowBusy(ctx, { from: T0, to: T4 });
  assert.deepEqual(fallback, [{ startAt: T1, endAt: T2, busyKind: "busy" }]);

  const written = await provider.writeEvent(ctx, { title: "Review", startAt: T1, endAt: T2, timeZone: "UTC" });
  assert.equal(written.externalEventId, "g-evt-1");
});

test("microsoftCalendarProvider queries calendarView with narrow $select, parses Graph UTC datetimes, and writes events", async () => {
  const calls: { url: string; method: string; body?: string }[] = [];
  let rejectAuth = false;
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });
    if (rejectAuth) return jsonResponse({ error: { code: "InvalidAuthenticationToken" } }, 401);
    if (url.includes("/v1.0/me/calendar?")) return jsonResponse({ id: "primary-cal" });
    if (url.includes("/v1.0/me/calendarView")) {
      return jsonResponse({
        value: [
          {
            subject: "CONFIDENTIAL_BOARD_MEETING",
            showAs: "busy",
            isCancelled: false,
            start: { dateTime: "2026-12-08T10:00:00.0000000", timeZone: "UTC" },
            end: { dateTime: "2026-12-08T11:00:00.0000000", timeZone: "UTC" },
          },
          {
            subject: "PRIVATE_FOCUS",
            showAs: "busy",
            categories: ["Focus time"],
            start: { dateTime: "2026-12-08T11:00:00.0000000", timeZone: "UTC" },
            end: { dateTime: "2026-12-08T12:00:00.0000000", timeZone: "UTC" },
          },
          {
            subject: "FREE_FYI",
            showAs: "free",
            start: { dateTime: "2026-12-08T09:00:00.0000000", timeZone: "UTC" },
            end: { dateTime: "2026-12-08T10:00:00.0000000", timeZone: "UTC" },
          },
          {
            subject: "VACATION",
            showAs: "oof",
            start: { dateTime: "2026-12-08T12:00:00.0000000", timeZone: "UTC" },
            end: { dateTime: "2026-12-08T14:00:00.0000000", timeZone: "UTC" },
          },
        ],
      });
    }
    if (url.includes("/v1.0/me/calendar/getSchedule")) {
      return jsonResponse({
        value: [{
          scheduleId: "bob@contoso.com",
          scheduleItems: [
            { status: "busy", start: { dateTime: "2026-12-08T10:00:00", timeZone: "UTC" }, end: { dateTime: "2026-12-08T11:00:00", timeZone: "UTC" } },
          ],
        }],
      });
    }
    if (url.includes("/v1.0/me/events") && method === "POST") {
      return jsonResponse({ id: "ms-evt-42", iCalUId: "ms-uid-42" }, 201);
    }
    return jsonResponse({}, 404);
  };

  const provider = microsoftCalendarProvider({ fetch: mockFetch, baseUrl: "https://graph.standin.test" });
  const ctx = { workspace: "w1", userId: "bob", accountLabel: "bob@contoso.com", credential: { accessToken: "ms-tok" } };

  assert.equal((await provider.testConnection(ctx)).ok, true);
  const spans = await provider.listWindowBusy(ctx, { from: T0, to: T4 });
  assert.deepEqual(spans, [
    { startAt: T1, endAt: T2, busyKind: "meeting" },
    { startAt: T2, endAt: T3, busyKind: "focus_time" },
    { startAt: T3, endAt: T4, busyKind: "out_of_office" },
  ]);
  assert.equal(JSON.stringify(spans).includes("CONFIDENTIAL"), false);
  const viewCall = calls.find((c) => c.url.includes("/v1.0/me/calendarView"));
  assert.ok(viewCall?.url.includes("%24select=start%2Cend%2CshowAs%2CisCancelled%2Ccategories"));

  const fb = await provider.fetchFreeBusy(ctx, { from: T0, to: T4 });
  assert.deepEqual(fb, [{ startAt: T1, endAt: T2, busyKind: "meeting" }]);

  const written = await provider.writeEvent(ctx, { title: "Decision Review", startAt: T1, endAt: T2, timeZone: "UTC" });
  assert.equal(written.externalEventId, "ms-evt-42");

  rejectAuth = true;
  await assert.rejects(
    () => provider.listWindowBusy(ctx, { from: T0, to: T4 }),
    (err: unknown) => err instanceof WorkspaceError && err.code === "precondition_failed",
  );
});

test("caldavCalendarProvider parses RFC 4791 free-busy-query & calendar-query without storing titles and writes VEVENT via PUT", async () => {
  const calls: { url: string; method: string; auth?: string | null; body?: string }[] = [];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === "string" ? init.body : undefined;
    calls.push({ url, method, auth: headers.get("authorization"), body });
    if (method === "OPTIONS") return new Response("", { status: 200 });
    if (method === "REPORT" && body?.includes("free-busy-query")) {
      return new Response(
        "BEGIN:VCALENDAR\r\nBEGIN:VFREEBUSY\r\nFREEBUSY;FBTYPE=BUSY:20261208T100000Z/20261208T110000Z\r\nFREEBUSY;FBTYPE=FREE:20261208T110000Z/20261208T120000Z\r\nEND:VFREEBUSY\r\nEND:VCALENDAR\r\n",
        { status: 200, headers: { "content-type": "text/calendar" } },
      );
    }
    if (method === "REPORT" && body?.includes("calendar-query")) {
      const xml = `<?xml version="1.0" encoding="utf-8"?>
<D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:response>
    <D:propstat>
      <D:prop>
        <C:calendar-data>BEGIN:VCALENDAR
BEGIN:VEVENT
UID:caldav-1
SUMMARY:SECRET_CALDAV_BOARD_TOPIC
DTSTART:20261208T100000Z
DTEND:20261208T110000Z
END:VEVENT
BEGIN:VEVENT
UID:caldav-2
SUMMARY:SECRET_FOCUS
CATEGORIES:Focus
DTSTART:20261208T110000Z
DTEND:20261208T120000Z
END:VEVENT
BEGIN:VEVENT
UID:caldav-3
SUMMARY:TRANSPARENT_REMINDER
TRANSP:TRANSPARENT
DTSTART:20261208T090000Z
DTEND:20261208T100000Z
END:VEVENT
END:VCALENDAR</C:calendar-data>
      </D:prop>
    </D:propstat>
  </D:response>
</D:multistatus>`;
      return new Response(xml, { status: 207, headers: { "content-type": "application/xml" } });
    }
    if (method === "PUT") return new Response("", { status: 201 });
    return new Response("", { status: 404 });
  };

  const provider = caldavCalendarProvider({ fetch: mockFetch });
  const ctx = {
    workspace: "w1",
    userId: "carol",
    accountLabel: "carol@caldav.test",
    endpointUrl: "https://caldav.standin.test/calendars/carol",
    credential: { username: "carol", password: "app-password" },
  };

  assert.equal((await provider.testConnection(ctx)).ok, true);
  assert.ok(calls[0].auth?.startsWith("Basic "));

  const fb = await provider.fetchFreeBusy(ctx, { from: T0, to: T4 });
  assert.deepEqual(fb, [{ startAt: T1, endAt: T2, busyKind: "busy" }]);

  const spans = await provider.listWindowBusy(ctx, { from: T0, to: T4 });
  assert.deepEqual(spans, [
    { startAt: T1, endAt: T2, busyKind: "meeting" },
    { startAt: T2, endAt: T3, busyKind: "focus_time" },
  ]);
  assert.equal(JSON.stringify(spans).includes("SECRET"), false);

  const written = await provider.writeEvent(ctx, { title: "Review Sync", startAt: T1, endAt: T2, uid: "review-1@open-workspace" });
  assert.equal(written.externalEventId, "review-1@open-workspace");
  const putCall = calls.find((c) => c.method === "PUT");
  assert.ok(putCall?.url.endsWith("/review-1%40open-workspace.ics"));
  assert.ok(putCall?.body?.includes("SUMMARY:Review Sync"));
});
