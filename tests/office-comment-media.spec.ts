import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { CommentUpdateEventType, type ICollaMsg } from "@univerjs/protocol";
import * as commentUi from "@univerjs/thread-comment-ui";
import { UniverCommentService } from "@univerjs-pro/collaboration-comment-service";
import { PAGE, api, call, closeAccounts, make, prepareAccounts, remove, sessionUserId, visit } from "./support/accounts";
import { menu, saved } from "./support/workspace";

type Attachment = { state: "available"; id: string; name: string } | { state: "restricted" };
interface Comment { commentId: string; text: string; attachments: Attachment[]; reactions: { emoji: string; count: number; mine: boolean }[]; replyToCommentId?: string }
interface Listing { threads: { threadId: string; comments: Comment[] }[]; supportsCommentAttachments: boolean; supportsCommentReactions: boolean }
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEklEQVR4XmN0av3CwMDAxAAGABQ8Ab/CZoIlAAAAAElFTkSuQmCC", "base64");

test.use({ actionTimeout: 20_000 });

async function expectMediaThumbnails(container: Locator, picture: string, movie: string) {
  const image = container.getByRole("img", { name: picture, exact: true });
  const video = container.locator("video").filter({ visible: true });
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(2);
  await expect(video).toHaveAttribute("aria-label", movie);
  await expect.poll(() => video.evaluate((element: HTMLVideoElement) => element.readyState >= element.HAVE_CURRENT_DATA && !element.seeking)).toBe(true);
  for (const thumbnail of [image, video]) {
    await expect(thumbnail).toBeVisible();
    const bounds = (await thumbnail.boundingBox())!;
    expect(bounds.width).toBeLessThanOrEqual(100);
    expect(bounds.height).toBeLessThanOrEqual(80);
  }
  await expect(container.getByText(picture, { exact: true })).toHaveCount(0);
  await expect(container.getByText(movie, { exact: true })).toHaveCount(0);
  await expect(container.getByRole("button", { name: "Play " + movie, exact: true })).toBeVisible();
  await expect(video).toHaveJSProperty("controls", false);
  return video;
}

