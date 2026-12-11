import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import type { ChatMessage, ConversationView } from "../modules/chat/contracts/index.ts";

/*
 * AGV1 (#1256): Composite agent avatars across Chat (personal agent + organization agent) and live Admin Brand mark switch,
 * verified at desktop (1440x900) and mobile (390x844) viewports.
 */

function png(width: number, height: number, [red, green, blue]: [number, number, number] = [11, 92, 74]): Buffer {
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
  directory = await mkdtemp(join(tmpdir(), "workspace-agent-avatar-"));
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
  if (!response.ok()) throw new Error(name + " " + response.status() + " " + (await response.json()).message);
  return response.json();
}

for (const viewport of [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`AGV1: composite agent avatars render for personal & organization agents and update live with Admin Brand mark at ${viewport.width}x${viewport.height}`, async ({
    browser,
    page,
  }) => {
    const ownerPage = await browser.newPage({ viewport });
    const gracePage = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [
        [page, "ada"],
        [ownerPage, "owner"],
        [gracePage, "grace"],
      ] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }

      // 1. Personal space agent: appoint Ada's personal agent Mochi, mention it, verify composite avatar in thread & About dialog.
      const personalSpace = await call<ConversationView>(page, "chat.conversation.create", {
        kind: "space",
        name: "Engineering",
        people: ["grace"],
      });
      await call(page, "chat.agent.appoint", { conversation: personalSpace.id, duties: ["answering"] });
      const personalAsk = await call<ChatMessage>(gracePage, "chat.message.send", {
        conversation: personalSpace.id,
        text: "@Mochi what is the refund window?",
        mentions: [
          {
            ref: { kind: "agent", id: "agent-ada", resource: { workspace: "default", type: "chat.conversation", id: personalSpace.id } },
            start: 0,
            length: 6,
          },
        ],
      });

      await gracePage.goto(`${origin}/#/chat/c/${personalSpace.id}/t/${personalAsk.id}`);
      const personalThread = gracePage.locator(".ch-thread");
      const personalMsg = personalThread.locator(".ch-message").filter({ hasText: "The refund window is 30 days" });
      await expect(personalMsg).toBeVisible({ timeout: 30_000 });

      const personalAvatar = personalMsg.locator('[data-testid="agent-avatar"][data-composite="true"]');
      await expect(personalAvatar).toBeVisible();
      await expect(personalAvatar).toHaveAttribute("data-owner-kind", "person");
      await expect(personalAvatar.locator(".ow-agent-avatar-owner")).toHaveAttribute("data-initial", "A");
      await expect(personalAvatar.locator('[data-testid="agent-avatar-badge"]')).toBeVisible();
      await expect(personalMsg.locator('[data-testid="chat-ai-badge"]')).toHaveText("AI");

      // 2. Organization space agent: initially renders organization initial tile, then switches live to Admin Brand mark image.
      const createdAccount = await call<{ account: { id: string; name: string } }>(ownerPage, "identity.serviceaccount.create", {
        name: "Atlas",
        responsible: "owner",
        purpose: "Organization helper",
      });
      const orgSpace = await call<ConversationView>(ownerPage, "chat.conversation.create", {
        kind: "space",
        name: "Company Announcements",
        people: ["grace"],
      });
      await call(ownerPage, "chat.announcement.publisher", {
        conversation: orgSpace.id,
        account: createdAccount.account.id,
        enabled: true,
      });
      await call(ownerPage, "chat.agent.appoint", {
        conversation: orgSpace.id,
        agent: createdAccount.account.id,
        duties: ["answering"],
      });

      const orgAsk = await call<ChatMessage>(gracePage, "chat.message.send", {
        conversation: orgSpace.id,
        text: "@Atlas what is the refund window?",
        mentions: [
          {
            ref: {
              kind: "agent",
              id: createdAccount.account.id,
              resource: { workspace: "default", type: "chat.conversation", id: orgSpace.id },
            },
            start: 0,
            length: 6,
          },
        ],
      });

      await ownerPage.goto(`${origin}/#/chat/c/${orgSpace.id}/t/${orgAsk.id}`);
      const ownerOrgMsg = ownerPage.locator(".ch-thread .ch-message").filter({ hasText: "The refund window is 30 days" });
      await expect(ownerOrgMsg).toBeVisible({ timeout: 30_000 });

      const ownerOrgAvatar = ownerOrgMsg.locator('[data-testid="agent-avatar"][data-composite="true"]');
      await expect(ownerOrgAvatar).toBeVisible();
      await expect(ownerOrgAvatar).toHaveAttribute("data-owner-kind", "organization");
      const ownerOrgBadge = ownerOrgAvatar.locator('[data-testid="agent-avatar-badge"]');
      await expect(ownerOrgBadge).toBeVisible();
      const badgeStyle = await ownerOrgBadge.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return { width: Math.round(rect.width), height: Math.round(rect.height), border: style.borderTopWidth, radius: style.borderTopLeftRadius };
      });
      expect(badgeStyle).toEqual({ width: 16, height: 16, border: "0px", radius: "50%" });
      await expect(ownerOrgAvatar.locator("img.ow-agent-avatar-img")).toHaveCount(0);

      // Upload a square organization mark via Admin Brand capability; the open Chat thread switches live without reload!
      const markBase64 = png(48, 48, [122, 31, 162]).toString("base64");
      const uploaded = await call<{ brand: { mark?: { url: string } | null } }>(ownerPage, "admin.brand.image.set", {
        slot: "mark",
        content: markBase64,
        expectedVersion: 0,
      });
      expect(uploaded.brand.mark?.url).toMatch(/^\/workspace-api\/brand\/images\/[0-9a-f]{64}\.png$/);

      const liveMarkImg = ownerOrgAvatar.locator("img.ow-agent-avatar-img");
      await expect(liveMarkImg).toBeVisible({ timeout: 15_000 });
      await expect(liveMarkImg).toHaveAttribute("src", uploaded.brand.mark!.url);
      await expect.poll(() => liveMarkImg.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(48);

      // A regular member opening the org space thread also sees the organization brand mark on the composite avatar.
      await gracePage.goto(`${origin}/#/chat/c/${orgSpace.id}/t/${orgAsk.id}`);
      await gracePage.reload();
      const graceOrgMsg = gracePage.locator(".ch-thread .ch-message").filter({ hasText: "The refund window is 30 days" });
      await expect(graceOrgMsg).toBeVisible({ timeout: 30_000 });
      const graceOrgAvatar = graceOrgMsg.locator('[data-testid="agent-avatar"][data-composite="true"]');
      await expect(graceOrgAvatar).toHaveAttribute("data-owner-kind", "organization");
      await expect(graceOrgAvatar.locator("img.ow-agent-avatar-img")).toHaveAttribute("src", uploaded.brand.mark!.url);
      // Without Copilot or a configured home organization agent, Grace sees no empty Agents section or blank Agent row.
      await expect(gracePage.locator('section[data-section="agents"]')).toHaveCount(0);
      await expect(gracePage.locator('a[href="#/chat/agent"]')).toHaveCount(0);
    } finally {
      await ownerPage.close();
      await gracePage.close();
    }
  });
}
