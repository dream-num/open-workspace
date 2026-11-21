import { expect, test, type Page } from "@playwright/test";
import { menuItem, row, side } from "./support/workspace";

/*
 * Sharing in a workspace with accounts (W5; docs/design/permissions.md), on the second workspace server
 * playwright.config.ts starts. Ada shares files of hers from Drive's Share dialog; Grace sees what is shared with
 * her under Shared with me, and nothing next to it; what she may do is what her role and the file's settings say,
 * on the page and when she asks the server herself, and a grant taken away is gone with her next call.
 */
const PAGE = "http://127.0.0.1:4383";
const api = (path: string) => `${PAGE}/workspace-api/${path}`;

async function signInAs(page: Page, person: string) {
  await page.request.post(api("sign-out"));
  await page.goto("about:blank");
  await visit(page, `#/files`);
  await page.getByRole("link", { name: "Continue with Test directory" }).click();
  await expect(page.getByRole("heading", { name: "Who is signing in?" })).toBeVisible();
  await page.getByRole("link", { name: person, exact: true }).click();
  await expect(page.getByRole("button", { name: new RegExp(`^Account: ${person}`) })).toBeVisible();
}

async function call<T>(page: Page, id: string, input: object = {}): Promise<T> {
  const response = await page.request.post(api(`capabilities/${id}`), { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

/** Opens a page of the workspace afresh, so that it reads the files as they are now. */
async function visit(page: Page, route: string) {
  await page.goto("about:blank");
  await page.goto(`${PAGE}/${route}`);
}

/** Works in the deployment's first organization, whichever an earlier test left the person in. */
async function workIn(page: Page) {
  expect((await page.request.put(api("session/workspace"), { data: { workspace: "default" } })).ok()).toBe(true);
}

async function make(page: Page, kind: string, name: string, parentId: string | null = null) {
  const response = await page.request.post(api("files"), { data: { kind, name, parentId } });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json() as { id: string }).id;
}

async function shareDialog(page: Page, name: string) {
  await page.getByRole("gridcell", { name, exact: true }).or(page.getByRole("row", { name, exact: true })).click({ button: "right" });
  await menuItem(page, "Share").hover();
  await page.getByRole("menu", { name: "Share" }).getByRole("menuitem", { name: "Share", exact: true }).click();
  await expect(page.getByRole("dialog", { name: `Share “${name}”` })).toBeVisible();
  // Who has access has arrived when the owner is listed.
  await expect(page.getByRole("dialog").getByText("Owner", { exact: true })).toBeVisible();
  // The dialog's title changes with what it shows: behind the gear it names the settings.
  return page.getByRole("dialog");
}

test("Ada shares a file and a folder with Grace, who may do what her role says and sees nothing beside them (AT-05, AT-06, AT-07, AT-19)", async ({ browser }) => {
  test.setTimeout(180_000);
  const stamp = Date.now();
  const [hedy, ada, grace] = await Promise.all([0, 1, 2].map(async () => (await browser.newContext()).newPage()));

  // Everyone with an address of the deployment's domain joins its first organization.
  await signInAs(hedy, "Hedy Lamarr");
  await workIn(hedy);
  await call(hedy, "organization.organization.update", { joinPolicy: "domain" });
  await signInAs(ada, "Ada Lovelace");
  await signInAs(grace, "Grace Hopper");
  await Promise.all([ada, grace].map(workIn));
  const graceId: string = (await (await grace.request.get(api("session"))).json()).principal.user.id;

  // Ada's folder, with two documents in it.
  const plans = `Plans ${stamp}`;
  const folder = await make(ada, "folder", plans);
  const budget = await make(ada, "doc", `Budget ${stamp}`, folder);
  const diary = await make(ada, "doc", `Diary ${stamp}`, folder);
  expect((await grace.request.get(api("files"))).ok()).toBe(true);
  expect((await grace.request.patch(api(`files/${budget}`), { data: { name: "Mine now" } })).status()).toBe(404);

  // From the Share dialog, Ada gives Grace a viewer's access to the budget.
  await visit(ada, `#/folder/${folder}`);
  const dialog = await shareDialog(ada, `Budget ${stamp}`);
  await expect(dialog.getByRole("heading", { name: "People with access" })).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "General access" })).toHaveValue("restricted");
  await dialog.getByRole("combobox", { name: "Add people and groups" }).fill("Grace");
  await dialog.getByRole("option", { name: /Grace Hopper/ }).click();
  await dialog.getByRole("combobox", { name: "Role for the people you add" }).selectOption("viewer");
  await expect(dialog.getByRole("checkbox", { name: "Notify people" })).toBeDisabled();
  await dialog.getByRole("button", { name: "Share", exact: true }).click();
  await expect(dialog.getByRole("combobox", { name: "Role of Grace Hopper" })).toHaveValue("viewer");
  await dialog.getByRole("button", { name: "Done" }).click();

  // Grace finds it under Shared with me, owned by Ada, and neither the folder nor what is next to it (AT-06, AT-19).
  await visit(grace, `#/shared`);
  await expect(side(grace, "Shared with me")).toHaveAttribute("aria-current", "page");
  await grace.getByRole("radio", { name: "List layout" }).click();
  await expect(row(grace, `Budget ${stamp}`)).toBeVisible();
  await expect(row(grace, `Budget ${stamp}`)).toContainText("Ada Lovelace");
  await expect(row(grace, `Diary ${stamp}`)).toHaveCount(0);
  await expect(row(grace, plans)).toHaveCount(0);
  const seen = await (await grace.request.get(api("files"))).json() as { id: string; role?: string; shared?: boolean; parentId: string | null }[];
  expect(seen.filter((file) => [folder, budget, diary].includes(file.id))).toEqual([expect.objectContaining({ id: budget, role: "viewer", shared: true, parentId: null })]);

  // A viewer may not rename or trash it: the menu says so, and so does the server when she asks it herself (AT-05).
  await row(grace, `Budget ${stamp}`).click({ button: "right" });
  await expect(menuItem(grace, "Rename")).toBeDisabled();
  await expect(menuItem(grace, "Move to trash")).toBeDisabled();
  await grace.keyboard.press("Escape");
  expect((await grace.request.patch(api(`files/${budget}`), { data: { name: "Mine now" } })).status()).toBe(403);
  expect((await grace.request.put(api(`files/${budget}/content`), { data: { content: {}, preview: "" } })).status()).toBe(403);
  // Her star is hers.
  expect((await grace.request.patch(api(`files/${budget}`), { data: { starred: true } })).ok()).toBe(true);
  expect((await (await ada.request.get(api("files"))).json() as { id: string; starred?: boolean }[]).find((file) => file.id === budget)?.starred).toBeUndefined();

  // Opened, the document is for viewing only.
  await row(grace, `Budget ${stamp}`).dblclick();
  await expect(grace.getByText("View only", { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(grace.getByRole("textbox", { name: "File name" })).not.toBeEditable();

  // Behind the gear, Ada keeps downloading to editors; Grace's menu follows.
  const again = await shareDialog(ada, `Budget ${stamp}`);
  await again.getByRole("button", { name: "Settings" }).click();
  await expect(again.getByRole("heading", { name: `Settings for “Budget ${stamp}”` })).toBeVisible();
  // The box shows what the server keeps, so it changes once the server has answered.
  const takeOut = again.getByRole("checkbox", { name: "Commenters and viewers" });
  await takeOut.click();
  await expect(takeOut).not.toBeChecked();
  await expect(again.getByRole("checkbox", { name: "Editors", exact: true })).toBeChecked();
  const kept = await call<{ settings: { key: string; value: string }[] }>(ada, "drive.access.get", { id: budget });
  expect(kept.settings.filter((entry) => entry.key === "take_out" || entry.key === "copy").map((entry) => entry.value)).toEqual(["editor", "editor"]);
  await again.getByRole("button", { name: "Back" }).click();
  await again.getByRole("button", { name: "Done" }).click();
  await visit(grace, `#/shared`);
  await row(grace, `Budget ${stamp}`).click({ button: "right" });
  await expect(menuItem(grace, "Download")).toBeDisabled();
  await grace.keyboard.press("Escape");

  // The folder as an editor: Grace sees what is in it and renames, and moving stays with managers (AT-07).
  await call(ada, "drive.access.grant", { id: folder, subject: { kind: "user", id: graceId }, role: "editor" });
  await visit(grace, `#/shared`);
  await expect(row(grace, plans)).toBeVisible();
  await expect(row(grace, `Budget ${stamp}`)).toHaveCount(0);
  await row(grace, plans).dblclick();
  await expect(row(grace, `Diary ${stamp}`)).toBeVisible();
  expect((await grace.request.patch(api(`files/${diary}`), { data: { name: `Notes ${stamp}` } })).ok()).toBe(true);
  expect((await grace.request.patch(api(`files/${diary}`), { data: { parentId: null } })).status()).toBe(403);
  const why = await call<{ role: string; actions: Record<string, { allowed: boolean; limitedBy?: { needs?: string } }> }>(grace, "drive.access.explain", { id: diary });
  expect(why.role).toBe("editor");
  expect(why.actions.move).toEqual({ allowed: false, limitedBy: expect.objectContaining({ kind: "role", needs: "manager" }) });

  // Ada moves the document out of the folder: Grace's access went with the folder, and her next call finds nothing.
  expect((await ada.request.patch(api(`files/${diary}`), { data: { parentId: null } })).ok()).toBe(true);
  expect((await grace.request.get(api(`files/${diary}/content`))).status()).toBe(404);
  await visit(grace, `#/folder/${folder}`);
  await expect(row(grace, `Notes ${stamp}`)).toHaveCount(0);

  // Everyone in the organization may view the folder: Hedy, who had nothing of it, finds it shared with her.
  await visit(ada, `#/files`);
  const general = await shareDialog(ada, plans);
  await general.getByRole("combobox", { name: "General access" }).selectOption({ label: "My organization" });
  await expect(general.getByText("Anyone in this organization with the link can view")).toBeVisible();
  await general.getByRole("button", { name: "Done" }).click();
  await visit(hedy, `#/shared`);
  await hedy.getByRole("radio", { name: "List layout" }).click();
  await expect(row(hedy, plans)).toBeVisible();

  // Taking Grace off the folder takes her off it at once.
  await call(ada, "drive.access.revoke", { id: folder, subject: { kind: "user", id: graceId } });
  await call(ada, "drive.access.revoke", { id: folder, subject: { kind: "members" } });
  expect((await grace.request.get(api(`files/${folder}/content`))).status()).toBe(404);
  expect((await (await grace.request.get(api("files"))).json() as { id: string }[]).map((file) => file.id)).not.toContain(folder);

  // Ada's files go, so that the next run, and the other tests on this server, find the workspace as it was.
  for (const id of [folder, diary]) {
    expect((await ada.request.patch(api(`files/${id}`), { data: { trashedAt: Date.now() } })).ok()).toBe(true);
    expect((await ada.request.delete(api(`files/${id}`))).ok()).toBe(true);
  }
  expect((await (await grace.request.get(api("files"))).json() as { id: string }[]).map((file) => file.id)).not.toContain(budget);
});
