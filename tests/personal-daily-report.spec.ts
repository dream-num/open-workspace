import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { createHomeserver } from "./support/matrix-homeserver.mjs";

test("an employee reviews one recipient, source, local time and expiry before enabling or stopping the daily report", async ({ page, browser }, info) => {
  test.setTimeout(120_000);
  const key = "daily-report-browser";
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  const server = await freshServer(CORE + ",files,drive,automation,todos,calendar,chat,models,copilot", "off",
    { WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key }).catch(async problem => { await matrix.close(); throw problem; });
  const grace = await browser.newPage();
  try {
    await page.goto(server.link); await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible({ timeout: 30_000 });
    const invited = await page.request.post(server.origin + "/workspace-api/capabilities/organization.invitation.create", {
      headers: { origin: server.origin }, data: { email: "grace@example.test", role: "member", link: true },
    });
    expect(invited.ok()).toBeTruthy();
    await grace.goto((await invited.json()).link); await grace.getByLabel("Your name").fill("Grace Hopper");
    const instead = grace.getByRole("button", { name: "Use a password instead" });
    if (await instead.isVisible()) await instead.click();
    await grace.getByLabel("Create a password").fill("bronze birch violet river");
    await grace.getByLabel("Confirm", { exact: true }).fill("bronze birch violet river");
    await grace.getByRole("button", { name: "Create account" }).click();
    await expect.poll(async () => (await (await grace.request.get(server.origin + "/workspace-api/session")).json()).principal?.user?.name).toBe("Grace Hopper");
    await page.goto(server.origin + "/#/agent");
    const panel = page.getByRole("group", { name: "Daily report in Chat" });
    await panel.getByRole("button", { name: "Set up a daily report" }).click();
    await panel.getByLabel("Delivery days").selectOption("workingDays");
    await panel.getByRole("combobox", { name: "Recipient" }).fill("Grace");
    await page.getByRole("option", { name: /Grace Hopper/ }).click();
    await panel.getByLabel("Time zone").fill("Asia/Shanghai");
    const through = (new Date().getUTCFullYear() + 1) + "-12-31";
    await panel.getByLabel("Last delivery date").fill(through);
    await panel.getByRole("button", { name: "Review delivery rule" }).click();
    await expect(panel).toContainText(/Grace Hopper.*18:00.*Asia\/Shanghai/);
    await expect(panel).toContainText(through);
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
      const bounds = await panel.boundingBox();
      expect(bounds && bounds.x + bounds.width).toBeLessThanOrEqual(width);
      await info.attach("review-daily-report-" + width, { body: await panel.screenshot(), contentType: "image/png" });
    }
    await panel.getByRole("button", { name: "Confirm recurring delivery" }).click();
    await expect(panel.getByRole("button", { name: "Stop daily delivery" })).toBeVisible();
    await page.reload(); await expect(panel).toContainText("Grace Hopper");
    await expect(panel).toContainText("My Calendar working days");
    await panel.getByRole("button", { name: "Stop daily delivery" }).click();
    await expect(panel.getByRole("button", { name: "Set up a daily report" })).toBeVisible();
  } finally { await grace.close(); await server.stop(); await matrix.close(); }
});
