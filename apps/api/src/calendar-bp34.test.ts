import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP34 Calendar parity end-to-end API contract across BOTH SQLite and PostgreSQL, over HTTP and MCP:
 * 1. Conference rooms, buildings & bookable equipment resources (conflict-preventing auto-accept/decline)
 * 2. Working location (repeating weekly & per-day overrides) & Out-of-Office / Focus Time auto-decline
 * 3. Personal Time Insights breakdown, busiest day, top collaborators & target comparison
 * 4. Shared team calendars (multi-writer, group access, discover/subscribe, live ACLs & cross-org isolation)
 * 5. Events automatically from Mail (ICS, Schema.org JSON-LD, plain-text hotel/flight, provenance, idempotency, opt-out)
 * 6. AI scheduling assistance (disabled reason when unconfigured, multi-attendee group scheduling, room & working-location awareness, rescheduling)
 */

const MODULES = "files,drive,organization,authorization,admin,localization,models,mail,calendar";
const MAIL_SECRET = "bp34-mail-secret";
const MODEL_KEY = "stub-key-for-tests";
const jmapStandIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));
const modelStandIn = fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url));

async function launchJmap(context: TestContext) {
  const child = spawn(process.execPath, [jmapStandIn], {
    env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${MAIL_SECRET}` },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

async function launchModelStub(context: TestContext) {
  const child = spawn(process.execPath, [modelStandIn], { stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  const { port } = JSON.parse(line) as { port: number };
  return { port, url: `http://127.0.0.1:${port}/v1`, control: `http://127.0.0.1:${port}/stub/` };
}

let pgServer: TestPostgres | undefined;
before(async () => { pgServer = await startTestPostgres(); });
after(async () => { await pgServer?.stop(); });

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP34 calendar parity — rooms/resources, working locations/OOO, Time Insights, shared team calendars, events from Mail, AI scheduling over HTTP and MCP`, async (t) => {
    const jmapUrl = await launchJmap(t);
    const stub = await launchModelStub(t);
    const app = await accountsServer(t, {
      WORKSPACE_MODULES: MODULES,
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(engine === "postgres" ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer!.database() } : {}),
    });

    await app.database.accounts.addAdministrator("hedy@example.com", Date.now());
    const hedy = await app.person("hedy", "owner");
    await app.database.accounts.claimAdministrator("hedy@example.com", "hedy");
    const grace = await app.person("grace", "member");
    const ada = await app.person("ada", "member");
    const bob = await app.person("bob", "member");

    // Second isolated workspace for cross-org checks.
    await app.database.organization.putOrganization({ id: "other-org", name: "Other Org", joinPolicy: "invitation", createdAt: Date.now(), createdBy: "test" });
    const outsider = await app.person("outsider", "owner", "other-org");
    const program = await app.app("CalBot", grace);

    const http = async <T = Record<string, unknown>>(id: string, input: object = {}, who: Headers = hedy): Promise<T> => {
      const answer = await app.capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async (id: string, input: object = {}, headers: Headers = program.headers) => {
      const { body } = await app.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, headers);
      assert.ok(body.result, JSON.stringify(body));
      return {
        refused: Boolean(body.result.isError),
        text: body.result.content[0].text as string,
        body: body.result.isError ? body.result.structuredContent : JSON.parse(body.result.content[0].text),
      };
    };
    const mcp = async <T = Record<string, unknown>>(id: string, input: object = {}, headers: Headers = program.headers): Promise<T> => {
      let answer = await tool(id, input, headers);
      if (answer.refused && await app.confirm(answer.body, grace)) answer = await tool(id, input, headers);
      assert.ok(!answer.refused, `${id}: ${answer.text}`);
      return answer.body as T;
    };
    const setSetting = async (key: string, value: unknown, who: Headers = hedy) => {
      const list = await http<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, who);
      const own = list.find((s) => s.key === key)?.own;
      await http("admin.setting.change", { key, value, expectedVersion: own?.version ?? 0 }, who);
    };
    const published = async (type: string) =>
      (await app.database.work.outbox.list({ workspace: "default", type, limit: 50 })).map((e) => e.data as Record<string, unknown>);

    /* ---- 1. Conference rooms, buildings & bookable equipment resources ---- */
    // Non-admin cannot create buildings or resources.
    const nonAdminBld = await app.capability("calendar.building.create", { name: "Unauthorized" }, grace);
    assert.equal(nonAdminBld.status, 403);
    const nonAdminRes = await app.capability("calendar.resource.create", { kind: "room", name: "Unauthorized" }, grace);
    assert.equal(nonAdminRes.status, 403);

    const hq = await http<{ id: string; version: number; name: string; floors: string[] }>("calendar.building.create", {
      name: "HQ Tower", floors: ["1F", "2F", "3F"], address: "100 Main St",
    });
    assert.equal(hq.name, "HQ Tower");
    const hqUpdated = await http<{ id: string; version: number; floors: string[] }>("calendar.building.update", {
      id: hq.id, expectedVersion: hq.version, floors: ["1F", "2F", "3F", "4F"],
    });
    assert.equal(hqUpdated.version, 2);

    const boardroom = await http<{ id: string; version: number; name: string; buildingName?: string; capacity?: number }>("calendar.resource.create", {
      kind: "room", name: "Aurora Boardroom", buildingId: hq.id, floor: "3F", capacity: 10, features: ["Projector", "Whiteboard"],
    });
    assert.equal(boardroom.buildingName, "HQ Tower");
    assert.equal(boardroom.capacity, 10);

    const projector = await http<{ id: string; version: number; kind: string }>("calendar.resource.create", {
      kind: "equipment", name: "4K Mobile Projector", buildingId: hq.id, features: ["HDMI", "USB-C"],
    });
    assert.equal(projector.kind, "equipment");

    // Cross-org isolation: outsider cannot see HQ Tower or Aurora Boardroom.
    const outsiderRes = await http<{ resources: unknown[] }>("calendar.resource.list", {}, outsider);
    assert.equal(outsiderRes.resources.length, 0);

    // Book room on first event -> auto-accepted.
    const ev1 = await http<{ id: string; version: number; resources?: { id: string; status: string }[] }>("calendar.event.create", {
      title: "Architecture review",
      time: { kind: "instant", start: "2036-06-10T10:00:00.000Z", end: "2036-06-10T11:00:00.000Z" },
      resources: [boardroom.id, projector.id],
    }, hedy);
    assert.deepEqual(ev1.resources?.map((r) => [r.id, r.status]), [[boardroom.id, "accepted"], [projector.id, "accepted"]]);

    // Check live availability via MCP during occupied slot -> busy.
    const availBusy = await mcp<{ resources: { id: string; available: boolean }[] }>("calendar.resource.availability", {
      resources: [boardroom.id], from: "2036-06-10T10:00:00.000Z", to: "2036-06-10T11:00:00.000Z",
    });
    assert.equal(availBusy.resources[0].available, false);

    // Book overlapping event with the same room -> conflict prevented via auto-decline!
    const evConflict = await http<{ id: string; version: number; resources?: { id: string; status: string }[] }>("calendar.event.create", {
      title: "Competing sync",
      time: { kind: "instant", start: "2036-06-10T10:30:00.000Z", end: "2036-06-10T11:30:00.000Z" },
      resources: [boardroom.id],
    }, grace);
    assert.deepEqual(evConflict.resources?.map((r) => [r.id, r.status]), [[boardroom.id, "declined"]]);

    // Delete first event -> room becomes free -> updating competing event accepts the room!
    await http("calendar.event.delete", { event: ev1.id }, hedy);
    const evRetried = await http<{ event: { resources?: { id: string; status: string }[] } }>("calendar.event.update", {
      event: evConflict.id, expectedVersion: evConflict.version, resources: [boardroom.id],
    }, grace);
    assert.deepEqual(evRetried.event.resources?.map((r) => [r.id, r.status]), [[boardroom.id, "accepted"]]);
    await http("calendar.event.delete", { event: evConflict.id }, grace);

    assert.ok((await published("calendar.building.changed")).length >= 2);
    assert.ok((await published("calendar.resource.changed")).length >= 2);

    /* ---- 2. Working location & Out-of-Office / Focus Time auto-decline ---- */
    // Set repeating weekly location (Mon–Fri at HQ Tower) over MCP, plus a per-day Home override on 2036-06-11.
    await mcp("calendar.worklocation.set", { weekdays: [1, 2, 3, 4, 5], kind: "building", buildingId: hq.id });
    await http("calendar.worklocation.set", { date: "2036-06-11", kind: "home" }, grace);
    await http("calendar.worklocation.set", { weekdays: [1, 2, 3, 4, 5], kind: "building", buildingId: hq.id }, hedy);
    await http("calendar.worklocation.set", { weekdays: [1, 2, 3, 4, 5], kind: "building", buildingId: hq.id }, ada);

    const listedLocs = await http<{ enabled: boolean; people: { person: string; locations: { date: string; kind: string; buildingName?: string; source: string }[] }[] }>(
      "calendar.worklocation.list", { from: "2036-06-10", to: "2036-06-11", people: ["grace"] }, hedy,
    );
    assert.equal(listedLocs.enabled, true);
    const graceLocs = listedLocs.people.find((p) => p.person === "grace")!.locations;
    assert.deepEqual(graceLocs.map((l) => [l.date, l.kind, l.buildingName ?? "", l.source]), [
      ["2036-06-10", "building", "HQ Tower", "weekly"],
      ["2036-06-11", "home", "", "override"],
    ]);

    // Free/busy also returns working locations for colleagues.
    const fbWithLoc = await http<{ calendars: { person?: string; workingLocations?: { date: string; kind: string }[] }[] }>("calendar.freebusy.query", {
      people: ["grace"], from: "2036-06-10T00:00:00.000Z", to: "2036-06-12T00:00:00.000Z", timeZone: "UTC",
    }, hedy);
    assert.equal(fbWithLoc.calendars[0].workingLocations?.find((l) => l.date === "2036-06-11")?.kind, "home");

    // Out-of-Office event auto-declines overlapping invitations!
    const existingInv = await http<{ id: string }>("calendar.event.create", {
      title: "Pre-existing meeting during vacation",
      time: { kind: "instant", start: "2036-06-16T14:00:00.000Z", end: "2036-06-16T15:00:00.000Z" },
      attendees: ["ada"],
    }, hedy);
    const ooo = await http<{ id: string; eventKind?: string; autoDecline?: boolean }>("calendar.event.create", {
      title: "Annual leave",
      eventKind: "outOfOffice",
      autoDecline: true,
      time: { kind: "instant", start: "2036-06-16T09:00:00.000Z", end: "2036-06-16T17:00:00.000Z" },
    }, ada);
    assert.equal(ooo.eventKind, "outOfOffice");
    assert.equal(ooo.autoDecline, true);
    // Existing invitation was auto-declined by OOO creation.
    const existingAfter = await http<{ responses?: { person: string; response: string }[] }>("calendar.event.get", { event: existingInv.id }, hedy);
    assert.equal(existingAfter.responses?.find((r) => r.person === "ada")?.response, "declined");
    // New overlapping invitation is immediately auto-declined too.
    const newDuringOoo = await http<{ id: string; responses?: { person: string; response: string }[] }>("calendar.event.create", {
      title: "New invite during OOO",
      time: { kind: "instant", start: "2036-06-16T10:00:00.000Z", end: "2036-06-16T11:00:00.000Z" },
      attendees: ["ada"],
    }, hedy);
    assert.equal(newDuringOoo.responses?.find((r) => r.person === "ada")?.response, "declined");
    assert.ok((await published("calendar.worklocation.changed")).length >= 2);

    /* ---- 3. Personal Time Insights ---- */
    // Populate Grace's week 2036-07-07 (Mon) .. 2036-07-11 (Fri):
    // - 1:1 with Hedy (60m on Mon)
    // - Group meeting with Hedy + Ada (90m on Tue)
    // - Focus time (120m on Tue)
    // - Solo event (30m on Wed)
    // - Declined meeting from Bob (60m on Mon - must NOT count!)
    await http("calendar.event.create", {
      title: "1:1 Hedy", attendees: ["hedy"],
      time: { kind: "instant", start: "2036-07-07T09:00:00.000Z", end: "2036-07-07T10:00:00.000Z" },
    }, grace);
    await http("calendar.event.create", {
      title: "Team planning", attendees: ["hedy", "ada"],
      time: { kind: "instant", start: "2036-07-08T10:00:00.000Z", end: "2036-07-08T11:30:00.000Z" },
    }, grace);
    await http("calendar.event.create", {
      title: "Deep work", eventKind: "focusTime",
      time: { kind: "instant", start: "2036-07-08T13:00:00.000Z", end: "2036-07-08T15:00:00.000Z" },
    }, grace);
    await http("calendar.event.create", {
      title: "Admin prep",
      time: { kind: "instant", start: "2036-07-09T09:00:00.000Z", end: "2036-07-09T09:30:00.000Z" },
    }, grace);
    const declinedInv = await http<{ id: string }>("calendar.event.create", {
      title: "Optional seminar", attendees: ["grace"],
      time: { kind: "instant", start: "2036-07-07T14:00:00.000Z", end: "2036-07-07T15:00:00.000Z" },
    }, bob);
    await http("calendar.event.respond", { event: declinedInv.id, response: "declined" }, grace);

    const insights = await mcp<{
      totalMeetingMinutes: number;
      breakdown: { oneOnOneMinutes: number; groupMeetingMinutes: number; focusTimeMinutes: number; soloMinutes: number; outOfOfficeMinutes: number };
      busiestDay?: { date: string; meetingMinutes: number };
      topCollaborators: { id: string; minutes: number; eventCount: number }[];
      target?: { status: string; weeklyHours: number };
    }>("calendar.insights.get", {
      from: "2036-07-07T00:00:00.000Z", to: "2036-07-12T00:00:00.000Z", timeZone: "UTC", targetMeetingHoursPerWeek: 2,
    });
    assert.equal(insights.totalMeetingMinutes, 150);
    assert.equal(insights.breakdown.oneOnOneMinutes, 60);
    assert.equal(insights.breakdown.groupMeetingMinutes, 90);
    assert.equal(insights.breakdown.focusTimeMinutes, 120);
    assert.equal(insights.breakdown.soloMinutes, 30);
    assert.equal(insights.busiestDay?.date, "2036-07-08");
    assert.equal(insights.busiestDay?.meetingMinutes, 90);
    assert.equal(insights.topCollaborators[0].id, "hedy");
    assert.equal(insights.topCollaborators[0].minutes, 150);
    assert.equal(insights.target?.status, "over");

    // Admin disables Time Insights -> refused with 403 not_enabled, then re-enables.
    await setSetting("calendar.timeInsightsEnabled", false);
    const insightsOff = await app.capability("calendar.insights.get", { from: "2036-07-07T00:00:00.000Z", to: "2036-07-12T00:00:00.000Z", timeZone: "UTC" }, grace);
    assert.deepEqual([insightsOff.status, insightsOff.body.code], [403, "not_enabled"]);
    await setSetting("calendar.timeInsightsEnabled", true);

    /* ---- 4. Shared team calendars ---- */
    const teamCal = await http<{ id: string; kind?: string; version: number }>("calendar.calendar.create", {
      name: "Engineering Releases",
      description: "Shared release milestones for Engineering",
      kind: "team",
      organization: "read",
      members: [
        { subject: { kind: "user", id: "grace" }, level: "write" },
        { subject: { kind: "user", id: "ada" }, level: "read" },
      ],
    }, hedy);
    assert.equal(teamCal.kind, "team");

    // Grace (writer) creates an event on the shared team calendar.
    const teamEvent = await http<{ id: string; calendar: string }>("calendar.event.create", {
      calendar: teamCal.id, title: "v2.0 Launch Cut",
      time: { kind: "instant", start: "2036-08-01T15:00:00.000Z", end: "2036-08-01T16:00:00.000Z" },
    }, grace);
    assert.equal(teamEvent.calendar, teamCal.id);

    // Ada (read-only) can read the event, but is refused edits (403).
    const adaRead = await http<{ title: string }>("calendar.event.get", { event: teamEvent.id }, ada);
    assert.equal(adaRead.title, "v2.0 Launch Cut");
    const adaWriteDenied = await app.capability("calendar.event.create", {
      calendar: teamCal.id, title: "Unauthorized edit",
      time: { kind: "instant", start: "2036-08-01T17:00:00.000Z", end: "2036-08-01T18:00:00.000Z" },
    }, ada);
    assert.equal(adaWriteDenied.status, 403);

    // Bob (ordinary org member) discovers the team calendar, subscribes, sees it in list, then unsubscribes.
    const discovered = await http<{ calendars: { id: string; subscribed?: boolean }[] }>("calendar.calendar.discover", { query: "Engineering" }, bob);
    assert.ok(discovered.calendars.some((c) => c.id === teamCal.id && !c.subscribed));
    await http("calendar.calendar.subscribe", { calendar: teamCal.id }, bob);
    const bobCals = await http<{ id: string; subscribed?: boolean }[]>("calendar.calendar.list", {}, bob);
    assert.ok(bobCals.some((c) => c.id === teamCal.id && c.subscribed));
    await http("calendar.calendar.unsubscribe", { calendar: teamCal.id }, bob);
    const bobCalsAfter = await http<{ id: string }[]>("calendar.calendar.list", {}, bob);
    assert.ok(!bobCalsAfter.some((c) => c.id === teamCal.id));

    // Cross-org isolation: outsider cannot discover or subscribe to teamCal.
    const outsiderDiscover = await http<{ calendars: { id: string }[] }>("calendar.calendar.discover", {}, outsider);
    assert.ok(!outsiderDiscover.calendars.some((c) => c.id === teamCal.id));
    const outsiderSub = await app.capability("calendar.calendar.subscribe", { calendar: teamCal.id }, outsider);
    assert.equal(outsiderSub.status, 404);
    assert.ok((await published("calendar.subscription.changed")).length >= 2);

    /* ---- 5. Events automatically from Mail ---- */
    // Connect local Stalwart stand-in and bind alice@openworkspace.test to Grace.
    await setSetting("mail.stalwart.mode", "test");
    await setSetting("mail.stalwart.url", jmapUrl);
    await setSetting("mail.stalwart.secret", MAIL_SECRET);
    await http("mail.admin.binding.set", { user: "grace", address: "alice@openworkspace.test", bound: true }, hedy);

    // Deliver 3 structured emails to Grace's mailbox via mail.inbound.receive:
    // (a) Schema.org FlightReservation JSON-LD
    await http("mail.inbound.receive", {
      from: "bookings@airline.example",
      to: "alice@openworkspace.test",
      subject: "Your flight UA108 is confirmed",
      text: "Flight UA108 confirmed. Confirmation: ZX99Q1.",
      html: `<html><body><script type="application/ld+json">${JSON.stringify({
        "@context": "http://schema.org",
        "@type": "FlightReservation",
        reservationNumber: "ZX99Q1",
        reservationFor: {
          "@type": "Flight",
          flightNumber: "UA108",
          departureAirport: { "@type": "Airport", iataCode: "SFO" },
          arrivalAirport: { "@type": "Airport", iataCode: "NRT" },
          departureTime: "2036-09-10T11:00:00.000Z",
          arrivalTime: "2036-09-10T22:00:00.000Z",
        },
      })}</script><p>Have a pleasant flight!</p></body></html>`,
    }, hedy);
    // (b) Plain-text Hotel reservation
    await http("mail.inbound.receive", {
      from: "reservations@grandhotel.example",
      to: "alice@openworkspace.test",
      subject: "Hotel booking confirmation",
      text: "Hotel: Grand Park Hotel\nCheck-in: 2036-09-11\nCheck-out: 2036-09-14\nAddress: 42 Sakura Ave\nConfirmation: HTL-8821",
    }, hedy);
    // (c) iCalendar (.ics) invitation attachment
    const icsBody = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Partner//Calendar//EN",
      "METHOD:REQUEST",
      "BEGIN:VEVENT",
      "UID:partner-summit-2036@partner.example",
      "DTSTAMP:20360901T000000Z",
      "DTSTART:20360912T090000Z",
      "DTEND:20360912T103000Z",
      "SUMMARY:Partner Summit Keynote",
      "LOCATION:Hall B",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    await http("mail.inbound.receive", {
      from: "events@partner.example",
      to: "alice@openworkspace.test",
      subject: "Invitation: Partner Summit Keynote",
      text: "Please join our keynote.",
      attachments: [{ name: "invite.ics", type: "text/calendar", content: Buffer.from(icsBody).toString("base64") }],
    }, hedy);

    // Sync from Mail -> creates all 3 events with provenance.
    const synced1 = await http<{ scannedMessages: number; skippedExisting: number; created: { eventId: string; title: string; category: string }[] }>(
      "calendar.mail.sync", { mailbox: "alice@openworkspace.test", timeZone: "UTC" }, grace,
    );
    assert.equal(synced1.created.length, 3, JSON.stringify(synced1));
    assert.deepEqual(synced1.created.map((c) => c.category).sort(), ["flight", "hotel", "invite"]);

    // Verify provenance link on extracted event.
    const flightEvent = await http<{ title: string; mailSource?: { mailbox: string; messageId: string; category: string } }>(
      "calendar.event.get", { event: synced1.created.find((c) => c.category === "flight")!.eventId }, grace,
    );
    assert.equal(flightEvent.mailSource?.mailbox, "alice@openworkspace.test");
    assert.equal(flightEvent.mailSource?.category, "flight");

    // Re-syncing over MCP is strictly idempotent (zero duplicates!).
    const synced2 = await mcp<{ created: unknown[]; skippedExisting: number }>("calendar.mail.sync", { mailbox: "alice@openworkspace.test", timeZone: "UTC" });
    assert.equal(synced2.created.length, 0);
    assert.ok(synced2.skippedExisting >= 3);

    // User opt-out via calendar.mail.preference.set blocks syncing with clear error.
    await http("calendar.mail.preference.set", { enabled: false }, grace);
    const prefOff = await http<{ enabled: boolean }>("calendar.mail.preference.get", {}, grace);
    assert.equal(prefOff.enabled, false);
    const syncRefused = await app.capability("calendar.mail.sync", { mailbox: "alice@openworkspace.test", timeZone: "UTC" }, grace);
    assert.deepEqual([syncRefused.status, syncRefused.body.code], [403, "not_enabled"]);
    await http("calendar.mail.preference.set", { enabled: true }, grace);
    assert.ok((await published("calendar.mail.synced")).length >= 1);

    /* ---- 6. AI scheduling assistance (calendar.ai.schedule) ---- */
    // Before configuring a model: unavailable / disabled with clear reason.
    const capsBefore = (await app.server.app.inject({ method: "GET", url: "/workspace-api/capabilities", headers: hedy })).json() as { id: string; availability: { state: string; reason?: string } }[];
    const aiAvailBefore = capsBefore.find((c) => c.id === "calendar.ai.schedule")?.availability;
    assert.ok(aiAvailBefore && aiAvailBefore.state !== "ready" && aiAvailBefore.reason, JSON.stringify(aiAvailBefore));
    const aiRefused = await app.capability("calendar.ai.schedule", { attendees: ["grace"], date: "2036-10-06", timeZone: "UTC" }, hedy);
    assert.ok(aiRefused.status === 403 || aiRefused.status === 503, JSON.stringify(aiRefused));

    // Configure model connection + enable calendar.scheduling feature.
    const conn = await http<{ id: string }>("models.connection.create", { preset: "openai-compatible", name: "BP34 Stub", address: stub.url, key: MODEL_KEY }, hedy);
    await http("models.connection.test", { id: conn.id }, hedy);
    await http("models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } }, hedy);
    await http("models.feature.enable", { feature: "calendar.scheduling", expectedVersion: 0 }, hedy);

    // Set working hours for Hedy, Grace, and Ada on Monday 2036-10-06 (09:00-13:00 UTC) and add busy blocks:
    // Hedy busy 09:00-10:00 (private secret title!), Grace busy 10:00-11:00 -> common opening 11:00-13:00!
    const workRules = { timeZone: "UTC", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "13:00" }], holidays: [], exceptions: [] };
    for (const who of [hedy, grace, ada]) {
      await http("calendar.workinghours.save", { expectedVersion: 0, rules: workRules }, who);
    }
    const hedyPrivate = await http<{ id: string }>("calendar.event.create", {
      title: "TOP_SECRET_BOARD_MEMO", visibility: "private",
      time: { kind: "instant", start: "2036-10-06T09:00:00.000Z", end: "2036-10-06T10:00:00.000Z" },
    }, hedy);
    const graceBusy = await http<{ id: string }>("calendar.event.create", {
      title: "PRIVATE_MEDICAL_NOTE", visibility: "private",
      time: { kind: "instant", start: "2036-10-06T10:00:00.000Z", end: "2036-10-06T11:00:00.000Z" },
    }, grace);
    // Book Aurora Boardroom 11:00-12:00 on another event so only 12:00-13:00 has Aurora Boardroom free!
    await http("calendar.event.create", {
      title: "Other room booking",
      time: { kind: "instant", start: "2036-10-06T11:00:00.000Z", end: "2036-10-06T12:00:00.000Z" },
      resources: [boardroom.id],
    }, bob);

    await fetch(`${stub.control}reset`, { method: "POST" });
    await fetch(`${stub.control}script`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            title: "Q4 Architecture Review",
            suggestions: [
              { start: "2036-10-06T12:00:00.000Z", roomId: boardroom.id, reason: "All 3 attendees are free and Aurora Boardroom is available in HQ Tower." },
            ],
          }),
        }],
      }),
    });

    const aiResult = await http<{
      state: string;
      draft?: { title?: string; durationMinutes: number };
      suggestions: { start: string; end: string; reason: string; room?: { id: string; name: string; buildingName?: string } }[];
    }>("calendar.ai.schedule", {
      prompt: "1 hour Q4 architecture review with a room",
      attendees: ["grace", "ada"],
      date: "2036-10-06",
      days: 1,
      timeZone: "UTC",
      needRoom: true,
      maxSuggestions: 3,
    }, hedy);
    assert.equal(aiResult.state, "suggested");
    assert.equal(aiResult.draft?.title, "Q4 Architecture Review");
    assert.equal(aiResult.draft?.durationMinutes, 60);
    assert.equal(aiResult.suggestions.length, 1);
    assert.equal(aiResult.suggestions[0].start, "2036-10-06T12:00:00.000Z");
    assert.equal(aiResult.suggestions[0].room?.id, boardroom.id);
    assert.equal(aiResult.suggestions[0].room?.buildingName, "HQ Tower");

    // Privacy check: private event titles never reached the model!
    const stubReqs = await (await fetch(`${stub.control}requests`)).json() as { path: string; messages: { content: string }[] }[];
    const chatReqs = stubReqs.filter((r) => r.path === "/v1/chat/completions");
    assert.equal(chatReqs.length, 1);
    const payloadStr = JSON.stringify(chatReqs[0].messages);
    assert.ok(!payloadStr.includes("TOP_SECRET_BOARD_MEMO"), "private organizer event leaked to model");
    assert.ok(!payloadStr.includes("PRIVATE_MEDICAL_NOTE"), "private attendee event leaked to model");

    // Rescheduling with excludeEventId over MCP (excludes Grace's 10:00-11:00 busy block so 10:00-11:00 opens up!).
    await fetch(`${stub.control}reset`, { method: "POST" });
    await fetch(`${stub.control}script`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            suggestions: [
              { start: "2036-10-06T10:00:00.000Z", roomId: boardroom.id, reason: "Rescheduled slot free once the existing event is excluded." },
            ],
          }),
        }],
      }),
    });
    const rescheduled = await mcp<{ state: string; suggestions: { start: string; room?: { id: string } }[] }>("calendar.ai.schedule", {
      attendees: ["hedy", "ada"],
      date: "2036-10-06",
      days: 1,
      timeZone: "UTC",
      durationMinutes: 60,
      needRoom: true,
      excludeEventId: graceBusy.id,
    });
    assert.equal(rescheduled.state, "suggested");
    assert.equal(rescheduled.suggestions[0].start, "2036-10-06T10:00:00.000Z");
    assert.equal(rescheduled.suggestions[0].room?.id, boardroom.id);
    assert.ok(hedyPrivate.id);
  });
}
