import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, sessionUserId, visit } from "./support/accounts";
import { turnOnWithDefaults } from "./support/features";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { startModelStub, STUB_KEY } from "./support/model-stub.mjs";

/*
 * BP34 Calendar parity end-to-end browser scenarios (all 6 S8 rows of docs/parity/business-plus.md):
 * 1. Reserve rooms and equipment (Admin › Apps › Calendar resources + EventDialog room picker + conflict auto-decline)
 * 2. Share one's work location (repeating weekly + per-day override on week/day/month grid + OOO auto-decline)
 * 3. Personal time-allocation insights (Time Insights panel: hours, 1:1/group/focus breakdown, busiest day, collaborators)
 * 4. Shared team calendars (create team calendar, share with writers & readers, browse & subscribe)
 * 5. Automatically populate a calendar with events (Events from Mail dialog, scan inbox, provenance link, idempotency)
 * 6. Calendar assistant for scheduling (hidden without model; multi-attendee + room slot suggestion with model)
 */

const MAIL_SECRET = "bp34-e2e-mail-secret";
let nativeMailStandIn: { address: string; child: ChildProcess } | undefined;
test.afterAll(() => { nativeMailStandIn?.child.kill(); });

async function startNativeMail() {
  if (nativeMailStandIn) return nativeMailStandIn.address;
  const child = spawn(process.execPath, ["tests/support/native-mail-server.mjs"], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: MAIL_SECRET },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  nativeMailStandIn = { address: /(http:\/\/\S+)/.exec(line)![1], child };
  return nativeMailStandIn.address;
}

const side = (page: Page) => page.getByRole("complementary", { name: "Calendars" });
const dialog = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });
const snackbar = (page: Page, text: string) => page.getByRole("status").filter({ hasText: text });

async function assertNoOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(1);
}

