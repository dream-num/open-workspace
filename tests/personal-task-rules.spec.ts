import { expect, test } from "@playwright/test";
import { createTimeService } from "../platform/intl/src/time.ts";
import { turnOnWithDefaults } from "./support/features";
import { startModelStub, STUB_KEY } from "./support/model-stub.mjs";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";

test("an employee previews, accepts and undoes a working-hours plan in Tasks (LAT-21, LAT-22)", async ({ page }, info) => {
  test.setTimeout(150_000);
  const model = await startModelStub();
  const site = await freshServer(CORE + ",files,drive,calendar,todos,models,copilot", "embedded").catch(async error => { await model.close(); throw error; });
  try {
    await page.goto(site.link); await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await (await page.request.get(site.origin + "/workspace-api/session")).json()).principal?.user?.name).toBe("Ada Lovelace");
    const call = async (id: string, data: object = {}) => {
      const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data, headers: { origin: site.origin } });
      expect(response.status(), id + " " + await response.text()).toBe(200); return response.json();
    };
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Test model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    for (const [kind, name] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"]]) await call("models.default.set", { kind, model: { connection: connection.id, model: name } });
    await turnOnWithDefaults(call, ["copilot.assistant", "copilot.agentWork"]);
    const zone = new Date().getUTCHours() < 12 ? "Asia/Tokyo" : "America/New_York";
    await call("localization.preferences.update", { changes: { timeZone: { value: zone, expectedVersion: 0 } } });
    const time = createTimeService();
    const startHour = String(Number(time.toLocal(time.now(), zone).slice(11, 13)) + 1).padStart(2, "0") + ":00";
    await call("calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone: zone, workingDays: [1, 2, 3, 4, 5, 6, 7],
      hours: [{ start: startHour, end: "23:59" }], holidays: [], exceptions: [] } });
    const item = await call("todos.item.create", { title: "Prepare launch notes", due: time.today(zone) });
    await page.goto(site.origin + "/#/calendar/tasks");
    await page.getByText("My task rules", { exact: true }).click();
    const planning = page.getByRole("checkbox", { name: "Plan tasks due this week in my working hours" });
    const confirm = page.getByRole("checkbox", { name: "Confirm dated actions from meetings I organized" });
    await expect(planning).toBeVisible(); await expect(confirm).toBeVisible();
    await expect(planning).not.toBeChecked(); await expect(confirm).not.toBeChecked();
    await page.getByText("Confirm dated actions from meetings I organized", { exact: true }).click(); await expect(confirm).toBeChecked();
    await expect.poll(async () => (await call("todos.rules.settings")).enabled).toEqual(["organizedMeeting"]);
    await page.getByRole("button", { name: item.title, exact: true }).click();
    await page.getByRole("button", { name: "Preview agent suggestion" }).click();
    await expect(page.getByRole("button", { name: "Accept suggestion" })).toBeVisible();
    expect((await call("todos.item.get", { item: item.id })).planned).toBeUndefined();
    const { proposal } = await call("todos.rules.suggest", { item: item.id });
    await info.attach("task-rule-preview", { body: await page.screenshot(), contentType: "image/png" });
    await page.getByRole("button", { name: "Accept suggestion" }).click();
    const read = () => call("todos.item.get", { item: item.id });
    await expect.poll(async () => (await read()).planned?.startAt).toBe(proposal.start);
    const accepted = await read();
    expect(accepted.planned.endAt).toBe(proposal.end);
    expect(accepted.ruleChanges[0].rule).toBe("weeklyPlan");
    await page.getByRole("button", { name: item.title, exact: true }).click();
    await expect(page.getByText(accepted.ruleChanges[0].agent.name + " planned this block in your working hours.", { exact: true })).toBeVisible();
    await info.attach("task-rule-provenance", { body: await page.screenshot(), contentType: "image/png" });
    await page.getByRole("button", { name: "Undo agent change" }).click();
    await expect.poll(async () => (await read()).planned).toBeUndefined();
    expect((await read()).due.date).toBe(item.due.date);
  } finally { await site.stop(); await model.close(); }
});
