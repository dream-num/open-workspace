import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { attachChatScreen, chatViewports } from "./support/chat-platforms";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

for (const viewport of chatViewports) {
  test(`AGP-060 signs in, reviews the speaker and workspace account, and links once at ${viewport.width}x${viewport.height}`, async ({ browser }, info) => {
    test.setTimeout(120_000);
    const pages = await prepareAccounts(browser);
    const [page] = pages;
    try {
      await page.setViewportSize(viewport);
      const address = randomBytes(32).toString("base64url");
      const hash = createHash("sha256").update(address).digest("hex");
      const seed = await page.request.post(api("testing/chat-platform-link"), { data: { hash } });
      expect(seed.status()).toBe(200);
      const speaker: { platform: string; workspace: string; user: string } = await seed.json();
      const session = await (await page.request.get(api("session"))).json();
      await page.request.post(api("sign-out"));
      await visit(page, `#/platform-link/${address}`);
      const provider = page.getByRole("link", { name: "Continue with Test directory" });
      await expect(provider).toBeVisible();
      expect((await provider.getAttribute("href"))?.includes(address)).toBe(false);
      await attachChatScreen(page, info, "Sign in");
      await provider.click();
      await page.getByRole("link", { name: "Hedy Lamarr", exact: true }).click();
      const card = page.getByRole("main");
      await expect(card.getByRole("heading", { name: "Link your chat account" })).toBeVisible();
      for (const text of [speaker.platform, speaker.workspace, speaker.user, session.principal.user.name, session.principal.workspace.name]) {
        await expect(card).toContainText(text);
      }
      await attachChatScreen(page, info, "Review accounts");
      await card.getByRole("button", { name: "Confirm link" }).click();
      await expect(card.getByRole("status")).toContainText("Your chat account is linked");
      await attachChatScreen(page, info, "Linked");
      const links = await call<{ speaker: typeof speaker; account: string }[]>(page, "identity.platform.link.list");
      expect(links.find(link => link.speaker.user === speaker.user)?.account).toEqual(session.principal.user.id);
      await visit(page, `#/platform-link/${address}`);
      await expect(page.getByRole("main").getByRole("status")).toContainText("This link has been used, has expired");
      await expect(page.getByRole("button", { name: "Confirm link" })).toHaveCount(0);
      await attachChatScreen(page, info, "Used link");
      await call(page, "identity.platform.link.remove", { speaker });
    } finally {
      await closeAccounts(pages);
    }
  });
}
