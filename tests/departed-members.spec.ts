import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import type { ChatMessage, ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * OFF2 (#1258; OFF-006, OFF-007, OFF-008): Departed PersonCards, read-only historical 1v1 chat,
 * `organization.departed.showAvatar` privacy toggle, and personal agent card departed-owner link,
 * verified at desktop (1440x900) and mobile (390x844) viewports.
 */

function png(width: number, height: number, [red, green, blue]: [number, number, number] = [30, 110, 180]): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body));
    return Buffer.concat([head, body, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([red, green, blue]))]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

let origin: string;
let directory: string;
let child: ChildProcess;
let exited: Promise<unknown>;
let sessions: Record<string, string>;

const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.setTimeout(240_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-departed-members-"));
  child = fork(resolve("tests/support/chat-space-agent-server.ts"), [directory], {
    execArgv: ["--experimental-strip-types", "--no-warnings"],
  });
  exited = once(child, "exit");
  const [ready] = await Promise.race([
    once(child, "message"),
    exited.then(() => {
      throw new Error("The space agent server exited before listening");
    }),
  ]);
  ({ origin, sessions } = ready as { origin: string; sessions: Record<string, string> });
});

test.afterEach(async () => {
  if (child?.connected) child.send("stop");
  await exited;
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function call<T>(page: Page, name: string, data: object): Promise<T> {
  const response = await page.request.post(api(name), { data, headers: { origin } });
  if (!response.ok()) throw new Error(name + " " + response.status() + " " + (await response.text()));
  return response.json();
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`OFF2: departed PersonCard, read-only historical 1v1 DM, showAvatar toggle, and agent owner link at ${viewport.width}x${viewport.height}`, async ({
    browser,
    page,
  }) => {
    const ownerPage = await browser.newPage({ viewport });
    const gracePage = await browser.newPage({ viewport });
    const bobPage = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [
        [page, "ada"],
        [ownerPage, "owner"],
        [gracePage, "grace"],
        [bobPage, "bob"],
      ] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }

      // 1. Seed Ada's custom avatar photo & title before departure.
      await call(page, "identity.account.avatar.set", {
        mediaType: "image/png",
        dataBase64: png(64, 64).toString("base64"),
      });
      await call(ownerPage, "organization.member.profile.update", {
        userId: "ada",
        title: "Lead Architect",
      });

      // 2. Grace and Ada have an existing 1v1 DM with history; Bob has NO 1v1 DM with Ada.
      const dm = await call<ConversationView>(gracePage, "chat.conversation.create", {
        kind: "direct",
        people: ["ada"],
      });
      await call<ChatMessage>(gracePage, "chat.message.send", {
        conversation: dm.id,
        text: "Hey Ada, archiving Q4 docs.",
      });
      await call<ChatMessage>(page, "chat.message.send", {
        conversation: dm.id,
        text: "Thanks Grace, all set!",
      });

      // 3. Shared space where Ada posts AND Ada's personal agent Mochi replies to a mention.
      const space = await call<ConversationView>(page, "chat.conversation.create", {
        kind: "space",
        name: "Core Engineering",
        people: ["grace", "bob"],
      });
      await call<ChatMessage>(page, "chat.message.send", {
        conversation: space.id,
        text: "Release checklist is ready.",
      });
      await call(page, "chat.agent.appoint", { conversation: space.id, duties: ["answering"] });
      const askMsg = await call<ChatMessage>(gracePage, "chat.message.send", {
        conversation: space.id,
        text: "@Mochi what is the refund window?",
        mentions: [
          {
            ref: { kind: "agent", id: "agent-ada", resource: { workspace: "default", type: "chat.conversation", id: space.id } },
            start: 0,
            length: 6,
          },
        ],
      });

      // Wait until Mochi posts its reply before offboarding Ada.
      await expect
        .poll(async () => {
          const threadPage = await call<{ messages: ChatMessage[] }>(gracePage, "chat.message.list", {
            conversation: space.id,
            thread: askMsg.id,
          });
          return threadPage.messages.some((m) => m.text.includes("The refund window is 30 days"));
        }, { timeout: 30_000 })
        .toBe(true);

      // 4. Owner offboards Ada and verifies Ada appears in Admin › Directory › Users › Former members.
      await call(ownerPage, "organization.member.offboard", { userId: "ada", reason: "Moved on" });
      await ownerPage.goto(`${origin}/#/admin/p/organization.users`);
      const formerTab = ownerPage.getByRole("tab", { name: /Former members/i });
      await expect(formerTab).toBeVisible({ timeout: 20_000 });
      await formerTab.click();
      await expect(ownerPage.getByText("Ada Lovelace")).toBeVisible({ timeout: 15_000 });

      // 5. Grace opens the shared Space and clicks departed Ada's name to inspect PersonCard.
      await gracePage.goto(`${origin}/#/chat/c/${space.id}`);
      const adaMsg = gracePage.locator(".ch-message").filter({ hasText: "Release checklist is ready." });
      await expect(adaMsg).toBeVisible({ timeout: 20_000 });
      await expect(adaMsg.locator("img.ch-avatar.departed")).toBeVisible();

      await adaMsg.locator(".ch-name .pc-trigger").click();
      const popup = gracePage.locator(".pc-popup");
      await expect(popup).toBeVisible();
      await expect(popup.locator('[data-testid="person-card-status"]')).toHaveText("Former member");
      await expect(popup.locator("img.pp-avatar.pp-avatar-departed")).toBeVisible();
      await expect(popup.locator('[data-testid="person-card-departed-date"]')).toContainText("Departed");
      await expect(popup.getByText("Lead Architect")).toBeVisible();
      await expect(popup.locator('[data-action-id="chat.message"]')).toHaveCount(0);

      // Grace had a prior DM with Ada, so "View chat history" appears and opens the read-only 1v1 DM.
      const viewHistoryBtn = popup.locator('[data-action-id="chat.history"]');
      await expect(viewHistoryBtn).toBeVisible({ timeout: 10_000 });
      await expect(viewHistoryBtn).toHaveAccessibleName("View chat history");
      await viewHistoryBtn.click();

      await expect(gracePage).toHaveURL(new RegExp(`#/chat/c/${dm.id}`));
      await expect(gracePage.locator('[data-testid="chat-peer-departed-badge"]')).toHaveText("Former member");
      await expect(gracePage.locator(".ch-message").filter({ hasText: "Hey Ada, archiving Q4 docs." })).toBeVisible({ timeout: 15_000 });
      await expect(gracePage.locator(".ch-message").filter({ hasText: "Thanks Grace, all set!" })).toBeVisible();
      const readonlyBanner = gracePage.locator('[data-testid="chat-departed-readonly-banner"]');
      await expect(readonlyBanner).toBeVisible();
      await expect(readonlyBanner).toContainText("Ada Lovelace has left the organization");
      await expect(gracePage.locator(".ch-composer textarea")).toHaveCount(0);

      // 6. Bob (who had NO prior 1v1 DM with Ada) opens Ada's PersonCard and sees NO "View chat history" and NO "Message".
      await bobPage.goto(`${origin}/#/chat/c/${space.id}`);
      const bobAdaMsg = bobPage.locator(".ch-message").filter({ hasText: "Release checklist is ready." });
      await expect(bobAdaMsg).toBeVisible({ timeout: 20_000 });
      await bobAdaMsg.locator(".ch-name .pc-trigger").click();
      const bobPopup = bobPage.locator(".pc-popup");
      await expect(bobPopup).toBeVisible();
      await expect(bobPopup.locator('[data-testid="person-card-status"]')).toHaveText("Former member");
      await expect(bobPopup.locator('[data-action-id="chat.message"]')).toHaveCount(0);
      // Allow the async chat.direct.find check to settle and confirm "View chat history" does NOT appear.
      await bobPage.waitForTimeout(500);
      await expect(bobPopup.locator('[data-action-id="chat.history"]')).toHaveCount(0);

      // 7. Personal agent belonging to departed Ada: grayscale owner avatar + AgentFace badge + clickable owner link -> Ada's departed card.
      await gracePage.goto(`${origin}/#/chat/c/${space.id}/t/${askMsg.id}`);
      const threadPanel = gracePage.locator(".ch-thread");
      const mochiMsg = threadPanel.locator(".ch-message").filter({ hasText: "The refund window is 30 days" });
      await expect(mochiMsg).toBeVisible({ timeout: 20_000 });

      const mochiAvatar = mochiMsg.locator('[data-testid="agent-avatar"][data-composite="true"]');
      await expect(mochiAvatar).toBeVisible();
      await expect(mochiAvatar).toHaveAttribute("data-owner-kind", "person");
      await expect(mochiAvatar).toHaveAttribute("data-owner-state", "departed");
      await expect(mochiAvatar.locator(".ow-agent-avatar-owner.ow-agent-avatar-departed img.ow-agent-avatar-img")).toBeVisible();
      await expect(mochiAvatar.locator('[data-testid="agent-avatar-badge"]')).toBeVisible();

      await mochiMsg.locator(".ch-name .pc-trigger").click();
      const agentPopup = gracePage.locator(".pc-popup");
      await expect(agentPopup).toBeVisible();
      const ownerLink = agentPopup.locator('[data-testid="agent-owner-link"]');
      await expect(ownerLink).toBeVisible();
      await expect(ownerLink).toHaveText("Ada Lovelace");
      await ownerLink.click();

      // Clicking the owner link switches the card to Ada's departed PersonCard with "View chat history".
      await expect(agentPopup.locator('[data-testid="person-card-status"]')).toHaveText("Former member");
      await expect(agentPopup.locator('[data-action-id="chat.history"]')).toBeVisible({ timeout: 10_000 });

      // 8. Turning off `organization.departed.showAvatar` hides Ada's photo and falls back to grayscale initials everywhere.
      const toggle = ownerPage.locator(".og-former-toggle input[type='checkbox']");
      await expect(toggle).toBeChecked();
      await toggle.uncheck();
      await expect(toggle).not.toBeChecked();

      await gracePage.reload();
      const mochiMsgNoPhoto = gracePage.locator(".ch-thread .ch-message").filter({ hasText: "The refund window is 30 days" });
      await expect(mochiMsgNoPhoto).toBeVisible({ timeout: 20_000 });
      const mochiAvatarNoPhoto = mochiMsgNoPhoto.locator('[data-testid="agent-avatar"][data-composite="true"]');
      await expect(mochiAvatarNoPhoto.locator("img.ow-agent-avatar-img")).toHaveCount(0);
      await expect(mochiAvatarNoPhoto.locator(".ow-agent-avatar-owner.ow-agent-avatar-departed")).toHaveAttribute("data-initial", "A");

      await gracePage.goto(`${origin}/#/chat/c/${space.id}`);
      const adaMsgNoPhoto = gracePage.locator(".ch-message").filter({ hasText: "Release checklist is ready." });
      await expect(adaMsgNoPhoto).toBeVisible({ timeout: 20_000 });
      await expect(adaMsgNoPhoto.locator("img.ch-avatar")).toHaveCount(0);
      await expect(adaMsgNoPhoto.locator("span.ch-avatar.departed")).toHaveText("A");
    } finally {
      await ownerPage.close();
      await gracePage.close();
      await bobPage.close();
    }
  });
}
