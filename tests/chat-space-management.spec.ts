import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { ChatMessage, ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * Space group management by the space's agent as people see it in Chrome (CA3; AGH-220 to AGH-227, HAT-79 to HAT-83),
 * on desktop (1440x900) and phone (390x844). Exercises space rules & welcome settings, locked never-acts in managed-mode
 * rules, pins & Pinned messages panel, join approval & Request to join with manager-only directory advice, private rule
 * violation flags, and inactive member scan + in-person removal.
 */

let origin: string, directory: string, child: ChildProcess, exited: Promise<unknown>;
let sessions: Record<string, string>;
const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.setTimeout(240_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-space-mgmt-"));
  child = fork(resolve("tests/support/chat-space-agent-server.ts"), [directory, "management"], {
    execArgv: ["--experimental-strip-types", "--no-warnings"],
  });
  exited = once(child, "exit");
  const [ready] = await Promise.race([
    once(child, "message"),
    exited.then(() => { throw new Error("The space agent's server exited before listening"); }),
  ]);
  ({ origin, sessions } = ready as { origin: string; sessions: Record<string, string> });
});

test.afterEach(async () => {
  if (child?.connected) child.send("stop");
  await exited;
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function command(input: object) {
  const answer = once(child, "message");
  child.send(input);
  const [body] = await answer as [{ error?: string }];
  expect(body.error).toBeUndefined();
}

async function call<T>(page: Page, name: string, data: object): Promise<T> {
  const response = await page.request.post(api(name), { data, headers: { origin } });
  if (!response.ok()) throw new Error(name + " " + response.status() + " " + JSON.stringify(await response.json()));
  return response.json();
}

const menu = (page: Page) => page.locator(".ch-conversation-head").getByRole("button", { name: "More options", exact: true });

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`CA3 (HAT-79 to HAT-83): space rules, pins, join approval advice, private flags and inactive review at ${viewport.width}x${viewport.height}`, async ({ browser, page }) => {
    const bob = await browser.newPage({ viewport });
    const grace = await browser.newPage({ viewport });
    const owner = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [[page, "ada"], [bob, "bob"], [grace, "grace"], [owner, "owner"]] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }

      // Owner creates an Engineering group containing Bob so the space agent's join advice is directory-grounded.
      const group = await call<{ id: string }>(owner, "organization.group.save", { name: "Engineering" });
      await call(owner, "organization.group.add", { id: group.id, kind: "user", member: "bob" });

      // Ada creates a discoverable space "Platform" with Grace.
      const space = await call<ConversationView>(page, "chat.conversation.create", {
        kind: "space", name: "Platform", discoverable: true, people: ["grace"],
      });
      const href = origin + "/#/chat/c/" + space.id;

      // 1. Enable join approval in Space settings.
      await page.goto(href);
      await expect(page.locator(".ch-conversation-head h1")).toHaveText("Platform");
      await menu(page).click();
      await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await page.getByRole("button", { name: "Space settings" }).click();
      const settingsDialog = page.getByRole("dialog", { name: "Space settings" });
      await settingsDialog.getByRole("checkbox", { name: /Require manager approval to join/ }).check();
      await settingsDialog.getByRole("button", { name: "Save" }).click();
      await expect(settingsDialog).toBeHidden();

      // 2. Appoint Mochi with welcoming + housekeeping, written rules, and welcome intro/startHere.
      await menu(page).click();
      await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await page.getByRole("button", { name: "Agent for this space" }).click();
      const appoint = page.getByRole("dialog", { name: "Agent for this space" });
      await appoint.getByRole("radio", { name: "Mochi, your agent" }).check();
      await appoint.getByRole("checkbox", { name: /Welcoming new members/ }).check();
      await appoint.getByRole("checkbox", { name: /Keeping the space tidy/ }).check();
      await appoint.locator("summary").filter({ hasText: "Space rules & welcome" }).click();
      await appoint.getByRole("button", { name: "Add a rule" }).click();
      await appoint.getByRole("textbox", { name: "Rule 1" }).fill("No vendor promotions or unsolicited sales pitches.");
      await appoint.getByRole("textbox", { name: "Welcome greeting" }).fill("Welcome to Platform!");
      await appoint.getByRole("textbox", { name: "Where to start" }).fill("Read the pinned onboarding guide.");
      await appoint.getByRole("button", { name: "Appoint" }).click();
      await expect(appoint).toBeHidden();

      // Turn on Managed mode and verify locked "Never by agent" rule for Removing a member.
      await page.getByRole("button", { name: /^Mochi, this space’s agent/ }).click();
      const manage = page.getByRole("dialog", { name: "About this agent" });
      await manage.getByRole("switch", { name: /Managed mode/ }).check();
      const removeSelect = manage.getByRole("combobox", { name: "Remove a member" });
      await expect(removeSelect).toBeDisabled();
      await expect(removeSelect).toHaveValue("never");
      await manage.getByRole("button", { name: "Close" }).click();
      await expect(manage).toBeHidden();

      // Configure admitGroups on the agent so Bob's Engineering group matches.
      const agentRead = await call<{ agent: { revision: number } }>(page, "chat.agent.get", { conversation: space.id });
      await call(page, "chat.agent.update", { conversation: space.id, revision: agentRead.agent.revision, admitGroups: [group.id] });

      // 3. Pins for people & Pinned messages side panel (CHAT-014, AGH-224).
      const note = await call<ChatMessage>(grace, "chat.message.send", { conversation: space.id, text: "Release calendar is updated every Monday." });
      await page.reload();
      const msgRow = page.locator(".ch-message").filter({ hasText: "Release calendar is updated every Monday." });
      await expect(msgRow).toBeVisible();
      await msgRow.locator("[data-message-content]").hover();
      await msgRow.getByRole("button", { name: "More options" }).click();
      await page.getByRole("menuitem", { name: "Pin to board" }).click();

      const pinsBtn = page.locator(".ch-conversation-head").getByRole("button", { name: "Pinned messages" });
      const pinsPanel = page.locator(".ch-side");
      await expect(pinsPanel).toContainText("Release calendar is updated every Monday.");
      await pinsPanel.getByRole("button", { name: "Close" }).click();
      const pinsBtnBox = await menu(page).boundingBox();
      await menu(page).click();
      await page.locator(".ch-conversation-menu").getByText("Conversation tools", { exact: true }).click();
      await pinsBtn.click();
      await expect(pinsPanel).toContainText("Release calendar is updated every Monday.");
      const pinsPanelBox = await pinsPanel.boundingBox();
      await pinsPanel.getByRole("button", { name: "Unpin" }).click();
      await expect(pinsPanel).toContainText("No pinned messages yet.");
      await pinsPanel.getByRole("button", { name: "Close" }).click();
      await expect(pinsPanel).toHaveCount(0);
      expect(note.id).toBeTruthy();

      // 4. Join approval & Request to join from Browse spaces (HAT-80).
      await bob.goto(origin + "/#/chat/browse");
      const platformRow = bob.locator(".ch-rows li").filter({ hasText: "Platform" });
      await expect(platformRow.getByRole("button", { name: "Request to join" })).toBeVisible();
      await platformRow.getByRole("button", { name: "Request to join" }).click();
      await expect(platformRow.getByText("Request sent")).toBeVisible();

      // Grace (non-manager) does NOT see Space governance in About this agent.
      await grace.goto(href);
      await grace.getByRole("button", { name: /^Mochi, this space’s agent/ }).click();
      const graceAbout = grace.getByRole("dialog", { name: "About this agent" });
      await expect(graceAbout.getByRole("region", { name: "Space governance" })).toHaveCount(0);
      await graceAbout.getByRole("button", { name: "Close" }).click();

      // Ada (manager) sees Bob's join request with directory advice ("Engineering") and approves it.
      await page.getByRole("button", { name: /^Mochi, this space’s agent/ }).click();
      const govDialog = page.getByRole("dialog", { name: "About this agent" });
      const gov = govDialog.getByRole("region", { name: "Space governance" });
      await expect(gov).toBeVisible();
      const joinItem = gov.locator('.ch-governance-item[data-kind="join"]');
      await expect(joinItem).toContainText("Join request from Bob Kahn");
      await expect(joinItem).toContainText("Engineering");
      const approveBtn = joinItem.getByRole("button", { name: "Approve" });
      const approveBox = await approveBtn.boundingBox();
      if (viewport.width <= 600) expect((approveBox?.height ?? 0)).toBeGreaterThanOrEqual(48);
      await approveBtn.click();
      await expect(joinItem).toHaveCount(0);
      await govDialog.getByRole("button", { name: "Close" }).click();

      // 5. Private rule violation flag (HAT-82): Grace posts a promotional message; nothing posted publicly; Ada sees private flag & acknowledges.
      await call(grace, "chat.message.send", { conversation: space.id, text: "Buy now! Check out our unsolicited vendor promotions!" });
      await page.getByRole("button", { name: /^Mochi, this space’s agent/ }).click();
      const flagDialog = page.getByRole("dialog", { name: "About this agent" });
      const flagItem = flagDialog.locator('.ch-governance-item[data-state="open"]');
      await expect(flagItem).toBeVisible({ timeout: 15_000 });
      await expect(flagItem).toContainText("No vendor promotions");
      await expect(flagItem).toContainText("unsolicited vendor promotions");
      await flagItem.getByRole("button", { name: "Acknowledge" }).click();
      await expect(flagItem).toHaveCount(0);

      // 6. Inactive member scan & in-person manager removal (AGH-226, AGH-227).
      await command({ backdate: { conversation: space.id, user: "bob", days: 120 } });
      await flagDialog.getByRole("button", { name: "Scan for inactive members" }).click();
      const inactiveItem = flagDialog.locator('.ch-governance-item[data-state="proposed"]');
      await expect(inactiveItem).toBeVisible({ timeout: 15_000 });
      await expect(inactiveItem).toContainText("Bob Kahn");
      await inactiveItem.getByRole("button", { name: "Remove member" }).click();
      await expect(inactiveItem).toHaveCount(0);
      await flagDialog.getByRole("button", { name: "Close" }).click();

      expect(pinsBtnBox?.width).toBe(40);
      expect(pinsBtnBox?.height).toBe(40);
      expect((pinsPanelBox?.width ?? 0)).toBeGreaterThanOrEqual(viewport.width <= 600 ? 380 : 350);
    } finally {
      await Promise.all([bob.close(), grace.close(), owner.close()]);
    }
  });
}
