import { expect, test, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * Group & Space collage avatars and custom uploaded covers (docs/ui/chat.md):
 *   - Default collage across drawer (24px), header (32px), Home/Browse (40px), and cover dialog (56px)
 *   - Stable join-order member tiles across all participants
 *   - Custom PNG cover upload overrides collage everywhere, syncs live, serves authenticated with nosniff, blocks non-members
 *   - Group covers follow ownership, management and organization administration
 *   - Space cover editing inside Space settings + Browse Spaces preview
 *   - HTTP & MCP capability parity (`chat_conversation_avatar_set` / `chat_conversation_avatar_clear`)
 *   - Mobile (390x844) layout, zero horizontal overflow, >=44px touch targets
 */

interface Conversation {
  id: string;
  name: string;
  avatarUrl?: string;
  avatarPeople?: { id: string; name: string }[];
  may: { changeAvatar?: { allowed: boolean; why?: string; reason?: string } };
}

const idOf = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;
const chatNav = (page: Page) => page.getByRole("navigation", { name: "Chat" });

/** Minimal valid solid-color RGBA PNG with diagonal stripe for deterministic cover upload tests. */
function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const typeBuf = Buffer.from(type, "ascii");
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 4);
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      const px = row + 1 + x * 4;
      const accent = (x + y) % 16 < 4;
      raw[px] = accent ? Math.min(255, rgb[0] + 45) : rgb[0];
      raw[px + 1] = accent ? Math.min(255, rgb[1] + 45) : rgb[1];
      raw[px + 2] = accent ? Math.min(255, rgb[2] + 45) : rgb[2];
      raw[px + 3] = 255;
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

async function openConversation(page: Page, conversationId: string) {
  await visit(page, `#/chat/c/${conversationId}`);
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
}

let accounts: Page[];
let ids: Record<"hedy" | "ada" | "grace" | "katherine", string>;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(60_000);
  accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper", "Katherine Johnson");
  const [hedy, ada, grace, katherine] = accounts;
  ids = {
    hedy: await idOf(hedy),
    ada: await idOf(ada),
    grace: await idOf(grace),
    katherine: await idOf(katherine),
  };
});

test.afterAll(async () => {
  await closeAccounts(accounts ?? []);
});

test("the owner can delegate daily management, cancel a transfer and confirm a handover", async () => {
  const [hedy, ada, gracePage] = accounts;
  const group = await call<Conversation>(ada, "chat.conversation.create", { kind: "group", people: [ids.grace, ids.hedy] });
  try {
    await openConversation(ada, group.id);
    await ada.locator(".ch-conversation-head").getByRole("button", { name: "View members" }).click();
    await ada.getByRole("button", { name: "Manage members" }).click();
    const dialog = ada.getByRole("dialog", { name: /Members/ });
    const grace = dialog.getByRole("listitem").filter({ hasText: "Grace Hopper" });
    await grace.getByRole("button", { name: "Make manager" }).click();
    await expect(grace.getByRole("button", { name: "Remove as manager" })).toBeVisible();
    await grace.getByRole("button", { name: "Transfer ownership" }).click();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(grace.getByText("Owner", { exact: true })).toHaveCount(0);
    await grace.getByRole("button", { name: "Transfer ownership" }).click();
    await dialog.locator(".dialog-actions").getByRole("button", { name: "Transfer ownership" }).click();
    await expect(grace.getByText("Owner", { exact: true })).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Transfer ownership" })).toHaveCount(0);
    await ada.keyboard.press("Escape");
  } finally {
    for (const page of [ada, hedy, gracePage]) await call(page, "chat.conversation.leave", { conversation: group.id });
  }
});

