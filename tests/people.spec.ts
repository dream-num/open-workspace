import { expect, test, type Page } from "@playwright/test";
import type { PeopleSearchResult } from "../platform/core/src/people";
import { call, closeAccounts, make, prepareAccounts, remove, visit } from "./support/accounts";
import { menuItem } from "./support/workspace";

/*
 * The directory, the people picker and the person card (PE1; PEO-001 to PEO-003, PEO-008). The first page that uses
 * the shared picker is a group's page in Admin, which picks people where there is no text; names there and on the Users
 * page show the shared card. Chat, to-dos, comments and Mail's compose take the same components in their own packages.
 * Who may find whom is proved over HTTP and MCP on both databases in apps/api/src/people.test.ts; here it is the page's.
 * The group card (PE2, PAT-11) is shown where a group is named today: the Share dialog's people with access, and a
 * person's card; who may see a group's members is proved over HTTP and MCP in apps/api/src/group-card.test.ts.
 */

const groups = "#/admin/p/organization.groups";

test("the group page finds people as one types, by name and by reading, and names show the person card (PAT-03, PAT-09)", async ({ browser }) => {
  test.setTimeout(150_000);
  const pages = await prepareAccounts(browser, "Grace Hopper", "Katherine Johnson");
  const [hedy, grace] = pages;
  const made: string[] = [];
  try {
    // An administrator gives the reading of Grace's name on the Users page; Grace may give it herself too (over HTTP here).
    await visit(hedy, "#/admin/p/organization.users");
    await expect(hedy.getByRole("row", { name: /Grace Hopper/ })).toBeVisible();
    const person = hedy.getByRole("row", { name: /Grace Hopper/ }).locator(".og-person .pc-face");
    await person.locator(".pp-avatar").hover();
    await expect(person.getByRole("dialog")).toContainText("grace@example.com");
    await hedy.mouse.move(1, 1);
    await expect(person.getByRole("dialog")).toBeHidden();
    await hedy.setViewportSize({ width: 390, height: 844 });
    const users = hedy.getByRole("table", { name: "Users" });
    expect(await users.evaluate(table => table.scrollWidth - table.clientWidth)).toBeLessThanOrEqual(1);
    expect(await hedy.locator(".og-heading > div:first-child").evaluate(heading =>
      heading.getBoundingClientRect().bottom - heading.lastElementChild!.getBoundingClientRect().bottom)).toBeLessThanOrEqual(1);
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await hedy.getByRole("button", { name: "How Grace Hopper is read" }).click();
    await hedy.getByRole("dialog").getByLabel("Reading").fill("Ge Lei Si");
    await hedy.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await expect(hedy.getByRole("table", { name: "Users" }).getByRole("row", { name: /Grace Hopper/ })).toContainText("Ge Lei Si");
    expect((await call<{ reading?: string }>(grace, "organization.people.update", { reading: "Ge Lei Si" })).reading).toBe("Ge Lei Si");

    const group = await call<{ id: string }>(hedy, "organization.group.save", { name: `Navigators ${Date.now()}` });
    made.push(group.id);
    await visit(hedy, `${groups}/${group.id}`);
    const picker = hedy.getByRole("combobox", { name: "Who to add" });
    // By the initials of her reading: nobody types a whole name (PEO-003).
    await picker.fill("gls");
    const list = hedy.getByRole("listbox", { name: "Who to add" });
    await expect(list.getByRole("option")).toHaveCount(1);
    await expect(list.getByRole("option", { name: /Grace Hopper/ })).toContainText("grace@example.com");
    const match = list.getByRole("option", { name: /Grace Hopper/ });
    await match.locator(".pp-avatar").hover();
    await expect(match.locator(".pc-popup")).toBeInViewport();
    await expect(picker).toHaveValue("gls");
    await hedy.mouse.move(1, 1);
    await expect(match.locator(".pc-popup")).toBeHidden();
    await picker.press("Alt+Enter");
    await expect(match.locator(".pc-popup")).toBeVisible();
    await hedy.keyboard.press("Escape");
    await expect(picker).toBeFocused();
    await match.locator(".pp-avatar").click();
    await expect(match.locator(".pc-popup")).toBeVisible();
    await expect(picker).toHaveValue("gls");
    await hedy.keyboard.press("Escape");
    await expect(match.locator(".pc-popup")).toBeHidden();
    await match.click();
    const members = hedy.getByRole("table", { name: "Members" });
    await expect(members.getByRole("row", { name: /Grace Hopper/ })).toBeVisible();

    // From the keyboard: two characters of the address, the first option is active, Enter picks it.
    await picker.fill("ka");
    await expect(picker).toHaveAttribute("aria-activedescendant", /.+/);
    await expect(hedy.getByRole("listbox").getByRole("option", { name: /Katherine Johnson/ })).toHaveAttribute("aria-selected", "true");
    await picker.press("Enter");
    await expect(members.getByRole("row", { name: /Katherine Johnson/ })).toBeVisible();
    // Whoever is in the group already is not offered again.
    await picker.fill("grace");
    const again = hedy.getByRole("listbox", { name: "Who to add" });
    await expect(again).not.toContainText("Searching");
    await expect(again.getByRole("option", { name: /Grace Hopper/ })).toHaveCount(0);
    await picker.press("Escape");

    // PAT-03: focusing a name shows the same card hovering it does, with the address and the card's own action.
    const name = members.getByRole("row", { name: /Grace Hopper/ }).getByText("Grace Hopper", { exact: true });
    await name.focus();
    const card = hedy.getByRole("dialog", { name: "Grace Hopper" });
    await expect(card).toBeVisible();
    await expect(card).toContainText("grace@example.com");
    await expect(card).toContainText("Ge Lei Si");
    await expect(card).toContainText("Free or busy isn't shown");
    const copy = card.getByRole("button", { name: "Copy email" });
    await expect(copy).toBeVisible();
    await expect(copy).toHaveText("");
    await copy.hover();
    await expect(hedy.getByRole("tooltip")).toHaveText("Copy email");
    await hedy.keyboard.press("Escape");
    await expect(card).toBeHidden();
    await members.getByRole("row", { name: /Katherine Johnson/ }).getByText("Katherine Johnson", { exact: true }).hover();
    await expect(hedy.getByRole("dialog", { name: "Katherine Johnson" })).toContainText("katherine@example.com");

    // On a phone the same field picks.
    await hedy.setViewportSize({ width: 390, height: 844 });
    await picker.fill("he");
    await expect(hedy.getByRole("listbox").getByRole("option", { name: /Hedy Lamarr/ })).toBeVisible();
    await hedy.setViewportSize({ width: 320, height: 844 });
    const panels = hedy.locator(".ad-main, .ad-scroll, .pp-field, .pp-popup").filter({ visible: true });
    expect(await panels.evaluateAll(nodes => nodes.every(node => node.scrollWidth <= node.clientWidth + 1))).toBe(true);
    await picker.press("Escape");
    await visit(hedy, groups);
    await expect(hedy.getByRole("link", { name: /^Navigators / }).first()).toBeVisible();
    expect(await hedy.locator(".ad-scroll").first().evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  } finally {
    for (const id of made) await call(hedy, "organization.group.delete", { id }).catch(() => undefined);
    await call(grace, "organization.people.update", { reading: "" }).catch(() => undefined);
    await closeAccounts(pages);
  }
});

test("a guest is offered only the people of the places they share (PAT-02)", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Grace Hopper", "Katherine Johnson");
  const [hedy, , katherine] = pages;
  const people = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
  const id = (name: string) => people.find((person) => person.name === name)!.userId;
  try {
    await call(hedy, "organization.member.update", { userId: id("Katherine Johnson"), role: "guest" });
    const offered = async (query: string) => (await call<PeopleSearchResult>(katherine, "organization.people.search", { query })).results.map((entry) => entry.name);
    expect(await offered("gr")).toEqual([]);
    expect(await offered("hedy")).toEqual([]);
    // Katherine and Grace come to share a place, as a conversation or a document would make them.
    await call(hedy, "directoryfixture.place.share", { people: [id("Katherine Johnson"), id("Grace Hopper")] });
    expect(await offered("gr")).toEqual(["Grace Hopper"]);
    expect(await offered("hedy")).toEqual([]);
    // Naming someone as being in the place does not make them found.
    // ("h" finds Grace Hopper, whom Katherine shares a place with; Hedy is not found for being named.)
    expect((await call<PeopleSearchResult>(katherine, "organization.people.search", { query: "h", among: [id("Hedy Lamarr")] })).results.map((entry) => entry.name)).toEqual(["Grace Hopper"]);
    // The card of someone hidden and of no one at all are the same answer.
    expect(await call(katherine, "organization.people.get", { ids: [id("Hedy Lamarr")] })).toEqual(await call(katherine, "organization.people.get", { ids: ["nobody"] }));
  } finally {
    await call(hedy, "organization.member.update", { userId: id("Katherine Johnson"), role: "member" }).catch(() => undefined);
    await closeAccounts(pages);
  }
});

