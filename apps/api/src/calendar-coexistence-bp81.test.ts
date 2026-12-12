import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AddressInfo } from "node:net";
import type {
  CalendarExternalAccountView,
  CalendarProviderCatalogEntry,
  CalendarProviderConnectionView,
} from "@open-workspace/calendar-server/coexistence-repository";
import { verifyGoogleRecovery } from "@open-workspace/calendar-server/testing";
import type { AttentionItemView, AttentionNextCardResponse } from "@open-workspace/core/attention";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP81: Part CL — Calendar Coexistence (Workspace, Google Calendar, Microsoft 365, CalDAV; CL.1, CL.2, AC 17).
 *
 * Dual-DB (SQLite + PostgreSQL) integration suite across HTTP and MCP with an in-process stand-in
 * Microsoft 365 Graph server proving EVERY bullet of AC 17 and COX-BP-001 to COX-BP-004:
 *   1. Member connects Microsoft 365 account -> during an outside meeting, Part K
 *      `notifications.attention.nextcard` holds P1 cards (`busy: true, busyReason: "meeting"`),
 *      and releases them once the outside meeting ends.
 *   2. Another colleague querying `calendar.freebusy.query` sees that member as busy for the outside
 *      meeting window with ZERO outside event title/body/content leaked anywhere (neither in API
 *      responses nor in `calendar_external_busy_cache`).
 *   3. Creating a review meeting (`calendar.event.create` with `writeToExternal: true` and
 *      `calendar.external.write`) writes to the stand-in Microsoft 365 calendar ONLY when BOTH
 *      organization (`orgWriteAllowed: true`) AND user (`userWriteEnabled: true`) writing are enabled,
 *      and stays workspace-only / refuses with ZERO external writes when either turns writing off.
 *   4. All capabilities, attention pacing, free/busy, and write-back work with ZERO AI models configured (P.3).
 */

type Engine = "sqlite" | "postgres";

interface StandInEvent {
  subject: string;
  body?: { contentType?: string; content?: string };
  showAs: "busy" | "oof" | "free" | "tentative";
  categories?: string[];
  isCancelled?: boolean;
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
}

