import type { Page } from "@playwright/test";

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
