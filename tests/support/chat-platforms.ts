import { expect, type Page, type TestInfo } from "@playwright/test";
import { api } from "./accounts";

export const chatViewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

/**
 * From Admin's home, opens Chat platforms where it lives: the console's Connections section, not Apps (the owner,
 * 2026-11-28).
 */
export async function openChatPlatforms(page: Page) {
  const card = (name: string) => page.getByRole("main").locator(".ad-card").filter({ has: page.getByRole("heading", { name, exact: true }) });
  await expect(card("Apps").getByRole("link", { name: "Chat platforms" })).toHaveCount(0);
  await card("Connections").getByRole("link", { name: "Chat platforms" }).click();
}

export async function attachChatScreen(page: Page, info: TestInfo, name: string, fullPage = false) {
  await info.attach(name, { body: await page.screenshot({ fullPage }), contentType: "image/png" });
}

export async function seedChatTask(page: Page, installation: string) {
  const response = await page.request.post(api("testing/chat-platform-task"), { data: { installation } });
  expect(response.ok()).toBe(true);
  return (await response.json() as { id: string }).id;
}
