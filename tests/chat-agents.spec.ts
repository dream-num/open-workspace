import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { FlowDiscover } from "../modules/automation/contracts/ai.ts";
import { chatRoute, type ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * Chat drawer Agents section, borderless personal agent faces, borderless round composite badges for organization
 * agents, and hover-gated celebration ribbons on live agent faces (docs/ui/chat.md).
 */

let origin: string;
let directory: string;
let child: ChildProcess;
let exited: Promise<unknown>;
let sessions: Record<string, string>;

const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.setTimeout(240_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-chat-agents-"));
  child = fork(resolve("tests/support/chat-apps-server.ts"), [directory], {
    execArgv: ["--experimental-strip-types", "--no-warnings"],
  });
  exited = once(child, "exit");
  const [ready] = await Promise.race([
    once(child, "message"),
    exited.then(() => { throw new Error("Chat fixture exited before listening"); }),
  ]);
  ({ origin, sessions } = ready as { origin: string; sessions: Record<string, string> });
});

test.afterEach(async () => {
  if (child?.connected) child.send("stop");
  await exited;
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function command(input: object | string) {
  const answer = once(child, "message");
  child.send(input);
  const [body] = await answer;
  expect((body as { error?: string }).error).toBeUndefined();
  return body;
}

async function call<T>(page: Page, name: string, data: object): Promise<T> {
  const response = await page.request.post(api(name), { data, headers: { origin } });
  if (!response.ok()) throw new Error(name + " " + response.status() + " " + (await response.json()).message);
  return response.json();
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`Chat Agents section, borderless faces, round org badge, and hover-only ribbons at ${viewport.width}x${viewport.height}`, async ({ browser, page }) => {
    const admin = await browser.newPage({ viewport });
    const shotsDir = process.env.CHAT_AGENTS_SHOTS;
    try {
      await page.setViewportSize(viewport);
      for (const [tab, id] of [[admin, "owner"], [page, "ada"]] as const) {
        await tab.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }

      // Configure a stubbed chat model and enable copilot.assistant so Ada's private agent completes a real turn ("done").
      await command({ draftAnnouncement: "Hello from Sage." });
      const listed = await call<{
        defaults: { kind: string; model?: object }[];
        features: { id: string; version: number; uses: { id: string; kind: string; enabled: boolean }[] }[];
      }>(admin, "models.feature.list", {});
      const copilotFeature = listed.features.find((feature) => feature.id === "copilot.assistant");
      const chatDefault = listed.defaults.find((entry) => entry.kind === "chat")?.model;
      if (!copilotFeature || !chatDefault) throw new Error("Expected copilot.assistant feature and chat default model");
      await call(admin, "models.feature.enable", {
        feature: copilotFeature.id,
        expectedVersion: copilotFeature.version,
        uses: copilotFeature.uses.filter((use) => use.enabled).map((use) => ({ use: use.id, model: chatDefault })),
      });

      // Set up an internal space and an organization agent ("Atlas") configured for chat.agent.home.
      const room = await call<ConversationView>(admin, "chat.conversation.create", {
        kind: "space",
        name: "Product briefing",
        people: ["ada", "grace"],
      });
      const { account } = await call<{ account: { id: string; version: number } }>(admin, "identity.serviceaccount.create", {
        name: "Atlas",
        purpose: "Answer product briefing questions",
        responsible: "owner",
      });
      await call(admin, "identity.serviceaccount.update", {
        id: account.id,
        name: "Atlas",
        expectedVersion: account.version,
        agentProfile: {
          face: { shape: "rocket", color: "#0b57d0", eyes: "#ffffff" },
          persona: "warm",
          homeSpace: room.id,
        },
      });
      await call(admin, "chat.announcement.publisher", { account: account.id, conversation: room.id, enabled: true });
      const catalog = await call<FlowDiscover>(admin, "automation.template.list", {});
      const definition = catalog.templates.find((entry) => entry.id === "addressed-announcement")?.definition;
      const publication = definition?.do[1]?.announcement;
      if (!definition || !publication || !("call" in publication)) {
        throw new Error("The addressed announcement template must include the publication step.");
      }
      publication.with = { ...publication.with, conversation: room.id };
      const flow = await call<{ id: string; draftRevision: number }>(admin, "automation.flow.create", { definition });
      await call(admin, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision, serviceAccount: account.id });

      // Ensure Ada's personal agent exists with a distinct name and shape.
      const myAgent = await call<{ id: string; version: number; name: string }>(page, "copilot.agent.get", {});
      await call(page, "copilot.agent.update", {
        name: "Sage",
        face: { shape: "star", color: "#ea580c", eyes: "#111827" },
        expectedVersion: myAgent.version,
      });

      const homeEntries = await call<{ spaces: { conversation: string; address: string; name: string; space: string }[] }>(page, "chat.agent.home", {});
      expect(homeEntries.spaces).toEqual([
        expect.objectContaining({ conversation: room.id, name: "Atlas", space: "Product briefing" }),
      ]);
      const atlasAddress = homeEntries.spaces[0]!.address;

      await page.goto(`${origin}/#/chat`);
      if (viewport.width < 900) {
        await page.getByRole("button", { name: "Main menu" }).click();
      }
      const nav = page.getByRole("navigation", { name: "Chat", exact: true });
      await expect(nav).toBeVisible();

      // 1. Agents section sits between shortcuts and Direct messages.
      const agentsSection = nav.locator('section[data-section="agents"]');
      const directSection = nav.locator('section[data-section="direct"]');
      await expect(agentsSection).toBeVisible();
      await expect(directSection).toBeVisible();
      const orderOk = await nav.evaluate((el) => {
        const agents = el.querySelector('section[data-section="agents"]');
        const direct = el.querySelector('section[data-section="direct"]');
        return Boolean(agents && direct && (agents.compareDocumentPosition(direct) & Node.DOCUMENT_POSITION_FOLLOWING));
      });
      expect(orderOk).toBe(true);

      // 2. Personal agent row is first in Agents (not duplicated in Direct messages), with bare borderless 24px face.
      const personalRow = agentsSection.locator('a[data-agent="personal"]');
      await expect(personalRow).toBeVisible();
      await expect(personalRow).toHaveAttribute("href", "#/chat/agent");
      await expect(personalRow).toContainText("Sage");
      await expect(directSection.locator('a[href="#/chat/agent"]')).toHaveCount(0);
      await expect(personalRow.locator(".product-icon")).toHaveCount(0);

      const personalFace = personalRow.locator(".ch-agent-face .cp-face");
      await expect(personalFace).toBeVisible();
      await expect(personalFace).toHaveAttribute("data-shape", "star");
      await expect(personalFace).toHaveAttribute("data-ribbons", "off");
      const personalBox = await personalFace.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        const wrapStyle = getComputedStyle(el.parentElement!);
        return {
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          bg: style.backgroundColor,
          border: style.borderTopWidth,
          shadow: style.boxShadow,
          wrapBg: wrapStyle.backgroundColor,
          wrapBorder: wrapStyle.borderTopWidth,
        };
      });
      expect(personalBox).toEqual({
        width: 24,
        height: 24,
        bg: "rgba(0, 0, 0, 0)",
        border: "0px",
        shadow: "none",
        wrapBg: "rgba(0, 0, 0, 0)",
        wrapBorder: "0px",
      });

      // 3. Organization agent row follows personal agent, with borderless round composite badge (14px on 24px).
      const orgRow = agentsSection.locator('a[data-agent="organization"]');
      await expect(orgRow).toBeVisible();
      await expect(orgRow).toHaveAttribute("href", `#${chatRoute({ conversation: room.id, ask: atlasAddress })}`);
      await expect(orgRow).toContainText("Atlas");
      await expect(orgRow).toContainText("Product briefing");

      const orgAvatar = orgRow.locator('[data-testid="agent-avatar"][data-composite="true"]');
      await expect(orgAvatar).toHaveAttribute("data-owner-kind", "organization");
      const orgBadge = orgAvatar.locator('[data-testid="agent-avatar-badge"]');
      await expect(orgBadge).toBeVisible();
      await expect(orgBadge.locator(".cp-face")).toHaveAttribute("data-shape", "rocket");
      const orgBadgeMetrics = await orgBadge.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        const avatarRect = el.parentElement!.getBoundingClientRect();
        return {
          avatarW: Math.round(avatarRect.width),
          avatarH: Math.round(avatarRect.height),
          badgeW: Math.round(rect.width),
          badgeH: Math.round(rect.height),
          borderWidth: style.borderTopWidth,
          radius: style.borderTopLeftRadius,
          overflow: style.overflow,
        };
      });
      expect(orgBadgeMetrics).toEqual({
        avatarW: 24,
        avatarH: 24,
        badgeW: 14,
        badgeH: 14,
        borderWidth: "0px",
        radius: "50%",
        overflow: "hidden",
      });

      if (shotsDir && viewport.width === 1440) {
        await agentsSection.screenshot({ path: join(shotsDir, "after-drawer-agents.png") });
        await nav.screenshot({ path: join(shotsDir, "after-drawer-full.png") });
      }

      // 4. Collapsing Agents persists across reloads and expands back cleanly.
      const toggle = agentsSection.locator(".ch-section-toggle");
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await toggle.click();
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(personalRow).toHaveCount(0);
      await expect(orgRow).toHaveCount(0);

      await page.reload();
      if (viewport.width < 900) {
        await page.getByRole("button", { name: "Main menu" }).click();
      }
      await expect(nav.locator('section[data-section="agents"] .ch-section-toggle')).toHaveAttribute("aria-expanded", "false");
      await nav.locator('section[data-section="agents"] .ch-section-toggle').click();
      await expect(nav.locator('section[data-section="agents"] a[data-agent="organization"]')).toBeVisible();

      // 5. Clicking the organization agent row opens its space with Atlas preselected to ask.
      await nav.locator('section[data-section="agents"] a[data-agent="organization"]').click();
      const askDialog = page.getByRole("dialog", { name: "Ask Atlas about shared files" });
      await expect(askDialog).toBeVisible({ timeout: 15_000 });
      await askDialog.getByRole("button", { name: "Close", exact: true }).click();
      await expect(askDialog).toHaveCount(0);

      // 6. Open personal agent private conversation (#/chat/agent), send a turn so it reaches "done",
      //    and verify header face keeps ribbons OFF by default and turns them ON only while hovered.
      await page.goto(`${origin}/#/chat/agent`);
      const headerFace = page.locator(".cp-agent-heading .cp-face");
      await expect(headerFace).toBeVisible({ timeout: 15_000 });
      await expect(headerFace).toHaveAttribute("data-ribbons", "off");

      const composer = page.locator(".cp-composer textarea");
      await expect(composer).toBeEnabled({ timeout: 15_000 });
      await composer.fill("Say hello");
      await composer.press("Enter");
      await expect(headerFace).toHaveAttribute("data-state", "done", { timeout: 25_000 });
      await expect(headerFace).toHaveAttribute("data-ribbons", "off");

      const headerFaceBox = await headerFace.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return { width: Math.round(rect.width), height: Math.round(rect.height) };
      });
      expect(headerFaceBox).toEqual({ width: 32, height: 32 });

      if (shotsDir && viewport.width === 1440) {
        await page.locator(".cp-agent-heading").screenshot({ path: join(shotsDir, "after-agent-heading-rest.png") });
        await page.screenshot({ path: join(shotsDir, "after-agent-conversation.png") });
      }

      if (viewport.width >= 900) {
        await headerFace.hover();
        await expect(headerFace).toHaveAttribute("data-ribbons", "on");
        if (shotsDir) {
          await page.waitForTimeout(900);
          await page.locator(".cp-agent-heading").screenshot({ path: join(shotsDir, "after-agent-heading-hover.png") });
        }
        await page.mouse.move(viewport.width - 10, viewport.height - 10);
        await expect(headerFace).toHaveAttribute("data-ribbons", "off");

        // Under prefers-reduced-motion: reduce, hover never turns ribbons on.
        await page.emulateMedia({ reducedMotion: "reduce" });
        await headerFace.hover();
        await expect(headerFace).toHaveAttribute("data-ribbons", "off");
        await page.emulateMedia({ reducedMotion: "no-preference" });
      }

      // 7. No horizontal overflow at this viewport.
      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }));
      expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);
    } finally {
      await admin.close();
    }
  });
}
