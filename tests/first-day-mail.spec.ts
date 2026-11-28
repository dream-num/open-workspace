import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";

test("SUT-08: first-day mail links open the personal guide, the invitation directory and the phone home", async ({ page }, info) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,exchange,covers,features`, "embedded");
  const link = (part: string) => server.origin + "/#/first-day/default/" + part;
  try {
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible({ timeout: 30_000 });
    await page.goto(link("guide"));
    await expect(page.getByRole("heading", { name: "Getting started with Open Workspace" })).toBeVisible();
    const samples = await page.request.post(server.origin + "/workspace-api/capabilities/drive.samples.ensure", { data: {} });
    expect(samples.ok()).toBe(true);
    const { guide } = await samples.json() as { guide: string };
    await page.reload();
    await expect(page).toHaveURL(server.origin + "/#/file/" + guide);
    await expect(page.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    await page.goto(link("people"));
    await expect(page.getByRole("button", { name: /Invite/i }).first()).toBeVisible();
    await expect(page).toHaveURL(server.origin + "/#/admin/p/organization.users");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(link("home"));
    await expect(page).toHaveURL(server.origin + "/#/");
    await info.attach("phone-home-from-welcome-mail", { body: await page.screenshot(), contentType: "image/png" });
    await page.goto(server.origin + "/#/first-day/unavailable/guide");
    await expect(page.getByRole("heading", { name: "This link is unavailable in your workspace." })).toBeVisible();
  } finally {
    await server.stop();
  }
});