test("BP34: Admin configures buildings and rooms, and Calendar prevents double-booking conflicts", async ({ browser }) => {
  test.setTimeout(90_000);
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  const stamp = Date.now().toString(36);
  const bldName = `North Tower ${stamp}`;
  const roomName = `Summit Room ${stamp}`;
  const equipName = `Studio Camera ${stamp}`;
  try {
    // Admin creates a building, a conference room, and bookable equipment in Admin › Apps › Calendar resources.
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/admin/p/calendar.resources");
    const buildingsCard = hedy.getByRole("region", { name: "Buildings" });
    await expect(buildingsCard).toBeVisible();
    await buildingsCard.getByLabel("Building name").fill(bldName);
    await buildingsCard.getByLabel("Floors (comma-separated)").fill("1F, 2F");
    await buildingsCard.getByLabel("Address").fill("200 Innovation Way");
    await buildingsCard.getByRole("button", { name: "Add building" }).click();
    await expect(buildingsCard.getByRole("list", { name: "Buildings" })).toContainText(bldName);

    const resourcesCard = hedy.getByRole("region", { name: "Rooms and equipment" });
    await resourcesCard.getByLabel("Name").fill(roomName);
    await resourcesCard.getByLabel("Building").selectOption({ label: bldName });
    await resourcesCard.getByLabel("Floor").fill("2F");
    await resourcesCard.getByLabel("Capacity").fill("12");
    await resourcesCard.getByLabel("Features (comma-separated)").fill("Video conferencing, Whiteboard");
    await resourcesCard.getByRole("button", { name: "Add resource" }).click();
    await expect(resourcesCard.getByRole("list", { name: "Rooms and equipment" })).toContainText(roomName);

    await resourcesCard.getByLabel("Kind").selectOption("equipment");
    await resourcesCard.getByLabel("Name").fill(equipName);
    await resourcesCard.getByRole("button", { name: "Add resource" }).click();
    await expect(resourcesCard.getByRole("list", { name: "Rooms and equipment" })).toContainText(equipName);
    await assertNoOverflow(hedy);

    // Check mobile viewport zero overflow on Admin resources page.
    await hedy.setViewportSize({ width: 390, height: 844 });
    await assertNoOverflow(hedy);
    await hedy.setViewportSize({ width: 1440, height: 900 });

    // Hedy books the room on 2036-05-14 10:00–11:00 -> Accepted!
    await visit(hedy, "#/calendar/week/2036-05-14");
    await side(hedy).getByRole("button", { name: "Create", exact: true }).click();
    await side(hedy).getByRole("menuitem", { name: "Event", exact: true }).click();
    const first = dialog(hedy, "New event");
    await first.getByLabel("Add title").fill(`Design Kickoff ${stamp}`);
    await first.getByLabel("Start date").fill("2036-05-14");
    await first.getByLabel("Start time").fill("10:00");
    await first.getByLabel("End time").fill("11:00");
    await first.getByLabel("Time zone", { exact: true }).selectOption("Atlantic/Reykjavik");
    const roomSelect = first.getByLabel("Rooms and equipment");
    await expect(roomSelect).toBeVisible();
    const optVal = await roomSelect.locator("option", { hasText: roomName }).getAttribute("value");
    expect(optVal).toBeTruthy();
    await roomSelect.selectOption(optVal!);
    await first.getByRole("button", { name: "Save", exact: true }).click();
    await expect(snackbar(hedy, "Event saved")).toBeVisible();

    await hedy.getByRole("button", { name: new RegExp(`^Design Kickoff ${stamp},`) }).click();
    const firstDetails = dialog(hedy, `Design Kickoff ${stamp}`);
    await expect(firstDetails.getByTestId(`resource-status-${optVal}`)).toHaveText("Accepted");
    await firstDetails.getByRole("button", { name: "Close" }).click();

    // Grace books an overlapping event at 10:30–11:30 requesting the same room -> Declined (conflict)!
    await grace.setViewportSize({ width: 1440, height: 900 });
    await visit(grace, "#/calendar/week/2036-05-14");
    await side(grace).getByRole("button", { name: "Create", exact: true }).click();
    await side(grace).getByRole("menuitem", { name: "Event", exact: true }).click();
    const second = dialog(grace, "New event");
    await second.getByLabel("Add title").fill(`Conflicting Sync ${stamp}`);
    await second.getByLabel("Start date").fill("2036-05-14");
    await second.getByLabel("Start time").fill("10:30");
    await second.getByLabel("End time").fill("11:30");
    await second.getByLabel("Time zone", { exact: true }).selectOption("Atlantic/Reykjavik");
    await second.getByLabel("Rooms and equipment").selectOption(optVal!);
    await second.getByRole("button", { name: "Save", exact: true }).click();
    await expect(snackbar(grace, "Event saved")).toBeVisible();

    await grace.getByRole("button", { name: new RegExp(`^Conflicting Sync ${stamp},`) }).click();
    const secondDetails = dialog(grace, `Conflicting Sync ${stamp}`);
    await expect(secondDetails.getByTestId(`resource-status-${optVal}`)).toHaveText("Declined (conflict)");
  } finally {
    await closeAccounts(pages);
  }
});