/** Opens the Share dialog of a file in the folder the page shows, once who has access has arrived. */
async function shareDialog(page: Page, name: string) {
  // In the grid the cards sit in a row that takes their name too: the card is the last of the two.
  await page.getByRole("gridcell", { name, exact: true }).or(page.getByRole("row", { name, exact: true })).last().click({ button: "right" });
  await menuItem(page, "Share").hover();
  await page.getByRole("menu", { name: "Share" }).getByRole("menuitem", { name: "Share", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: `Share \u201c${name}\u201d` });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Owner", { exact: true })).toBeVisible();
  return dialog;
}

test("a group shows one card wherever it is named, with its members only where the organization lets the reader see them (PAT-11)", async ({ browser }) => {
  test.setTimeout(240_000);
  // Katherine stands for the scenario's Bob: she is in Sales. Grace administers Sales without being in it; Hedy, the
  // organization's owner, is in East, which Sales holds. Ada is in neither.
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper", "Katherine Johnson");
  const [hedy, ada, grace] = pages;
  const stamp = Date.now();
  const salesName = `Sales ${stamp}`;
  const groups: string[] = [];
  const files: string[] = [];
  try {
    const people = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
    const id = (name: string) => people.find((person) => person.name === name)!.userId;
    const sales = await call<{ id: string }>(hedy, "organization.group.save", { name: salesName, description: "Closes deals" });
    const east = await call<{ id: string }>(hedy, "organization.group.save", { name: `East ${stamp}` });
    groups.push(sales.id, east.id);
    await call(hedy, "organization.group.add", { id: sales.id, kind: "user", member: id("Katherine Johnson") });
    await call(hedy, "organization.group.add", { id: east.id, kind: "user", member: id("Hedy Lamarr") });
    await call(hedy, "organization.group.add", { id: sales.id, kind: "group", member: east.id });

    // Ada's plan, shared with Sales, with Katherine and, to edit, with Grace.
    const folder = await make(ada, "folder", `Deals ${stamp}`);
    const plan = `Plan ${stamp}`;
    const file = await make(ada, "doc", plan, folder);
    files.push(file, folder);
    for (const [subject, role] of [[{ kind: "group", id: sales.id }, "viewer"], [{ kind: "user", id: id("Katherine Johnson") }, "viewer"], [{ kind: "user", id: id("Grace Hopper") }, "editor"], [{ kind: "user", id: id("Hedy Lamarr") }, "viewer"]] as const) {
      await call(ada, "drive.access.grant", { id: file, subject, role });
    }

    // In the Share dialog: hovering Sales shows its card, with the description, the count, the members, East's under it,
    // and who administers it. Ada administers nothing, and nothing on the card changes the group.
    await visit(ada, `#/folder/${folder}`);
    let dialog = await shareDialog(ada, plan);
    await dialog.getByText(salesName, { exact: true }).hover();
    const card = ada.getByRole("dialog", { name: salesName });
    await expect(card).toBeVisible();
    await expect(card).toContainText("Closes deals");
    await expect(card).toContainText("2 members");
    const members = card.getByRole("list", { name: "Members", exact: true });
    await expect(members).toContainText("Katherine Johnson");
    await expect(members.getByRole("list", { name: `Members of East ${stamp}` })).toContainText("Hedy Lamarr");
    await expect(card.getByRole("link")).toHaveCount(0);
    await expect(card.locator("button")).toHaveCount(0);
    await members.getByRole("button", { name: "Katherine Johnson" }).locator(".pp-avatar").hover();
    await expect(card.getByRole("dialog", { name: "Katherine Johnson" })).toBeVisible();
    await ada.mouse.move(1, 1);
    await expect(card).toBeHidden();

    // On Katherine's card, Sales is named, and focusing it shows the same card.
    await dialog.getByText("Katherine Johnson", { exact: true }).hover();
    const katherine = ada.getByRole("dialog", { name: "Katherine Johnson" });
    await expect(katherine).toBeVisible();
    await katherine.getByRole("button", { name: "Groups", exact: true }).press("Enter");
    await katherine.getByRole("button", { name: salesName, exact: true }).focus();
    await expect(card).toBeVisible();
    await expect(card.getByRole("list", { name: "Members", exact: true })).toContainText("Katherine Johnson");
    await ada.mouse.move(1, 1);
    await expect(katherine).toBeHidden();
    await expect(card).toBeHidden();

    // The organization keeps a group's members to the people in it, in Account settings.
    await visit(hedy, "#/admin/p/organization.account");
    await hedy.getByRole("radio", { name: /^Only the group's members/ }).check();
    await hedy.getByRole("button", { name: "Save" }).click();
    await expect(hedy.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
    expect((await call<{ groupMembers?: string }>(hedy, "organization.organization.get")).groupMembers).toBe("members");

    // Ada, who is not in Sales, sees its description and count, and no names: not on its card, nor on Katherine's.
    await visit(ada, `#/folder/${folder}`);
    dialog = await shareDialog(ada, plan);
    await dialog.getByText(salesName, { exact: true }).hover();
    await expect(card).toBeVisible();
    await expect(card).toContainText("Closes deals");
    await expect(card).toContainText("2 members");
    await expect(card).toContainText("Only the people in this group see who is in it.");
    await expect(card).not.toContainText("Katherine Johnson");
    await expect(card).not.toContainText("Hedy Lamarr");
    await expect(card).not.toContainText("Grace Hopper");
    await ada.mouse.move(1, 1);
    await expect(card).toBeHidden();
    await dialog.getByText("Katherine Johnson", { exact: true }).hover();
    await expect(katherine).toBeVisible();
    await expect(katherine.getByRole("button", { name: "Groups", exact: true })).toHaveCount(0);
    await expect(katherine).not.toContainText(salesName);
    await ada.mouse.move(1, 1);

    // Hedy administers the organization: she sees its members, and her card links to the group's page in Admin.
    await visit(hedy, "#/shared");
    await hedy.getByRole("radio", { name: "List layout" }).click();
    const hedys = await shareDialog(hedy, plan);
    await hedys.getByText(salesName, { exact: true }).hover();
    const hedyCard = hedy.getByRole("dialog", { name: salesName });
    await expect(hedyCard.getByRole("list", { name: "Members", exact: true })).toContainText("Katherine Johnson");
    const manage = hedyCard.getByRole("link", { name: "Manage in Admin" });
    await expect(manage).toHaveAttribute("href", `#/admin/p/organization.groups/${encodeURIComponent(sales.id)}`);
    await expect(hedyCard.locator("button")).toHaveCount(0);
    await manage.click();
    await expect(hedy.getByRole("heading", { name: salesName })).toBeVisible();
    void grace;
  } finally {
    await call(hedy, "organization.organization.update", { groupMembers: "organization" }).catch(() => undefined);
    if (files.length) await remove(ada, ...files).catch(() => undefined);
    for (const group of groups) await call(hedy, "organization.group.delete", { id: group }).catch(() => undefined);
    await closeAccounts(pages);
  }
});