async function startMicrosoftGraphStandIn(context: TestContext) {
  let events: StandInEvent[] = [];
  const writtenEvents: Record<string, unknown>[] = [];
  const calendarViewSelects: string[] = [];
  let expectedBearer = "";
  let forcedStatus: number | undefined;
  let redirectTarget: string | undefined;
  let calendarViewRequests = 0;

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? JSON.parse(text) as Record<string, unknown> : {};
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/v1.0/me/calendarView") calendarViewRequests++;
    if (redirectTarget) {
      res.writeHead(302, { location: redirectTarget });
      res.end();
      return;
    }
    if (forcedStatus !== undefined) {
      res.writeHead(forcedStatus, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "SimulatedFailure", message: `HTTP ${forcedStatus}` } }));
      return;
    }
    if (expectedBearer && req.headers.authorization !== `Bearer ${expectedBearer}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "InvalidAuthenticationToken", message: "Unauthorized" } }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1.0/me/calendar") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "standin-m365-primary" }));
      return;
    }

    if (req.method === "GET" && url.pathname === "/v1.0/me/calendarView") {
      calendarViewSelects.push(url.searchParams.get("$select") ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      // Return raw events (including private subject/body) to verify workspace strictly strips them!
      res.end(JSON.stringify({ value: events }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1.0/me/calendar/getSchedule") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        value: [{
          scheduleId: "bob@contoso.test",
          scheduleItems: events
            .filter((ev) => !ev.isCancelled && ev.showAs !== "free")
            .map((ev) => ({ status: ev.showAs, start: ev.start, end: ev.end })),
        }],
      }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/v1.0/me/events") {
      const payload = await readJson(req);
      writtenEvents.push(payload);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({
        id: `m365-created-${writtenEvents.length}`,
        iCalUId: `m365-uid-${writtenEvents.length}@contoso.test`,
      }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "NotFound" } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as AddressInfo).port;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    setEvents(next: StandInEvent[]) { events = next; },
    setExpectedBearer(token: string) { expectedBearer = token; },
    setForcedStatus(status: number | undefined) { forcedStatus = status; },
    setRedirectTarget(location: string | undefined) { redirectTarget = location; },
    getCalendarViewRequests: () => calendarViewRequests,
    writtenEvents,
    calendarViewSelects,
  };
}

function dualDb(title: string, exercise: (context: TestContext, engine: Engine, vars: Record<string, string>) => Promise<void>) {
  for (const engine of ["sqlite", "postgres"] as const) {
    test(`${title} (${engine})`, { timeout: 120_000 }, async (context) => {
      const directory = await mkdtemp(join(tmpdir(), "bp81-cal-coex-"));
      const vars: Record<string, string> = {
        WORKSPACE_DATABASE: engine,
        WORKSPACE_DATA: directory,
        WORKSPACE_TESTING: "1",
        WORKSPACE_WORKER: "embedded",
        WORKSPACE_WORKER_INTERVAL: "50",
      };
      let postgres: TestPostgres | undefined;
      try {
        if (engine === "postgres") {
          postgres = await startTestPostgres();
          vars.WORKSPACE_DATABASE_URL = await postgres.database();
        }
        await exercise(context, engine, vars);
      } finally {
        context.after(async () => {
          try { await postgres?.stop(); } finally { removeTestDirectory(directory); }
        });
      }
    });
  }
}

type Server = Awaited<ReturnType<typeof accountsServer>>;

function helpers(server: Server) {
  const ok = async <T = any>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${answer.status} ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const mcpTool = async (id: string, input: object, who: Headers) => {
    const answer = (await server.mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, who)).body;
    const result = answer.result as { isError?: boolean; content: { text: string }[] } | undefined;
    assert.ok(result, JSON.stringify(answer));
    const text = result.content[0].text;
    return {
      refused: Boolean(result.isError),
      output: (() => { try { return JSON.parse(text); } catch { return text; } })(),
    };
  };
  return { ok, mcpTool };
}

dualDb("BP81 AC 17: Microsoft 365 coexistence — attention hold, leak-free free/busy, org+user gated write-back, and zero-model operation", async (context, _engine, vars) => {
  const graph = await startMicrosoftGraphStandIn(context);
  const SECRET_TITLE = "CONFIDENTIAL_M365_MERGER_CALL_XYZ";
  const SECRET_BODY = "TOP_SECRET_DEAL_TERMS_999";
  const CLIENT_SECRET = "m365-org-client-secret-never-exposed";
  const USER_TOKEN = "bob-m365-bearer-token-never-exposed";
  graph.setExpectedBearer(USER_TOKEN);

  // Use real wall-clock `nowMs` (aligned with `notifications.attention.nextcard`), placing an active
  // outside Microsoft 365 meeting around `nowMs` and setting Bob's working hours to 24/7 UTC.
  const nowMs = Date.now();
  const meetingStartMs = Math.floor((nowMs - 15 * 60_000) / 60_000) * 60_000;
  const meetingEndMs = Math.floor((nowMs + 45 * 60_000) / 60_000) * 60_000;
  const toGraphUtc = (ms: number) => `${new Date(ms).toISOString().replace("Z", "")}0000`;
  const toZonedLocal = (ms: number) => new Date(ms).toISOString().slice(0, 16);

  const server = await accountsServer(context, vars);
  const { ok, mcpTool } = helpers(server);

  const ada = await server.person("ada", "owner");
  const bob = await server.person("bob", "member");
  const carol = await server.person("carol", "member");

  // Confirm ZERO AI models configured (Part P.3 compliance).
  const sessionRes = await server.call("GET", "/workspace-api/session", undefined, bob);
  assert.equal(sessionRes.status, 200);
  assert.equal((sessionRes.body as { modelsConfigured?: boolean }).modelsConfigured, false, "must run with zero models configured");

  // Make Bob's working hours cover 00:00–23:59 UTC so attention pacing tests are purely meeting-driven.
  await ok("calendar.workinghours.save", {
    expectedVersion: 0,
    rules: {
      timeZone: "UTC",
      workingDays: [1, 2, 3, 4, 5, 6, 7],
      hours: [{ start: "00:00:00", end: "23:59:00" }],
      holidays: [],
      exceptions: [],
    },
  }, bob);

  // Non-admin member cannot configure organization calendar providers.
  const deniedCreate = await server.capability("calendar.provider.create", {
    kind: "microsoft",
    displayName: "Unauthorized M365",
    endpointUrl: graph.baseUrl,
  }, bob);
  assert.equal(deniedCreate.status, 403);

  // Admin creates Microsoft 365 provider connection with sealed clientSecret and orgWriteAllowed: true.
  const connection = await ok<CalendarProviderConnectionView>("calendar.provider.create", {
    kind: "microsoft",
    displayName: "Contoso Microsoft 365",
    endpointUrl: graph.baseUrl,
    clientId: "contoso-cal-app",
    clientSecret: CLIENT_SECRET,
    orgWriteAllowed: true,
    enabled: true,
  }, ada);
  assert.equal(connection.kind, "microsoft");
  assert.equal(connection.hasSecret, true);
  assert.equal(connection.orgWriteAllowed, true);
  assert.equal(JSON.stringify(connection).includes(CLIENT_SECRET), false, "client secret must never be returned");

  // Verify calendar.provider.list via MCP exposes all 4 providers & safe member view (no secrets).
  const mcpProviders = await mcpTool("calendar.provider.list", {}, bob);
  assert.equal(mcpProviders.refused, false);
  const listedProviders = mcpProviders.output as { providers: CalendarProviderCatalogEntry[]; connections: CalendarProviderConnectionView[] };
  assert.deepEqual(listedProviders.providers.map((p) => p.kind), ["workspace", "google", "microsoft", "caldav"]);
  assert.equal(listedProviders.connections.length, 1);
  assert.equal(listedProviders.connections[0].id, connection.id);
  assert.equal(JSON.stringify(listedProviders).includes(CLIENT_SECRET), false);

  // Put an active outside Microsoft 365 meeting covering nowMs with private title & body.
  graph.setEvents([
    {
      subject: SECRET_TITLE,
      body: { contentType: "text", content: SECRET_BODY },
      showAs: "busy",
      start: { dateTime: toGraphUtc(meetingStartMs), timeZone: "UTC" },
      end: { dateTime: toGraphUtc(meetingEndMs), timeZone: "UTC" },
    },
  ]);

  // Bob connects their Microsoft 365 account over MCP with userWriteEnabled: false initially.
  const mcpConnect = await mcpTool("calendar.externalAccount.connect", {
    connectionId: connection.id,
    externalAccountLabel: "bob@contoso.test",
    accessToken: USER_TOKEN,
    userWriteEnabled: false,
    verify: true,
    syncNow: true,
  }, bob);
  assert.equal(mcpConnect.refused, false, JSON.stringify(mcpConnect.output));
  const bobAccount = mcpConnect.output as CalendarExternalAccountView;
  assert.equal(bobAccount.providerKind, "microsoft");
  assert.equal(bobAccount.userWriteEnabled, false);
  assert.equal(bobAccount.orgWriteAllowed, true);
  assert.equal(bobAccount.canWrite, false);
  assert.equal(bobAccount.cachedBusyCount, 1);
  assert.equal(JSON.stringify(bobAccount).includes(USER_TOKEN), false, "user token must never be returned");

  // Verify Graph calendarView requested ONLY narrow projection ($select without subject/body) and DB has zero secret text.
  assert.ok(graph.calendarViewSelects.length >= 1);
  assert.equal(graph.calendarViewSelects[0], "start,end,showAs,isCancelled,categories");
  const cachedSpans = await server.database.calendarCoexistence.externalBusySpans(
    "default",
    "bob",
    meetingStartMs - 3_600_000,
    meetingEndMs + 3_600_000,
    nowMs,
  );
  assert.equal(cachedSpans.length, 1);
  assert.equal(cachedSpans[0].busyKind, "meeting");
  assert.equal(JSON.stringify(cachedSpans).includes(SECRET_TITLE), false);
  assert.equal(JSON.stringify(cachedSpans).includes(SECRET_BODY), false);

  // --- AC 17 Bullet 1: Part K attention cards held during outside Microsoft 365 meeting ---
  const p1 = (await ok<{ items: AttentionItemView[] }>("notifications.attention.create", {
    kind: "approvals.request.pending",
    title: "Approve supplier decision",
    level: "P1",
    decision: true,
    deadlineAt: nowMs + 3_600_000,
    actions: [{ id: "approve", label: "Approve", capability: "notifications.attention.act", fingerprint: "fp-sup", primary: true }],
  }, bob)).items[0];
  assert.ok(p1?.id);

  // Both HTTP and MCP `notifications.attention.nextcard` MUST hold the P1 card with busyReason: "meeting"!
  const heldHttp = await ok<AttentionNextCardResponse>("notifications.attention.nextcard", {}, bob);
  assert.equal(heldHttp.item, undefined, "P1 card must be held during outside Microsoft 365 meeting");
  assert.equal(heldHttp.busy, true);
  assert.equal(heldHttp.busyReason, "meeting");
  assert.ok(heldHttp.waitingCount >= 1);

  const heldMcp = await mcpTool("notifications.attention.nextcard", {}, bob);
  assert.equal(heldMcp.refused, false);
  assert.equal((heldMcp.output as AttentionNextCardResponse).item, undefined);
  assert.equal((heldMcp.output as AttentionNextCardResponse).busyReason, "meeting");

  // --- AC 17 Bullet 2: Colleague free/busy shows Bob as busy with ZERO outside title/content leaked ---
  const freeBusyRange = {
    people: ["bob"],
    from: new Date(meetingStartMs - 3_600_000).toISOString(),
    to: new Date(meetingEndMs + 3_600_000).toISOString(),
    timeZone: "UTC",
  };
  const expectedBusy = [
    { start: new Date(meetingStartMs).toISOString(), end: new Date(meetingEndMs).toISOString() },
  ];
  const fbHttp = await ok<{ calendars: { person?: string; busy?: { start: string; end: string }[] }[] }>(
    "calendar.freebusy.query",
    freeBusyRange,
    carol,
  );
  assert.equal(fbHttp.calendars.length, 1);
  assert.equal(fbHttp.calendars[0].person, "bob");
  assert.deepEqual(fbHttp.calendars[0].busy, expectedBusy);
  assert.equal(JSON.stringify(fbHttp).includes(SECRET_TITLE), false, "free/busy must never leak outside meeting title");
  assert.equal(JSON.stringify(fbHttp).includes(SECRET_BODY), false, "free/busy must never leak outside meeting body");

  const fbMcp = await mcpTool("calendar.freebusy.query", freeBusyRange, carol);
  assert.equal(fbMcp.refused, false);
  assert.equal(JSON.stringify(fbMcp.output).includes(SECRET_TITLE), false);
  assert.deepEqual((fbMcp.output as typeof fbHttp).calendars[0].busy, expectedBusy);

  // Clear the outside meeting and sync over MCP -> Part K releases the held P1 card!
  graph.setEvents([]);
  const syncedClear = await mcpTool("calendar.externalAccount.sync", { accountId: bobAccount.id }, bob);
  assert.equal(syncedClear.refused, false);
  const releasedCard = await ok<AttentionNextCardResponse>("notifications.attention.nextcard", {}, bob);
  assert.equal(releasedCard.busy, false);
  assert.equal(releasedCard.item?.id, p1.id, "P1 card should deliver once outside meeting is over");

  // --- AC 17 Bullet 3: Optional write-back requires BOTH orgWriteAllowed AND userWriteEnabled ---
  const reviewBase = meetingEndMs + 2 * 3_600_000;
  // (a) orgWriteAllowed = true, userWriteEnabled = false -> stays workspace-only & refuses explicit external.write
  const createdUserOff = await ok<{ id: string; externalSync?: { written: boolean; reason?: string } }>("calendar.event.create", {
    title: "Decision Review (User Write Off)",
    time: { kind: "zoned", start: toZonedLocal(reviewBase), end: toZonedLocal(reviewBase + 30 * 60_000), timeZone: "UTC" },
    writeToExternal: true,
  }, bob);
  assert.equal(createdUserOff.externalSync?.written, false);
  assert.equal(createdUserOff.externalSync?.reason, "user_write_disabled");
  assert.equal(graph.writtenEvents.length, 0, "must not write to M365 when user write-back is off");

  const refusedUserOff = await server.capability("calendar.external.write", {
    eventId: createdUserOff.id,
  }, bob);
  assert.equal(refusedUserOff.status, 403);
  assert.equal(graph.writtenEvents.length, 0);

  // (b) orgWriteAllowed = true, userWriteEnabled = true -> writes review meeting to stand-in M365!
  const updatedAcct = await mcpTool("calendar.externalAccount.update", {
    id: bobAccount.id,
    userWriteEnabled: true,
  }, bob);
  assert.equal(updatedAcct.refused, false);
  assert.equal((updatedAcct.output as CalendarExternalAccountView).canWrite, true);

  const createdBothOn = await ok<{ id: string; externalSync?: { written: boolean; provider?: string; externalEventId?: string } }>(
    "calendar.event.create",
    {
      title: "Q1 Pricing Decision Review",
      description: "30-day review of Q1 pricing decision",
      time: { kind: "zoned", start: toZonedLocal(reviewBase + 3_600_000), end: toZonedLocal(reviewBase + 105 * 60_000), timeZone: "UTC" },
      writeToExternal: true,
    },
    bob,
  );
  assert.equal(createdBothOn.externalSync?.written, true);
  assert.equal(createdBothOn.externalSync?.provider, "microsoft");
  assert.equal(createdBothOn.externalSync?.externalEventId, "m365-created-1");
  assert.equal(graph.writtenEvents.length, 1);
  assert.equal(graph.writtenEvents[0].subject, "Q1 Pricing Decision Review");

  // Also prove `calendar.external.write` works over MCP!
  const mcpWrite = await mcpTool("calendar.external.write", {
    title: "Supplier Follow-up Review",
    start: new Date(reviewBase + 2 * 3_600_000).toISOString(),
    end: new Date(reviewBase + 150 * 60_000).toISOString(),
    timeZone: "UTC",
  }, bob);
  assert.equal(mcpWrite.refused, false, JSON.stringify(mcpWrite.output));
  assert.equal(graph.writtenEvents.length, 2);
  assert.equal(graph.writtenEvents[1].subject, "Supplier Follow-up Review");

  // (c) orgWriteAllowed = false, userWriteEnabled = true -> stays workspace-only & refuses explicit external.write!
  await ok("calendar.provider.update", { id: connection.id, orgWriteAllowed: false }, ada);
  const createdOrgOff = await ok<{ id: string; externalSync?: { written: boolean; reason?: string } }>("calendar.event.create", {
    title: "Decision Review (Org Write Off)",
    time: { kind: "zoned", start: toZonedLocal(reviewBase + 3 * 3_600_000), end: toZonedLocal(reviewBase + 210 * 60_000), timeZone: "UTC" },
    writeToExternal: true,
  }, bob);
  assert.equal(createdOrgOff.externalSync?.written, false);
  assert.equal(createdOrgOff.externalSync?.reason, "org_write_disabled");
  assert.equal(graph.writtenEvents.length, 2, "must not write to M365 when org write-back is off");

  const refusedOrgOff = await mcpTool("calendar.external.write", {
    eventId: createdOrgOff.id,
  }, bob);
  assert.equal(refusedOrgOff.refused, true);
  assert.equal(graph.writtenEvents.length, 2);

  // Disconnect purges cached spans immediately.
  const disc = await mcpTool("calendar.externalAccount.disconnect", { id: bobAccount.id }, bob);
  assert.equal(disc.refused, false);
  const afterList = await ok<{ accounts: CalendarExternalAccountView[] }>("calendar.externalAccount.list", {}, bob);
  assert.equal(afterList.accounts.length, 0);
});

dualDb("BP81 Round 1 regressions: SSRF/loopback guard, private event isolation, delegation/IDOR, and failure backoff", async (context, engine, vars) => {
  const graph = await startMicrosoftGraphStandIn(context);
  const server = await accountsServer(context, vars);
  const { ok, mcpTool } = helpers(server);

  const ada = await server.person("ada", "owner");
  const bob = await server.person("bob", "member");
  const carol = await server.person("carol", "member");

  // 1. SSRF & plaintext HTTP protection on calendar.provider.create & update (even with WORKSPACE_TESTING=1).
  const ssrfUrls = [
    "http://169.254.169.254/latest/meta-data",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/caldav",
    "https://[::ffff:169.254.169.254]/caldav",
    "file:///etc/passwd",
    "http://graph.microsoft.com",
    "https://graph.microsoft.com/v1.0?extra=1",
    "https://graph.microsoft.com/v1.0#frag",
  ];
  for (const badUrl of ssrfUrls) {
    const res = await server.capability("calendar.provider.create", {
      kind: "microsoft",
      displayName: "Bad SSRF",
      endpointUrl: badUrl,
    }, ada);
    assert.equal(res.status, 400, `Expected createProvider to reject ${badUrl}, got ${res.status}: ${JSON.stringify(res.body)}`);
  }

  // Non-testing deployment (`config.testing === false`) MUST also refuse loopback HTTP/HTTPS & localhost!
  const prodDir = await mkdtemp(join(tmpdir(), "bp81-cal-prod-"));
  let prodPg: TestPostgres | undefined;
  const prodVars: Record<string, string> = {
    WORKSPACE_DATABASE: engine,
    WORKSPACE_DATA: prodDir,
    WORKSPACE_WORKER: "off",
  };
  if (engine === "postgres") {
    prodPg = await startTestPostgres();
    prodVars.WORKSPACE_DATABASE_URL = await prodPg.database();
  }
  context.after(async () => {
    try { await prodPg?.stop(); } finally { removeTestDirectory(prodDir); }
  });
  const prodServer = await accountsServer(context, prodVars);
  const prodAda = await prodServer.person("ada", "owner");
  for (const loopbackUrl of [graph.baseUrl, graph.baseUrl.replace("http://", "https://"), "http://localhost:8080", "https://127.0.0.1:8443"]) {
    const res = await prodServer.capability("calendar.provider.create", {
      kind: "microsoft",
      displayName: "Blocked Loopback",
      endpointUrl: loopbackUrl,
    }, prodAda);
    assert.equal(res.status, 400, `Non-testing server must reject ${loopbackUrl}, got ${res.status}`);
  }

  // Create valid active & disabled connections on the testing server.
  const conn = await ok<CalendarProviderConnectionView>("calendar.provider.create", {
    kind: "microsoft",
    displayName: "Contoso M365",
    endpointUrl: graph.baseUrl,
    clientId: "contoso-secret-client",
    clientSecret: "super-secret-value",
    orgWriteAllowed: true,
    enabled: true,
  }, ada);
  const disabledConn = await ok<CalendarProviderConnectionView>("calendar.provider.create", {
    kind: "caldav",
    displayName: "Disabled Internal CalDAV",
    endpointUrl: graph.baseUrl,
    enabled: false,
  }, ada);
  assert.ok(disabledConn.id);

  // Updating endpointUrl to an SSRF address is also refused.
  const badUpdate = await server.capability("calendar.provider.update", {
    id: conn.id,
    endpointUrl: "https://[::ffff:169.254.169.254]",
  }, ada);
  assert.equal(badUpdate.status, 400);

  // Stand-in HTTP 302 redirect is refused without following.
  graph.setRedirectTarget("http://169.254.169.254/latest/meta-data");
  const redirectConnect = await server.capability("calendar.externalAccount.connect", {
    connectionId: conn.id,
    externalAccountLabel: "bob@contoso.test",
    accessToken: "tok-bob",
    verify: true,
  }, bob);
  assert.equal(redirectConnect.status, 412, "302 redirect must fail verification");
  graph.setRedirectTarget(undefined);

  // Connect Bob's external account with write-back enabled.
  const bobAccount = await ok<CalendarExternalAccountView>("calendar.externalAccount.connect", {
    connectionId: conn.id,
    externalAccountLabel: "bob@contoso.test",
    accessToken: "tok-bob",
    userWriteEnabled: true,
    verify: true,
    syncNow: true,
  }, bob);

  // 2. Private event exfiltration & freeBusy-only calendar bypass blocked in `calendar.external.write`.
  const [carolPrimary] = await ok<{ id: string }[]>("calendar.calendar.list", {}, carol);
  const carolPrivateEvent = await ok<{ id: string }>("calendar.event.create", {
    calendar: carolPrimary.id,
    title: "TOP_SECRET_PRIVATE_MEDICAL_EVENT",
    description: "CONFIDENTIAL_MEDICAL_DETAILS",
    location: "Private Clinic",
    visibility: "private",
    time: { kind: "zoned", start: "2026-12-09T10:00", end: "2026-12-09T11:00", timeZone: "UTC" },
  }, carol);
  await ok("calendar.access.share", {
    calendar: carolPrimary.id,
    subject: { kind: "user", id: "bob" },
    level: "read",
  }, carol);

  const carolFreeBusyCal = await ok<{ id: string }>("calendar.calendar.create", {
    name: "Carol FreeBusy Only",
    organization: "none",
  }, carol);
  const carolFreeBusyEvent = await ok<{ id: string }>("calendar.event.create", {
    calendar: carolFreeBusyCal.id,
    title: "HIDDEN_FREEBUSY_TITLE",
    description: "HIDDEN_FREEBUSY_BODY",
    time: { kind: "zoned", start: "2026-12-09T12:00", end: "2026-12-09T13:00", timeZone: "UTC" },
  }, carol);
  await ok("calendar.access.share", {
    calendar: carolFreeBusyCal.id,
    subject: { kind: "user", id: "bob" },
    level: "freeBusy",
  }, carol);

  const exfilPrivate = await server.capability("calendar.external.write", {
    eventId: carolPrivateEvent.id,
  }, bob);
  assert.equal(exfilPrivate.status, 404, "Colleague with read share must get 404 for visibility:private event");
  assert.equal(graph.writtenEvents.length, 0, "Zero external writes allowed for private event");

  const exfilFreeBusy = await server.capability("calendar.external.write", {
    eventId: carolFreeBusyEvent.id,
  }, bob);
  assert.equal(exfilFreeBusy.status, 404, "Colleague with freeBusy share must get 404");
  assert.equal(graph.writtenEvents.length, 0, "Zero external writes allowed for freeBusy-only event");

  // 3. Non-admin OAuth/MCP delegation bypass & IDOR existence oracle fixed.
  const delegatedApp = await server.app("Owner Delegated Calendar App", ada, "read write", undefined, undefined, { trust: "PT8H" });
  const delegatedListHttp = await ok<{ connections: CalendarProviderConnectionView[] }>(
    "calendar.provider.list",
    { includeDisabled: true },
    delegatedApp.headers,
  );
  assert.equal(delegatedListHttp.connections.length, 1, "Non-admin delegated app must not see disabled providers");
  assert.equal(delegatedListHttp.connections[0].id, conn.id);
  assert.equal(delegatedListHttp.connections[0].endpointUrl, undefined, "Delegated app must not see admin endpointUrl");
  assert.equal(delegatedListHttp.connections[0].clientId, undefined, "Delegated app must not see admin clientId");
  assert.equal(delegatedListHttp.connections[0].hasSecret, undefined, "Delegated app must not see admin hasSecret");
  assert.equal(delegatedListHttp.connections[0].createdBy, undefined, "Delegated app must not see admin createdBy");

  const delegatedListMcp = await mcpTool("calendar.provider.list", { includeDisabled: true }, delegatedApp.headers);
  assert.equal(delegatedListMcp.refused, false);
  const mcpConns = (delegatedListMcp.output as { connections: CalendarProviderConnectionView[] }).connections;
  assert.equal(mcpConns.length, 1);
  assert.equal(mcpConns[0].endpointUrl, undefined);

  // Even a trusted non-admin delegated app of owner Ada cannot disconnect Bob's external account (and gets 404, not 403).
  let delegatedDisconnect = await server.capability("calendar.externalAccount.disconnect", { id: bobAccount.id }, delegatedApp.headers);
  if (delegatedDisconnect.status === 403 && await server.confirm(delegatedDisconnect.body, ada)) {
    delegatedDisconnect = await server.capability("calendar.externalAccount.disconnect", { id: bobAccount.id }, delegatedApp.headers);
  }
  assert.equal(delegatedDisconnect.status, 404);

  // Non-admin member Carol gets identical 404 for Bob's real account ID and a bogus ID (zero existence oracle).
  const idorExisting = await server.capability("calendar.externalAccount.disconnect", { id: bobAccount.id }, carol);
  const idorMissing = await server.capability("calendar.externalAccount.disconnect", { id: "00000000-0000-0000-0000-000000000000" }, carol);
  assert.equal(idorExisting.status, 404);
  assert.equal(idorMissing.status, 404);
  assert.equal((idorExisting.body as { code?: string }).code, (idorMissing.body as { code?: string }).code);

  // Verify Bob's account is still intact.
  const bobStillConnected = await ok<{ accounts: CalendarExternalAccountView[] }>("calendar.externalAccount.list", {}, bob);
  assert.equal(bobStillConnected.accounts.length, 1);

  // 4. Per-account failure backoff prevents repeated upstream stalls on 503 during attention / free-busy checks.
  graph.setForcedStatus(503);
  const beforeCount = graph.getCalendarViewRequests();
  // Query an uncached future window (+15..+16 days) to trigger on-demand refresh.
  const futureStart = new Date(Date.now() + 15 * 86_400_000).toISOString();
  const futureEnd = new Date(Date.now() + 16 * 86_400_000).toISOString();
  await ok("calendar.freebusy.query", { people: ["bob"], from: futureStart, to: futureEnd, timeZone: "UTC" }, carol);
  const afterFirstFailure = graph.getCalendarViewRequests();
  assert.equal(afterFirstFailure, beforeCount + 1, "First uncached query should attempt upstream once");

  // Repeated attention & free/busy queries during the 60s backoff window MUST NOT hit upstream again!
  await ok("notifications.attention.nextcard", {}, bob);
  await ok("calendar.freebusy.query", { people: ["bob"], from: futureStart, to: futureEnd, timeZone: "UTC" }, carol);
  await ok("notifications.attention.nextcard", {}, bob);
  assert.equal(graph.getCalendarViewRequests(), afterFirstFailure, "Backoff cooldown must suppress repeated upstream hits");

  // Once upstream recovers, explicit `calendar.externalAccount.sync` clears backoff immediately and succeeds!
  graph.setForcedStatus(undefined);
  const resync = await ok<{ synced: { accountId: string }[] }>("calendar.externalAccount.sync", { accountId: bobAccount.id }, bob);
  assert.equal(resync.synced.length, 1);
  assert.ok(graph.getCalendarViewRequests() > afterFirstFailure, "Explicit sync must clear backoff and call upstream");
});

dualDb("BP81 private Google calendar requires separate consent and propagates only explicit native cancellations", async (context, _engine, vars) => {
  const deleted: string[] = [];
  const event = { id: "remote", etag: '"v1"', organizer: { self: true }, summary: "Private Google review",
    start: { dateTime: "2026-12-16T14:00:00Z" }, end: { dateTime: "2026-12-16T15:00:00Z" } };
  let items = [event];
  let master = event, instance = event;
  const patched: string[] = [];
  let masterUnavailable = false;
  const google = createServer(async (request, reply) => {
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.headers.authorization === "Bearer expired-fixture") {
      reply.writeHead(401).end();
      return;
    }
    if (url.pathname === "/calendar/v3/users/me/calendarList") {
      reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: [{ id: "selected", summary: "Private test calendar" }] }));
    } else if (url.pathname === "/calendar/v3/calendars/selected/events" && request.method === "GET") {
      reply.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: url.searchParams.has("syncToken") ? items.filter(item => item !== event) : items, nextSyncToken: "cursor" }));
    } else if (url.pathname.endsWith("/weekly/instances")) {
      reply.writeHead(200).end(JSON.stringify({ items: [instance] }));
    } else if (url.pathname.endsWith("/weekly") || url.pathname.endsWith("/exception")) {
      if (url.pathname.endsWith("/weekly") && masterUnavailable) {
        reply.writeHead(503).end();
        return;
      }
      if (request.method === "PATCH") {
        assert.ok(url.pathname.endsWith("/exception"));
        assert.equal(request.headers["if-match"], instance.etag);
        let json = "";
        for await (const chunk of request) json += chunk;
        const fields = JSON.parse(json);
        assert.deepEqual(Object.keys(fields).sort(), ["end", "start"]);
        instance = { ...instance, ...fields, etag: "acknowledged" };
        patched.push(instance.id);
      }
      reply.writeHead(200).end(JSON.stringify(url.pathname.endsWith("/weekly") ? master : instance));
    } else if (url.pathname === "/calendar/v3/calendars/selected/events/remote" && request.method === "DELETE" && request.headers["if-match"] === event.etag) {
      deleted.push(url.pathname);
      reply.writeHead(204).end();
    } else {
      reply.writeHead(404).end();
    }
  });
  await new Promise<void>(resolve => google.listen(0, "127.0.0.1", resolve));
  context.after(() => new Promise<void>(resolve => google.close(() => resolve())));
  const server = await accountsServer(context, vars);
  const { ok, mcpTool } = helpers(server);
  const owner = await server.person("admin", "owner"), member = await server.person("member", "member");
  const provider = await ok("calendar.provider.create", { kind: "google", displayName: "Google", enabled: true, orgWriteAllowed: true,
    endpointUrl: "http://127.0.0.1:" + (google.address() as AddressInfo).port }, owner);
  const account = await ok("calendar.externalAccount.connect", { connectionId: provider.id, externalAccountLabel: "primary", accessToken: "fixture", userWriteEnabled: true,
    syncNow: false, verify: false }, member);
  assert.equal((await mcpTool("calendar.google.sync", { accountId: account.id }, member)).refused, true);
  const web = await ok("calendar.provider.create", { kind: "google", displayName: "Sign in", enabled: true,
    clientId: "test-client", clientSecret: "test-only" }, owner);
  const start = await mcpTool("calendar.google.authorize", { connectionId: web.id, write: false }, member);
  assert.equal(start.refused, false);
  const url = URL.parse(start.output.url)!;
  assert.equal(url.origin, "https://accounts.google.com");
  assert.equal(url.searchParams.get("redirect_uri"), web.redirectUri);
  assert.doesNotMatch(start.output.url, /test-only/);
  assert.equal((await mcpTool("calendar.google.authorize", { connectionId: web.id, write: true }, member)).refused, true);
  const callback = "/workspace-api/calendar/google/callback";
  const denied = await server.call("GET", callback + "?error=access_denied", undefined, member);
  assert.equal(denied.status, 303);
  assert.equal(denied.headers.location, "/#/calendar?googleAuth=denied");
  const mismatch = await server.call("GET", callback + "?code=fixture&state=" + url.searchParams.get("state"), undefined, owner);
  assert.equal(mismatch.headers.location, "/#/calendar?googleAuth=failed");
  assert.equal(mismatch.headers["cache-control"], "no-store");
  assert.equal(mismatch.headers["referrer-policy"], "no-referrer");
  await ok("calendar.provider.delete", { id: web.id }, owner);
  const calendars = await ok("calendar.google.list", { accountId: account.id }, member);
  assert.deepEqual(calendars, [{ id: "selected", name: "Private test calendar" }]);
  const sync = await mcpTool("calendar.google.sync", { accountId: account.id, calendarId: "selected", enabled: true }, member);
  assert.equal(sync.refused, false, JSON.stringify(sync.output));
  const range = { from: "2026-12-16T00:00:00Z", to: "2026-12-17T00:00:00Z" };
  const mine = (await ok("calendar.event.list", range, member)).occurrences.find((row: { title: string }) => row.title === event.summary);
  assert.ok(mine);
  assert.ok([403, 404].includes((await server.capability("calendar.event.get", { event: mine.event }, owner)).status));
  assert.equal((await mcpTool("calendar.google.sync", { accountId: account.id }, owner)).refused, true);
  await ok("calendar.externalAccount.update", { id: account.id, accessToken: "expired-fixture" }, member);
  assert.equal((await server.capability("calendar.google.sync", { accountId: account.id }, member)).status, 412);
  assert.equal((await ok("calendar.externalAccount.list", {}, member)).accounts[0].status, "reconnect_required");
  const inactive = await server.capability("calendar.google.sync", { accountId: account.id }, member);
  assert.match(JSON.stringify(inactive.body), /account_inactive/);
  await ok("calendar.externalAccount.update", { id: account.id, accessToken: "renewed-fixture", status: "connected" }, member);
  await ok("calendar.google.sync", { accountId: account.id }, member);
  assert.equal((await ok("calendar.externalAccount.list", {}, member)).accounts[0].meetingSyncEnabled, true);
  await ok("calendar.event.delete", { event: mine.event }, member);
  assert.equal(deleted.length, 0);
  await ok("calendar.google.sync", { accountId: account.id }, member);
  await ok("calendar.google.sync", { accountId: account.id }, member);
  assert.deepEqual(deleted, ["/calendar/v3/calendars/selected/events/remote"]);
  const weekly = { ...event, id: "weekly", summary: "Weekly review", recurrence: ["RRULE:FREQ=WEEKLY;COUNT=2"] };
  master = weekly;
  items = [weekly];
  await ok("calendar.google.sync", { accountId: account.id }, member);
  const occurrences = async () => (await ok("calendar.event.list", range, member)).occurrences as { event: string; title: string; start: string; recurrenceId: string }[];
  const first = (await occurrences()).find(row => row.title === weekly.summary)!;
  const localStart = "2026-12-16T16:00:00Z";
  await ok("calendar.event.update", { event: first.event, expectedVersion: (await ok("calendar.event.get", { event: first.event }, member)).version, scope: "this", recurrenceId: first.recurrenceId,
    time: { kind: "zoned", start: "2026-12-16T16:00:00", end: "2026-12-16T17:00:00", timeZone: "UTC" } }, member);
  const remoteMove = { ...weekly, id: "exception", etag: "moved", originalStartTime: event.start, recurringEventId: weekly.id,
    start: { dateTime: "2026-12-16T18:00:00Z" }, end: { dateTime: "2026-12-16T19:00:00Z" } };
  const other = { ...event, id: "other", summary: "Independent meeting" };
  items = [remoteMove, other];
  assert.equal((await mcpTool("calendar.google.sync", { accountId: account.id }, member)).refused, false);
  items = [];
  await ok("calendar.google.sync", { accountId: account.id }, member);
  assert.equal((await ok("calendar.externalAccount.list", {}, member)).accounts[0].pendingMeetings, 1);
  const kept = await occurrences();
  assert.equal(Date.parse(kept.find(row => row.event === first.event)!.start), Date.parse(localStart));
  assert.ok(kept.some(row => row.title === other.summary));
  const notices = async (who: typeof member) => (await ok("notifications.notification.list", { app: "calendar" }, who)).notifications
    .filter((note: { category: string }) => note.category === "syncConflict");
  const mineOnly = await notices(member);
  assert.equal(mineOnly.length, 1);
  assert.match(mineOnly[0].title, /Weekly review/);
  assert.equal((await notices(owner)).length, 0);
  const target = { event: first.event, recurrenceId: first.recurrenceId };
  const following = { from: "2026-12-23T00:00:00Z", to: "2026-12-24T00:00:00Z" };
  const nextTime = async () => (await ok("calendar.event.list", following, member)).occurrences.find((o: { event: string }) => o.event === first.event).start;
  const nextStart = await nextTime();
  instance = remoteMove;
  const checked = await ok("calendar.conflict.get", target, member);
  assert.equal(checked.googleStart, remoteMove.start.dateTime);
  assert.deepEqual(await ok("calendar.conflict.get", target, owner), {});
  const choice = { ...target, accountId: account.id, revision: checked.revision, keep: "ows" };
  assert.equal((await mcpTool("calendar.conflict.resolve", choice, owner)).refused, true);
  assert.equal((await mcpTool("calendar.conflict.resolve", { ...choice, revision: "stale" }, member)).refused, true);
  // A lost acknowledgement cannot let an opposite choice escape from another API process.
  masterUnavailable = true;
  assert.equal((await mcpTool("calendar.conflict.resolve", choice, member)).refused, true);
  assert.deepEqual(await ok("calendar.conflict.get", target, member), { pending: true });
  assert.equal((await mcpTool("calendar.conflict.resolve", { ...choice, keep: "google" }, member)).refused, true);
  items = [{ ...event, id: "during-retry", summary: "While retrying" }];
  await ok("calendar.google.sync", { accountId: account.id }, member);
  assert.ok((await occurrences()).some(row => row.title === "While retrying"));
  masterUnavailable = false;
  assert.equal((await mcpTool("calendar.conflict.resolve", choice, member)).refused, false);
  assert.equal(Date.parse(instance.start.dateTime), Date.parse(localStart));
  assert.deepEqual(patched, ["exception"]);
  items = [];
  await ok("calendar.google.sync", { accountId: account.id }, member);
  assert.deepEqual(await ok("calendar.conflict.get", target, member), {});
  assert.equal((await ok("calendar.externalAccount.list", {}, member)).accounts[0].pendingMeetings, 0);
  assert.equal(await nextTime(), nextStart);
  await ok("calendar.event.update", { ...target, expectedVersion: (await ok("calendar.event.get", { event: first.event }, member)).version,
    scope: "this", time: { kind: "zoned", start: "2026-12-16T17:00:00", end: "2026-12-16T18:00:00", timeZone: "UTC" } }, member);
  instance = { ...remoteMove, etag: "second-move" };
  items = [instance];
  await ok("calendar.google.sync", { accountId: account.id }, member);
  const second = (await mcpTool("calendar.conflict.get", target, member)).output;
  await ok("calendar.conflict.resolve", { ...choice, revision: second.revision, keep: "google" }, member);
  await ok("calendar.google.sync", { accountId: account.id }, member);
  assert.equal(Date.parse((await occurrences()).find(o => o.event === first.event)!.start), Date.parse(remoteMove.start.dateTime));
  assert.equal(await nextTime(), nextStart);
  assert.deepEqual(patched, ["exception"]);
  assert.deepEqual(await ok("calendar.conflict.get", target, member), {});

  const details = { ...remoteMove, etag: "room", location: "Studio", hangoutLink: "https://meet.google.com/test",
    attendees: [{ email: "extra@example.test", responseStatus: "tentative" }] };
  items = [details];
  await ok("calendar.google.sync", { accountId: account.id }, member);
  const studio = await ok("calendar.event.list", { ...range, to: "2026-12-24T00:00:00Z", search: { location: "studio" } }, member);
  assert.equal(studio.occurrences.length, 1);
  assert.equal(studio.occurrences[0].recurrenceId, first.recurrenceId);
  assert.equal(studio.occurrences[0].conferenceUrl, details.hangoutLink);
  const detail = (await mcpTool("calendar.event.get", { event: first.event }, member)).output;
  assert.equal(detail.occurrences[0].attendees[0].id, "google-guest:extra@example.test");
  assert.equal(detail.responses[0].response, "tentative");
  assert.equal(await nextTime(), nextStart);
  await ok("calendar.provider.delete", { id: provider.id }, owner);
  await ok("calendar.calendar.delete", { calendar: mine.calendar }, member);
  await verifyGoogleRecovery(server.database);
});