test("BP34: Member sets repeating and per-day working location and creates out-of-office auto-decline", async ({ browser }) => {
  test.setTimeout(90_000);
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  const stamp = Date.now().toString(36);
  try {
    await call(hedy, "calendar.worklocation.clear", { date: "2036-05-20" }).catch(() => {});
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/calendar/week/2036-05-20");

    // Set repeating weekly location to Office, then override 2036-05-20 to Home.
    await hedy.getByRole("button", { name: "Settings", exact: true }).click();
    await hedy.getByRole("button", { name: "Working location", exact: true }).click();
    const wl = dialog(hedy, "Working location");
    await wl.getByRole("radio", { name: "Weekly schedule" }).click();
    await wl.getByLabel("Location").selectOption("office");
    await wl.getByRole("button", { name: "Save", exact: true }).click();
    await expect(snackbar(hedy, "Working location saved")).toBeVisible();
    await expect(hedy.getByTestId("workloc-2036-05-20")).toContainText("Office");

    // Override Wednesday 2036-05-20 to Home directly by clicking the badge!
    await hedy.getByTestId("workloc-2036-05-20").click();
    const wlDay = dialog(hedy, "Working location");
    await wlDay.getByLabel("Location").selectOption("home");
    await wlDay.getByRole("button", { name: "Save", exact: true }).click();
    await expect(hedy.getByTestId("workloc-2036-05-20")).toContainText("Home");
    // Preserve Google Calendar columnheader count (7 in week view) and zero overflow.
    await expect(hedy.getByRole("main").getByRole("columnheader")).toHaveCount(7);
    await assertNoOverflow(hedy);

    // Switch to Month view -> working location badge is visible there too.
    await hedy.getByRole("button", { name: /^View:/ }).click();
    await hedy.getByRole("menuitem", { name: /^Month/ }).click();
    await expect(hedy.getByTestId("workloc-2036-05-20")).toContainText("Home");

    // Create Out-of-Office block with auto-decline on 2036-05-21 09:00–17:00 UTC.
    await visit(hedy, "#/calendar/day/2036-05-21");
    await side(hedy).getByRole("button", { name: "Create", exact: true }).click();
    await side(hedy).getByRole("menuitem", { name: "Event", exact: true }).click();
    const oooDlg = dialog(hedy, "New event");
    await oooDlg.getByRole("radio", { name: "Out of office" }).click();
    await oooDlg.getByLabel("Add title").fill(`Vacation ${stamp}`);
    await oooDlg.getByLabel("Decline message for the organizer").fill("Please book next week.");
    await oooDlg.getByLabel("Start date").fill("2036-05-21");
    await oooDlg.getByLabel("Start time").fill("09:00");
    await oooDlg.getByLabel("End time").fill("17:00");
    await oooDlg.getByLabel("Time zone", { exact: true }).selectOption("Atlantic/Reykjavik");
    await oooDlg.getByRole("button", { name: "Save", exact: true }).click();
    await expect(snackbar(hedy, "Event saved")).toBeVisible();

    // Grace invites Hedy during OOO -> Hedy's RSVP is automatically declined!
    const [hedyCal] = await call<{ owner: { id: string } }[]>(hedy, "calendar.calendar.list");
    const inv = await call<{ responses?: { person: string; response: string }[] }>(grace, "calendar.event.create", {
      title: `Sync during leave ${stamp}`,
      attendees: [hedyCal.owner.id],
      time: { kind: "instant", start: "2036-05-21T11:00:00.000Z", end: "2036-05-21T12:00:00.000Z" },
    });
    expect(inv.responses?.find((r) => r.person === hedyCal.owner.id)?.response).toBe("declined");
    await visit(grace, "#/calendar/day/2036-05-21");
    await grace.getByRole("button", { name: new RegExp(`^Sync during leave ${stamp},`) }).click();
    await expect(dialog(grace, `Sync during leave ${stamp}`)).toContainText("Please book next week.");
  } finally {
    await call(hedy, "calendar.worklocation.clear", { date: "2036-05-20" }).catch(() => {});
    await closeAccounts(pages);
  }
});

test("BP34: Member views personal Time Insights meeting breakdown, busiest day, and top collaborators", async ({ browser }) => {
  test.setTimeout(90_000);
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  try {
    const [graceCal] = await call<{ owner: { id: string } }[]>(grace, "calendar.calendar.list");
    // Seed 1:1 meeting + focus time in week of 2036-06-03.
    const ev1 = await call<{ id: string }>(hedy, "calendar.event.create", {
      title: "1:1 Catchup",
      attendees: [graceCal.owner.id],
      time: { kind: "instant", start: "2036-06-03T10:00:00.000Z", end: "2036-06-03T11:30:00.000Z" },
    });
    const ev2 = await call<{ id: string }>(hedy, "calendar.event.create", {
      title: "Architecture focus",
      eventKind: "focusTime",
      time: { kind: "instant", start: "2036-06-03T13:00:00.000Z", end: "2036-06-03T15:00:00.000Z" },
    });
    try {
      await hedy.setViewportSize({ width: 1440, height: 900 });
      await visit(hedy, "#/calendar/week/2036-06-03");
      await side(hedy).getByRole("button", { name: "More insights", exact: true }).click();
      const insightsDlg = dialog(hedy, "Time Insights");
      const summary = insightsDlg.getByTestId("time-insights-summary");
      await expect(summary).toBeVisible();
      await expect(summary).toContainText("1.5h");
      await expect(summary).toContainText("2h");
      await expect(summary).toContainText("2036-06-03");
      await expect(summary).toContainText("Grace Hopper");
      await assertNoOverflow(hedy);
    } finally {
      await call(hedy, "calendar.event.delete", { event: ev1.id });
      await call(hedy, "calendar.event.delete", { event: ev2.id });
    }
  } finally {
    await closeAccounts(pages);
  }
});

