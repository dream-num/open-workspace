import { expect, test, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import type { FileView } from "@open-workspace/core/files";
import type { TeamDrive } from "@open-workspace/core/team-drives";
import { api, call, closeAccounts, make, prepareAccounts, remove, visit } from "./support/accounts";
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

async function verifyEditorClipboard(page: Page) {
  await page.bringToFront();
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(page.url()).origin });
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  await page.evaluate(() => navigator.clipboard.writeText("Clipboard check"));
  expect(await clipboard()).toBe("Clipboard check");
  await page.evaluate(() => navigator.clipboard.writeText(""));

  const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
  const firstCell = { x: 76, y: 35 };
  await grid.click({ position: firstCell });
  await page.keyboard.press("ControlOrMeta+C");
  expect(await clipboard()).toBe("");

  const copy = page.getByRole("button", { name: "Copy", exact: true }).filter({ visible: true });
  await expect(copy).toHaveCount(0);
  await grid.click({ button: "right", position: firstCell });
  await expect(copy).toBeDisabled();
  await copy.click({ force: true });
  expect(await clipboard()).toBe("");
  await page.keyboard.press("Escape");
}

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper"); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

test("a manager moves a folder between shared drives and its contents follow the destination membership (W15)", async () => {
  const [recipient, manager, previousReader] = accounts;
  const stamp = Date.now();
  const source = await call<TeamDrive>(manager, "drive.drive.create", { name: `Source ${stamp}` });
  const destination = await call<TeamDrive>(manager, "drive.drive.create", { name: `Destination ${stamp}` });
  try {
    for (const [reader, drive] of [[previousReader, source], [recipient, destination]] as const) {
      const { principal } = await (await reader.request.get(api("session"))).json();
      await call(manager, "drive.drive.member.add", { id: drive.id, userId: principal.user.id, role: "viewer" });
    }
    const name = `Research notes ${stamp}`;
    const folder = await make(manager, "folder", name, source.id);
    const document = await make(manager, "sheet", "Measurements", folder);
    expect(await file(previousReader, document)).toMatchObject({ driveId: source.id, role: "viewer" });
    expect((await recipient.request.get(api(`files/${document}`))).status()).toBe(404);

    await visit(manager, `#/project/${source.id}`);
    await manager.getByRole("radio", { name: "Grid layout" }).click();
    await moveFolder(manager, name, destination.name);
    await expect(manager.getByRole("gridcell", { name, exact: true })).toHaveCount(0);
    await visit(recipient, `#/project/${destination.id}`);
    await expect(recipient.getByText(name, { exact: true })).toBeVisible();
    for (const id of [folder, document]) {
      expect(await file(recipient, id)).toMatchObject({ id, driveId: destination.id, owner: { id: destination.id }, role: "viewer" });
      expect((await previousReader.request.get(api(`files/${id}`))).status()).toBe(404);
    }
  } finally {
    await remove(manager, source.id, destination.id);
  }
});

test("guests can filter shared drives and cannot create one (W15)", async () => {
  const [hedy, , grace] = accounts;
  const { principal } = await (await grace.request.get(api("session"))).json();
  const member = { userId: principal.user.id };
  await call(hedy, "organization.member.update", { ...member, role: "guest" });
  try {
    await visit(grace, "#/shared-drives");
    await expect(grace.getByRole("searchbox", { name: "Filter by name" })).toBeVisible();
    await expect(grace.getByRole("main").getByRole("button", { name: /create.*shared drive/i })).toHaveCount(0);
    await grace.getByRole("button", { name: "New", exact: true }).click();
    await expect(menuItem(grace, "New folder")).toBeVisible();
    await expect(menuItem(grace, "New shared drive")).toHaveCount(0);
  } finally {
    await call(hedy, "organization.member.update", { ...member, role: principal.workspace.role });
  }
});

