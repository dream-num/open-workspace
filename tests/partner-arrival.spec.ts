import { expect, test, type Page } from "@playwright/test";
import { routes } from "../platform/core/src/api.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";

test("SUT-08: a signed-in partner joins the inviter's open document or enters the workspace when it is private", async ({ page, browser }, testInfo) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,exchange`, "embedded");
  const other = await browser.newContext();
  try {
    const partner = await other.newPage();
    const headers = { origin: server.origin };
    const call = async (who: Page, capability: string, data: object) => {
      const reply = await who.request.post(server.origin + routes.capability(capability), { headers, data });
      expect(reply.ok(), await reply.text()).toBe(true);
      return reply.json();
    };
    const switchTo = async (workspace: string) => {
      const reply = await page.request.put(server.origin + routes.sessionWorkspace, { headers, data: { workspace } });
      expect(reply.ok(), await reply.text()).toBe(true);
    };
    const who = async () => (await (await partner.request.get(server.origin + routes.session)).json()).principal;
    const account = partner.getByRole("button", { name: /^Account: Bob/ });
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
    await call(page, "organization.organization.update", { joinPolicy: "invitation" });
    const email = "bob@example.com";
    const initial = await call(page, "organization.invitation.create", { email, link: true });
    await partner.goto(initial.link);
    await partner.getByLabel("Your name").fill("Bob");
    const password = partner.getByRole("button", { name: "Use a password instead" });
    if (await password.isVisible()) await password.click();
    await partner.getByLabel("Create a password").fill("orange orchard copper candles");
    await partner.getByLabel("Confirm", { exact: true }).fill("orange orchard copper candles");
    await partner.getByRole("button", { name: "Create account" }).click();
    await expect(account).toBeVisible();
    const bob = (await who()).user.id;
    const team = await call(page, "organization.organization.create", { name: "Partner studio" });
    await switchTo(team.id);
    const doc = await call(page, "office.document.create", { kind: "doc", name: "Field notes" });
    const target = { type: "drive.file", id: doc.id };
    await call(page, "drive.access.grant", { id: doc.id, subject: { kind: "members" }, role: "viewer" });
    await call(page, "organization.invitation.create", { email, destination: target });
    const address = server.origin + "/#/file/" + encodeURIComponent(doc.id);
    await page.goto(address);
    await expect(page).toHaveTitle(/Field notes/);
    await expect(page.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    await partner.reload();
    await account.click();
    const invite = partner.getByRole("group", { name: "Invitation to Partner studio" });
    await expect(invite).toBeVisible();
    await testInfo.attach("before-partner-arrival", { body: await invite.screenshot(), contentType: "image/png" });
    await partner.evaluate(() => window.addEventListener("hashchange", () => sessionStorage.setItem("partner-previous-page", location.hash), { once: true }));
    await invite.getByRole("button", { name: "Join" }).click();
    await expect(partner).toHaveURL(address);
    await expect(partner).toHaveTitle(/Field notes/);
    await expect(partner.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    await expect(page.locator("canvas:visible").first()).toBeVisible();
    expect((await who()).workspace.id).toBe(team.id);
    expect(await partner.evaluate(() => sessionStorage.getItem("partner-previous-page"))).toBeNull();
    await testInfo.attach("after-partner-arrival", { body: await partner.screenshot(), contentType: "image/png" });

    // Both existing Join buttons use the returned workspace. Membership alone cannot open a private file.
    await call(page, "organization.member.remove", { userId: bob });
    await switchTo("default");
    await call(page, "organization.member.remove", { userId: bob });
    await switchTo(team.id);
    await call(page, "drive.access.revoke", { id: doc.id, subject: { kind: "members" } });
    await call(page, "organization.invitation.create", { email, destination: target });
    await partner.reload();
    await expect(partner.getByRole("heading", { name: "You're not in an organization yet" })).toBeVisible();
    await partner.getByRole("group", { name: "Invitation to Partner studio" }).getByRole("button", { name: "Join" }).click();
    await expect(partner).toHaveURL(server.origin + "/#/");
    await expect(account).toBeVisible();
    expect((await who()).workspace.id).toBe(team.id);
    const refused = await partner.request.post(server.origin + routes.capability("office.doc.read"), { headers, data: { id: doc.id } });
    expect(refused.status()).toBe(404);
  } finally {
    await other.close();
    await server.stop();
  }
});
