import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { resetPreferences, setLanguage } from "./support/localization";
import { startEmpty } from "./support/workspace";

/*
 * BP81: Part CL — Calendar Coexistence E2E (Admin › Apps › Calendar provider setup,
 * personal external calendar account link + userWriteEnabled toggle, leak-free busy
 * indicator in Calendar scheduling, optional write-back, and zh-CN localization).
 */

async function startStandInGraph() {
  const SECRET_TITLE = "CONFIDENTIAL_E2E_OUTSIDE_MEETING";
  const written: Record<string, unknown>[] = [];
  const now = Date.now();
  const currentStart = new Date(now + 10 * 60_000).toISOString().replace("Z", "");
  const currentEnd = new Date(now + 70 * 60_000).toISOString().replace("Z", "");
  const events = [
    {
      subject: SECRET_TITLE,
      showAs: "busy",
      isCancelled: false,
      start: { dateTime: currentStart, timeZone: "UTC" },
      end: { dateTime: currentEnd, timeZone: "UTC" },
    },
    {
      subject: SECRET_TITLE,
      showAs: "busy",
      isCancelled: false,
      start: { dateTime: "2026-11-20T10:00:00.0000000", timeZone: "UTC" },
      end: { dateTime: "2026-11-20T11:00:00.0000000", timeZone: "UTC" },
    },
  ];

  const readJson = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString("utf8");
    return raw ? JSON.parse(raw) as Record<string, unknown> : {};
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/v1.0/me/calendar") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "e2e-m365-cal" }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1.0/me/calendarView") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ value: events }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1.0/me/calendar/getSchedule") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        value: [{ scheduleId: "grace@contoso.test", scheduleItems: events.map((e) => ({ status: e.showAs, start: e.start, end: e.end })) }],
      }));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1.0/me/events") {
      const body = await readJson(req);
      written.push(body);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: `e2e-m365-${written.length}` }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "NotFound" } }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    secretTitle: SECRET_TITLE,
    written,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test("Admin › Apps › Calendar setup, personal link + write opt-in, and leak-free scheduling busy indicator (AC 17)", async ({ browser }) => {
  const graph = await startStandInGraph();
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = pages;
  const CLIENT_SECRET = "e2e-m365-secret-must-stay-sealed";
  let createdProviderId: string | undefined;
  let createdEventId: string | undefined;

  try {
    // 1. Admin (Hedy) opens Admin › Apps › Calendar and configures a Microsoft 365 provider connection.
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Apps", "Mail, chat & calendar", "Calendar");
    await expect(hedy.getByRole("heading", { name: "Calendar providers", exact: true })).toBeVisible();

    // Verify all 4 declared providers appear in the capabilities matrix.
    const abilitiesRegion = hedy.getByRole("region", { name: "Provider capabilities" });
    for (const label of ["Workspace Calendar", "Google Calendar", "Microsoft 365", "CalDAV"]) {
      await expect(abilitiesRegion).toContainText(label);
    }

    const addSection = hedy.getByRole("region", { name: "Add calendar provider" });
    await addSection.getByRole("combobox").selectOption("microsoft");
    await addSection.getByLabel("Display name").fill("Contoso M365");
    await addSection.getByLabel("Endpoint URL").fill(graph.baseUrl);
    await addSection.getByLabel("Client ID").fill("e2e-m365-client");
    await addSection.getByLabel("Client secret").fill(CLIENT_SECRET);
    await addSection.getByLabel("Allow members to opt into writing workspace events back to this provider").check();
    await addSection.getByRole("button", { name: "Add provider" }).click();

    await expect(hedy.getByRole("status").filter({ hasText: "Calendar provider added" })).toBeVisible();
    const configuredList = hedy.getByRole("list", { name: "Configured providers" });
    await expect(configuredList).toContainText("Contoso M365");
    await expect(configuredList).toContainText("Secret sealed");
    await expect(hedy.locator("body")).not.toContainText(CLIENT_SECRET);

    const listed = await call<{ connections: { id: string; displayName: string }[] }>(hedy, "calendar.provider.list", { includeDisabled: true });
    createdProviderId = listed.connections.find((c) => c.displayName === "Contoso M365")?.id;
    expect(createdProviderId).toBeTruthy();

    // 2. Member (Grace) opens Calendar › Settings › External calendars, links her Microsoft 365 account, and toggles write-back opt-in.
    await visit(grace, "#/calendar/week/2026-11-20");
    await grace.getByRole("button", { name: "Settings", exact: true }).click();
    await grace.getByRole("button", { name: "External calendars", exact: true }).click();
    const extDialog = grace.getByRole("dialog", { name: "External calendars", exact: true });
    await expect(extDialog).toBeVisible();

    const originalViewport = grace.viewportSize();
    await grace.setViewportSize({ width: 1024, height: 620 });
    const writeConsent = extDialog.getByRole("checkbox");
    const mark = await writeConsent.boundingBox();
    expect(mark?.width).toBe(18);
    expect(mark?.height).toBe(18);
    await writeConsent.focus();
    await grace.keyboard.press("Space");
    await expect(writeConsent).toBeChecked();
    await writeConsent.uncheck();
    if (originalViewport) await grace.setViewportSize(originalViewport);
    await extDialog.getByLabel("External account").fill("grace@contoso.test");
    await extDialog.getByLabel("Access token").fill("grace-e2e-bearer-token");
    await extDialog.getByRole("button", { name: "Connect calendar" }).click();

    const connectedList = extDialog.getByRole("list", { name: "Connected accounts" });
    await expect(connectedList).toContainText("grace@contoso.test");
    await expect(connectedList).toContainText("Connected");
    await expect(connectedList).toContainText(/active busy span/);
    await expect(grace.locator("body")).not.toContainText("grace-e2e-bearer-token");

    // Toggle personal write-back opt-in switch (`userWriteEnabled`) ON.
    const writeSwitch = extDialog.getByRole("switch", { name: "Toggle external calendar write-back for grace@contoso.test" });
    await expect(writeSwitch).not.toBeChecked();
    await writeSwitch.click();
    await expect(writeSwitch).toBeChecked();
    await extDialog.getByRole("button", { name: "Done", exact: true }).click();

    // Ensure Grace's primary calendar has org-level free/busy visibility (other specs may leave it set to "none").
    const [gracePrimary] = await call<{ id: string; version: number; organization: string }[]>(grace, "calendar.calendar.list");
    if (gracePrimary && gracePrimary.organization === "none") {
      await call(grace, "calendar.calendar.update", {
        calendar: gracePrimary.id,
        expectedVersion: gracePrimary.version,
        organization: "freeBusy",
      });
    }

    // 3. Colleague (Ada) checks Grace Hopper's scheduling availability in Calendar -> sees busy block with ZERO outside title leaked!
    await visit(ada, "#/calendar/week/2026-11-20");
    await ada.getByRole("combobox", { name: "Search for people" }).fill("Grace Hopper");
    await ada.getByRole("combobox", { name: "Search for people" }).press("Enter");
    await expect(ada.getByRole("list", { name: "People shown" })).toContainText("Grace Hopper");
    await expect(ada.getByLabel("Grace Hopper is busy").first()).toBeVisible();
    await expect(ada.locator("body")).not.toContainText(graph.secretTitle);

    // 4. Grace creates a review meeting with external write-back enabled in EventDialog -> written to stand-in Microsoft 365!
    const side = grace.getByRole("complementary", { name: "Calendars" });
    await side.getByRole("button", { name: "Create", exact: true }).click();
    await side.getByRole("menuitem", { name: "Event", exact: true }).click();
    const newEvent = grace.getByRole("dialog", { name: "New event", exact: true });
    await newEvent.getByLabel("Add title").fill("Q4 Architecture Review");
    await newEvent.getByLabel("Start date").fill("2026-11-20");
    await newEvent.getByLabel("Start time").fill("14:00");
    await newEvent.getByLabel("End time").fill("15:00");
    await newEvent.getByLabel("Create a copy in grace@contoso.test (later changes stay in Open Calendar)").check();
    await newEvent.getByRole("button", { name: "Save", exact: true }).click();
    await expect(grace.getByRole("status").filter({ hasText: "Event saved" })).toBeVisible();
    expect(graph.written.length).toBe(1);
    expect(graph.written[0].subject).toBe("Q4 Architecture Review");

    const evs = await call<{ occurrences: { event: string; title: string }[] }>(grace, "calendar.event.list", {
      from: "2026-11-19T00:00:00.000Z",
      to: "2026-11-22T00:00:00.000Z",
      timeZone: "UTC",
    });
    createdEventId = evs.occurrences.find((o) => o.title === "Q4 Architecture Review")?.event;
  } finally {
    if (createdEventId) {
      await grace.request.post(api("capabilities/calendar.event.delete"), { data: { event: createdEventId } }).catch(() => undefined);
    }
    if (createdProviderId) {
      await hedy.request.post(api("capabilities/calendar.provider.delete"), { data: { id: createdProviderId } }).catch(() => undefined);
    }
    await closeAccounts(pages);
    await graph.close();
  }
});