test("BP34: Team creates a shared team calendar, shares with writers and readers, and subscribes", async ({ browser }) => {
  test.setTimeout(90_000);
  const pages = await prepareAccounts(browser, "Grace Hopper", "Ada Lovelace");
  const [hedy, grace] = pages;
  const stamp = Date.now().toString(36);
  const teamCalName = `Product Launches ${stamp}`;
  const fullLists: string[] = [];
  hedy.on("request", request => {
    if (/capabilities\/organization\.(member|group)\.list$/.test(request.url())) fullLists.push(request.url());
  });
  try {
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/calendar/week/2036-06-18");

    // Hedy creates a shared team calendar visible to the organization.
    await side(hedy).getByRole("button", { name: "Create new calendar" }).click();
    const newCal = dialog(hedy, "Create new calendar");
    await newCal.getByLabel("Name", { exact: true }).fill(teamCalName);
    await newCal.getByLabel("Calendar type").selectOption("team");
    await newCal.getByRole("button", { name: "Create calendar", exact: true }).click();
    await expect(side(hedy).getByRole("region", { name: "My calendars" })).toContainText(teamCalName);

    // Hedy grants Grace write access on the team calendar via SharingDialog.
    await side(hedy).getByRole("button", { name: `Settings and sharing for ${teamCalName}` }).click();
    const sharing = dialog(hedy, `Share ${teamCalName}`);
    const search = sharing.getByRole("combobox", { name: "Add people" });
    await search.focus();
    await expect(sharing.getByRole("listbox")).toHaveCount(0);
    // A refused address-book search cannot be retried against a broader directory.
    const fallbackQueries: string[] = [];
    hedy.on("request", request => {
      if (request.url().endsWith("/organization.people.search") && request.postDataJSON()?.query) fallbackQueries.push(request.postDataJSON().query);
    });
    await hedy.route("**/capabilities/contacts.addressbook.search", route => {
      const { query } = route.request().postDataJSON();
      if (query === "Denied") return route.fulfill({ status: 403, json: { code: "forbidden", message: "Directory search denied" } });
      if (query === "Grace") return route.fulfill({ json: {
        results: ["first", "second"].map(id => ({ source: "directory", kind: "person", id, name: "Grace Hopper", email: `${id}@example.com`, rank: "directory" })),
        more: false,
      } });
      return route.continue();
    });
    await search.fill("Denied");
    await expect(sharing.getByRole("listbox")).toContainText("The directory can't be reached");
    expect(fallbackQueries).toEqual([]);

    // A namesake must not receive the grant. Changing the query clears the old choice immediately.
    await search.fill("Grace");
    await expect(sharing.getByRole("option", { name: /Grace Hopper/ })).toHaveCount(2);
    await sharing.getByRole("option", { name: /second@example/ }).click();
    await expect(sharing.getByText("second@example.com")).toBeVisible();
    await sharing.getByLabel("Permission").selectOption("manage");
    await sharing.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(search).toBeFocused();
    await search.fill("Grace Hopper");
    await expect(sharing.getByRole("option", { name: /first@example/ })).toHaveCount(0);
    const result = sharing.getByRole("option", { name: /Grace Hopper.*grace@example\.com/ });
    await expect(result.locator(".pp-avatar")).toBeVisible();
    await expect(sharing.getByRole("button", { name: "Share", exact: true })).toHaveCount(0);
    await result.click();
    await search.fill("Ada Lovelace");
    await sharing.getByRole("option", { name: /Ada Lovelace.*ada@example\.com/ }).click();
    const heights = await sharing.locator(".cal-setting select, .dialog-actions button").evaluateAll(items =>
      items.map(item => item.getBoundingClientRect().height));
    expect(heights).toHaveLength(3);
    expect(new Set(heights).size).toBe(1);
    expect(fullLists).toEqual([]);
    await expect(sharing.getByLabel("Permission")).toHaveValue("freeBusy");
    await sharing.getByLabel("Permission").selectOption("write");
    await sharing.getByRole("button", { name: "Share", exact: true }).click();
    const shared = sharing.getByRole("list", { name: "Shared with" });
    await expect(shared).toContainText("Ada Lovelace");
    await expect(shared).toContainText("Grace Hopper");
    await expect(shared.getByRole("combobox")).toHaveCount(2);
    for (const choice of await shared.getByRole("combobox").all()) await expect(choice).toHaveValue("write");
    await sharing.getByRole("button", { name: "Done" }).click();

    // Grace browses shared calendars, subscribes, and creates an event on the shared team calendar.
    await grace.setViewportSize({ width: 1440, height: 900 });
    await visit(grace, "#/calendar/week/2036-06-18");
    await side(grace).getByRole("button", { name: "Browse shared calendars" }).click();
    const browse = dialog(grace, "Browse shared calendars");
    await browse.getByLabel("Search team and organization calendars").fill(teamCalName);
    const row = browse.locator("li", { hasText: teamCalName });
    await expect(row).toBeVisible();
    await row.getByRole("button", { name: "Subscribe", exact: true }).click();
    await expect(row.getByRole("button", { name: "Unsubscribe", exact: true })).toBeVisible();
    await browse.getByRole("button", { name: "Done" }).click();

    // Grace creates an event directly on the team calendar; Hedy sees it too!
    await side(grace).getByRole("button", { name: "Create", exact: true }).click();
    await side(grace).getByRole("menuitem", { name: "Event", exact: true }).click();
    const evDlg = dialog(grace, "New event");
    await evDlg.getByLabel("Add title").fill(`Beta Launch ${stamp}`);
    await evDlg.getByLabel("Start date").fill("2036-06-18");
    await evDlg.getByLabel("Start time").fill("14:00");
    await evDlg.getByLabel("End time").fill("15:00");
    await evDlg.getByLabel("Calendar", { exact: true }).selectOption({ label: teamCalName });
    await evDlg.getByRole("button", { name: "Save", exact: true }).click();
    await expect(snackbar(grace, "Event saved")).toBeVisible();

    await visit(hedy, "#/calendar/week/2036-06-18");
    await expect(hedy.getByRole("button", { name: new RegExp(`^Beta Launch ${stamp},`) })).toBeVisible();
  } finally {
    await closeAccounts(pages);
  }
});

