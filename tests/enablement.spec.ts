import { expect, test } from "@playwright/test";
import { call, openTheOrganization, signInAs, visit, workIn } from "./support/accounts";

/*
 * Turning a service off for an organization (W9, EXT-11; AT-28, AT-29), on the server with accounts. Hedy, who
 * administers the organization, turns the Document tools off in Admin › Apps › Overview, as Google's console turns a
 * service off for everyone; Ada's launcher no longer has the editors, and their pages say why. The services every
 * other stands on cannot be turned off.
 */

test("Hedy turns the Document tools off for the organization in Admin, and Ada's editors leave her launcher until it is on again (AT-28, AT-29)", async ({ browser }) => {
  test.setTimeout(90_000);
  const [hedy, ada] = await Promise.all([0, 1].map(async () => (await browser.newContext()).newPage()));
  await openTheOrganization(hedy);
  await signInAs(ada, "Ada Lovelace");
  await workIn(ada);
  // Whatever an earlier run left, the service starts on.
  await call(hedy, "workspace.module.turn", { module: "office", on: true });
  try {
    await visit(hedy, "#/admin/p/console.apps");
    const services = hedy.getByRole("table");
    const office = services.getByRole("switch", { name: "Turn Document tools on or off for your organization" });
    await expect(office).toBeChecked();
    await expect(services.getByRole("row", { name: /Document tools/ })).toContainText("On for everyone");
    // Accounts and Drive are what everything else stands on.
    await expect(services.getByRole("switch", { name: "Turn Accounts on or off for your organization" })).toBeDisabled();
    await expect(services.getByRole("switch", { name: "Turn Drive on or off for your organization" })).toBeDisabled();

    await office.click();
    await expect(office).not.toBeChecked();
    await expect(services.getByRole("row", { name: /Document tools/ })).toContainText("Off for everyone");

    // Ada's launcher has Drive and not the editors; an editor's page says it is off, and who can turn it on.
    await visit(ada, "#/files");
    await ada.getByLabel("Apps").click();
    const launcher = ada.locator(".apps-card");
    await expect(launcher.getByRole("link", { name: "Drive", exact: true })).toBeVisible();
    await expect(launcher.getByRole("link", { name: "Sheets", exact: true })).toHaveCount(0);
    await visit(ada, "#/sheet");
    await expect(ada.getByRole("heading", { name: "Sheets is turned off for your organization" })).toBeVisible();
    await expect(ada.getByText("Ask your organization's administrator to turn it on.")).toBeVisible();
    // The server refuses it too, whatever a page shows.
    const refused = await ada.request.post("http://127.0.0.1:4383/workspace-api/capabilities/office.document.create", { data: { kind: "sheet", name: "Not made" } });
    expect([refused.status(), (await refused.json()).code]).toEqual([403, "not_enabled"]);

    // Turned on again, the editors are back.
    await office.click();
    await expect(office).toBeChecked();
    await visit(ada, "#/files");
    await ada.getByLabel("Apps").click();
    await expect(ada.locator(".apps-card").getByRole("link", { name: "Sheets", exact: true })).toBeVisible();
  } finally {
    await call(hedy, "workspace.module.turn", { module: "office", on: true });
  }
});
