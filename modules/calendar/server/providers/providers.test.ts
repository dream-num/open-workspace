import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { WorkspaceError } from "@open-workspace/core/errors";
import { instant } from "@open-workspace/intl/time";
import { memoryCalendar } from "../memory.ts";
import {
  caldavCalendarProvider,
  calendarProviderCatalog,
  checkProviderEndpoint,
  EXTERNAL_CALENDAR_MAX_RESPONSE_BYTES,
  extractCalendarDataBlocks,
  googleCalendarProvider,
  guardedProviderFetch,
  microsoftCalendarProvider,
  normalizeProviderEndpoint,
  parseCaldavBusyPayload,
  parseExternalDateTime,
  parseIcalTimestamp,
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
    if (url.includes("/calendar/v3/freeBusy")) {
      return jsonResponse({
        calendars: { "bob@example.com": { busy: [{ start: instant(T1), end: instant(T2) }] } },
      });
    }
    if (url.includes("/calendars/bob%40example.com/events") && method === "GET") {
      if (forbidEventsList) return jsonResponse({ error: { message: "Forbidden" } }, 403);
      if (new URL(url).searchParams.get("pageToken") === "second") return jsonResponse({
        items: [{ eventType: "outOfOffice", start: { dateTime: instant(T3) }, end: { dateTime: instant(T4) } }],
      });
      return jsonResponse({
        nextPageToken: "second",
        items: [
          { status: "confirmed", eventType: "default", summary: "SECRET_GOOGLE_TITLE", start: { dateTime: instant(T1) }, end: { dateTime: instant(T2) } },
          { status: "confirmed", eventType: "focusTime", summary: "DEEP_WORK_SECRET", start: { dateTime: instant(T2) }, end: { dateTime: instant(T3) } },
          { status: "cancelled", eventType: "default", start: { dateTime: instant(T0) }, end: { dateTime: instant(T1) } },
          { attendees: [{ self: true, responseStatus: "declined" }], start: { dateTime: instant(T0) }, end: { dateTime: instant(T1) } },
          { status: "confirmed", transparency: "transparent", start: { dateTime: instant(T0) }, end: { dateTime: instant(T1) } },
        ],
      });
    }
    if (url.includes("/calendars/bob%40example.com/events") && method === "POST") {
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
  const listCall = calls.find((c) => c.url.includes("/calendars/bob%40example.com/events") && c.method === "GET");
  assert.equal(new URL(listCall!.url).searchParams.get("maxAttendees"), "1");
  assert.equal(new URL(listCall!.url).searchParams.get("fields"), "nextPageToken,timeZone,items(status,transparency,eventType,start,end,attendees(self,responseStatus))");

  forbidEventsList = true;
  const fallback = await provider.listWindowBusy(ctx, { from: T0, to: T4 });
  assert.deepEqual(fallback, [{ startAt: T1, endAt: T2, busyKind: "busy" }]);

  const written = await provider.writeEvent(ctx, { title: "Review", startAt: T1, endAt: T2, timeZone: "UTC",
    allDay: { start: "2026-12-08", end: "2026-12-09" }, recurrence: "FREQ=DAILY;COUNT=3" });
  assert.equal(written.externalEventId, "g-evt-1");
  const body = JSON.parse(calls.at(-1)!.body!);
  assert.deepEqual(body.recurrence, ["RRULE:FREQ=DAILY;COUNT=3"]);
  assert.deepEqual(body.start, { date: "2026-12-08" });
  assert.deepEqual(body.end, { date: "2026-12-09" });
});

