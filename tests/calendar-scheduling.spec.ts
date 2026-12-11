import { expect, test, type Page } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, CORE } from "./support/first-run";
import { startModelStub, STUB_KEY } from "./support/model-stub.mjs";

test("the Calendar assistant suggests only a common opening and waits for the organizer to save", async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  page.setDefaultTimeout(12_000);
  const server = await freshServer(CORE + ",files,drive,features,models,calendar", "embedded");
  const guest = await browser.newPage();
  const model = await startModelStub();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible({ timeout: 30_000 });
    const call = async (id: string, input: object = {}, who: Page = page) => {
      const response = await who.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.ok(), id + ": " + await response.text()).toBe(true);
      return response.json();
    };
    const session = async (reader: Page) => (await (await reader.request.get(server.origin + "/workspace-api/session")).json()).principal;
    await expect.poll(async () => (await session(page))?.user?.name).toBe("Ada Lovelace");
    const invite = await call("organization.invitation.create", { email: "grace@example.test", link: true });
    await guest.goto(invite.link);
    await guest.getByLabel("Your name").fill("Grace Partner");
    const password = guest.getByRole("button", { name: "Use a password instead" });
    if (await password.isVisible()) await password.click();
    await guest.getByLabel("Create a password").fill("garden harbor maple evening");
    await guest.getByLabel("Confirm", { exact: true }).fill("garden harbor maple evening");
    await guest.getByRole("button", { name: "Create account" }).click();
    await expect.poll(async () => (await session(guest))?.user?.name).toBe("Grace Partner");
    const organizer = (await session(page)).user.id, other = (await session(guest)).user.id;
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Calendar model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    expect(await turnOnWithDefaults(call, ["calendar.scheduling"])).toEqual(["calendar.scheduling"]);
    const date = "2037-04-06", at = (hour: string) => date + "T" + hour + ":00.000Z";
    const working = (start: string, end: string, timeZone: string) => ({
      timeZone, workingDays: [1, 2, 3, 4, 5, 6, 7], hours: [{ start, end }], holidays: [], exceptions: [],
    });
    await call("calendar.workinghours.save", { expectedVersion: 0, rules: working("09:00", "12:00", "UTC") });
    await call("calendar.workinghours.save", { expectedVersion: 0, rules: working("18:00", "21:00", "Asia/Tokyo") }, guest);
    for (const [who, calendar, title, start, end] of [[page, organizer, "Private orchard plan", "10:00", "11:00"], [guest, other, "Private glacier plan", "09:00", "10:00"]] as const) {
      await call("calendar.event.create", { calendar: "primary:" + calendar, title, visibility: "private", time: { kind: "instant", start: at(start), end: at(end) } }, who);
    }
    const control = "http://127.0.0.1:" + model.port + "/stub/";
    const requests = async () => ((await (await page.request.get(control + "requests")).json()) as { path: string; messages: { role: string; content: string }[]; tools: string[] }[])
      .filter(row => row.path === "/v1/chat/completions");
    const offer = (start: string) => page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ text: JSON.stringify({ start }) }] } });
    const ask = { guest: other, date, timeZone: "UTC", preferredStart: "09:00", durationMinutes: 60 };
    const rpc = async () => {
      const response = await page.request.post(server.origin + "/workspace-api/mcp?toolsets=all", { headers: { accept: "application/json, text/event-stream" },
        data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "calendar_scheduling_suggest", arguments: ask } } });
      return (await response.json()).result;
    };
    await page.request.post(control + "reset");
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.origin + "/#/calendar/day/" + date);
    const side = page.getByRole("complementary", { name: "Calendars" });
    await side.getByRole("button", { name: "Create", exact: true }).click();
    await side.getByRole("menuitem", { name: "Event", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "New event" });
    await dialog.getByLabel("Add title").fill("Unsaved scheduling proposal");
    await dialog.getByLabel("Start date").fill(date);
    await dialog.getByLabel("Start time").fill("09:00");
    await dialog.getByLabel("End time").fill("10:00");
    await dialog.getByLabel("Time zone", { exact: true }).selectOption("Atlantic/Reykjavik");
    const add = dialog.getByLabel("Add guests");
    await add.fill("Grace Partner");
    await add.press("Enter");
    const suggest = dialog.getByRole("button", { name: "Suggest a time" });
    await expect(suggest).toBeVisible();
    expect(await requests()).toHaveLength(0);
    let arrived!: () => void, deliver!: () => void, released!: () => void;
    const captured = new Promise<void>(resolve => { arrived = resolve; });
    const canDeliver = new Promise<void>(resolve => { deliver = resolve; });
    const delivered = new Promise<void>(resolve => { released = resolve; });
    await page.route("**/capabilities/calendar.scheduling.suggest", async route => {
      const response = await route.fetch();
      arrived();
      await canDeliver;
      await route.fulfill({ response });
      released();
    }, { times: 1 });
    try {
      await offer(at("11:00"));
      await suggest.click();
      await captured;
      await dialog.getByLabel("End time").fill("09:30");
    } finally { deliver(); }
    await delivered;
    await expect(dialog.getByRole("button", { name: "Use this time" })).toHaveCount(0);
    await dialog.getByLabel("End time").fill("10:00");
    await page.request.post(control + "reset");
    await offer(at("11:00"));
    await suggest.click();
    const apply = dialog.getByRole("button", { name: "Use this time" });
    await expect(apply).toBeVisible();
    await expect(dialog.getByLabel("Start time")).toHaveValue("09:00");
    const sent = await requests();
    expect(sent).toHaveLength(1);
    const prompt = JSON.parse(sent[0].messages.find(row => row.role === "user")!.content);
    expect(prompt.openings).toEqual([{ start: at("11:00"), end: at("12:00") }]);
    for (const secret of ["Private orchard", "Private glacier", "Unsaved scheduling", "Grace Partner", other, organizer]) expect(JSON.stringify(prompt)).not.toContain(secret);
    expect(sent[0].tools).toEqual([]);
    const panel = await dialog.boundingBox(), button = await suggest.boundingBox();
    expect(panel?.width).toBe(1040);
    expect(button?.height).toBeGreaterThanOrEqual(32);
    await info.attach("scheduling-control-measures", { body: JSON.stringify({ viewport: page.viewportSize(), panel, button }), contentType: "application/json" });
    const image = info.outputPath("two-person-scheduling.png");
    await page.screenshot({ path: image });
    await info.attach("calendar-suggests-a-time", { path: image, contentType: "image/png" });
    const day = { from: at("00:00"), to: at("23:59"), timeZone: "UTC" };
    const events = async () => (await call("calendar.event.list", day)).occurrences.map((row: { title: string }) => row.title);
    await apply.click();
    await expect(dialog.getByLabel("Start time")).toHaveValue("11:00");
    await expect(dialog.getByLabel("End time")).toHaveValue("12:00");
    expect(await events()).not.toContain("Unsaved scheduling proposal");
    await offer(at("09:00"));
    expect((await rpc()).isError).toBe(true);
    await offer(at("11:00"));
    const suggested = await rpc();
    expect(suggested.isError).toBeFalsy();
    expect(JSON.parse(suggested.content[0].text)).toEqual({ state: "suggested", start: at("11:00"), end: at("12:00") });
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(events).toContain("Unsaved scheduling proposal");
    const before = (await requests()).length;
    expect(await call("calendar.scheduling.suggest", ask)).toEqual({ state: "noCommonTime" });
    await call("calendar.calendar.update", { calendar: "primary:" + other, expectedVersion: 1, organization: "none" }, guest);
    expect(await call("calendar.scheduling.suggest", ask)).toEqual({ state: "unavailable" });
    expect(await requests()).toHaveLength(before);
  } finally {
    await guest.close();
    await model.close();
    await server.stop();
  }
});
