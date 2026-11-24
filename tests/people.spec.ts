import { expect, test } from "@playwright/test";
import type { PeopleSearchResult } from "../platform/core/src/people";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * The directory, the people picker and the person card (PE1; PEO-001 to PEO-003, PEO-008). The first page that uses
 * the shared picker is a group's page in Admin, which picks people where there is no text; names there and on the Users
 * page show the shared card. Chat, to-dos, comments and Mail's compose take the same components in their own packages.
 * Who may find whom is proved over HTTP and MCP on both databases in apps/api/src/people.test.ts; here it is the page's.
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
    await list.getByRole("option", { name: /Grace Hopper/ }).click();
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
    await expect(card.getByRole("button", { name: "Copy email" })).toBeVisible();
    await hedy.keyboard.press("Escape");
    await expect(card).toBeHidden();
    await members.getByRole("row", { name: /Katherine Johnson/ }).getByText("Katherine Johnson", { exact: true }).hover();
    await expect(hedy.getByRole("dialog", { name: "Katherine Johnson" })).toContainText("katherine@example.com");

    // On a phone the same field picks.
    await hedy.setViewportSize({ width: 390, height: 844 });
    await picker.fill("he");
    await expect(hedy.getByRole("listbox").getByRole("option", { name: /Hedy Lamarr/ })).toBeVisible();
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
