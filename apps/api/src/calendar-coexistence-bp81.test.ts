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

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? JSON.parse(text) as Record<string, unknown> : {};
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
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
