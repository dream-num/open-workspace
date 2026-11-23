import { expect, test } from "@playwright/test";
import { closeAccounts, prepareAccounts, visit } from "./support/accounts";

test("a meeting link opens a device-free lobby on a phone and the host can leave the call", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const host = pages[0];
  try {
    await host.setViewportSize({ width: 390, height: 844 });
    await visit(host, "#/meet");
    await expect(host.locator(".meet-phone")).toBeVisible();
    const create = host.getByRole("button", { name: "New meeting", exact: true });
    await create.click();
    await host.keyboard.press("Escape");
    await expect(create).toBeFocused();
    await create.click();
    await host.getByRole("menuitem", { name: "Create a meeting for later" }).click();
    const link = host.getByRole("dialog");
    await expect(link.getByTestId("meeting-link")).toContainText(/#\/meet\/[a-z]{3}-[a-z]{4}-[a-z]{3}/);
    await link.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByRole("heading", { name: "Ready to join?" })).toBeVisible();
    await host.getByRole("button", { name: "Join now" }).click();
    await expect(host.getByTestId("tile")).toBeVisible();
    await host.getByRole("button", { name: "Leave call" }).click();
    await expect(host.getByRole("heading", { name: "You left the meeting" })).toBeVisible();
    expect(await host.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  } finally { await closeAccounts(pages); }
});