test("group collage sizing, stable order, cover upload/restore, manager inheritance, org admin override, Space settings, MCP parity, and mobile layout", async () => {
  test.setTimeout(90_000);
  const [hedy, ada, grace, katherine] = accounts;
  const tag = Date.now().toString(36);
  const shotDir = process.env.CHAT_GROUP_AVATAR_SHOTS;
  if (shotDir) mkdirSync(shotDir, { recursive: true });
  const coverBlue = makeSolidPng(96, 96, [26, 115, 232]);
  const coverGreen = makeSolidPng(96, 96, [15, 157, 88]);
  const coverAmber = makeSolidPng(96, 96, [232, 113, 10]);
  const cleanupGroups: string[] = [];
  const cleanupSpaces: string[] = [];

  try {
  // 1. 4-member group (Ada creator + Grace, Katherine, Hedy) for collage geometry & org admin override.
  const fourGroup = await call<Conversation>(ada, "chat.conversation.create", {
    kind: "group",
    people: [ids.grace, ids.katherine, ids.hedy],
  });
  cleanupGroups.push(fourGroup.id);
  expect(fourGroup.avatarPeople?.length).toBe(4);
  const fourHref = `#/chat/c/${fourGroup.id}`;

  await ada.setViewportSize({ width: 1440, height: 900 });
  await openConversation(ada, fourGroup.id);
  const drawerAvatar = chatNav(ada).locator(`a[href="${fourHref}"] [data-testid="conversation-avatar"]`);
  await expect(drawerAvatar).toHaveAttribute("data-mode", "collage");
  await expect(drawerAvatar).toHaveAttribute("data-collage-count", "4");
  await expect(drawerAvatar).toHaveAttribute("data-avatar-size", "24");

  const headerAvatar = ada.locator(".ch-conversation > header [data-testid='conversation-avatar']");
  await expect(headerAvatar).toHaveAttribute("data-mode", "collage");
  await expect(headerAvatar).toHaveAttribute("data-collage-count", "4");
  await expect(headerAvatar).toHaveAttribute("data-avatar-size", "32");
  const adaPortraits = headerAvatar.locator("img.ch-collage-cell");
  await expect(adaPortraits).toHaveCount(4);
  const portraitOrder = await adaPortraits.evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute("src")));

  // Verify Grace sees the exact same join-order member tiles in the collage.
  await openConversation(grace, fourGroup.id);
  const graceHeaderAvatar = grace.locator(".ch-conversation > header [data-testid='conversation-avatar']");
  await expect(graceHeaderAvatar).toHaveAttribute("data-mode", "collage");
  await expect(graceHeaderAvatar).toHaveAttribute("data-collage-count", "4");
  const gracePortraits = graceHeaderAvatar.locator("img.ch-collage-cell");
  await expect(gracePortraits).toHaveCount(4);
  expect(await gracePortraits.evaluateAll((tiles) => tiles.map((tile) => tile.getAttribute("src")))).toEqual(portraitOrder);

  // Verify Home row renders 40px collage with 4 members.
  await visit(ada, "#/chat");
  const homeAvatar = ada.getByRole("region", { name: "Home" }).locator(`a[href="${fourHref}?pane=home"] [data-testid="conversation-avatar"]`);
  await expect(homeAvatar).toHaveAttribute("data-mode", "collage");
  await expect(homeAvatar).toHaveAttribute("data-collage-count", "4");
  await expect(homeAvatar).toHaveAttribute("data-avatar-size", "40");
  if (shotDir) {
    await ada.screenshot({ path: join(shotDir, "01-home-collage-desktop.png") });
  }

  await openConversation(ada, fourGroup.id);
  if (shotDir) {
    await ada.screenshot({ path: join(shotDir, "02-group-header-collage-desktop.png") });
  }

  // 2. Ordinary member Grace sees "Change cover" disabled with localized refusal tooltip.
  await grace.locator(".ch-conversation > header").getByRole("button", { name: "More options" }).click();
  await grace.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
  const graceChangeBtn = grace.locator(".ch-manage-nav").getByRole("button", { name: "Change cover" });
  await expect(graceChangeBtn).toBeDisabled();
  await expect(graceChangeBtn).toHaveAttribute("title", /group manager|organization administrator/i);
  await grace.keyboard.press("Escape");

  // 3. Creator Ada opens Change cover dialog via header avatar button and uploads a custom PNG cover.
  await ada.locator(".ch-conversation > header button.ch-avatar-trigger").click();
  const coverDialog = ada.getByRole("dialog", { name: "Conversation cover" });
  await expect(coverDialog).toBeVisible();
  const dialogPreview = coverDialog.locator("[data-testid='conversation-avatar']");
  await expect(dialogPreview).toHaveAttribute("data-mode", "collage");
  await expect(dialogPreview).toHaveAttribute("data-avatar-size", "56");
  if (shotDir) {
    await ada.screenshot({ path: join(shotDir, "03-cover-dialog-collage.png") });
  }

  await coverDialog.locator("[data-testid='conversation-cover-input']").setInputFiles({
    name: "team-cover.png",
    mimeType: "image/png",
    buffer: coverBlue,
  });
  await expect(dialogPreview).toHaveAttribute("data-mode", "cover");
  if (shotDir) {
    await ada.screenshot({ path: join(shotDir, "04-cover-dialog-uploaded.png") });
  }
  await coverDialog.getByRole("button", { name: "Done" }).click();
  await expect(coverDialog).toHaveCount(0);

  // Header, drawer, timeline notice, and Grace's live page all reflect the custom cover.
  await expect(headerAvatar).toHaveAttribute("data-mode", "cover");
  await expect(drawerAvatar).toHaveAttribute("data-mode", "cover");
  await expect(ada.getByRole("log", { name: "Messages" })).toContainText("updated the cover");
  await expect(graceHeaderAvatar).toHaveAttribute("data-mode", "cover", { timeout: 10_000 });
  if (shotDir) {
    await ada.screenshot({ path: join(shotDir, "05-group-custom-cover-desktop.png") });
  }

  // 4. Organization admin (Hedy) can replace the group's cover even though she is not the creator.
  await openConversation(hedy, fourGroup.id);
  await hedy.locator(".ch-conversation > header button.ch-avatar-trigger").click();
  const hedyDialog = hedy.getByRole("dialog", { name: "Conversation cover" });
  await expect(hedyDialog).toBeVisible();
  await hedyDialog.locator("[data-testid='conversation-cover-input']").setInputFiles({
    name: "admin-cover.png",
    mimeType: "image/png",
    buffer: coverGreen,
  });
  await expect(hedyDialog.getByRole("button", { name: "Restore default collage" })).toBeVisible();
  await hedyDialog.getByRole("button", { name: "Done" }).click();

  // 5. 3-member group (Ada creator + Grace, Katherine; Hedy is OUTSIDE) for non-member 404 & creator-leave inheritance!
  const threeGroup = await call<Conversation>(ada, "chat.conversation.create", {
    kind: "group",
    people: [ids.grace, ids.katherine],
  });
  cleanupGroups.push(threeGroup.id);
  const threeWithCover = await call<Conversation>(ada, "chat.conversation.avatar.set", {
    conversation: threeGroup.id,
    content: coverBlue.toString("base64"),
  });
  expect(threeWithCover.avatarUrl).toBeTruthy();

  // Authenticated HTTP serving: member gets 200 image/png + nosniff; non-member Hedy gets 404.
  const memberRes = await ada.request.get(`${new URL(api("session")).origin}${threeWithCover.avatarUrl!}`);
  expect(memberRes.status()).toBe(200);
  expect(memberRes.headers()["content-type"]).toBe("image/png");
  expect(memberRes.headers()["x-content-type-options"]).toBe("nosniff");
  const outsiderRes = await hedy.request.get(`${new URL(api("session")).origin}${threeWithCover.avatarUrl!}`);
  expect(outsiderRes.status()).toBe(404);

  // With no appointed manager left, the first eligible member succeeds Ada and restores the collage.
  await call(ada, "chat.conversation.leave", { conversation: threeGroup.id });
  const graceView = await call<Conversation>(grace, "chat.conversation.get", { conversation: threeGroup.id });
  const katherineView = await call<Conversation>(katherine, "chat.conversation.get", { conversation: threeGroup.id });
  const inherited = graceView.may.changeAvatar?.allowed ? grace : katherine;
  const nonManager = graceView.may.changeAvatar?.allowed ? katherine : grace;
  expect(Boolean(graceView.may.changeAvatar?.allowed) !== Boolean(katherineView.may.changeAvatar?.allowed)).toBe(true);

  await openConversation(nonManager, threeGroup.id);
  await openConversation(inherited, threeGroup.id);
  await inherited.locator(".ch-conversation > header button.ch-avatar-trigger").click();
  const inheritedDialog = inherited.getByRole("dialog", { name: "Conversation cover" });
  await inheritedDialog.getByRole("button", { name: "Restore default collage" }).click();
  await expect(inheritedDialog.locator("[data-testid='conversation-avatar']")).toHaveAttribute("data-mode", "collage");
  await inheritedDialog.getByRole("button", { name: "Done" }).click();
  await expect(nonManager.locator(".ch-conversation > header [data-testid='conversation-avatar']")).toHaveAttribute("data-mode", "collage", { timeout: 10_000 });

  // 6. Discoverable Space (Ada + Grace + Hedy; Katherine is outside): Space settings upload, Browse Spaces preview, and MCP parity!
  const spaceName = `Design Squad ${tag} ${"InternationalLaunch".repeat(3)}`;
  const space = await call<Conversation>(ada, "chat.conversation.create", {
    kind: "space",
    name: spaceName,
    people: [ids.grace, ids.hedy],
    discoverable: true,
  });
  cleanupSpaces.push(space.id);
  await openConversation(ada, space.id);
  await ada.locator(".ch-conversation > header").getByRole("button", { name: "More options" }).click();
  await ada.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
  await ada.locator(".ch-manage-nav").getByRole("button", { name: "Change cover" }).click();
  const settingsDialog = ada.getByRole("dialog", { name: "Conversation cover" });
  await expect(settingsDialog).toBeVisible();
  await settingsDialog.locator("[data-testid='conversation-cover-input']").setInputFiles({
    name: "space-cover.png",
    mimeType: "image/png",
    buffer: coverAmber,
  });
  await expect(settingsDialog.locator("[data-testid='conversation-avatar']")).toHaveAttribute("data-mode", "cover");
  await settingsDialog.getByRole("button", { name: "Done" }).click();

  // Non-member Katherine browsing discoverable spaces sees the space's custom cover and can load the image.
  await visit(katherine, "#/chat/browse");
  const browseCard = katherine.getByRole("region", { name: "Browse spaces" }).locator("li.ch-row").filter({ hasText: spaceName }).first();
  await expect(browseCard).toBeVisible();
  const browseAvatar = browseCard.locator("[data-testid='conversation-avatar']");
  await expect(browseAvatar).toHaveAttribute("data-mode", "cover");
  await katherine.setViewportSize({ width: 320, height: 844 });
  const label = browseCard.locator(".ch-row-name > span").first();
  await expect(label).toHaveAttribute("title", spaceName);
  expect(await label.evaluate(node => node.scrollWidth > node.clientWidth)).toBe(true);
  expect(await browseCard.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  const spaceCoverSrc = await browseAvatar.locator("img").getAttribute("src");
  expect((await katherine.request.get(`${new URL(api("session")).origin}${spaceCoverSrc!}`)).status()).toBe(200);

  // MCP parity: tools/list advertises avatar set/clear and tools/call executes both against the space.
  const rpc = async (page: Page, method: string, params: object) => (await (await page.request.post(api("mcp?toolsets=chat"), {
    headers: { Accept: "application/json, text/event-stream" },
    data: { jsonrpc: "2.0", id: 1, method, params },
  })).json()).result;
  const tool = async (page: Page, name: string, input: object) => {
    const answer = await rpc(page, "tools/call", { name, arguments: input }) as { isError?: boolean; content: { text: string }[] };
    expect(answer.isError, answer.content[0].text).toBeFalsy();
    return JSON.parse(answer.content[0].text) as Conversation;
  };
  const mcpNames: string[] = [];
  for (let cursor: string | undefined, first = true; first || cursor; first = false) {
    const pageResult = await rpc(ada, "tools/list", cursor ? { cursor } : {}) as { tools: { name: string }[]; nextCursor?: string };
    mcpNames.push(...pageResult.tools.map((entry) => entry.name));
    cursor = pageResult.nextCursor;
  }
  expect(mcpNames).toEqual(expect.arrayContaining(["chat_conversation_avatar_set", "chat_conversation_avatar_clear"]));
  const mcpCleared = await tool(ada, "chat_conversation_avatar_clear", { conversation: space.id });
  expect(mcpCleared.avatarUrl).toBeUndefined();
  const mcpSet = await tool(ada, "chat_conversation_avatar_set", { conversation: space.id, content: coverBlue.toString("base64") });
  expect(mcpSet.avatarUrl).toBeTruthy();

  // 7. Mobile viewport (390x844): zero horizontal overflow and >=44px touch targets on cover controls.
  await ada.setViewportSize({ width: 390, height: 844 });
  await openConversation(ada, space.id);
  for (const width of [320, 390]) {
    await ada.setViewportSize({ width, height: 844 });
    const bar = ada.locator(".ch-bar-end").or(ada.getByTestId("slack-topbar"));
    await expect(bar).toBeVisible();
    expect(await bar.evaluate(node => node.clientHeight), `Chat toolbar at ${width}px`).toBeLessThanOrEqual(48);
    expect(await bar.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  }
  const mobileOverflow = await ada.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(mobileOverflow).toBe(false);
  await ada.locator(".ch-conversation > header button.ch-avatar-trigger").click();
  const mobileDialog = ada.getByRole("dialog", { name: "Conversation cover" });
  await expect(mobileDialog).toBeVisible();
  const btnBoxes = await mobileDialog.locator(".ch-cover-btn").evaluateAll((nodes) =>
    nodes.map((node) => Math.round(node.getBoundingClientRect().height)),
  );
  expect(btnBoxes.length).toBeGreaterThanOrEqual(2);
  for (const height of btnBoxes) expect(height).toBeGreaterThanOrEqual(44);
  if (shotDir) {
    await ada.screenshot({ path: join(shotDir, "06-mobile-cover-dialog.png") });
  }
  await mobileDialog.getByRole("button", { name: "Done" }).click();
  } finally {
    // Leave created groups and delete created spaces so later specs on the shared server see no leftover conversations.
    for (const groupId of cleanupGroups) {
      for (const page of [ada, grace, katherine, hedy]) {
        await page.request.post(api("capabilities/chat.conversation.leave"), { data: { conversation: groupId } }).catch(() => {});
      }
    }
    for (const spaceId of cleanupSpaces) {
      await ada.request.post(api("capabilities/chat.conversation.delete"), { data: { conversation: spaceId } }).catch(() => {});
    }
  }
});