test("a shared drive retains files when its last manager leaves and an administrator appoints another (W15)", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const projectName = `Research ${stamp}`;
  const folderName = `Notes ${stamp}`;
  const [hedy, ada, grace] = accounts;
  const adaId: string = (await (await ada.request.get(api("session"))).json()).principal.user.id;
  const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;
  const drive = await call<TeamDrive>(ada, "drive.drive.create", { name: projectName });
  await visit(ada, "#/shared-drives");
  await ada.getByRole("radio", { name: "List layout" }).click();
  const driveRow = ada.getByRole("row").filter({ hasText: projectName });
  await expect(driveRow.getByText("1 person", { exact: true })).toBeVisible();
  expect((await driveRow.boundingBox())?.height).toBe(48);
  const rowTheme = await driveRow.locator(".dr-drive-picture").getAttribute("data-drive-theme");
  expect(rowTheme).toBeTruthy();
  const actions = driveRow.getByRole("button", { name: `Actions for ${projectName}` });
  expect((await actions.boundingBox())?.width).toBe(36);
  await ada.setViewportSize({ width: 390, height: 844 });
  await expect(driveRow.getByText("1 person", { exact: true })).toBeInViewport();
  await ada.setViewportSize({ width: 1440, height: 900 });
  await ada.getByRole("radio", { name: "Grid layout" }).click();
  const driveCard = ada.getByRole("gridcell", { name: projectName });
  await expect(driveCard).toBeVisible();
  const cardBounds = await driveCard.boundingBox();
  expect(cardBounds).not.toBeNull();
  expect(Math.abs(cardBounds!.width - cardBounds!.height)).toBeLessThan(1);
  const cover = driveCard.locator(".dr-drive-cover");
  expect(await cover.getAttribute("data-drive-theme")).toBe(rowTheme);
  const coverBox = await cover.locator("svg").boundingBox();
  expect(coverBox).not.toBeNull();
  expect(coverBox!.width).toBeGreaterThan(200);
  expect(coverBox!.height).toBeGreaterThan(160);
  await driveCard.getByRole("button", { name: `Actions for ${projectName}` }).click();
  await expect(menuItem(ada, "Rename")).toBeVisible();
  await ada.keyboard.press("Escape");
  await driveCard.press("Enter");
  await expect(ada.getByRole("heading", { name: projectName })).toBeVisible();
  expect(await ada.locator(".dr-drive-head .dr-drive-picture").getAttribute("data-drive-theme")).toBe(rowTheme);
  await expect(ada.getByRole("button", { name: "1 person", exact: true })).toBeVisible();
  await ada.getByRole("button", { name: projectName, exact: true }).click();
  await expect(menuItem(ada, "Manage members")).toBeVisible();
  await ada.keyboard.press("Escape");
  await ada.getByRole("radio", { name: "Grid layout" }).click();
  const folder = await make(ada, "folder", folderName);
  const document = await make(ada, "sheet", `Budget ${stamp}`, folder);

  await visit(ada, "#/files");
  await moveFolder(ada, folderName, projectName);
  expect(await file(ada, document)).toMatchObject({ id: document, driveId: drive.id, owner: { id: drive.id, me: false } });
  await call(ada, "drive.drive.member.remove", { id: drive.id, userId: adaId });
  expect((await ada.request.get(api(`files/${document}`))).status()).toBe(404);

  await visit(hedy, "#/admin");
  await openAdminPage(hedy, "Apps", "Files & documents", "Manage shared drives");
  await hedy.getByRole("searchbox", { name: "Name" }).fill(projectName);
  await hedy.getByRole("checkbox", { name: "No managers" }).check();
  const results = hedy.getByRole("table", { name: "Manage shared drives" });
  await expect(results.getByRole("row", { name: new RegExp(projectName) })).toContainText("No managers");
  await results.getByRole("button", { name: projectName, exact: true }).click();
  await expect(hedy.getByText("No members.", { exact: true })).toBeVisible();
  await hedy.getByRole("combobox", { name: "Choose a person or service account to add" }).selectOption({ label: "Grace Hopper (grace@example.com)" });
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
  await hedy.getByRole("button", { name: "Back to shared drives" }).click();
  await expect(hedy.getByText("No shared drives match.")).toBeVisible();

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

  const marker = "Restricted text";
  expect(await call(grace, "office.sheet.write", { id: document, rows: [[marker]] })).toMatchObject({ values: [[marker]] });
  await visit(grace, `#/project/${drive.id}`);
  await grace.getByRole("button", { name: "Manage members" }).click();
  const manage = grace.getByRole("dialog", { name: `Manage “${projectName}”` });
  const settings = grace.getByRole("dialog", { name: "Shared drive settings" });
  expect((await manage.boundingBox())?.width).toBe(522);
  const roster = manage.getByRole("list", { name: "Members" });
  const manager = roster.getByRole("listitem").filter({ hasText: "Grace Hopper" });
  await expect(manager).toContainText("grace@example.com");
  expect((await manager.boundingBox())?.height).toBe(52);
  expect(await manager.getByRole("combobox").boundingBox()).toMatchObject({ width: 116, height: 36 });
  const phoneContext = await browser.newContext({
    storageState: await grace.context().storageState(), viewport: { width: 390, height: 844 },
    isMobile: true, hasTouch: true,
  });
  try {
    const phone = await phoneContext.newPage();
    await visit(phone, `#/project/${drive.id}`);
    await phone.getByRole("button", { name: "Manage members" }).click();
    const phoneRoster = phone.getByRole("dialog", { name: `Manage “${projectName}”` });
    expect((await phoneRoster.boundingBox())?.width).toBe(358);
    await expect(phoneRoster.getByRole("combobox", { name: "Role for Grace Hopper" })).toBeInViewport();
  } finally {
    await phoneContext.close();
  }
  await manage.getByRole("button", { name: "Shared drive settings" }).click();
  await expect(settings.getByRole("checkbox", { name: copySetting })).toBeDisabled();
  await expect(settings.getByText("Locked by Hedy Lamarr: Keep research in the Drive")).toBeVisible();
  const creators = settings.getByRole("checkbox", { name: "Let creators manage the items they create" });
  await creators.click();
  await expect(creators).not.toBeChecked();
  await expect(settings.getByRole("status")).toHaveText("Settings saved.");
  await settings.getByRole("button", { name: "Back to members" }).click();
  await manage.getByRole("combobox", { name: "Choose a person or service account to add" }).selectOption({ label: "Ada Lovelace (ada@example.com)" });
  await manage.getByRole("combobox", { name: "Role for the new member" }).selectOption("viewer");
  await manage.getByRole("button", { name: "Add member" }).click();
  await expect(manage.getByRole("status")).toHaveText("Member added.");
  const adaRole = manage.getByRole("combobox", { name: "Role for Ada Lovelace" });
  await expect(adaRole).toHaveValue("viewer");
  await adaRole.selectOption("commenter");
  await expect(manage.getByRole("status")).toHaveText("Role saved.");
  await expect(adaRole).toHaveValue("commenter");
  await adaRole.selectOption("viewer");
  await expect(adaRole).toBeEnabled();
  await expect(adaRole).toHaveValue("viewer");
  expect(await file(ada, document)).toMatchObject({ driveId: drive.id, role: "viewer",
    capabilities: { canDownload: false, canCopy: false, canPrint: false, canExport: false } });

  await visit(ada, `#/project/${drive.id}`);
  await ada.getByRole("button", { name: "2 people" }).click();
  const viewer = ada.getByRole("dialog", { name: `Manage “${projectName}”` });
  await expect(viewer.getByRole("list", { name: "Members" })).toContainText("Viewer");
  await expect(viewer.getByRole("combobox")).toHaveCount(0);
  await viewer.getByRole("button", { name: "Shared drive settings" }).click();
  await expect(ada.getByRole("dialog").getByRole("checkbox", { name: copySetting })).toBeDisabled();
  await ada.getByRole("dialog").getByRole("button", { name: "Done" }).click();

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
  await verifyEditorClipboard(ada);
  await ada.emulateMedia({ media: "print" });
  await expect(ada.locator(".editor-shell")).toBeHidden();
  await ada.emulateMedia({ media: "screen" });

  await manage.getByRole("button", { name: "Done" }).click();
  await call(grace, "drive.access.grant", { id: folder, subject: { kind: "user", id: adaId }, role: "editor" });
  await grace.getByRole("gridcell", { name: folderName, exact: true }).click({ button: "right" });
  await menuItem(grace, "Share").hover();
  await grace.getByRole("menu", { name: "Share" }).getByRole("menuitem", { name: "Share", exact: true }).click();
  const share = grace.getByRole("dialog", { name: `Share “${folderName}”` });
  await expect(share.getByText("People with access through the shared drive keep it when you remove direct access here.")).toBeVisible();
  await expect(share.getByText("Grace Hopper", { exact: true })).toHaveCount(0);
  const directRole = share.getByRole("combobox", { name: "Role of Ada Lovelace" });
  await expect(directRole).toHaveValue("editor");
  await directRole.selectOption({ label: "Remove direct access" });
  await expect(directRole).toHaveCount(0);
  expect(await file(ada, folder)).toMatchObject({ driveId: drive.id, role: "viewer" });
  await share.getByRole("button", { name: "Done" }).click();

  await moveFolder(grace, folderName, "My files");
  const outside = await file(grace, document);
  expect(outside.driveId).toBeUndefined();
  expect(outside.owner.me).toBe(true);
  expect((await ada.request.get(api(`files/${document}`))).status()).toBe(404);
  await remove(grace, folder, drive.id);
});

