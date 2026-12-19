import { expect, type Locator, type Page } from "@playwright/test";

/** Conversation IDs determine the order, so a newly created space can be on any page. */
export async function loadAdminConversation(page: Page, target: Locator) {
  const more = page.getByRole("button", { name: "Load more conversations" });
  await expect.poll(async () => {
    if (await target.count()) return true;
    if (await more.isVisible() && await more.isEnabled()) await more.click();
    return false;
  }, { timeout: 30_000, intervals: [100, 250, 500] }).toBe(true);
}

/** Follow the visible path, leaving a section already open on a direct visit alone. */
export async function expandAdmin(page: Page, ...path: string[]) {
  const nav = page.getByRole("navigation", { name: "Admin", exact: true });
  for (const name of path) {
    const summary = nav.getByText(name, { exact: true });
    if (!await summary.evaluate((element) => element.closest("details")?.open)) await summary.click();
  }
  return nav;
}

export async function openAdminPage(page: Page, ...path: string[]) {
  const nav = await expandAdmin(page, ...path.slice(0, -1));
  await nav.getByRole("link", { name: path.at(-1), exact: true }).click();
}