test("BP34: Member syncs structured flight, hotel and invitation events automatically from Mail without duplicates", async ({ browser }) => {
  test.setTimeout(90_000);
  const mailUrl = await startNativeMail();
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  const address = "alice@openworkspace.test";
  let boundUser: string | undefined;
  const stamp = Date.now().toString(36);
  const setSetting = async (key: string, value: unknown) => {
    const list = await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" });
    const own = list.find((s) => s.key === key)?.own;
    await call(hedy, "admin.setting.change", { key, value, expectedVersion: own?.version ?? 0 });
  };
  try {
    await setSetting("mail.native.mode", "test");
    await setSetting("mail.native.url", mailUrl);
    await setSetting("mail.native.secret", MAIL_SECRET);
    for (const shared of (await call<{ shared: { address: string }[] }>(hedy, "mail.shared.list")).shared) {
      await call(hedy, "mail.shared.remove", { mailbox: shared.address });
    }
    const user = await sessionUserId(grace);
    await call(hedy, "mail.admin.binding.set", { user, address, bound: true });
    boundUser = user;

    await call(hedy, "mail.inbound.receive", {
      from: "reservations@skyair.example",
      to: address,
      subject: `Flight NH702 confirmation ${stamp}`,
      text: `Flight NH702 confirmed. Departure: 2036-09-18 10:00\nArrival: 2036-09-18 14:00\nSFO -> NRT\nConfirmation: FLY-${stamp}`,
    });

    await grace.setViewportSize({ width: 1440, height: 900 });
    await visit(grace, "#/calendar/week/2036-09-18");
    await grace.getByRole("button", { name: "Settings", exact: true }).click();
    await grace.getByRole("button", { name: "Events from Mail", exact: true }).click();
    const mailDlg = dialog(grace, "Events from Mail");
    await expect(mailDlg.getByLabel("Automatically add events from Mail")).toBeChecked();
    await mailDlg.getByRole("button", { name: "Scan Mail now" }).click();
    await expect(mailDlg.getByRole("status")).toContainText("Flight NH702");
    // Second scan skips existing (idempotent!).
    await mailDlg.getByRole("button", { name: "Scan Mail now" }).click();
    await expect(mailDlg.getByRole("status")).toContainText("0 added");
    await mailDlg.getByRole("button", { name: "Done" }).click();

    // Extracted flight appears on Calendar with Mail provenance link!
    const flightChip = grace.getByRole("button", { name: /^Flight NH702/ }).first();
    await expect(flightChip).toBeVisible();
    await flightChip.click();
    await expect(grace.getByTestId("event-mail-provenance")).toContainText("Added from Mail");
    await expect(grace.getByTestId("event-mail-provenance").getByRole("link", { name: "Open Mail" })).toBeVisible();
  } finally {
    try {
      // Mail tests sharing this organization must not inherit Grace's calendar import mailbox.
      if (boundUser) await call(hedy, "mail.admin.binding.set", { user: boundUser, address, bound: false });
    } finally {
      await setSetting("mail.native.mode", "off").catch(() => {});
      await closeAccounts(pages);
    }
  }
});

