import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * Trusted partner domains (BP18; ADP-040), as an administrator configures them in Admin › Security › Trusted domains
 * and as file sharing and guest invitations allow a listed partner domain and refuse another. Uses an isolated
 * organization so other tests on the shared accounts server are unaffected. The full HTTP/MCP matrix including Chat,
 * Mail and shared drives on both databases is apps/api/src/trusted-domains.test.ts.
 */

const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

async function inviteGuest(browser: Browser, hedy: Page, email: string, name: string) {
  const invited = await call<{ link: string }>(hedy, "organization.invitation.create", { email, role: "guest", link: true });
  const token = /#\/join\/([\w-]+)/.exec(invited.link)![1];
  const context = await browser.newContext();
  const page = await context.newPage();
  const created = await page.request.post(api("account/create"), { data: { token, name, password: madePassword() }, headers: { origin: PAGE } });
  expect(created.ok(), await created.text()).toBe(true);
  const session = await (await page.request.get(api("session"))).json() as { principal: { user: { id: string } } };
  await context.close();
  return { id: session.principal.user.id, email };
}

test("an administrator limits sharing and guest invitations to trusted domains, allowing a listed domain and refusing another", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  try {
    const stamp = Date.now();
    const organization = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `Partner Org ${stamp}`,
    });
    await workIn(hedy, organization.id);

    // Join two guests before turning on the trusted-domain restriction so we can test file sharing with both.
    const trustedGuest = await inviteGuest(browser, hedy, `grace.${stamp}@partner.example`, "Grace Partner");
    const untrustedGuest = await inviteGuest(browser, hedy, `mallory.${stamp}@untrusted.example`, "Mallory Outside");

    // Open Admin › Security › Trusted domains, add partner.example, and turn on enforcement.
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Security", "Access policies", "Trusted domains");
    await expect(hedy.getByRole("heading", { name: "Trusted domains", level: 1 })).toBeVisible();
    await expect(hedy.getByText("No trusted partner domains are listed yet.")).toBeVisible();

    await hedy.getByRole("button", { name: "Add trusted domain" }).click();
    const dialog = hedy.getByRole("dialog", { name: "Add trusted domain" });
    await dialog.getByLabel("Domain").fill("partner.example");
    await dialog.getByLabel("Note").fill("Design partner");
    await dialog.getByRole("button", { name: "Add trusted domain" }).click();
    await expect(dialog).toBeHidden();

    const table = hedy.getByRole("table", { name: "Trusted partner domains" });
    const partnerRow = table.getByRole("row").filter({ hasText: "partner.example" });
    await expect(partnerRow).toContainText("Design partner");

    const only = hedy.getByRole("checkbox", { name: /Limit external sharing, guest invitations and outside messaging to trusted domains/ });
    await expect(only).not.toBeChecked();
    await only.check();
    await expect(hedy.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
    await expect(only).toBeChecked();

    // File sharing: listed partner domain succeeds, unlisted domain is refused with the reason.
    const folder = await call<{ id: string }>(hedy, "drive.folder.create", { name: "Partner Folder" });
    const okShare = await hedy.request.post(api("capabilities/drive.access.grant"), {
      data: { id: folder.id, subject: { kind: "user", id: trustedGuest.id }, role: "viewer" },
    });
    expect(okShare.status(), await okShare.text()).toBe(200);

    const refusedShare = await hedy.request.post(api("capabilities/drive.access.grant"), {
      data: { id: folder.id, subject: { kind: "user", id: untrustedGuest.id }, role: "viewer" },
    });
    expect(refusedShare.status()).toBe(403);
    expect((await refusedShare.json() as { message: string }).message).toContain("untrusted.example is not on the trusted domains list");

    // Guest invitations: listed partner domain succeeds, unlisted domain is refused with the reason.
    const okInvite = await hedy.request.post(api("capabilities/organization.invitation.create"), {
      data: { email: `alex.${stamp}@partner.example`, role: "guest", link: true },
    });
    expect(okInvite.status(), await okInvite.text()).toBe(200);

    const refusedInvite = await hedy.request.post(api("capabilities/organization.invitation.create"), {
      data: { email: `stranger.${stamp}@untrusted.example`, role: "guest", link: true },
    });
    expect(refusedInvite.status()).toBe(403);
    expect((await refusedInvite.json() as { message: string }).message).toContain("untrusted.example is not on the trusted domains list");

    // Remove partner.example in the UI and verify it disappears and is now refused.
    await partnerRow.getByRole("button", { name: "Remove" }).click();
    const removeDialog = hedy.getByRole("dialog", { name: "Remove partner.example from trusted domains?" });
    await removeDialog.getByRole("button", { name: "Remove" }).click();
    await expect(removeDialog).toBeHidden();
    await expect(hedy.getByText("No trusted partner domains are listed yet.")).toBeVisible();

    const refusedAfterRemove = await hedy.request.post(api("capabilities/organization.invitation.create"), {
      data: { email: `late.${stamp}@partner.example`, role: "guest", link: true },
    });
    expect(refusedAfterRemove.status()).toBe(403);
    expect((await refusedAfterRemove.json() as { message: string }).message).toContain("partner.example is not on the trusted domains list");
  } finally {
    await closeAccounts(pages);
  }
});
