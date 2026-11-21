import { expect, test } from "@playwright/test";
import { preferences, resetPreferences } from "./support/localization";
import { SERVER, startEmpty } from "./support/workspace";

test.beforeEach(startEmpty);
test.beforeEach(resetPreferences);
test.afterEach(resetPreferences);

test("saves independent language, format and zone preferences, and follows the device only when selected (GAT-01, GAT-07)", async ({ browser, page, request }) => {
  const { preferences: initial } = await preferences(request);
  await page.goto("/");
  await page.getByRole("button", { name: /^Account:/ }).click();
  await page.getByRole("link", { name: "Settings", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Language and region" })).toBeVisible();
  const suggestions = [initial.uiLocale, initial.timeZone].some((field) => field.version === 0 && !field.locked);
  await expect(page.getByRole("button", { name: "Use device suggestions" })).toHaveCount(suggestions ? 1 : 0);
  await page.getByLabel("Interface language").selectOption("zh-CN");
  await page.getByLabel("Format region").fill("de-DE");
  await page.getByLabel("Time zone", { exact: true }).fill("Asia/Tokyo");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
  await expect(page.getByText(/12\.345,67.*21:00/)).toBeVisible();
  const chosen = await preferences(request);
  expect([chosen.context.uiLocale, chosen.context.formatLocale, chosen.context.timeZone]).toEqual(["zh-CN", "de-DE", "Asia/Tokyo"]);

  const device = await browser.newContext({ locale: "en-US", timezoneId: "America/New_York", viewport: { width: 390, height: 844 } });
  try {
    const traveling = await device.newPage();
    await traveling.goto(page.url());
    await expect(traveling.getByRole("heading", { name: "语言和地区" })).toBeVisible();
    await expect(traveling.getByLabel("时区", { exact: true })).toHaveValue("Asia/Tokyo");
    await expect(traveling.getByText(/12\.345,67.*21:00/)).toBeVisible();
    await traveling.getByRole("checkbox", { name: "跟随此设备的时区" }).check();
    await traveling.getByRole("button", { name: "保存", exact: true }).click();
    await expect(traveling.getByText(/12\.345,67.*07:00/)).toBeVisible();
    expect((await preferences(request)).context.timeZone).toBe("Asia/Tokyo");
    await traveling.getByRole("checkbox", { name: "跟随此设备的时区" }).uncheck();
    await traveling.getByRole("button", { name: "保存", exact: true }).click();
    await expect(traveling.getByText(/12\.345,67.*21:00/)).toBeVisible();
  } finally {
    await device.close();
  }
});

test("shows deployment defaults read-only and rejects a stale organization save (GAT-06, GAT-08)", async ({ context, page, request }) => {
  const endpoint = `${SERVER}/workspace-api/capabilities`;
  const second = await context.newPage();
  try {
    await page.goto("/#/admin/localization");
    await expect(page.getByRole("heading", { name: "Language and region" })).toBeVisible();
    await page.getByRole("link", { name: "Deployment language and region", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Deployment language and region" })).toBeVisible();
    await expect(page.getByText(/WORKSPACE_TIME_DEFAULT_ZONE/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Change", exact: true })).toHaveCount(0);
    await page.getByRole("link", { name: "Organization language and region", exact: true }).click();
    await second.goto(page.url());
    const setting = (tab: typeof page) => tab.getByRole("region", { name: "Time zone", exact: true });
    for (const tab of [page, second]) await setting(tab).getByRole("button", { name: "Change", exact: true }).click();
    await setting(page).getByRole("textbox", { name: "Time zone", exact: true }).fill("Asia/Tokyo");
    await setting(page).getByRole("textbox", { name: "Lock for members with a reason" }).fill("Shared hours");
    await setting(page).getByRole("button", { name: "Save", exact: true }).click();
    await expect(setting(page)).toContainText("Shared hours");
    await setting(second).getByRole("textbox", { name: "Time zone", exact: true }).fill("Europe/Berlin");
    await setting(second).getByRole("button", { name: "Save", exact: true }).click();
    await expect(setting(second).getByRole("alert")).toContainText(/changed/i);
    await page.goto("/#/settings");
    await expect(page.getByLabel("Time zone", { exact: true })).toBeDisabled();
    await expect(page.getByLabel("Time zone", { exact: true })).toHaveValue("Asia/Tokyo");
  } finally {
    await second.close();
    const listed = await request.post(`${endpoint}/admin.setting.list`, { data: { scope: "organization" } });
    const setting = (await listed.json() as { key: string; own?: { version: number; value?: unknown; lock?: string } }[])
      .find(({ key }) => key === "localization.timeZone");
    if (setting?.own && (setting.own.value !== undefined || setting.own.lock)) {
      const cleanup = await request.post(`${endpoint}/admin.setting.change`, { data: { key: setting.key, lock: null, expectedVersion: setting.own.version } });
      expect(cleanup.ok()).toBeTruthy();
    }
  }
});
