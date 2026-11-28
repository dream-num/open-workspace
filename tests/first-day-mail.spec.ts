import { expect, test } from "@playwright/test";
import { firstDayInbox } from "./support/first-day-inbox";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";

test("SUT-08: first-day mail links open the personal guide, the invitation directory and the phone home", async ({ page }, info) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,exchange,covers,features,notifications,outbound,mail`, "embedded");
  let mailbox: Awaited<ReturnType<typeof firstDayInbox>> | undefined;
  const link = (part: string) => server.origin + "/#/first-day/default/" + part;
  try {
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible({ timeout: 30_000 });
    mailbox = await firstDayInbox();
    const call = async (id: string, input: object = {}) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
      const result = await response.json();
      expect(response.status(), response.ok() ? id : id + ": " + result.message).toBe(200);
      return result;
    };
    for (const [key, value] of [["mail.stalwart.mode", "test"], ["mail.stalwart.url", mailbox.url], ["mail.stalwart.secret", mailbox.secret]]) {
      await call("admin.setting.change", { key, value, expectedVersion: 0 });
    }
    const session = await (await page.request.get(server.origin + "/workspace-api/session")).json();
    await call("mail.admin.binding.set", { user: session.principal.user.id, address: "alice@openworkspace.test", bound: true });
    await expect.poll(async () => (await call("mail.message.search", { mailbox: "alice@openworkspace.test", folder: "inbox" })).messages
      .some((message: { subject: string }) => message.subject === "Welcome to your Open Workspace"), { timeout: 60_000 }).toBe(true);
    await page.goto(server.origin + "/#/mail");
    const welcome = page.getByText("Welcome to your Open Workspace", { exact: true });
    await expect(welcome).toBeVisible({ timeout: 15_000 });
    await welcome.click();
    const open = async (part: string) => {
      const destination = page.getByRole("link", { name: link(part), exact: true });
      await expect(destination).toHaveAttribute("rel", "noopener noreferrer");
      await expect(destination).toHaveCSS("text-decoration-line", "underline");
      const [tab] = await Promise.all([page.context().waitForEvent("page", { timeout: 15_000 }), destination.click({ timeout: 15_000 })]);
      return tab;
    };
    await info.attach("welcome-in-web-mail", { body: await page.locator(".ml-body-text").screenshot(), contentType: "image/png" });
    const guidePage = await open("guide");
    await expect(guidePage.getByRole("heading", { name: "Getting started with Open Workspace" })).toBeVisible();
    const samples = await page.request.post(server.origin + "/workspace-api/capabilities/drive.samples.ensure", { data: {} });
    expect(samples.ok()).toBe(true);
    const { guide } = await samples.json() as { guide: string };
    await guidePage.reload();
    await expect(guidePage).toHaveURL(server.origin + "/#/file/" + guide);
    await expect(guidePage.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    await guidePage.close();
    const peoplePage = await open("people");
    await expect(peoplePage.getByRole("button", { name: /Invite/i }).first()).toBeVisible();
    await expect(peoplePage).toHaveURL(server.origin + "/#/admin/p/organization.users");
    await peoplePage.close();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    const phone = await open("home");
    await phone.setViewportSize({ width: 390, height: 844 });
    await expect(phone).toHaveURL(server.origin + "/#/");
    await info.attach("phone-home-from-welcome-mail", { body: await phone.screenshot(), contentType: "image/png" });
    await page.goto(server.origin + "/#/first-day/unavailable/guide");
    await expect(page.getByRole("heading", { name: "This link is unavailable in your workspace." })).toBeVisible();
  } finally {
    try {
      await Promise.all(page.context().pages().map(tab => tab.close()));
    } finally {
      try { await server.stop(); } finally { await mailbox?.stop(); }
    }
  }
});