test("Admin › Apps › Calendar and External calendars render completely in zh-CN with zero missing messages", async ({ page, request }) => {
  await startEmpty({ request });
  await resetPreferences({ request });
  try {
    await setLanguage(request, "zh-CN");
    await page.goto("/#/admin/p/calendar.settings");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.getByRole("heading", { name: "日历服务商", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "添加日历服务商", exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "服务商能力清单", exact: true })).toBeVisible();

    type Missing = { id: string; english: string }[];
    const missingAdmin = await page.evaluate(() =>
      (globalThis as unknown as { openWorkspaceMessages: { missing: (locale: string) => Missing } }).openWorkspaceMessages.missing("zh-CN"));
    expect(missingAdmin).toEqual([]);

    await page.goto("/#/calendar/week/2026-11-20");
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await page.getByRole("button", { name: "外部日历", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "外部日历", exact: true });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("默认只保存忙闲时段");
    await expect(dialog).toContainText("单独开启会议双向同步后，会议详情将保存到你的 OWS 私人日历");

    const missingCalendar = await page.evaluate(() =>
      (globalThis as unknown as { openWorkspaceMessages: { missing: (locale: string) => Missing } }).openWorkspaceMessages.missing("zh-CN"));
    expect(missingCalendar).toEqual([]);
  } finally {
    await resetPreferences({ request });
  }
});

