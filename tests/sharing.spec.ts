import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, remove, sessionUserId, visit } from "./support/accounts";
import { menuItem, row, side } from "./support/workspace";

/*
 * Sharing in a workspace with accounts (W5; docs/design/permissions.md), on the second workspace server
 * playwright.config.ts starts. Ada shares files of hers from Drive's Share dialog; Grace sees what is shared with
 * her under Shared with me, and nothing next to it; what she may do is what her role and the file's settings say,
 * on the page and when she asks the server herself, and a grant taken away is gone with her next call.
 */
async function shareDialog(page: Page, name: string) {
  await page.getByRole("gridcell", { name, exact: true }).click({ button: "right" });
  await menuItem(page, "Share").hover();
  await page.getByRole("menu", { name: "Share" }).getByRole("menuitem", { name: "Share", exact: true }).click();
  await expect(page.getByRole("dialog", { name: `Share “${name}”` })).toBeVisible();
  // Who has access has arrived when the owner is listed.
  await expect(page.getByRole("dialog").getByText("Owner", { exact: true })).toBeVisible();
  // The dialog's title changes with what it shows: behind the gear it names the settings.
  return page.getByRole("dialog");
}

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper"); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

test("Ada shares a file and a folder with Grace, who may do what her role says and sees nothing beside them (AT-05, AT-06, AT-07, AT-19)", async () => {
  test.setTimeout(180_000);
  const stamp = Date.now();
  const [hedy, ada, grace] = accounts;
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
  const fullLists: string[] = [];
  ada.on("request", request => {
    if (/capabilities\/organization\.(member|group)\.list$/.test(request.url())) fullLists.push(request.url());
  });
  const dialog = await shareDialog(ada, `Budget ${stamp}`);
  await expect(dialog.getByRole("heading", { name: "People with access" })).toBeVisible();
  await expect(dialog.getByRole("combobox", { name: "General access" })).toHaveValue("restricted");
  await dialog.getByRole("combobox", { name: "Add people and groups" }).fill("grace@example.com");
  const graceOption = dialog.getByRole("option", { name: /\bgrace@example\.com$/ });
  await expect(graceOption.locator(".sh-avatar")).toBeVisible();
  await graceOption.click();
  expect(fullLists).toEqual([]);
  await dialog.getByRole("combobox", { name: "Role for the people you add" }).selectOption("viewer");
  await expect(dialog.getByText(/This only changes access/)).toBeVisible();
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
  // Each control changes only its own threshold, even when both started at the same role.
  const takeOut = again.getByRole("combobox", { name: /Who can download/ });
  const copy = again.getByRole("combobox", { name: "Who can copy content" });
  if (await copy.evaluate(() => CSS.supports("appearance: base-select"))) {
    await copy.click();
    await ada.keyboard.press("Escape");
    await expect(copy).toBeVisible();
    await expect(copy).toHaveValue("viewer");
  }
  await takeOut.selectOption("editor");
  await expect(takeOut).toHaveValue("editor");
  await expect(copy).toHaveValue("viewer");
  const kept = await call<{ settings: { key: string; value: string }[] }>(ada, "drive.access.get", { id: budget });
  expect(kept.settings.find((entry) => entry.key === "take_out")?.value).toBe("editor");
  expect(kept.settings.find((entry) => entry.key === "copy")?.value).toBe("viewer");
  await copy.selectOption("manager");
  await expect(copy).toHaveValue("manager");
  await expect(takeOut).toHaveValue("editor");
  const invite = again.getByRole("combobox", { name: "Who can invite others" });
  await expect(invite).toBeHidden();
  await again.getByText("Sharing and visibility").click();
  await expect(invite).toBeVisible();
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
  await remove(ada, folder, diary);
  expect((await (await grace.request.get(api("files"))).json() as { id: string }[]).map((file) => file.id)).not.toContain(budget);
});