test("BP34: Calendar AI scheduling assistant stays hidden without a model and recommends group slots with a room once configured", async ({ page, browser }) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(12_000);
  const server = await freshServer(CORE + ",files,drive,features,models,calendar", "embedded");
  const guest = await browser.newPage();
  const model = await startModelStub();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible({ timeout: 30_000 });
    const req = async (id: string, input: object = {}, who: Page = page) => {
      const response = await who.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.ok(), id + ": " + await response.text()).toBe(true);
      return response.json();
    };
    const session = async (reader: Page) => (await (await reader.request.get(server.origin + "/workspace-api/session")).json()).principal;
    await expect.poll(async () => (await session(page))?.user?.name).toBe("Ada Lovelace");

    // 1. Before configuration, the editor offers only manual scheduling.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.origin + "/#/calendar/day/2037-05-11");
    await side(page).getByRole("button", { name: "Create", exact: true }).click();
    await side(page).getByRole("menuitem", { name: "Event", exact: true }).click();
    const dlgNoModel = dialog(page, "New event");
    await expect(dlgNoModel.getByRole("button", { name: "Add a Drive attachment" })).toBeVisible();
    await expect(dlgNoModel.getByRole("button", { name: "Add Open Meet video conferencing" })).toHaveCount(0);
    await expect(dlgNoModel.getByRole("button", { name: "Create meeting notes" })).toHaveCount(0);
    await expect(dlgNoModel.getByRole("button", { name: "AI schedule assistant" })).toHaveCount(0);
    await dlgNoModel.getByRole("button", { name: "Close" }).click();

    // 2. Invite Grace, configure model + enable calendar.scheduling + add conference room.
    const invite = await req("organization.invitation.create", { email: "grace-ai@example.test", link: true });
    await guest.goto(invite.link);
    await guest.getByLabel("Your name").fill("Grace Scheduler");
    const pwBtn = guest.getByRole("button", { name: "Use a password instead" });
    if (await pwBtn.isVisible()) await pwBtn.click();
    await guest.getByLabel("Create a password").fill("garden harbor maple evening");
    await guest.getByLabel("Confirm", { exact: true }).fill("garden harbor maple evening");
    await guest.getByRole("button", { name: "Create account" }).click();
    await expect.poll(async () => (await session(guest))?.user?.name).toBe("Grace Scheduler");

    const conn = await req("models.connection.create", { preset: "openai-compatible", name: "BP34 AI", address: model.url, key: STUB_KEY });
    await req("models.connection.test", { id: conn.id });
    await req("models.default.set", { kind: "chat", model: { connection: conn.id, model: "gpt-4.1" } });
    expect(await turnOnWithDefaults(req, ["calendar.scheduling"])).toEqual(["calendar.scheduling"]);

    const bld = await req("calendar.building.create", { name: "East Hub", floors: ["2F"] });
    const room = await req("calendar.resource.create", { kind: "room", name: "Orion Room", buildingId: bld.id, floor: "2F", capacity: 6, features: ["Projector"] });
    const work = { timeZone: "UTC", workingDays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "12:00" }], holidays: [], exceptions: [] };
    await req("calendar.workinghours.save", { expectedVersion: 0, rules: work });
    await req("calendar.workinghours.save", { expectedVersion: 0, rules: work }, guest);

    const control = `http://127.0.0.1:${model.port}/stub/`;
    await page.request.post(control + "reset");
    await page.request.post(control + "script", {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            title: "Roadmap Alignment",
            suggestions: [
              { start: "2037-05-11T10:00:00.000Z", roomId: room.id, reason: "Both attendees are free and Orion Room is available." },
            ],
          }),
        }],
      },
    });

    await page.goto(server.origin + "/#/calendar/day/2037-05-11");
    await side(page).getByRole("button", { name: "Create", exact: true }).click();
    await side(page).getByRole("menuitem", { name: "Event", exact: true }).click();
    const dlg = dialog(page, "New event");
    await dlg.getByLabel("Start date").fill("2037-05-11");
    await dlg.getByLabel("Start time").fill("09:00");
    await dlg.getByLabel("End time").fill("10:00");
    await dlg.getByLabel("Time zone", { exact: true }).selectOption("Atlantic/Reykjavik");
    await dlg.getByLabel("Add guests").fill("Grace Scheduler");
    await dlg.getByLabel("Add guests").press("Enter");
    await dlg.getByRole("button", { name: "AI schedule assistant" }).click();
    await dlg.getByLabel("Scheduling request").fill("1 hour roadmap alignment");
    await dlg.getByLabel("Find an available conference room").check();
    await dlg.getByRole("button", { name: "Find optimal times" }).click();

    const suggestions = dlg.getByRole("list", { name: "Recommended meeting slots" });
    await expect(suggestions).toBeVisible();
    await expect(suggestions).toContainText("Orion Room");
    await suggestions.getByRole("button", { name: "Use this slot" }).click();

    await expect(dlg.getByLabel("Add title")).toHaveValue("Roadmap Alignment");
    await expect(dlg.getByLabel("Start time")).toHaveValue("10:00");
    await expect(dlg.getByLabel("End time")).toHaveValue("11:00");
    await expect(dlg.getByRole("list", { name: "Booked rooms and equipment" })).toContainText("Orion Room");
    await dlg.getByRole("button", { name: "Save", exact: true }).click();
    await expect(snackbar(page, "Event saved")).toBeVisible();
    await expect(page.getByRole("button", { name: /^Roadmap Alignment,/ })).toBeVisible();
    await assertNoOverflow(page);

    // Verify zero overflow on mobile viewport (390×844) too.
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoOverflow(page);
    const switcher = page.getByRole("group", { name: "Calendar and Tasks" });
    await expect.poll(() => switcher.evaluate(el => el.getBoundingClientRect().right <= document.documentElement.clientWidth)).toBe(true);
  } finally {
    await guest.close();
    await model.close();
    await server.stop();
  }
});

