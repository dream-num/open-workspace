import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, PAGE, prepareAccounts } from "./support/accounts";

/*
 * Group administrators (W16, decision 0042), on the workspace server with accounts. Hedy administers the organization
 * and makes Grace an administrator of Sales; Grace, who administers nothing else, sets the rules of Sales members'
 * Workspace Agents in Admin within the organization's locks, and sees nothing of another group (WAT-25).
 */
const setting = (page: Page, name: string) => page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name, exact: true }) });
interface Setting { key: string; own?: { version: number } }

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Grace Hopper"); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

test("Grace administers Sales: she sets its members' agent rules within the organization's locks, and nothing of another group (WAT-25)", async () => {
  test.setTimeout(180_000);
  const [hedyPage, gracePage] = accounts;
  const stamp = Date.now();
  const made: string[] = [];
  // Groups an earlier run left behind would be Grace's too.
  for (const group of await call<{ id: string; name: string }[]>(hedyPage, "organization.group.list")) {
    if (/^(Sales|Finance) \d+$/.test(group.name)) await call(hedyPage, "organization.group.delete", { id: group.id });
  }
  const finance = await call<{ id: string }>(hedyPage, "organization.group.save", { name: `Finance ${stamp}` });
  made.push(finance.id);
  try {
    // Hedy makes Sales in Directory › Groups and makes Grace its administrator there.
    await hedyPage.goto(`${PAGE}/#/admin/p/organization.groups`);
    await hedyPage.getByRole("button", { name: "Create group" }).click();
    await hedyPage.getByRole("dialog").getByLabel("Name", { exact: true }).fill(`Sales ${stamp}`);
    await hedyPage.getByRole("dialog").getByRole("button", { name: "Create" }).click();
    await expect(hedyPage.getByRole("heading", { name: `Sales ${stamp}` })).toBeVisible();
    const sales = decodeURIComponent(hedyPage.url().split("/").pop()!);
    made.push(sales);
    await expect(hedyPage.getByText("Nobody administers this group")).toBeVisible();
    await hedyPage.getByRole("combobox", { name: "Who to make an administrator" }).fill("Grace");
    await hedyPage.getByRole("option", { name: /Grace Hopper/ }).click();
    await hedyPage.getByRole("button", { name: "Add administrator" }).click();
    await expect(hedyPage.getByRole("table", { name: "Group administrators" }).getByRole("row", { name: /Grace Hopper/ })).toContainText("By Hedy Lamarr");

    // For the whole organization, Hedy fixes the agents' daily budget with a lock.
    await hedyPage.goto(`${PAGE}/#/admin/copilot`);
    await expect(hedyPage.getByRole("navigation", { name: "Apply to" }).getByRole("link", { name: "Whole organization" })).toHaveAttribute("aria-current", "page");
    const budget = setting(hedyPage, "Daily budget");
    await budget.getByRole("button", { name: "Change" }).click();
    await budget.getByLabel("Daily budget").fill("5");
    await budget.getByRole("textbox", { name: "Lock for members with a reason" }).fill("Set by the finance team");
    await budget.getByRole("button", { name: "Save" }).click();
    await expect(setting(hedyPage, "Daily budget").locator(".ad-source")).toContainText("Locked by the organization: Set by the finance team");

    // Grace's launcher offers Admin, which shows her Groups and the settings groups may set, and nothing else.
    await gracePage.goto(`${PAGE}/#/files`);
    await gracePage.getByLabel("Apps").click();
    await gracePage.locator(".apps-card").getByRole("link", { name: "Admin", exact: true }).click();
    await expect(gracePage.getByText(`You administer Sales ${stamp}:`)).toBeVisible();
    const navigation = gracePage.getByRole("navigation", { name: "Admin" });
    await expect(navigation.getByRole("link", { name: "Groups", exact: true })).toBeVisible();
    await expect(navigation.getByRole("link", { name: "Users", exact: true })).toHaveCount(0);
    await expect(navigation.getByRole("link", { name: "Drive", exact: true })).toHaveCount(0);

    // Her Groups page lists Sales and not Finance; Sales links to its settings.
    await navigation.getByRole("link", { name: "Groups", exact: true }).click();
    await expect(gracePage.getByRole("link", { name: `Sales ${stamp}` })).toBeVisible();
    await expect(gracePage.getByRole("link", { name: `Finance ${stamp}` })).toHaveCount(0);
    await gracePage.getByRole("link", { name: `Sales ${stamp}` }).click();
    await expect(gracePage.getByRole("button", { name: "Add administrator" })).toHaveCount(0);
    await gracePage.getByRole("link", { name: "Copilot settings" }).click();

    // The settings are for Sales alone: the column offers her group, not the whole organization.
    const place = gracePage.getByRole("navigation", { name: "Apply to" });
    await expect(place.getByRole("link", { name: `Sales ${stamp}` })).toHaveAttribute("aria-current", "page");
    await expect(place.getByRole("link", { name: "Whole organization" })).toHaveCount(0);
    await expect(gracePage.getByText(`For the members of Sales ${stamp}.`)).toBeVisible();

    // She forbids writing in Chat for Sales and locks it for its members, seeing what it does before she saves.
    const chat = setting(gracePage, "Writing in Chat for its person");
    await expect(chat.locator(".ad-value")).toHaveText("Ask first");
    await chat.getByRole("button", { name: "Change" }).click();
    await chat.getByLabel("Writing in Chat for its person").selectOption({ label: "Forbidden" });
    await expect(chat.getByRole("status")).toHaveText(`After saving: Forbidden. Set for Sales ${stamp}.`);
    await chat.getByRole("textbox", { name: "Lock for the group's members with a reason" }).fill("Sales posts through the team lead");
    await chat.getByRole("button", { name: "Save" }).click();
    const saved = setting(gracePage, "Writing in Chat for its person");
    await expect(saved.locator(".ad-value")).toHaveText("Forbidden");
    await expect(saved.locator(".ad-source")).toContainText(`Set for Sales ${stamp}`);
    await expect(saved.locator(".ad-source")).toContainText(`Locked by the group Sales ${stamp}: Sales posts through the team lead`);

    // What the organization locked she cannot change, and she is told why a looser value would be refused.
    const locked = setting(gracePage, "Daily budget");
    await expect(locked.locator(".ad-source")).toContainText("Locked by the organization: Set by the finance team");
    await expect(locked.getByRole("button", { name: "Change" })).toHaveCount(0);
    const outside = setting(gracePage, "Acts that leave the workspace");
    await outside.getByRole("button", { name: "Change" }).click();
    await outside.getByLabel("Acts that leave the workspace").selectOption({ label: "Allowed" });
    await expect(outside.getByRole("status")).toContainText("may only be made stricter here");
    await outside.getByRole("button", { name: "Cancel" }).click();

    // Another group's settings are not hers, even by its address.
    await gracePage.goto(`${PAGE}/#/admin/copilot/group/${encodeURIComponent(finance.id)}`);
    await expect(gracePage.getByRole("alert")).toContainText("Only the organization's administrators and this group's own change its settings.");

    // Hedy, in Sales, asks Admin what she gets: the rule Grace set for Sales, and where it comes from (WSA-064).
    const hedyId = (await (await hedyPage.request.get(`${PAGE}/workspace-api/session`)).json()).principal.user.id as string;
    await call(hedyPage, "organization.group.add", { id: sales, kind: "user", member: hedyId });
    await hedyPage.goto(`${PAGE}/#/admin/copilot`);
    await hedyPage.getByRole("combobox", { name: "See the settings of a member" }).fill("Hedy");
    await hedyPage.getByRole("option", { name: /Hedy Lamarr/ }).click();
    await expect(setting(hedyPage, "Writing in Chat for its person").locator(".ad-member")).toHaveText(`For Hedy Lamarr: Forbidden. Set for Sales ${stamp}.`);
  } finally {
    // The organization's lock goes, and the groups with what they kept. A failure here does not hide the test's own.
    await (async () => {
      const settings = await call<Setting[]>(hedyPage, "admin.setting.list", { scope: "organization" });
      const own = settings.find((entry) => entry.key === "copilot.agent.dailyBudget")?.own;
      if (own?.version) await call(hedyPage, "admin.setting.change", { key: "copilot.agent.dailyBudget", lock: null, expectedVersion: own.version });
      for (const id of made) await call(hedyPage, "organization.group.delete", { id });
    })().catch(() => undefined);
  }
});