test("Office comments keep uploaded media and Drive permissions, emoji at the caret, and each reader's reactions to a particular reply", async ({ browser }) => {
  test.skip(!("supportsCommentAttachments" in UniverCommentService.prototype), "Requires the comment SDK with attachments.");
  test.setTimeout(240_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = accounts;
  try {
    const reactionUpdates: NonNullable<ICollaMsg["commentUpdateEvent"]>[] = [];
    grace.on("websocket", (socket) => {
      if (!socket.url().includes("/universer-api/")) return;
      socket.on("framereceived", ({ payload }) => {
        if (typeof payload !== "string") return;
        const { collaMsg } = JSON.parse(payload) as { collaMsg?: ICollaMsg };
        const update = collaMsg?.commentUpdateEvent;
        if (collaMsg?.eventID === "comment_update" && update && "Reaction" in CommentUpdateEventType && update.type === CommentUpdateEventType.Reaction) reactionUpdates.push(update);
      });
    });
    const personId = async (page: Page) => (await (await page.request.get(api("session"))).json()).principal.user.id as string;
    const stamp = Date.now();
    const folder = await make(ada, "folder", "Review files " + stamp);
    const id = await make(ada, "sheet", "Brief " + stamp, folder);
    const privateName = "Edited diagram " + stamp;
    const privateFile = await make(ada, "image", privateName);
    const source = png.toString("base64");
    const imageDocument = {
      version: 1, source: { type: "image/png", data: source, width: 2, height: 2 },
      transform: { turns: 0, angle: 0, frame: { cx: 1, cy: 1, width: 2, height: 2 } },
    };
    const catalogPreview = "data:image/png;base64," + source;
    const savedImage = await ada.request.put(api("files/" + privateFile + "/content"), { data: { content: imageDocument, preview: catalogPreview } });
    expect(savedImage.ok()).toBe(true);
    const editedPicture = (container: Locator) => container.getByRole("link", { name: privateName, exact: true }).locator("img");
    const graceId = await personId(grace);
    await call(ada, "drive.access.grant", { id: folder, subject: { kind: "user", id: graceId }, role: "commenter" });
    await call(ada, "drive.access.grant", { id, subject: { kind: "user", id: await personId(hedy) }, role: "viewer" });
    const list = (page: Page) => call<Listing>(page, "office.comment.list", { id });
    const open = async (page: Page) => {
      await visit(page, "#/file/" + id);
      await saved(page, 90_000);
    };
    const panel = async (page: Page) => {
      const sidebar = page.locator('[data-u-comp="sidebar"]');
      if (!await sidebar.getByText("Comments", { exact: true }).isVisible()) await page.getByRole("button", { name: "Comments", exact: true }).first().click();
      await expect(sidebar.getByText("Comments", { exact: true })).toBeVisible();
      return sidebar;
    };
    await open(ada);
    expect(await list(ada)).toMatchObject({ supportsCommentAttachments: true, supportsCommentReactions: true });
    await ada.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 90, y: 34 } });
    await menu(ada, "Insert", "Comment");
    await ada.getByRole("button", { name: "Attach files", exact: true }).click();
    const picker = ada.getByRole("dialog", { name: "Attach files" });
    await picker.getByRole("searchbox").fill(privateName);
    await picker.getByRole("option", { name: new RegExp(privateName) }).click();
    await picker.getByRole("searchbox").fill("");
    await picker.getByRole("tab", { name: "Upload" }).click();
    const picture = "Diagram-" + stamp + ".png";
    const movie = "Walkthrough-" + stamp + ".webm";
    const notes = "Readme-" + stamp + ".txt";
    await picker.locator('input[type="file"]').setInputFiles([
      { name: picture, mimeType: "image/png", buffer: png },
      { name: notes, mimeType: "text/plain", buffer: Buffer.from("Budget review notes") },
      { name: movie, mimeType: "video/webm", buffer: await readFile(new URL("./support/meeting-replay-screen.webm", import.meta.url)) },
    ]);
    await expect(picker.getByText("Uploaded", { exact: true })).toHaveCount(3);
    await picker.getByRole("button", { name: "Attach", exact: true }).click();
    await expect(picker).toHaveCount(0);
    const draft = ada.locator('[id^="CELL-"], [id^="PANEL-"]').filter({ has: ada.getByRole("button", { name: "Remove " + picture, exact: true }), visible: true }).first();
    await expectMediaThumbnails(draft, picture, movie);
    await expect(editedPicture(draft)).toHaveAttribute("src", catalogPreview);
    await expect(draft.getByText(privateName, { exact: true })).toHaveCount(0);
    await expect(draft.getByRole("button", { name: "Remove " + movie, exact: true })).toBeVisible();
    await expect(draft.getByRole("link", { name: notes, exact: true })).toBeVisible();
    const [imagePreview] = await Promise.all([ada.waitForEvent("popup"), draft.getByRole("link", { name: picture, exact: true }).click()]);
    try { await expect(imagePreview.getByRole("img", { name: picture, exact: true })).toBeVisible(); }
    finally { await imagePreview.close(); }
    const send = ada.getByRole("button", { name: "Comment", exact: true });
    await expect(send, "attachments alone can be sent").toBeEnabled();
    await send.click();
    await expect.poll(async () => (await list(ada)).threads[0]?.comments[0]?.attachments.length).toBe(4);
    const { threadId, comments: [root] } = (await list(ada)).threads[0];
    expect(root.attachments.map((a) => a.state === "available" && a.name)).toEqual([privateName, picture, notes, movie]);
    const files = await (await ada.request.get(api("files"))).json() as { name: string; parentId: string | null }[];
    for (const name of [picture, notes, movie]) expect(files.find((file) => file.name === name)?.parentId).toBe(folder);

    await open(grace);
    const sidebar = await panel(grace);
    const thread = sidebar.locator('[id^="PANEL-"][id$="-' + threadId + '"]');
    const rootRow = thread.locator('[data-comment-id="' + root.commentId + '"]');
    await expect(rootRow.getByText("Attachment unavailable")).toBeVisible();
    await expect(rootRow.getByText(privateName)).toHaveCount(0);
    const video = await expectMediaThumbnails(rootRow, picture, movie);
    const readme = rootRow.getByRole("link", { name: notes, exact: true });
    const [preview] = await Promise.all([grace.waitForEvent("popup"), readme.click()]);
    try { await expect(preview.getByText("Budget review notes", { exact: true })).toBeVisible(); }
    finally { await preview.close(); }
    await rootRow.getByRole("button", { name: "Play " + movie, exact: true }).click();
    await expect(video).toHaveJSProperty("controls", true);
    await expect(video).toHaveJSProperty("paused", false);
    const startedAt = await video.evaluate((player: HTMLVideoElement) => player.currentTime);
    await expect.poll(() => video.evaluate((player: HTMLVideoElement) => player.currentTime)).toBeGreaterThan(startedAt);
    await video.evaluate((player: HTMLVideoElement) => player.pause());
    await expect(video).toHaveJSProperty("paused", true);
    expect((await list(grace)).threads[0].comments[0].attachments[0]).toEqual({ state: "restricted" });

    await call(ada, "drive.access.grant", { id: privateFile, subject: { kind: "user", id: graceId }, role: "viewer" });
    await open(grace);
    await panel(grace);
    await expect(editedPicture(rootRow)).toHaveAttribute("src", catalogPreview);
    await expect(rootRow.getByText(privateName, { exact: true })).toHaveCount(0);
    await call(ada, "drive.access.revoke", { id: privateFile, subject: { kind: "user", id: graceId } });
    await open(grace);
    await panel(grace);
    await expect(rootRow.getByText("Attachment unavailable")).toBeVisible();
    await expect(rootRow.getByRole("link", { name: privateName })).toHaveCount(0);
    await expect(rootRow.locator('img[src="' + catalogPreview + '"]')).toHaveCount(0);

    await rootRow.hover();
    await rootRow.getByRole("button", { name: "Reply", exact: true }).click();
    if ("THREAD_COMMENT_REPLY_ATTACHMENT_COMPONENT" in commentUi) {
      const quote = thread.locator("[data-reply-to-comment-id]");
      await expect(quote.getByText("Attachment unavailable")).toBeVisible();
      await expect(quote).not.toContainText(privateName);
      await expect(quote.locator("img, video")).toHaveCount(0);
    }
    await thread.locator("canvas").last().click();
    await grace.keyboard.press("ControlOrMeta+a");
    await grace.keyboard.type("Looks good");
    for (const _ of "good") await grace.keyboard.press("ArrowLeft");
    await thread.getByRole("button", { name: "Insert emoji" }).click();
    await grace.getByRole("dialog", { name: "Emoji" }).getByRole("button", { name: "👍", exact: true }).click();
    const responseFile = "Supporting notes-" + stamp + ".txt";
    await thread.getByRole("button", { name: "Attach files" }).click();
    const fromGrace = grace.getByRole("dialog", { name: "Attach files" });
    await fromGrace.getByRole("tab", { name: "Upload" }).click();
    await fromGrace.locator('input[type="file"]').setInputFiles({ name: responseFile, mimeType: "text/plain", buffer: Buffer.from("Signed off") });
    await expect(fromGrace.getByText("Uploaded", { exact: true })).toBeVisible();
    await fromGrace.getByRole("button", { name: "Attach", exact: true }).click();
    const submitReply = thread.getByRole("button", { name: "Reply", exact: true }).last();
    await grace.route("**/universer-api/comment/unit/" + id + "/reply", route => route.abort("internetdisconnected"), { times: 1 });
    await submitReply.click();
    await expect(thread.getByRole("alert")).toContainText("Your draft is still here");
    await expect(thread.getByRole("button", { name: "Remove " + responseFile, exact: true })).toBeVisible();
    await expect(thread.locator("[data-reply-to-comment-id]")).toHaveAttribute("data-reply-to-comment-id", root.commentId);
    expect((await list(grace)).threads[0].comments).toHaveLength(1);
    await submitReply.click();
    await expect(thread.getByRole("alert")).toHaveCount(0);
    await expect.poll(async () => (await list(ada)).threads[0].comments.at(-1)).toMatchObject({ text: "Looks 👍good", replyToCommentId: root.commentId });
    const replies = (await list(grace)).threads[0].comments;
    expect(replies).toHaveLength(2);
    const reply = replies.at(-1)!;
    const replyId = reply.commentId;
    expect(reply.attachments).toMatchObject([{ state: "available", name: responseFile }]);
    expect((await list(ada)).threads[0].comments.at(-1)!.attachments).toEqual([{ state: "restricted" }]);
    const personal = await (await grace.request.get(api("files"))).json() as { name: string; parentId: string | null }[];
    expect(personal.find((file) => file.name === responseFile)?.parentId).toBe(null);
    const row = (page: Page) => page.locator('[id^="PANEL-"] [data-comment-id="' + replyId + '"]');
    await open(ada);
    await panel(ada);
    const replyActions = row(ada).locator("[data-comment-actions]");
    const more = replyActions.locator("[data-comment-more]");
    await row(ada).locator(".univer-select-text").last().click();
    await ada.mouse.move(10, 10);
    await expect(more).toHaveCSS("opacity", "0");
    await row(ada).hover();
    await expect(more).toHaveCSS("opacity", "1");
    await expect(ada.locator(`[id^="PANEL-"] [data-comment-id="${root.commentId}"] [data-comment-more]`)).toHaveCSS("opacity", "0");
    await row(ada).getByRole("button", { name: "Add reaction", exact: true }).click();
    const [reaction] = await Promise.all([
      ada.waitForResponse((response) => response.url().endsWith("/universer-api/comment/unit/" + id + "/reaction") && response.request().method() === "POST"),
      ada.getByRole("dialog", { name: "Emoji" }).getByRole("button", { name: "🎉", exact: true }).click(),
    ]);
    expect(reaction.ok()).toBe(true);
    expect((await reaction.json()).reactions).toEqual([{ emoji: "🎉", count: 1, mine: true }]);
    await expect.poll(() => reactionUpdates.some((event) => event.unitId === id && event.threadId === threadId && event.replyId === replyId)).toBe(true);
    expect(reaction.request().postDataJSON()).toMatchObject({ unitId: id, threadId, replyId, emoji: "🎉", active: true });
    await expect(row(grace).getByRole("button", { name: "🎉 1" })).toHaveAttribute("aria-pressed", "false");
    await row(grace).getByRole("button", { name: "🎉 1" }).click();
    await expect(row(ada).getByRole("button", { name: "🎉 2" })).toHaveAttribute("aria-pressed", "true");
    await open(grace);
    await panel(grace);
    const chip = row(grace).getByRole("button", { name: "🎉 2" });
    await expect(chip).toHaveAttribute("aria-pressed", "true");
    await chip.click();
    await expect(row(ada).getByRole("button", { name: "🎉 1" })).toBeVisible();
    expect((await list(grace)).threads[0].comments[0].reactions).toEqual([]);
    await open(hedy);
    await panel(hedy);
    await expect(row(hedy).getByRole("button", { name: "🎉 1" })).toBeDisabled();
    await expect(row(hedy).getByRole("button", { name: "Add reaction", exact: true })).toHaveCount(0);

    await hedy.bringToFront();
    await hedy.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: PAGE });
    await row(hedy).hover();
    await row(hedy).locator("[data-comment-more]").click();
    const readerMenu = hedy.locator("[data-comment-menu]:visible");
    await readerMenu.hover();
    await expect(row(hedy).locator("[data-comment-more]")).toHaveCSS("opacity", "1");
    await expect(readerMenu.getByRole("button", { name: /^(Edit|Delete)$/ })).toHaveCount(0);
    await readerMenu.getByRole("button", { name: "Copy text", exact: true }).click();
    await expect.poll(() => hedy.evaluate(() => navigator.clipboard.readText())).toBe("Looks 👍good");

    await grace.bringToFront();
    await row(grace).hover();
    await row(grace).getByRole("button", { name: "More options", exact: true }).click();
    await expect(grace.locator("[data-comment-menu]:visible").getByRole("button", { name: "Delete", exact: true })).toBeVisible();
    await grace.getByRole("button", { name: "Edit", exact: true }).filter({ visible: true }).first().click();
    await grace.getByRole("button", { name: "Remove " + responseFile, exact: true }).click();
    await grace.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await list(grace)).threads[0].comments.find((entry) => entry.commentId === replyId)).toMatchObject({
      text: "Looks 👍good", attachments: [], replyToCommentId: root.commentId,
    });
    await open(grace);
    await panel(grace);
    await expect(row(grace).getByRole("button", { name: "🎉 1" })).toBeVisible();
    await expect(row(grace).getByRole("link", { name: responseFile })).toHaveCount(0);
  } finally { await closeAccounts(accounts); }
});

