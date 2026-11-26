import type { Page, TestInfo } from "@playwright/test";

export const chatViewports = [{ width: 1440, height: 900 }, { width: 390, height: 844 }];

export async function attachChatScreen(page: Page, info: TestInfo, name: string) {
  await info.attach(name, { body: await page.screenshot(), contentType: "image/png" });
}
