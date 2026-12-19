import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { attachChatScreen, chatViewports } from "./support/chat-platforms";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

for (const viewport of chatViewports) {
  test(`AGP-060 signs in, reviews the speaker and workspace account, and links once at ${viewport.width}x${viewport.height}`, async ({ browser }, info) => {
    test.setTimeout(120_000);
    const pages = await prepareAccounts(browser);
    const [page] = pages;
    let installation: string | undefined;
    try {
      await page.setViewportSize(viewport);
      const address = randomBytes(32).toString("base64url");
      const hash = createHash("sha256").update(address).digest("hex");
      const made = await call<{ installation: { id: string } }>(page, "identity.platform.installation.create",
        { platform: "test-chat", installation: "test-team-" + randomUUID(), appName: "Example bot" });
      installation = made.installation.id;
      await call(page, "identity.platform.installation.update", { id: installation, credentials: { signingSecret: "fixture-signing", botToken: "fixture-token" } });
      const seed = await page.request.post(api("testing/chat-platform-link"), { data: { hash, installation } });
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
      await expect(card.locator(".id-speaker-platform .id-platform-mark")).toBeVisible();
      for (const text of [speaker.platform, speaker.workspace, speaker.user, session.principal.user.name, session.principal.workspace.name]) {
        await expect(card).toContainText(text);
      }
      // The shared consent rows and primary action of client-core: nothing is ticked, and Allow waits for a choice.
      const reply = card.getByRole("checkbox", { name: "Reply in conversations where you mention Example bot", exact: true });
      await expect(reply).not.toBeChecked();
      await expect(card.getByRole("checkbox", { name: "Select all" })).not.toBeChecked();
      await expect(card.getByRole("button", { name: "Allow", exact: true })).toBeDisabled();
      await reply.check();
      await card.getByRole("combobox", { name: "Duration" }).selectOption("P7D");
      const approve = card.getByRole("button", { name: "Allow replying in conversations where you mention Example bot for 7 days", exact: true });
      await expect(approve).toBeEnabled();
      expect(await approve.evaluate(button => button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight)).toBe(true);
      await attachChatScreen(page, info, "Review accounts and selected access");
      await approve.click();
      await expect(card.getByRole("status")).toContainText("Your chat account is linked");
      await attachChatScreen(page, info, "Linked");
      const links = await call<{ speaker: typeof speaker; account: string }[]>(page, "identity.platform.link.list");
      expect(links.find(link => link.speaker.user === speaker.user)?.account).toEqual(session.principal.user.id);
      await visit(page, `#/platform-link/${address}`);
      await expect(page.getByRole("main").getByRole("status")).toContainText("This link has been used, has expired");
      await expect(page.getByRole("main").getByRole("button", { name: /^Allow/ })).toHaveCount(0);
      await attachChatScreen(page, info, "Used link");
      await visit(page, "#/agents");
      const accounts = page.locator("section[aria-labelledby=ma-chats]");
      const linked = accounts.locator(".ca-row").filter({ hasText: speaker.user });
      await expect(linked).toContainText(speaker.workspace);
      await expect(linked.locator(".id-platform-mark")).toBeVisible();
      await linked.getByRole("button", { name: "Unlink", exact: true }).click();
      await linked.getByRole("button", { name: "Confirm unlink", exact: true }).click();
      await expect(linked).toHaveCount(0);
      const remaining = await call<{ speaker: typeof speaker; revokedAt?: number }[]>(page, "identity.platform.link.list");
      expect(remaining.some(row => row.speaker.user === speaker.user && !row.revokedAt)).toBe(false);
    } finally {
      try { if (installation) await call(page, "identity.platform.installation.remove", { id: installation }); }
      finally { await closeAccounts(pages); }
    }
  });
}
