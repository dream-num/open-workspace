import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, PAGE, prepareAccounts, remove, visit } from "./support/accounts";
import { menu, saved } from "./support/workspace";

/*
 * People and mentions (PE1, decision 0030), on the workspace server with accounts: the person card wherever a person
 * is named, the people picker, and @ in the editors' comments with the warning for someone who cannot open the file.
 * Chat and to-dos, which PAT-01, PAT-03 and PAT-07 also name, are not built yet: their part is held through the
 * directory capabilities in apps/api/src/people.test.ts and modules/organization/server/people.test.ts.
 */
let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper"); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

const idOf = async (page: Page) => (await (await page.request.get(api("session"))).json()).principal.user.id as string;

test("hovering or focusing a person's name shows their card (PAT-03, PEO-002)", async () => {
  const [hedy] = accounts;
  await visit(hedy, "#/admin/p/organization.users");
  const name = hedy.getByRole("table", { name: "Users" }).getByRole("button", { name: "Grace Hopper", exact: true });
  await name.hover();
  const card = hedy.getByRole("dialog", { name: "About Grace Hopper" });
  await expect(card).toBeVisible();
  await expect(card).toContainText("grace@example.com");
  await expect(card).toContainText("local time");
  await expect(card.getByRole("link", { name: "Send email" })).toHaveAttribute("href", "mailto:grace@example.com");
  // Chat, Meet and Calendar are still to come, so their actions are left out.
  await expect(card.getByRole("link", { name: "Chat" })).toHaveCount(0);
  // By the keyboard as well.
  await hedy.mouse.move(0, 0);
  await expect(card).toHaveCount(0);
  await name.focus();
  await expect(card).toBeVisible();

  // The Share dialog finds people through the same picker: tests/sharing.spec.ts picks Grace there by name.
});

test("@ in a comment picks a person, says before sending that they cannot open the file, and tells them once (PAT-04, PEO-004 to PEO-006)", async () => {
  test.setTimeout(180_000);
  const [hedy, ada, grace] = accounts;
  const graceId = await idOf(grace);
  const sheet = await make(ada, "sheet", `Mentions ${Date.now()}`);
  // What the page says went wrong, for a failure to name.
  const problems: string[] = [];
  ada.on("pageerror", (error) => problems.push(error.message));
  ada.on("console", (message) => { if (message.type() === "error") problems.push(message.text()); });
  try {
    await visit(ada, `#/file/${sheet}`);
    await saved(ada, 60_000);
    await ada.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 76, y: 35 } });
    await menu(ada, "Insert", "Comment");
    await ada.keyboard.type("Please check @Grac");
    // The workspace's @ menu opens in the SDK's comment box, Grace first among the directory's matches.
    const menuList = ada.getByRole("listbox", { name: "People to mention" });
    await expect(menuList.getByRole("option", { name: /Grace Hopper/ })).toBeVisible({ timeout: 10_000 });
    await ada.keyboard.press("Enter");
    await expect(menuList).toHaveCount(0);
    // Grace cannot open the file: Ada is told before sending, and shares it as a commenter.
    const notice = ada.getByRole("alertdialog", { name: "The person you mentioned can't open this file" });
    await expect(notice, `The page said: ${problems.join(" | ")}`).toContainText("Grace Hopper can't open this file.");
    await notice.getByRole("button", { name: "Share as commenter" }).click();
    await expect(notice).toContainText("Shared with Grace Hopper as a commenter.");
    expect((await call<{ grants: { subject: { id: string }; role: string }[] }>(ada, "drive.access.get", { id: sheet })).grants
      .some((grant) => grant.subject.id === graceId && grant.role === "commenter")).toBe(true);
    await ada.getByRole("button", { name: "Comment", exact: true }).click();
    await expect(ada.getByText("@Grace Hopper", { exact: false }).first()).toBeVisible({ timeout: 20_000 });

    // The mention is an event of its own, once, for Grace, who can open the file now: what notifications will tell.
    await expect.poll(async () => {
      const events = await call<{ data: { mention: { id: string; resource: { id: string } }; readable: boolean } }[]>(hedy, "admin.event.list", { type: "exchange.mention.created", limit: 20 });
      return events.filter((event) => event.data.mention.resource.id === sheet).map((event) => [event.data.mention.id, event.data.readable]);
    }, { timeout: 20_000 }).toEqual([[graceId, true]]);
  } catch (error) {
    await ada.screenshot({ path: test.info().outputPath("ada.png") }).catch(() => undefined);
    throw error;
  } finally {
    await remove(ada, sheet).catch(() => undefined);
  }
});
