import { expect, test, type Page } from "@playwright/test";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { api, call, closeAccounts, make, prepareAccounts, remove, visit } from "./support/accounts";
import { attachChatScreen, chatViewports } from "./support/chat-platforms";

/*
 * Asking for access and deciding (AP3; AGP-030, AGP-033, AGP-AT-05), as people do it in the page: someone who cannot
 * open a file asks for it where the file would open; its owner is told, opens the request from its link after
 * signing in, and decides with a button that says what it does. Run at a desktop's width and at a phone's.
 */
const section = (page: Page) => page.getByRole("region", { name: "Ask for access" });
const card = (page: Page) => page.getByRole("main");
const button = (page: Page, name: string) => card(page).getByRole("button", { name, exact: true });

for (const viewport of chatViewports) {
  const size = `${viewport.width}x${viewport.height}`;
  test(`AGP-AT-05 someone asks for access to a file they cannot open, and its owner decides from the link at ${size}`, async ({ browser }, info) => {
    test.setTimeout(120_000);
    const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper", "Katherine Johnson");
    const [, ada, grace, katherine] = pages;
    const screen = (page: Page, state: string) => attachChatScreen(page, info, `request-${state}-${size}`, true);
    const made: string[] = [];
    try {
      for (const page of pages) await page.setViewportSize(viewport);
      const budget = await make(ada, "sheet", `Budget ${size}`);
      const plan = await make(ada, "sheet", `Plan ${size}`);
      made.push(budget, plan);

      // Where the file would open, Grace is told it is unavailable and offered to ask whoever may share it.
      await visit(grace, `#/open/${budget}`);
      await expect(card(grace).getByRole("heading", { name: "File unavailable" })).toBeVisible();
      await expect(section(grace)).toContainText("If this file was not shared with you, you can ask whoever may share it.");
      await section(grace).getByRole("combobox", { name: "Access" }).selectOption("editor");
      await section(grace).getByRole("textbox", { name: "Message (optional)" }).fill("For the review on Friday");
      await screen(grace, "asking");
      await section(grace).getByRole("button", { name: "Ask for access", exact: true }).click();
      await expect(section(grace).getByRole("status")).toHaveText("Asked. Whoever may share the file decides, and you are told when they do.");
      await screen(grace, "asked");

      // Her request says where it stands, without the name of what she could not open, and she may take it back.
      await section(grace).getByRole("link", { name: "See your request" }).click();
      await expect(card(grace).getByRole("heading", { name: "Grace Hopper asks to edit a file" })).toBeVisible();
      await expect(card(grace).getByRole("status")).toHaveText("Waiting for a decision");
      await expect(card(grace)).not.toContainText(`Budget ${size}`);
      await expect(button(grace, "Take back this request")).toBeVisible();
      await expect(button(grace, "Let Grace Hopper edit")).toHaveCount(0);

      // Ada is told, and the link opens the decision once she has signed in.
      const waiting = await call<WorkspaceRequest[]>(ada, "workspace.request.list", { role: "decider" });
      const asked = waiting.find((request) => request.resource?.id === budget)!;
      expect(asked.link).toBe(`/#/requests/${asked.id}`);
      const told = await call<{ notifications: { link?: string; title: string }[] }>(ada, "notifications.notification.list", { app: "requests" });
      expect(told.notifications.find((entry) => entry.link === asked.link)?.title).toBe(`Grace Hopper asks for access to Budget ${size}`);
      await ada.request.post(api("sign-out"));
      await visit(ada, asked.link.slice(1));
      const signIn = ada.getByRole("link", { name: "Continue with Test directory" });
      await expect(signIn).toBeVisible();
      await expect(button(ada, "Let Grace Hopper edit")).toHaveCount(0);
      await signIn.click();
      await ada.getByRole("link", { name: "Ada Lovelace", exact: true }).click();
      await expect(card(ada).getByRole("heading", { name: `Grace Hopper asks to edit Budget ${size}` })).toBeVisible();
      await expect(card(ada).getByRole("status")).toHaveText("Waiting for a decision");
      await expect(card(ada).locator("header").getByText("Grace Hopper", { exact: true })).toBeVisible();
      await expect(card(ada).getByRole("heading", { name: `Budget ${size}`, exact: true })).toBeVisible();
      for (const text of ["For the review on Friday", "Approving shares the file with them at this access."]) await expect(card(ada).getByText(text, { exact: true })).toBeVisible();
      const details = card(ada).getByText("Approval details", { exact: true });
      await details.click();
      await expect(card(ada).getByText("One person", { exact: true })).toBeVisible();
      await details.click();
      await expect(card(ada).getByRole("link", { name: "Open the file" })).toHaveAttribute("href", `/d/${budget}`);
      await expect(button(ada, "Decline")).toBeEnabled();
      await screen(ada, "deciding");
      // A long request wraps in the reading column at either width.
      expect(await ada.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // Someone the request is not for finds nothing at its address.
      await visit(katherine, asked.link.slice(1));
      await expect(card(katherine).getByRole("alert")).toHaveText("This request does not exist, or it is not yours to see or decide.");
      await expect(button(katherine, "Let Grace Hopper edit")).toHaveCount(0);

      // The button says what it does, and does it: the file is shared with Grace as an editor.
      await button(ada, "Let Grace Hopper edit").click();
      await expect(card(ada).getByRole("status")).toHaveText("Approved");
      await expect(button(ada, "Let Grace Hopper edit")).toHaveCount(0);
      await expect(button(ada, "Decline")).toHaveCount(0);
      await screen(ada, "approved");
      const access = await call<{ role: string | null }>(grace, "drive.access.explain", { id: budget });
      expect(access.role).toBe("editor");
      await visit(grace, `#/requests/${asked.id}`);
      await expect(card(grace).getByRole("heading", { name: `Grace Hopper asks to edit Budget ${size}` })).toBeVisible();
      await expect(card(grace).getByRole("status")).toHaveText("Approved");
      await expect(button(grace, "Take back this request")).toHaveCount(0);

      // A request that is declined says why to whoever asked, and gives nothing.
      await visit(grace, `#/open/${plan}`);
      await section(grace).getByRole("button", { name: "Ask for access", exact: true }).click();
      await expect(section(grace).getByRole("status")).toBeVisible();
      const second = (await call<WorkspaceRequest[]>(ada, "workspace.request.list", { role: "decider" })).find((request) => request.resource?.id === plan)!;
      await visit(ada, `#/requests`);
      await expect(card(ada).getByRole("heading", { name: "Waiting for your decision" })).toBeVisible();
      await screen(ada, "inbox");
      await card(ada).getByRole("list", { name: "Waiting for your decision" }).getByRole("link", { name: `Grace Hopper asks to open Plan ${size}` }).click();
      await expect(button(ada, "Let Grace Hopper open it")).toBeVisible();
      await card(ada).getByText("Add a reason for declining", { exact: true }).click();
      await card(ada).getByRole("textbox", { name: "Reason, if you decline" }).fill("It is not ready to be read.");
      await button(ada, "Decline").click();
      await expect(card(ada).getByRole("status")).toContainText("Declined.");
      await visit(grace, `#/requests/${second.id}`);
      await expect(card(grace).getByRole("status")).toHaveText("Declined. It is not ready to be read.");
      await screen(grace, "declined");
      await visit(grace, `#/open/${plan}`);
      await expect(card(grace).getByRole("heading", { name: "File unavailable" })).toBeVisible();
    } finally {
      await remove(ada, ...made).catch(() => undefined);
      await closeAccounts(pages);
    }
  });
}

test("AGP-AT-05 access fields and submit action share both edges in each pack", async ({ browser }, info) => {
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [, owner, reader] = pages;
  const id = await make(owner, "sheet", "Private budget");
  try {
    for (const pack of ["google", "slack"]) {
      await visit(reader, `?pack=${pack}#/open/${id}`);
      const form = section(reader);
      const role = form.getByRole("combobox", { name: "Access" });
      const message = form.getByRole("textbox", { name: "Message (optional)" });
      await role.selectOption("commenter");
      await message.fill("For review");
      for (const width of [1440, 390, 320]) {
        await reader.setViewportSize({ width, height: 844 });
        for (const control of [role, message, form.getByRole("button", { name: "Ask for access" })]) {
          await control.hover();
          await control.focus();
          await expect(control).toBeFocused();
          await control.blur();
        }
        const fields = await form.locator("select, input, button[type=submit]").evaluateAll(items => items.map(item => {
          const { x, width, height } = item.getBoundingClientRect();
          return { x, width, height };
        }));
        expect(fields).toHaveLength(3);
        const [first, second, submit] = fields;
        expect(first.height).toBe(pack === "google" ? 40 : 36);
        expect(second).toEqual(first);
        expect(submit).toEqual(first);
        expect(first.x).toBeGreaterThan(0);
        expect(first.x + first.width).toBeLessThan(width);
        await expect(role).toHaveValue("commenter");
        await expect(message).toHaveValue("For review");
        await info.attach(`access-${pack}-${width}`, { body: await card(reader).screenshot(), contentType: "image/png" });
      }
    }
  } finally {
    await remove(owner, id).catch(() => undefined);
    await closeAccounts(pages);
  }
});