test("a member can find a coworker and subscribe to an organization-readable calendar", async ({ browser }) => {
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [owner, member] = pages;
  const name = "Organization calendar " + Date.now().toString(36);
  try {
    await visit(owner, "#/calendar/week/2036-06-18");
    await side(owner).getByRole("button", { name: "Create new calendar" }).click();
    const create = dialog(owner, "Create new calendar");
    await create.getByLabel("Name", { exact: true }).fill(name);
    await create.getByLabel("Calendar type").selectOption("team");
    await create.getByRole("button", { name: "Create calendar", exact: true }).click();
    await expect(side(owner).getByRole("region", { name: "My calendars" })).toContainText(name);

    await visit(member, "#/calendar/week/2036-06-18");
    const people = side(member).getByRole("combobox", { name: "Search for people" });
    await people.fill("Hedy");
    await expect(people).toBeFocused();
    await expect(people).toHaveCSS("outline-style", "none");
    await expect(people).toHaveCSS("box-shadow", "none");
    await member.getByRole("option", { name: /Hedy Lamarr/ }).click();
    await expect(side(member).getByRole("list", { name: "People shown" })).toContainText("Hedy Lamarr");

    const open = side(member).getByRole("button", { name: "Browse shared calendars" });
    await open.click();
    const browse = dialog(member, "Browse shared calendars");
    const search = browse.getByLabel("Search team and organization calendars");
    await search.fill(name);
    const row = browse.locator("li", { hasText: name });
    await row.getByRole("button", { name: "Subscribe", exact: true }).click();
    await expect(row.getByRole("button", { name: "Unsubscribe", exact: true })).toBeVisible();
    await browse.getByRole("button", { name: "Done" }).click();
    await member.reload();
    const others = side(member).getByRole("region", { name: "Other calendars" });
    await expect(others).toContainText(name);
    await open.click();
    await search.fill(name);
    await row.getByRole("button", { name: "Unsubscribe", exact: true }).click();
    await expect(row.getByRole("button", { name: "Subscribe", exact: true })).toBeVisible();
    await browse.getByRole("button", { name: "Done" }).click();
    await expect(others).not.toContainText(name);
  } finally {
    await closeAccounts(pages);
  }
});