test("shares a Drive document with a chat space and follows membership", async () => {
  const [owner, ada, grace] = accounts;
  const name = `Design review ${Date.now()}`;
  const id = await make(owner, "doc", name);
  try {
    const room = await call<{ id: string }>(owner, "chat.conversation.create", {
      kind: "space", name, people: [await sessionUserId(ada)],
    });
    await visit(owner, "#/files");
    await owner.getByRole("gridcell", { name, exact: true }).click({ button: "right" });
    await menuItem(owner, "Share").hover();
    await owner.getByRole("menu", { name: "Share" }).getByRole("menuitem", { name: "Send to chat" }).click();
    const send = owner.locator(".sh-send");
    await send.getByRole("button", { name: "Group chat" }).click();
    await send.getByRole("combobox", { name: "Choose a recipient" }).fill(name);
    await send.getByRole("option").filter({ hasText: name }).click();
    await expect(send.getByRole("radio", { name: "Keep existing access" })).toBeChecked();
    await send.getByRole("radio", { name: "Commenter" }).check();
    await send.getByRole("button", { name: "Grant and send" }).click();
    await expect(send.getByRole("button", { name: "Open conversation" })).toBeVisible();
    await send.getByRole("button", { name: "Done" }).click();
    expect((await (await ada.request.get(api(`files/${id}`))).json()).capabilities).toMatchObject({ canComment: true, canEdit: false });
    await call(owner, "chat.message.send", { conversation: room.id, text: "Edit the draft", files: [id], share: "editor" });
    // Re-sending with a lower role must not downgrade an existing grant.
    await call(owner, "chat.message.send", { conversation: room.id, text: "Review again", files: [id], share: "commenter" });
    const dialog = await shareDialog(owner, name);
    await expect(dialog.getByRole("combobox", { name: `Role of ${name}` })).toHaveValue("editor");
    const read = (page: Page) => page.request.get(api(`files/${id}`));
    expect((await (await read(ada)).json()).capabilities.canEdit).toBe(true);
    expect((await read(grace)).ok()).toBe(false);
    const user = await sessionUserId(grace);
    await call(owner, "chat.member.add", { conversation: room.id, people: [user] });
    expect((await (await read(grace)).json()).capabilities.canEdit).toBe(true);
    await call(owner, "chat.member.remove", { conversation: room.id, user });
    expect((await read(grace)).ok()).toBe(false);
  } finally {
    await remove(owner, id);
  }
});

