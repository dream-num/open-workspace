import { expect, test, type Page } from "@playwright/test";
import { api, call, make, openTheOrganization, signInAs, visit, workIn } from "./support/accounts";
import { menuItem } from "./support/workspace";

/*
 * Files in Admin (W13; ADM-03, AUTH-01), on the server with accounts. Hedy, who administers the organization, finds
 * a spreadsheet of Ada's she has no access to, locks who may take copies of it out, removes Grace's access and hands
 * the file to Grace; Ada sees the lock in her Share dialog and cannot lift it; Hedy never opens the file.
 */

async function shareSettings(page: Page, name: string) {
  await page.getByRole("gridcell", { name, exact: true }).or(page.getByRole("row", { name, exact: true })).click({ button: "right" });
  await menuItem(page, "Share").hover();
  await page.getByRole("menu", { name: "Share" }).getByRole("menuitem", { name: "Share", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `Share “${name}”` });
  await expect(dialog.getByText("Owner", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Settings" }).click();
  return page.getByRole("dialog");
}

test("Hedy locks a setting of Ada's file from Admin, removes Grace's access and hands it over, without opening it (W13)", async ({ browser }) => {
  test.setTimeout(120_000);
  const name = `Salaries ${Date.now()}`;
  const [hedy, ada, grace] = await Promise.all([0, 1, 2].map(async () => (await browser.newContext()).newPage()));
  await openTheOrganization(hedy);
  await signInAs(ada, "Ada Lovelace");
  await workIn(ada);
  await signInAs(grace, "Grace Hopper");
  await workIn(grace);
  const file = await make(ada, "sheet", name);
  const people = await call<{ userId: string; name: string }[]>(ada, "organization.member.list");
  const graceId = people.find((person) => person.name === "Grace Hopper")!.userId;
  await call(ada, "drive.access.grant", { id: file, subject: { kind: "user", id: graceId }, role: "editor" });

  // Admin › Apps › Files: Hedy finds it by a part of its name.
  await visit(hedy, "#/admin");
  await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Files", exact: true }).click();
  await expect(hedy.getByRole("heading", { name: "Files", level: 1 })).toBeVisible();
  await hedy.getByRole("textbox", { name: "Name" }).fill(name);
  await hedy.getByRole("main").getByRole("button", { name: "Search", exact: true }).click();
  const results = hedy.getByRole("table", { name: "Files" });
  await expect(results.getByRole("row", { name: new RegExp(name) })).toContainText("Ada Lovelace");
  await results.getByRole("button", { name, exact: true }).click();
  await expect(hedy.getByRole("heading", { name, level: 1 })).toBeVisible();
  const access = hedy.getByRole("table", { name: "Who has access" });
  await expect(access.getByRole("row", { name: /Grace Hopper/ })).toContainText("Editor");

  // She allows only managers to take copies out, and locks it with a reason.
  const settings = hedy.getByRole("table", { name: "Settings" });
  const takeOut = settings.getByRole("combobox", { name: "Downloading, printing, exporting and making copies" });
  await takeOut.selectOption("manager");
  await expect(settings.getByRole("row", { name: /Downloading, printing/ })).toContainText("Hedy Lamarr, an administrator");
  await settings.getByRole("textbox", { name: "Why Downloading, printing, exporting and making copies is locked" }).fill("Pay data stays in the workspace");
  await settings.getByRole("button", { name: "Lock Downloading, printing, exporting and making copies" }).click();
  await expect(settings.getByRole("row", { name: /Downloading, printing/ })).toContainText("Locked by Hedy Lamarr: Pay data stays in the workspace");

  // Ada sees why in her Share dialog, and cannot change it there or by asking the server.
  await visit(ada, "#/files");
  const dialog = await shareSettings(ada, name);
  await expect(dialog.getByText("Locked by your organization's administrator: Pay data stays in the workspace")).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: "Editors", exact: true })).toBeDisabled();
  const own = (await call<{ settings: { key: string; version: number }[] }>(ada, "drive.access.get", { id: file })).settings.find((setting) => setting.key === "take_out")!;
  const refused = await ada.request.post(api("capabilities/drive.access.settings.update"), { data: { id: file, key: "take_out", value: "viewer", expectedVersion: own.version } });
  expect(refused.status()).toBe(403);

  // Hedy removes Grace's access, then hands the file to her; Ada keeps editing it.
  await access.getByRole("button", { name: "Remove the access of Grace Hopper" }).click();
  await expect(access.getByRole("row", { name: /Grace Hopper/ })).toHaveCount(0);
  await hedy.getByRole("combobox", { name: "New owner" }).selectOption({ label: "Grace Hopper (grace@example.com)" });
  await hedy.getByRole("button", { name: "Transfer", exact: true }).click();
  await expect(hedy.getByRole("table", { name: "About the file" })).toContainText("Grace Hopper");
  await expect(access.getByRole("row", { name: /Ada Lovelace/ })).toContainText("Editor");

  // In all of it Hedy never had the file: it does not open for her.
  expect((await hedy.request.get(api(`files/${file}/content`))).status()).toBe(404);
  await visit(hedy, `#/file/${file}`);
  await expect(hedy.getByRole("heading", { name: "File unavailable" })).toBeVisible();

  // Grace, its owner now, deletes it, so the next run finds the workspace as it was.
  expect((await grace.request.patch(api(`files/${file}`), { data: { trashedAt: Date.now() } })).ok()).toBe(true);
  expect((await grace.request.delete(api(`files/${file}`))).ok()).toBe(true);
});