test("Office comments share the image emoji catalog and keep removable reactions after withdrawal", async ({ browser }) => {
  test.skip(!("supportsCommentReactions" in UniverCommentService.prototype), "Requires the comment SDK with reactions.");
  test.setTimeout(150_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [admin, ada, grace] = accounts;
  const name = "team_" + Date.now();
  const token = `:org_${name}:`;
  let custom: { id: string } | undefined;
  const files: string[] = [];
  try {
    custom = await call<{ id: string }>(admin, "chat.emoji.upload", { name, content: png.toString("base64") });
    const { id } = await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: "Launch checklist", rows: [["Artwork"]] });
    files.push(id);
    await call(ada, "drive.access.grant", { id, subject: { kind: "user", id: await sessionUserId(grace) }, role: "commenter" });
    const { threadId, commentId } = await call<{ threadId: string; commentId: string }>(ada, "office.comment.add", { id, cell: "A1", text: "The new illustrations are ready." });
    const open = async (page: Page) => {
      await visit(page, `#/file/${id}`);
      await saved(page, 60_000);
      await page.getByRole("button", { name: "Comments", exact: true }).first().click();
      await expect(row(page)).toBeVisible();
    };
    const row = (page: Page) => page.locator(`[data-u-comp="sidebar"] [data-comment-id="${commentId}"]`);
    const chip = (page: Page, value: string) => row(page).locator(`button[aria-pressed]:has(img[alt="${value}"])`);
    await open(grace);
    await open(ada);
    const picker = ada.getByRole("dialog", { name: "Emoji", exact: true });
    for (const [pack, value] of [["Animated", ":anim_wave:"], ["3D", ":3d_fire:"], ["Custom", token]]) {
      await row(ada).hover();
      await row(ada).getByRole("button", { name: "Add reaction", exact: true }).click();
      await picker.getByRole("button", { name: pack, exact: true }).click();
      const panel = await picker.boundingBox();
      const target = await row(ada).boundingBox();
      if (panel && target && target.x > panel.width + 32) expect(panel.x + panel.width).toBeLessThanOrEqual(target.x);
      await picker.locator(`button:has(img[alt="${value}"])`).click();
      await expect(chip(ada, value)).toHaveAttribute("aria-pressed", "true");
      await expect(chip(grace, value)).toHaveAttribute("aria-pressed", "false");
    }
    await chip(grace, ":3d_fire:").click();
    await expect(chip(ada, ":3d_fire:")).toHaveText("2");
    await open(ada);
    await expect(chip(ada, ":3d_fire:")).toHaveAttribute("aria-pressed", "true");
    await expect(chip(ada, ":anim_wave:")).toBeVisible();
    await expect(chip(ada, token).locator("img")).toHaveJSProperty("naturalWidth", 2);
    await call(admin, "chat.admin.emoji.review", { id: custom.id, action: "remove" });
    custom = undefined;
    const change = { id, threadId, commentId, emoji: token };
    const refused = await grace.request.post(api("capabilities/office.comment.reaction.set"), { data: { ...change, active: true } });
    expect(refused.status()).toBe(403);
    await call(ada, "office.comment.reaction.set", { ...change, active: false });
    await expect(chip(grace, token)).toHaveCount(0);

    // Simulate a missing optional picker chunk without failing the comment thread.
    await grace.route(/\/(?:Emoji-[^/]+\.js|Emoji\.tsx)(?:\?.*)?$/, route => route.abort());
    await open(grace);
    await row(grace).hover();
    await row(grace).getByRole("button", { name: "Add reaction", exact: true }).click();
    await grace.locator(".ow-emoji-picker").getByRole("button", { name: "👍", exact: true }).click({ timeout: 5000 });
    await expect(row(ada).getByRole("button", { name: "👍 1" })).toBeVisible();
  } finally {
    try {
      if (custom) await call(admin, "chat.admin.emoji.review", { id: custom.id, action: "remove" });
      if (files.length) await remove(ada, ...files);
    } finally { await closeAccounts(accounts); }
  }
});