test("Drive and the Office editor separate access management from sending and copying", async () => {
  const [owner, recipient] = accounts;
  const name = `Sharing options ${Date.now()}`;
  const id = await make(owner, "doc", name);
  try {
    await visit(owner, "#/files");
    await owner.getByRole("gridcell", { name, exact: true }).click();
    const options = owner.getByRole("button", { name: "Sharing options", exact: true });
    await options.click();
    await expect(owner.getByRole("button", { name: "Send to chat" })).toBeVisible();
    await owner.getByRole("button", { name: "Manage access" }).click();
    const dialog = owner.getByRole("dialog", { name: `Share “${name}”` });
    await expect(dialog.getByText("Owner", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Settings" }).click();
    const viewport = owner.viewportSize()!;
    await owner.setViewportSize({ width: 390, height: 844 });
    await expect(owner.getByRole("combobox", { name: "Who can copy content" })).toBeVisible();
    await owner.setViewportSize(viewport);
    await owner.getByRole("button", { name: "About permissions" }).click();
    await expect(owner.getByText(/Copying content covers selected text or cells/)).toBeVisible();
    await owner.getByRole("dialog").getByRole("button", { name: "Done" }).click();
    expect((await recipient.request.get(api(`files/${id}`))).ok()).toBe(false);

    await visit(owner, "#/file/" + id);
    await owner.getByRole("button", { name: "Share", exact: true }).click();
    await expect(dialog.getByText("Owner", { exact: true })).toBeVisible();
    await dialog.getByRole("button", { name: "Settings" }).click();
    await owner.setViewportSize({ width: 390, height: 844 });
    await expect(owner.getByRole("combobox", { name: "Who can copy content" })).toBeVisible();
    await owner.setViewportSize(viewport);
    await owner.getByRole("dialog").getByRole("button", { name: "Done" }).click();
    await options.focus();
    await options.press("Enter");
    await owner.getByRole("button", { name: "Copy link", exact: true }).click();
    await expect(owner.getByRole("status").filter({ hasText: "Link copied" })).toBeVisible();
    expect((await recipient.request.get(api(`files/${id}`))).ok()).toBe(false);
  } finally {
    await visit(owner, "#/files");
    await remove(owner, id);
  }
});

test("one role covers a person and a department, and follows the primary department tree", async () => {
  const [owner, ada, grace] = accounts;
  const name = `Review ${Date.now()}`;
  const department = await call<{ id: string }>(owner, "organization.department.create", { name });
  const child = await call<{ id: string }>(owner, "organization.department.create", { name: "Team", parentId: department.id });
  const userId = await sessionUserId(grace);
  const members = await call<{ userId: string; primaryDepartmentId?: string; secondaryDepartmentIds?: string[] }[]>(owner, "organization.member.list");
  const original = members.find((member) => member.userId === userId)!;
  const id = await make(owner, "sheet", name);
  try {
    await call(owner, "organization.member.departments.set", { userId, primaryDepartmentId: child.id });
    await visit(owner, "#/files");
    const dialog = await shareDialog(owner, name);
    const search = dialog.getByRole("combobox", { name: "Add people and groups" });
    await search.fill(name);
    // The directory also offers a direct-only group for this department.
    await dialog.getByRole("option").filter({ has: owner.getByText(`/${name}`, { exact: true }) })
      .filter({ hasText: "Primary department and its subdepartments" }).click();
    await search.fill("Ada Lovelace");
    await dialog.getByRole("option", { name: /Ada Lovelace.*ada@example\.com/ }).click();
    await dialog.getByRole("combobox", { name: "Role for the people you add" }).selectOption("commenter");
    await dialog.getByRole("button", { name: "Share", exact: true }).click();
    await expect(dialog.getByRole("combobox", { name: "Role of Ada Lovelace" })).toHaveValue("commenter");
    await expect(dialog.getByRole("combobox", { name: `Role of /${name}`, exact: true })).toHaveValue("commenter");
    for (const page of [ada, grace]) {
      expect((await (await page.request.get(api(`files/${id}`))).json()).capabilities).toMatchObject({ canComment: true, canEdit: false });
    }
    await call(owner, "organization.member.departments.set", { userId, primaryDepartmentId: null });
    expect((await grace.request.get(api(`files/${id}`))).status()).toBe(404);
    expect((await ada.request.get(api(`files/${id}`))).ok()).toBe(true);
  } finally {
    await remove(owner, id);
    await call(owner, "organization.member.departments.set", {
      userId, primaryDepartmentId: original.primaryDepartmentId ?? null, secondaryDepartmentIds: original.secondaryDepartmentIds,
    });
    await call(owner, "organization.department.archive", { id: child.id });
    await call(owner, "organization.department.archive", { id: department.id });
  }
});

test("Office and Drive evaluate every access action for each file role", async () => {
  const [owner, reader] = accounts;
  const subject = { kind: "user", id: await sessionUserId(reader) };
  const roles = ["viewer", "commenter", "editor", "manager", "owner"];
  const minimum: Record<string, number> = {
    read: 0, comment: 1, edit: 2, create_child: 2, move: 3, trash: 3, restore: 3, delete: 4, list_access: 0, share: 2,
    manage_access: 3, copy: 0, duplicate: 0, print: 0, download: 0, export: 0, read_history: 2, restore_version: 2, protect: 2,
  };
  for (const kind of ["sheet", "doc", "smartdoc", "slide", "base", "board", "folder", "pdf"]) {
    const id = await make(owner, kind, `Access ${kind} ${Date.now()}`);
    try {
      for (const [index, role] of roles.entries()) {
        if (role !== "owner") await call(owner, "drive.access.grant", { id, subject, role });
        const result = await call<{ actions: Record<string, { allowed: boolean }> }>(role === "owner" ? owner : reader, "drive.access.explain", { id });
        expect(Object.keys(result.actions).sort()).toEqual(Object.keys(minimum).sort());
        for (const [action, level] of Object.entries(minimum)) {
          expect(result.actions[action].allowed, `${kind} ${role} ${action}`).toBe(index >= level);
        }
      }
      await call(owner, "drive.access.revoke", { id, subject });
      expect((await reader.request.get(api(`files/${id}`))).status()).toBe(404);
    } finally {
      await remove(owner, id);
    }
  }
});

test("each setting in Sheets changes only its intended actions for a commenter and survives reopening", async () => {
  const [owner, reader] = accounts;
  const id = await make(owner, "sheet", `Thresholds ${Date.now()}`);
  const outputs = ["download", "export", "print", "duplicate"];
  const rows = [
    ["copy"], outputs, ["comment"], ...outputs.map((key) => [key]), ["share"], ["list_access"],
  ];
  try {
    await call(owner, "drive.access.grant", { id, role: "commenter", subject: { kind: "user", id: await sessionUserId(reader) } });
    const decisions = async () => (await call<{ actions: Record<string, { allowed: boolean }> }>(reader, "drive.access.explain", { id })).actions;
    const baseline = await decisions();
    await visit(owner, "#/file/" + id);
    async function controls() {
      await owner.getByRole("button", { name: "Share", exact: true }).click();
      const dialog = owner.getByRole("dialog");
      await dialog.getByRole("button", { name: "Settings" }).click();
      await dialog.getByText("Set limits for individual actions").click();
      await dialog.getByText("Sharing and visibility").click();
      return dialog.locator(".sh-setting select");
    }
    const settings = await controls();
    await expect(settings).toHaveCount(rows.length);
    for (const width of [390, 1440]) {
      await owner.setViewportSize({ width, height: 900 });
      const boxes = await settings.evaluateAll(items => items.map(item => {
        const { x, height, width } = item.getBoundingClientRect();
        return { x, height, width };
      }));
      for (const box of boxes) expect(box).toEqual(boxes[0]);
    }
    for (const [index, actions] of rows.entries()) {
      const select = settings.nth(index);
      const original = await select.inputValue();
      await select.hover();
      await select.focus();
      await expect(select).toBeFocused();
      for (const value of ["editor", "viewer", original]) {
        await select.selectOption(value);
        await expect(select).toBeEnabled();
        await expect(select).toHaveValue(value);
        const actual = await decisions();
        for (const action of rows.flat()) {
          expect(actual[action].allowed, `${actions.join(", ")} at ${value}: ${action}`).toBe(
            actions.includes(action) ? value !== "editor" : baseline[action].allowed,
          );
        }
      }
      await select.blur();
      await expect(select).not.toBeFocused();
    }
    await settings.nth(5).selectOption("manager");
    await owner.getByRole("dialog").getByRole("button", { name: "Done" }).click();
    await expect((await controls()).nth(5)).toHaveValue("manager");
  } finally {
    await visit(owner, "#/files");
    await remove(owner, id);
  }
});

test("one chat delivery grants the chosen role to both recipients", async () => {
  const [owner, ada, grace] = accounts;
  const id = await make(owner, "doc", `Recipients ${Date.now()}`);
  try {
    await visit(owner, "#/file/" + id);
    await owner.getByRole("button", { name: "Sharing options" }).click();
    await owner.getByRole("button", { name: "Send to chat" }).click();
    const panel = owner.locator(".sh-send");
    for (const name of ["Ada Lovelace", "Grace Hopper"]) {
      await panel.getByRole("combobox").fill(name);
      await panel.getByRole("option").filter({ hasText: name }).first().click();
    }
    await panel.getByRole("radio", { name: "Commenter" }).check();
    await panel.getByRole("button", { name: "Grant and send" }).click();
    await expect(panel.getByRole("button", { name: "Done" })).toBeVisible();
    for (const page of [ada, grace]) {
      expect((await (await page.request.get(api(`files/${id}`))).json()).capabilities).toMatchObject({ canComment: true, canEdit: false });
    }
  } finally {
    await visit(owner, "#/files");
    await remove(owner, id);
  }
});
