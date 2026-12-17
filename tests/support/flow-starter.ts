import type { Page } from "@playwright/test";

export async function chooseEvent(page: Page, query: string) {
  await page.getByRole("combobox", { name: "Starts" }).selectOption({ label: "App event" });
  const dialog = page.getByRole("dialog", { name: "App event" });
  await dialog.getByRole("searchbox").fill(query);
  await dialog.locator(".fl-option").click();
}
