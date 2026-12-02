import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { startModelStub, STUB_KEY } from "./support/model-stub.mjs";

test("an employee enables meeting preparation and opens their private document from Calendar (WAT-07)", async ({ page }, info) => {
  test.setTimeout(150_000);
  const server = await freshServer(CORE + ",files,drive,office,calendar,todos,models,copilot,rtc,meet", "embedded");
  const model = await startModelStub();
  try {
    await page.goto(server.link); await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.user?.name).toBe("Ada Lovelace");
    const call = async (id: string, input: object = {}) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input, headers: { origin: server.origin } });
      expect(response.status(), id + " " + await response.text()).toBe(200);
      return response.json();
    };
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Test model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    for (const [kind, name] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"]]) await call("models.default.set", { kind, model: { connection: connection.id, model: name } });
    await turnOnWithDefaults(call, ["copilot.assistant", "copilot.agentWork"]); await call("copilot.agent.get");
    const zone = new Date().getUTCHours() < 12 ? "Asia/Tokyo" : "America/New_York";
    await call("calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone: zone, workingDays: [1, 2, 3, 4, 5, 6, 7], hours: [{ start: "00:00", end: "23:59" }], holidays: [], exceptions: [] } });
    const { meeting } = await call("meet.meeting.create");
    const start = new Date(Date.now() + 15 * 60_000).toISOString(), end = new Date(Date.parse(start) + 30 * 60_000).toISOString();
    const event = await call("calendar.event.create", { title: "Acme", time: { kind: "instant", start, end }, attachments: [{ type: "meet.meeting", id: meeting.id }] });
    await call("todos.item.create", { title: "Acme release estimate" });
    const { occurrences } = await call("calendar.event.list", { from: start, to: end });
    const slot = occurrences.find((item: { event: string }) => item.event === event.id);
    await page.goto(server.origin + "/#/agent");
    const prepare = page.getByRole("checkbox", { name: "Prepare a private brief 30 minutes before my meetings" });
    await expect(prepare).not.toBeChecked(); await prepare.click(); await expect(prepare).toBeChecked();
    let file = "";
    await expect.poll(async () => { file = (await call("copilot.meetingprep.get", { event: event.id, recurrenceId: slot.recurrenceId, start: slot.start })).file; return file; }, { timeout: 30000 }).toBeTruthy();
    const date = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(start));
    await page.goto(server.origin + "/#/calendar/day/" + date + "?" + new URLSearchParams({ event: event.id, start: slot.start }));
    const link = page.getByRole("link", { name: "Open my meeting brief" });
    await expect(link).toHaveAttribute("href", "#/file/" + file);
    await info.attach("private-calendar-brief", { body: await page.screenshot(), contentType: "image/png" });
    await link.click(); await expect(page).toHaveURL(new RegExp("/file/" + file + "$"));
    expect(await call("office.doc.read", { id: file })).toContain("Acme release estimate");

    await page.goto(server.origin + "/#/agent");
    const lightweight = page.getByRole("checkbox", { name: /Show up to three points in private Chat/ });
    await expect(lightweight).not.toBeChecked();
    await lightweight.click();
    await expect(lightweight).toBeChecked();
    await expect.poll(async () => (await call("copilot.meetingprep.settings")).lightweight).toBe(true);
    await call("todos.item.create", { title: "Launch timeline" });
    const shortMeeting = await call("calendar.event.create", { title: "Launch", time: { kind: "instant", start, end }, attachments: [{ type: "meet.meeting", id: meeting.id }] });
    await page.goto(server.origin + "/#/chat/agent");
    const card = page.getByRole("article").filter({ has: page.getByRole("link", { name: "Launch timeline" }) });
    await expect(card.getByRole("link", { name: "Launch", exact: true })).toHaveAttribute("href", new RegExp(shortMeeting.id), { timeout: 30000 });
    await info.attach("private-chat-meeting-preview", { body: await card.screenshot(), contentType: "image/png" });
    await card.getByRole("button", { name: "Create an editable meeting brief" }).click();
    await expect(page).toHaveURL(/#\/file\//);
    const expanded = page.url().split("/").pop()!;
    expect(await call("office.doc.read", { id: expanded })).toContain("Launch timeline");
  } finally { await server.stop(); await model.close(); }
});