test("Admin opens Drive’s creation dialog once and shows the new shared drive (W15)", async () => {
  const [admin] = accounts;
  const name = `Operations ${Date.now()}`;
  for (const width of [1440, 390]) {
    await admin.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await visit(admin, "#/admin/p/drive.team-drives");
    const shortcut = admin.getByRole("link", { name: "Create in Drive" });
    await shortcut.click();
    const dialog = admin.getByRole("dialog", { name: "New shared drive" });
    await expect(dialog).toBeVisible();
    await expect(admin).toHaveURL(/#\/shared-drives$/);
    await admin.keyboard.press("Escape");
    await admin.reload();
    await expect(admin.getByRole("heading", { name: "Shared drives", exact: true })).toBeVisible();
    await expect(dialog).toHaveCount(0);
    await admin.goBack();
    await shortcut.click();
    const title = `${name} ${width}`;
    await dialog.getByLabel("Name", { exact: true }).fill(title);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(admin.getByRole("heading", { name: title })).toBeVisible();
    await visit(admin, "#/admin/p/drive.team-drives");
    await expect(admin.getByRole("button", { name: title })).toBeVisible();
  }
  await admin.setViewportSize({ width: 1440, height: 900 });
});

test("an administrator turns shared drive creation off and on while a member uses Drive (W15)", async () => {
  const [admin, member] = accounts;
  const name = `Research ${Date.now()}`;
  await visit(admin, "#/admin");
  await openAdminPage(admin, "Apps", "Files & documents", "Drive");
  const setting = admin.getByRole("region", { name: "Allow shared drive creation" });
  await setting.getByRole("button", { name: "Change" }).click();
  await setting.getByRole("checkbox").uncheck();
  await setting.getByRole("button", { name: "Save" }).click();
  try {
    await expect(setting.locator(".ad-value")).toHaveText("Off");
    await visit(admin, "#/admin/p/drive.team-drives");
    await expect(admin.getByText("Your organization has turned off shared drive creation.")).toBeVisible();
    await expect(admin.getByRole("link", { name: "Create in Drive" })).toHaveCount(0);
    await visit(admin, "#/admin/files");
    await expect(setting.locator(".ad-value")).toHaveText("Off");
    await visit(member, "#/shared-drives");
    await member.getByRole("button", { name: "New", exact: true }).click();
    await menuItem(member, "New shared drive").click();
    const dialog = member.getByRole("dialog");
    await dialog.getByRole("textbox").fill(name);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(dialog).toContainText("Your organization has turned off shared drive creation.");
    await setting.getByRole("button", { name: "Use the inherited value" }).click();
    await expect(setting.locator(".ad-value")).toHaveText("On");
    await dialog.getByRole("button", { name: "Create", exact: true }).click();
    await expect(member.getByRole("heading", { name, exact: true })).toBeVisible();
  } finally {
    const reset = setting.getByRole("button", { name: "Use the inherited value" });
    if (await reset.isVisible()) await reset.click();
  }
});