for (const keep of ["ows", "google"] as const) {
  test(`the conflict notice's occurrence link lets the owner keep the ${keep} time`, async ({ page }) => {
    const title = "Time choice " + keep;
    await page.goto("/#/calendar");
    const created = await page.request.post("/workspace-api/capabilities/calendar.event.create", { data: {
      title, time: { kind: "zoned", start: "2028-03-08T10:00:00", end: "2028-03-08T10:30:00", timeZone: "UTC" }, recurrence: "FREQ=WEEKLY;COUNT=2",
    } });
    expect(created.ok()).toBe(true);
    const event = await created.json() as { id: string; calendar: string };
    const recurrenceId = "2028-03-08T10:00:00";
    try {
      // The dual-database test supplies the Google transport. Here the viewer receives its two reviewed intervals.
      await page.route("**/capabilities/calendar.conflict.get", route => route.fulfill({ json: { accountId: "account", revision: "reviewed",
        owsStart: "2028-03-08T10:00:00Z", owsEnd: "2028-03-08T10:30:00Z", googleStart: "2028-03-08T11:00:00Z", googleEnd: "2028-03-08T11:30:00Z" } }));
      await page.route("**/capabilities/calendar.conflict.resolve", route => route.fulfill({ json: { changed: 1 } }));
      await page.goto("/#/calendar/day/2028-03-08?" + new URLSearchParams({ event: event.id, calendar: event.calendar, occurrence: recurrenceId }));
      const sent = page.waitForRequest(request => request.url().endsWith("/calendar.conflict.resolve"));
      await page.getByRole("dialog", { name: title }).getByRole("button", { name: keep === "ows" ? "Keep OWS time" : "Keep Google time" }).click();
      expect((await sent).postDataJSON()).toEqual({ accountId: "account", revision: "reviewed", event: event.id, recurrenceId, keep });
      await expect(page.getByText("Time saved for this occurrence", { exact: true })).toBeVisible();
    } finally { await page.request.post("/workspace-api/capabilities/calendar.event.delete", { data: { event: event.id } }); }
  });
}

