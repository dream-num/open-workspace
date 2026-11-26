import { expect, type Page, type TestInfo } from "@playwright/test";
import { api } from "./accounts";

export const chatViewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

export async function attachChatScreen(page: Page, info: TestInfo, name: string, fullPage = false) {
  await info.attach(name, { body: await page.screenshot({ fullPage }), contentType: "image/png" });
}

export async function seedChatTask(page: Page, installation: string) {
  const response = await page.request.post(api("testing/chat-platform-task"), { data: { installation } });
  expect(response.ok()).toBe(true);
  return (await response.json() as { id: string }).id;
}