test("Google per-calendar free/busy errors do not replace availability with an empty result", async () => {
  const provider = googleCalendarProvider({ fetch: async () => jsonResponse({ calendars: {
    primary: { errors: [{ reason: "notFound" }], busy: [] },
  } }) });
  await assert.rejects(provider.fetchFreeBusy({
    workspace: "w1", userId: "bob", accountLabel: "primary", credential: { accessToken: "g-tok" },
  }, { from: T0, to: T4 }), { code: "unavailable" });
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

/* ---- Round 1 Security & Reliability Regression Tests ---- */

test("SSRF & plaintext HTTP protection refuses metadata, loopback, private IP, IPv4-mapped IPv6, file://, public http://, and query/fragment base URLs", async () => {
  const blockedUrls = [
    "http://169.254.169.254/latest/meta-data",
    "https://169.254.169.254/latest/meta-data",
    "http://127.0.0.1:8080/caldav",
    "https://127.0.0.1:8080/caldav",
    "http://localhost:8080/caldav",
    "https://localhost:8080/caldav",
    "https://10.0.0.1/caldav",
    "https://192.168.1.10/caldav",
    "https://[::1]:8443/caldav",
    "https://[fe80::1]/caldav",
    "https://[fc00::1]/caldav",
    "https://[::ffff:169.254.169.254]/caldav",
    "file:///etc/passwd",
    "http://graph.microsoft.com",
    "http://www.googleapis.com",
    "https://graph.microsoft.com/v1.0?extra=1",
    "https://graph.microsoft.com/v1.0#fragment",
    "https://user:pass@graph.microsoft.com",
  ];

  for (const url of blockedUrls) {
    assert.throws(
      () => normalizeProviderEndpoint(url, "TestProvider", { privateNetworks: false, loopback: false }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input",
      `Expected normalizeProviderEndpoint to reject ${url}`,
    );
    await assert.rejects(
      () => checkProviderEndpoint(url, "TestProvider", { privateNetworks: false, loopback: false }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input",
      `Expected checkProviderEndpoint to reject ${url}`,
    );
  }

  // Even with loopback enabled (testing mode), cloud metadata, private IPs, and public HTTP remain blocked.
  for (const url of [
    "http://169.254.169.254/latest/meta-data",
    "https://[::ffff:169.254.169.254]/caldav",
    "https://10.0.0.1/caldav",
    "http://graph.microsoft.com",
    "file:///etc/passwd",
  ]) {
    await assert.rejects(
      () => checkProviderEndpoint(url, "TestProvider", { privateNetworks: false, loopback: true }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input",
      `Expected testing mode to still reject ${url}`,
    );
  }

  // Loopback HTTP is allowed ONLY when loopback: true.
  assert.equal(
    await checkProviderEndpoint("http://127.0.0.1:4321/", "Microsoft", { privateNetworks: false, loopback: true }),
    "http://127.0.0.1:4321",
  );

  // Providers refuse SSRF URLs at request time without invoking fetch.
  let fetchCalled = false;
  const neverFetch: typeof fetch = async () => {
    fetchCalled = true;
    return jsonResponse({});
  };
  const providers = [
    googleCalendarProvider({ fetch: neverFetch }),
    microsoftCalendarProvider({ fetch: neverFetch }),
    caldavCalendarProvider({ fetch: neverFetch }),
  ];
  for (const provider of providers) {
    for (const badUrl of ["https://169.254.169.254", "https://[::ffff:169.254.169.254]", "http://127.0.0.1:9999", "http://public.example.com"]) {
      await assert.rejects(
        () => provider.listWindowBusy(
          { workspace: "w1", userId: "u1", accountLabel: "u@example.com", endpointUrl: badUrl, credential: { accessToken: "tok" } },
          { from: T0, to: T4 },
        ),
        (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input",
        `Expected ${provider.kind} to reject ${badUrl}`,
      );
    }
  }
  assert.equal(fetchCalled, false, "fetch must never be invoked for SSRF URLs");
});

test("guardedProviderFetch refuses redirects, enforces loopback rule, and enforces streaming byte cap over live HTTP", async (t) => {
  let mode: "redirect" | "oversized" | "ok" = "redirect";
  const server = createServer((_req, res) => {
    if (mode === "redirect") {
      res.writeHead(302, { location: "http://169.254.169.254/latest/meta-data" });
      res.end();
      return;
    }
    if (mode === "oversized") {
      res.writeHead(200, { "content-type": "application/json" });
      // Stream chunks exceeding a 64 KB cap without Content-Length.
      const chunk = Buffer.alloc(16 * 1024, 0x61);
      for (let i = 0; i < 8; i++) res.write(chunk);
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;

  // Non-testing rules block loopback completely.
  const prodFetch = guardedProviderFetch({ privateNetworks: false, loopback: false });
  await assert.rejects(
    () => prodFetch(`${baseUrl}/test`),
    (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input",
  );

  // Testing rules allow loopback, but refuse 302 redirects.
  const testFetch = guardedProviderFetch({ privateNetworks: false, loopback: true }, 64 * 1024);
  mode = "redirect";
  await assert.rejects(
    () => testFetch(`${baseUrl}/test`),
    (err: unknown) => err instanceof WorkspaceError && err.code === "unavailable" && /redirect/i.test(err.message),
  );

  // Oversized streaming response is destroyed and rejected.
  mode = "oversized";
  await assert.rejects(
    () => testFetch(`${baseUrl}/test`),
    (err: unknown) => err instanceof WorkspaceError && err.code === "unavailable" && /maximum allowed size/i.test(err.message),
  );

  // Normal small response succeeds.
  mode = "ok";
  const okRes = await testFetch(`${baseUrl}/test`);
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { ok: true });
});

test("Google, Microsoft, and CalDAV providers bound streamed response bodies and cancel streams on overflow", async () => {
  const makeOversizedStreamResponse = () => {
    let cancelled = false;
    const chunk = new Uint8Array(256 * 1024).fill(0x20);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= EXTERNAL_CALENDAR_MAX_RESPONSE_BYTES + 512 * 1024) {
          controller.close();
          return;
        }
        sent += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });
    return { response: new Response(stream, { status: 200 }), wasCancelled: () => cancelled };
  };

  for (const kind of ["google", "microsoft", "caldav"] as const) {
    const tracker = makeOversizedStreamResponse();
    const mockFetch: typeof fetch = async () => tracker.response;
    const provider = kind === "google"
      ? googleCalendarProvider({ fetch: mockFetch, baseUrl: "https://google.standin.test" })
      : kind === "microsoft"
        ? microsoftCalendarProvider({ fetch: mockFetch, baseUrl: "https://graph.standin.test" })
        : caldavCalendarProvider({ fetch: mockFetch, baseUrl: "https://caldav.standin.test/cal" });

    await assert.rejects(
      () => provider.listWindowBusy(
        { workspace: "w1", userId: "u1", accountLabel: "u@example.com", credential: { accessToken: "tok" } },
        { from: T0, to: T4 },
      ),
      (err: unknown) => err instanceof WorkspaceError && err.code === "unavailable" && /maximum allowed size/i.test(err.message),
      `${kind} must reject oversized streamed body`,
    );
    assert.equal(tracker.wasCancelled(), true, `${kind} must cancel oversized body stream`);
  }
});

test("extractCalendarDataBlocks & parseCaldavBusyPayload scan pathological repeated <calendar-data> tags in linear time", () => {
  const pathological = "<calendar-data>".repeat(50_000);
  const start = performance.now();
  const blocks = extractCalendarDataBlocks(pathological);
  const elapsedMs = performance.now() - start;
  assert.deepEqual(blocks, []);
  assert.ok(elapsedMs < 500, `Expected linear-time scan (<500ms), took ${elapsedMs.toFixed(1)}ms`);

  const pathologicalPrefixed = "<C:calendar-data xmlns:C=\"urn:ietf:params:xml:ns:caldav\">".repeat(20_000);
  const start2 = performance.now();
  const spans = parseCaldavBusyPayload(pathologicalPrefixed, { from: T0, to: T4 });
  const elapsedMs2 = performance.now() - start2;
  assert.deepEqual(spans, []);
  assert.ok(elapsedMs2 < 500, `Expected linear-time prefixed scan (<500ms), took ${elapsedMs2.toFixed(1)}ms`);

  // Handles self-closing tags alongside real CDATA calendar-data blocks.
  const mixed = `<D:multistatus><D:prop><C:calendar-data/></D:prop><D:prop><C:calendar-data><![CDATA[BEGIN:VCALENDAR
BEGIN:VEVENT
DTSTART:20261208T100000Z
DTEND:20261208T110000Z
END:VEVENT
END:VCALENDAR]]></C:calendar-data></D:prop></D:multistatus>`;
  assert.deepEqual(parseCaldavBusyPayload(mixed, { from: T0, to: T4 }), [{ startAt: T1, endAt: T2, busyKind: "meeting" }]);
});

test("caldavCalendarProvider rejects CRLF/control-character injection in UID and attendees", async () => {
  let fetchCalled = false;
  const mockFetch: typeof fetch = async () => {
    fetchCalled = true;
    return new Response("", { status: 201 });
  };
  const provider = caldavCalendarProvider({ fetch: mockFetch, baseUrl: "https://caldav.standin.test/cal" });
  const ctx = { workspace: "w1", userId: "carol", accountLabel: "carol@caldav.test", credential: { accessToken: "tok" } };

  for (const badUid of ["ok\r\nSUMMARY:Injected", "ok\nX-EVIL:1", "has space", "nul\x00byte"]) {
    await assert.rejects(
      () => provider.writeEvent(ctx, { title: "Review", startAt: T1, endAt: T2, uid: badUid }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input",
      `Expected UID ${JSON.stringify(badUid)} to be rejected`,
    );
  }

  for (const badAttendee of [
    "victim@example.com\r\nATTENDEE:mailto:evil@attacker.test",
    "victim@example.com\nX-INJECT:1",
    "bad;CN=Injected@example.com",
    "not-an-email",
  ]) {
    await assert.rejects(
      () => provider.writeEvent(ctx, { title: "Review", startAt: T1, endAt: T2, attendees: [badAttendee] }),
      (err: unknown) => err instanceof WorkspaceError && err.code === "invalid_input",
      `Expected attendee ${JSON.stringify(badAttendee)} to be rejected`,
    );
  }
  assert.equal(fetchCalled, false, "CalDAV PUT must never fire for injected UID or attendee");

  // Valid attendees and lone-CR summary are safely written/escaped.
  let putBody = "";
  const okProvider = caldavCalendarProvider({
    fetch: async (_url, init) => {
      putBody = String(init?.body ?? "");
      return new Response("", { status: 201 });
    },
    baseUrl: "https://caldav.standin.test/cal",
  });
  await okProvider.writeEvent(ctx, {
    title: "Line1\rLine2",
    startAt: T1,
    endAt: T2,
    uid: "safe-uid@open-workspace",
    attendees: ["alice+review@example.com"],
  });
  assert.ok(putBody.includes("SUMMARY:Line1\\nLine2"));
  assert.ok(putBody.includes("ATTENDEE:mailto:alice+review@example.com"));
});

test("parseExternalDateTime & CalDAV TZID resolve non-UTC IANA and Windows time zones accurately", () => {
  // America/New_York in winter (December) is EST (UTC-5): 09:00 EST == 14:00 UTC.
  assert.equal(parseExternalDateTime("2026-12-08T09:00:00", "America/New_York"), Date.UTC(2026, 11, 8, 14, 0, 0));
  // Microsoft Graph 7-digit fractional seconds with Windows TZ name.
  assert.equal(parseExternalDateTime("2026-12-08T09:00:00.0000000", "Eastern Standard Time"), Date.UTC(2026, 11, 8, 14, 0, 0));
  // America/New_York in summer (July) is EDT (UTC-4): 09:00 EDT == 13:00 UTC.
  assert.equal(parseExternalDateTime("2026-07-08T09:00:00", "America/New_York"), Date.UTC(2026, 6, 8, 13, 0, 0));
  // Asia/Tokyo is JST (UTC+9): 19:00 JST == 10:00 UTC.
  assert.equal(parseExternalDateTime("2026-12-08T19:00:00", "Asia/Tokyo"), Date.UTC(2026, 11, 8, 10, 0, 0));
  assert.equal(parseExternalDateTime("2026-12-08T19:00:00", "Tokyo Standard Time"), Date.UTC(2026, 11, 8, 10, 0, 0));

  // CalDAV parseIcalTimestamp with TZID.
  assert.equal(parseIcalTimestamp("20261208T090000", "America/New_York"), Date.UTC(2026, 11, 8, 14, 0, 0));
  assert.equal(parseIcalTimestamp("20261208T190000", "Asia/Tokyo"), Date.UTC(2026, 11, 8, 10, 0, 0));

  // CalDAV VEVENT with TZID parameter on DTSTART/DTEND.
  const ics = [
    "BEGIN:VCALENDAR",
    "BEGIN:VEVENT",
    "SUMMARY:SECRET_NYC_CALL",
    "DTSTART;TZID=America/New_York:20261208T050000",
    "DTEND;TZID=America/New_York:20261208T060000",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "SUMMARY:SECRET_TOKYO_CALL",
    'DTSTART;TZID="Asia/Tokyo":20261208T200000',
    'DTEND;TZID="Asia/Tokyo":20261208T210000',
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const spans = parseCaldavBusyPayload(ics, { from: T0, to: T4 });
  assert.deepEqual(spans, [
    { startAt: T1, endAt: T2, busyKind: "meeting" }, // 05:00-06:00 EST == 10:00-11:00 UTC
    { startAt: T2, endAt: T3, busyKind: "meeting" }, // 20:00-21:00 JST == 11:00-12:00 UTC
  ]);
  assert.equal(JSON.stringify(spans).includes("SECRET"), false);
});
