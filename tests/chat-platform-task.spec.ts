import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { attachChatScreen, chatViewports, seedChatTask } from "./support/chat-platforms";

for (const viewport of chatViewports) {
  const size = `${viewport.width}x${viewport.height}`;
  test(`AGP-090 opens a private platform task after sign-in, allows what the agent asks and cancels at ${size}`, async ({ browser }, info) => {
    test.setTimeout(120_000);
    const pages = await prepareAccounts(browser, "Ada Lovelace");
    const [admin, owner] = pages;
    let installation: string | undefined;
    const screen = (page: Page, state: string) => attachChatScreen(page, info, `platform-task-${state}-${size}`, true);
    const button = (page: Page, name: string) => page.getByRole("main").getByRole("button", { name, exact: true });
    try {
      for (const page of pages) await page.setViewportSize(viewport);
      const made = await call<{ installation: { id: string } }>(admin, "identity.platform.installation.create",
        { platform: "test-chat", installation: "test-team-" + randomUUID(), appName: "Monthly reports" });
      installation = made.installation.id;
      await call(admin, "identity.platform.installation.update", { id: installation, credentials: { signingSecret: "fixture-signing", botToken: "fixture-token" } });
      const route = "#/platform-task/" + await seedChatTask(owner, installation);
      await owner.request.post(api("sign-out"));
      await visit(owner, route);
      const signIn = owner.getByRole("link", { name: "Continue with Test directory" });
      await expect(signIn).toBeVisible();
      await expect(button(owner, "Allow")).toHaveCount(0);
      await screen(owner, "signed-out");
      await signIn.click();
      await owner.getByRole("link", { name: "Ada Lovelace", exact: true }).click();
      const card = owner.getByRole("main");
      await expect(card.getByRole("heading", { name: "Workspace Agent task" })).toBeVisible();
      await expect(card.getByRole("status")).toHaveText("Waiting for your answer");
      for (const text of ["Prepare the monthly summary.", "test-chat", "Monthly reports", "fixture-room"]) await expect(card).toContainText(text);
      const question = "May the agent send the monthly summary to the finance team?";
      await expect(card.getByText(question, { exact: true })).toBeVisible();
      // What the call would be made with is shown beside the question (requirements-agent-permissions, section 11 item 28).
      await expect(card.getByRole("heading", { name: "What it would be done with" })).toBeVisible();
      await expect(card.getByText(/finance@example\.com/)).toBeVisible();
      const allow = button(owner, "Allow"), decline = button(owner, "Decline"), cancel = button(owner, "Cancel task");
      await expect(allow).toBeEnabled();
      await expect(decline).toBeEnabled();
      await expect(cancel).toBeEnabled();
      await screen(owner, "waiting");
      await allow.click();
      await expect(card.getByRole("status")).toHaveText("Finished");
      await expect(card.getByText(question, { exact: true })).toHaveCount(0);
      await expect(allow).toHaveCount(0);
      await expect(decline).toHaveCount(0);
      await expect(cancel).toHaveCount(0);
      await screen(owner, "finished");

      const next = "#/platform-task/" + await seedChatTask(owner, installation);
      await visit(admin, next);
      await expect(admin.getByRole("main").getByRole("alert")).toHaveText("Task not found.");
      await expect(button(admin, "Allow")).toHaveCount(0);
      await expect(button(admin, "Cancel task")).toHaveCount(0);
      await expect(admin.getByText(question)).toHaveCount(0);
      await screen(admin, "another-persons-task");
      await visit(owner, next);
      await cancel.click();
      await expect(card.getByRole("status")).toHaveText("Cancelled");
      await expect(cancel).toHaveCount(0);
      await expect(allow).toHaveCount(0);
      await screen(owner, "cancelled");
    } finally {
      try { if (installation) await call(admin, "identity.platform.installation.remove", { id: installation }); }
      finally { await closeAccounts(pages); }
    }
  });
}
