import { expect, test } from "@playwright/test";
import { createTimeService } from "../platform/intl/src/time.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";

test("an employee controls task rules and previews a plan before accepting it (LAT-21, LAT-22)", async ({ page }, info) => {
  test.setTimeout(150_000);
  const site = await freshServer(CORE + ",files,drive,calendar,todos,models,copilot");
  try {
    await page.goto(site.link); await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible({ timeout: 30_000 });
    await expect.poll(async () => (await (await page.request.get(site.origin + "/workspace-api/session")).json()).principal?.user?.name).toBe("Ada Lovelace");
    const call = async (id: string, data: object = {}) => {
      const response = await page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data, headers: { origin: site.origin } });
      expect(response.status(), id + " " + await response.text()).toBe(200); return response.json();
    };
    const zone = new Date().getUTCHours() < 12 ? "Asia/Tokyo" : "America/New_York";
    await call("localization.preferences.update", { changes: { timeZone: { value: zone, expectedVersion: 0 } } });
    await call("calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone: zone, workingDays: [1, 2, 3, 4, 5, 6, 7],
      hours: [{ start: "00:00", end: "23:59" }], holidays: [], exceptions: [] } });
    const item = await call("todos.item.create", { title: "Prepare launch notes", due: createTimeService().today(zone) });
    await page.goto(site.origin + "/#/calendar/tasks");
    await page.getByText("My task rules", { exact: true }).click();
    const planning = page.getByRole("checkbox", { name: "Plan tasks due this week in my working hours" });
    const confirm = page.getByRole("checkbox", { name: "Confirm dated actions from meetings I organized" });
    await expect(planning).not.toBeChecked(); await expect(confirm).not.toBeChecked();
    await confirm.click(); await expect(confirm).toBeChecked();
    await expect.poll(async () => (await call("todos.rules.settings")).enabled).toEqual(["organizedMeeting"]);
    await page.getByRole("button", { name: item.title, exact: true }).click();
    await page.getByRole("button", { name: "Preview agent suggestion" }).click();
    await expect(page.getByRole("button", { name: "Accept suggestion" })).toBeVisible();
    expect((await call("todos.item.get", { item: item.id })).planned).toBeUndefined();
    await info.attach("task-rule-preview", { body: await page.screenshot(), contentType: "image/png" });
  } finally { await site.stop(); }
});
