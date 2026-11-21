import { expect, test, type Page } from "@playwright/test";
import type { FileView } from "@open-workspace/core/files";
import type { TeamDrive } from "@open-workspace/core/team-drives";
import { api, call, make, remove, signInAs, visit, workIn } from "./support/accounts";
import { menuItem } from "./support/workspace";

async function moveFolder(page: Page, folder: string, destination: string) {
  await page.getByRole("gridcell", { name: folder, exact: true }).click({ button: "right" });
  await menuItem(page, "Organize").hover();
  await menuItem(page, "Move").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("button", { name: "Back" }).click();
  await dialog.getByRole("option", { name: destination, exact: true }).click();
  await dialog.getByRole("button", { name: "Move", exact: true }).click();
  await expect(dialog).not.toBeVisible();
}

async function file(page: Page, id: string): Promise<FileView> {
  const response = await page.request.get(api(`files/${id}`));
  expect(response.ok()).toBe(true);
  return response.json();
}

test("a team Drive retains files when its last manager leaves and an administrator appoints another (W15)", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const projectName = `Research ${stamp}`;
  const folderName = `Notes ${stamp}`;
  const [hedy, ada, grace] = await Promise.all([0, 1, 2].map(async () => (await browser.newContext()).newPage()));
  await signInAs(hedy, "Hedy Lamarr");
  await workIn(hedy);
  const members = await call<{ email?: string }[]>(hedy, "organization.member.list");
  for (const email of ["ada@example.com", "grace@example.com"]) {
    if (!members.some((member) => member.email === email)) await call(hedy, "organization.invitation.create", { email });
  }
  await signInAs(ada, "Ada Lovelace");
  await workIn(ada);
  await signInAs(grace, "Grace Hopper");
  await workIn(grace);
  const adaId: string = (await (await ada.request.get(api("session"))).json()).principal.user.id;
  const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;
  const drive = await call<TeamDrive>(ada, "drive.drive.create", { name: projectName });
  const folder = await make(ada, "folder", folderName);
  const document = await make(ada, "sheet", `Budget ${stamp}`, folder);

  await visit(ada, "#/files");
  await moveFolder(ada, folderName, projectName);
  expect(await file(ada, document)).toMatchObject({ id: document, driveId: drive.id, owner: { id: drive.id, me: false } });
  await call(ada, "drive.drive.member.remove", { id: drive.id, userId: adaId });
  expect((await ada.request.get(api(`files/${document}`))).status()).toBe(404);

  await visit(hedy, "#/admin");
  await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Manage Team Drives" }).click();
  await hedy.getByRole("searchbox", { name: "Name" }).fill(projectName);
  await hedy.getByRole("checkbox", { name: "No managers" }).check();
  const results = hedy.getByRole("table", { name: "Manage Team Drives" });
  await expect(results.getByRole("row", { name: new RegExp(projectName) })).toContainText("No managers");
  await results.getByRole("button", { name: projectName, exact: true }).click();
  await expect(hedy.getByText("This Drive has no members.")).toBeVisible();
  await hedy.getByRole("combobox", { name: "Choose a person to add" }).selectOption({ label: "Grace Hopper (grace@example.com)" });
  await hedy.getByRole("combobox", { name: "Role for the new member" }).selectOption("manager");
  await hedy.getByRole("button", { name: "Add member" }).click();
  await expect(hedy.getByRole("combobox", { name: "Role for Grace Hopper" })).toHaveValue("manager");
  expect((await hedy.request.get(api(`files/${document}/content`))).status()).toBe(404);

  const copySetting = "Allow viewers and commenters to download, print and copy";
  const copies = hedy.getByRole("checkbox", { name: copySetting });
  await copies.click();
  await expect(copies).not.toBeChecked();
  await hedy.getByRole("textbox", { name: `Why ${copySetting} is locked` }).fill("Keep research in the Drive");
  await hedy.getByRole("button", { name: `Lock ${copySetting}` }).click();
  await expect(hedy.getByText("Locked by Hedy Lamarr: Keep research in the Drive")).toBeVisible();
  await hedy.getByRole("button", { name: "Back to team Drives" }).click();
  await expect(hedy.getByText("No team Drives match.")).toBeVisible();

  const memberState = (state: "active" | "suspended") => call(hedy, "organization.member.update", { userId: graceId, state });
  await memberState("suspended");
  try {
    await hedy.reload();
    await hedy.getByRole("searchbox", { name: "Name" }).fill(projectName);
    await hedy.getByRole("checkbox", { name: "No managers" }).check();
    const dormant = results.getByRole("row", { name: new RegExp(projectName) });
    await expect(dormant).toContainText("No managers");
    await dormant.getByRole("button", { name: projectName, exact: true }).click();
    const row = hedy.getByRole("row", { name: /Grace Hopper/ });
    await expect(row).toContainText("Inactive");
    await expect(row.getByRole("combobox", { name: "Role for Grace Hopper" })).toBeDisabled();
    await expect(row.getByRole("button", { name: "Remove the access of Grace Hopper" })).toBeEnabled();
  } finally {
    await memberState("active");
  }

  await visit(grace, `#/project/${drive.id}`);
  await grace.getByRole("button", { name: "Manage Team Drive" }).click();
  const manage = grace.getByRole("dialog", { name: `Manage “${projectName}”` });
  await expect(manage.getByRole("checkbox", { name: copySetting })).toBeDisabled();
  await expect(manage.getByText("Locked by Hedy Lamarr: Keep research in the Drive")).toBeVisible();
  const creators = manage.getByRole("checkbox", { name: "Let creators manage the items they create" });
  await creators.click();
  await expect(creators).not.toBeChecked();
  await manage.getByRole("combobox", { name: "Choose a person to add" }).selectOption({ label: "Ada Lovelace (ada@example.com)" });
  await manage.getByRole("combobox", { name: "Role for the new member" }).selectOption("viewer");
  await manage.getByRole("button", { name: "Add member" }).click();
  await expect(manage.getByRole("combobox", { name: "Role for Ada Lovelace" })).toHaveValue("viewer");
  expect(await file(ada, document)).toMatchObject({ driveId: drive.id, role: "viewer",
    capabilities: { canDownload: false, canCopy: false, canPrint: false, canExport: false } });

  await visit(ada, `#/file/${document}`);
  await expect(ada.getByText("View only", { exact: true })).toBeVisible({ timeout: 60_000 });
  await ada.getByRole("menubar").getByRole("menuitem", { name: "File", exact: true }).click();
  await expect(menuItem(ada, "Download")).toBeDisabled();
  await expect(menuItem(ada, "Make a copy")).toBeDisabled();
  await expect(menuItem(ada, "Print")).toBeDisabled();
  await ada.keyboard.press("Escape");
  await ada.getByRole("menubar").getByRole("menuitem", { name: "Edit", exact: true }).click();
  await expect(menuItem(ada, "Copy")).toBeDisabled();
  await ada.keyboard.press("Escape");
  await ada.emulateMedia({ media: "print" });
  await expect(ada.locator(".editor-shell")).toBeHidden();
  await ada.emulateMedia({ media: "screen" });

  await manage.getByRole("button", { name: "Close" }).click();
  await moveFolder(grace, folderName, "My files");
  const outside = await file(grace, document);
  expect(outside.driveId).toBeUndefined();
  expect(outside.owner.me).toBe(true);
  expect((await ada.request.get(api(`files/${document}`))).status()).toBe(404);
  await remove(grace, folder, drive.id);
});