test("a refresh reports pending Google meetings even when other meetings changed", async ({ page }) => {
  let pendingMeetings = 0;
  const account = { id: "qa", providerKind: "google", connectionName: "Google", externalAccountLabel: "Calendar QA",
    status: "connected", canWrite: true, orgWriteAllowed: true, userWriteEnabled: true, meetingCalendarId: "primary", meetingSyncEnabled: true };
  await page.route("**/capabilities/calendar.externalAccount.list", route =>
    route.fulfill({ json: { accounts: [{ ...account, pendingMeetings }] } }));
  await page.route("**/capabilities/calendar.google.sync", route => route.fulfill({ json: { changed: 2 } }));
  await page.route("**/capabilities/calendar.externalAccount.sync", route =>
    route.fulfill({ json: { synced: [{ accountId: account.id, spanCount: 1 }] } }));
  await page.goto("/#/calendar");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "External calendars", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "External calendars" });
  const refresh = dialog.getByRole("button", { name: "Refresh meetings and availability" });
  await expect(refresh).toBeEnabled();
  pendingMeetings = 1;
  await refresh.click();
  await expect(dialog.getByRole("status")).toContainText("1 meeting is still pending");
  await expect(dialog).not.toContainText("Meetings and availability refreshed");
  pendingMeetings = 0;
  await refresh.click();
  await expect(dialog.getByRole("status")).toHaveText("Meetings and availability refreshed");
  await expect(dialog).not.toContainText("still pending");
});

test("a Google reconnect notice opens consent for the paused account and cancel preserves the selection", async ({ page }) => {
  const account = { id: "paused", connectionId: "web", providerKind: "google", connectionName: "Google", externalAccountLabel: "Calendar QA",
    status: "reconnect_required", autoRefresh: true, orgWriteAllowed: true, userWriteEnabled: true, meetingCalendarId: "selected",
    meetingCalendarName: "Private review", meetingSyncEnabled: true };
  await page.route("**/capabilities/calendar.provider.list", route =>
    route.fulfill({ json: { providers: [], connections: [{ id: "web", enabled: true, displayName: "Google", kind: "google", googleOAuth: true, orgWriteAllowed: true }] } }));
  await page.route("**/capabilities/calendar.externalAccount.list", route => route.fulfill({ json: { accounts: [account] } }));
  const attempts: object[] = [];
  await page.route("**/capabilities/calendar.google.authorize", route => {
    attempts.push(route.request().postDataJSON());
    return route.fulfill({ json: { url: "https://accounts.google.com/o/oauth2/v2/auth?state=test" } });
  });
  await page.route("https://accounts.google.com/o/oauth2/v2/auth**", route =>
    route.fulfill({ status: 302, headers: { location: new URL("/#/calendar?googleAuth=denied", page.url()).href } }));
  await page.goto("/#/calendar?reconnect=paused");
  const dialog = page.getByRole("dialog", { name: "External calendars" });
  await expect(dialog.getByRole("alert")).toContainText("Google sign-in canceled");
  expect(attempts).toEqual([{ connectionId: "web", accountId: "paused", write: true }]);
  await expect(dialog.getByRole("button", { name: "Reconnect with Google" })).toBeEnabled();
  await expect(dialog.getByText("Access token", { exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Refresh meetings and availability" })).toBeDisabled();
  await expect(dialog.getByRole("option", { name: "Private review" })).toHaveCount(1);
});
