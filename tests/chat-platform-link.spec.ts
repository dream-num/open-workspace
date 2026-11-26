import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { routes } from "../platform/core/src/api";
import type { PlatformLink, PlatformSpeaker } from "../platform/core/src/chat-platform";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

test("AGP-060 signs in, reviews the speaker and workspace account, and links once", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const [page] = pages;
  try {
    const address = randomBytes(32).toString("base64url");
    const hash = createHash("sha256").update(address).digest("hex");
    const seed = await page.request.post(api("testing/chat-platform-link"), { data: { hash } });
    expect(seed.status()).toBe(200);
    const speaker: PlatformSpeaker = await seed.json();
    const session = await (await page.request.get(api("session"))).json();
    await page.request.post(api("sign-out"));
    await visit(page, routes.platformLinkPage(address));
    const provider = page.getByRole("link", { name: "Continue with Test directory" });
    await expect(provider).toBeVisible();
    expect((await provider.getAttribute("href"))?.includes(address)).toBe(false);
    await provider.click();
    await page.getByRole("link", { name: "Hedy Lamarr", exact: true }).click();
    const card = page.getByRole("main");
    await expect(card.getByRole("heading", { name: "Link your chat account" })).toBeVisible();
    for (const text of [speaker.platform, speaker.workspace, speaker.user, session.principal.user.name, session.principal.workspace.name]) {
      await expect(card).toContainText(text);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await card.getByRole("button", { name: "Confirm link" }).click();
    await expect(card.getByRole("status")).toContainText("Your chat account is linked");
    const links = await call<PlatformLink[]>(page, "identity.platform.link.list");
    expect(links.find(link => link.speaker.user === speaker.user)?.account).toEqual(session.principal.user.id);
    await visit(page, routes.platformLinkPage(address));
    await expect(page.getByRole("main").getByRole("status")).toContainText("This link has been used, has expired");
    await expect(page.getByRole("button", { name: "Confirm link" })).toHaveCount(0);
    await call(page, "identity.platform.link.remove", { speaker });
  } finally {
    await closeAccounts(pages);
  }
});
