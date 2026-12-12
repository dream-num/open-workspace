import { readFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import * as commentUi from "@univerjs/thread-comment-ui";
import { PAGE, api, call, closeAccounts, make, prepareAccounts, remove, sessionUserId, visit } from "./support/accounts";
import { menu, saved } from "./support/workspace";

interface Listing {
  threads: { comments: { commentId: string; text: string }[] }[];
}

const guide = "https://example.org/field-guide";
const missing = "https://example.org/map";
const typed = "https://example.org/hours";
const fileName = "Fieldwork itinerary";

async function openSheet(page: Page, id: string) {
  await visit(page, "#/file/" + id);
  await saved(page, 90_000);
}

async function openThread(page: Page, commentId: string) {
  const panel = page.locator('[data-u-comp="sidebar"]');
  const heading = panel.getByText("Comments", { exact: true });
  await expect(async () => {
    if (!await heading.isVisible()) await page.getByRole("button", { name: "Comments", exact: true }).first().click();
    await expect(heading).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  const thread = panel.locator('[id^="PANEL-"]').filter({ has: page.locator(`[data-comment-id="${commentId}"]`) });
  await expect(thread).toBeVisible();
  return thread;
}

async function expectLink(row: Locator, label: string, url: string) {
  const link = row.getByRole("link", { name: label, exact: true });
  await expect(link).toHaveAttribute("href", url);
  await expect(link.locator("svg, img").first()).toBeVisible();
}

test("Sheets: pasted comment links delete as a unit, typed URLs resolve on send and Drive names follow the reader", async ({ browser }) => {
  test.skip(!("THREAD_COMMENT_LINK_COMPONENT" in commentUi), "Requires the comment SDK with inline links.");
  test.setTimeout(150_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [, ada, grace] = accounts;
  const files: string[] = [];
  try {
    const { id } = await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: "Site visit", rows: [["Fieldwork", "Location"], ["Visitor study", "North gate"]] });
    files.push(id);
    const file = await make(ada, "doc", fileName);
    files.push(file);
    const drive = PAGE + "/#/file/" + file;
    await call(ada, "drive.access.grant", { id, subject: { kind: "user", id: await sessionUserId(grace) }, role: "viewer" });

    // Exercise the real Drive permissions. Only the response from outside the workspace is a fixture.
    const requests: string[] = [];
    for (const page of [ada, grace]) {
      await page.route(api("capabilities/chat.link.preview"), async (route) => {
        const { url } = route.request().postDataJSON();
        requests.push(url);
        const title = url === guide ? "Visitor guide" : url === typed ? "Opening hours" : undefined;
        await route.fulfill({ json: { preview: title ? { url, title } : null } });
      });
    }
    await openSheet(ada, id);
    await ada.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: PAGE });
    await ada.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 76, y: 35 } });
    await menu(ada, "Insert", "Comment");
    const send = ada.getByRole("button", { name: "Comment", exact: true });
    const draft = ada.locator('[id^="CELL-"], [id^="PANEL-"]').filter({ has: send, visible: true }).first();
    await draft.locator("canvas:visible").first().click();
    const paste = async (text: string) => {
      await ada.evaluate((value) => navigator.clipboard.writeText(value), text);
      await ada.keyboard.press("ControlOrMeta+v");
      await expect(send).toBeEnabled();
    };
    await expect(send).toBeDisabled();
    const labels = draft.locator(".office-comment-draft-link");
    for (const [url, title] of [[drive, fileName], [guide, "Visitor guide"], [missing, missing]]) {
      await paste(url);
      await expect(labels).toHaveText(title);
      await expect(labels.locator("svg").first()).toBeVisible();
      await ada.keyboard.press("Backspace");
      await expect(send).toBeDisabled();
    }
    await ada.keyboard.press("ControlOrMeta+z");
    await expect(send).toBeEnabled();
    await ada.keyboard.press("Backspace");
    await expect(send).toBeDisabled();

    await paste(guide);
    await expect(labels).toHaveText("Visitor guide");
    await ada.keyboard.press("Home");
    await ada.keyboard.press("Delete");
    await expect(send).toBeDisabled();

    const slides = await make(ada, "slide", "Visit briefing");
    files.push(slides);
    const bytes = await readFile(new URL("./fixtures/prices.xlsx", import.meta.url));
    const original = await ada.request.post(api("files"), {
      data: { kind: "upload", name: "Prices.xlsx", parentId: null, mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: bytes.length },
    });
    expect(original.ok()).toBe(true);
    const { id: upload } = await original.json();
    files.push(upload);
    const stored = await ada.request.put(api("files/" + upload + "/bytes"), { headers: { "content-type": "application/octet-stream" }, data: bytes });
    expect(stored.ok()).toBe(true);
    const formats = [id, slides, upload].map((target) => PAGE + "/#/file/" + target);
    await paste(formats.join(" "));
    await expect(labels).toHaveText(["Site visit", "Visit briefing", "Prices.xlsx"]);
    const icons = await labels.locator("svg").evaluateAll((nodes) => nodes.map((node) => node.innerHTML));
    expect(new Set(icons).size).toBe(3);
    await ada.keyboard.press("ControlOrMeta+a");
    await ada.keyboard.press("Backspace");
    await expect(send).toBeDisabled();

    await expect(labels).toHaveCount(0);
    await paste(`Read ${drive} and ${guide}. Map: ${missing}`);
    await expect.poll(() => requests).toContain(guide);
    await expect.poll(() => requests).toContain(missing);
    await expect(labels).toHaveText([fileName, "Visitor guide", missing]);
    await expect.poll(() => labels.evaluateAll((items) => {
      const canvas = items[0].closest(".office-comment-draft")!.querySelector("canvas")!.getBoundingClientRect();
      return items.every((item) => {
        const box = item.getBoundingClientRect();
        return box.top >= canvas.top - 1 && box.bottom <= canvas.bottom + 1;
      });
    })).toBe(true);
    expect(requests).not.toContain(drive);
    await send.click();
    const comments = async (page: Page) => (await call<Listing>(page, "office.comment.list", { id })).threads[0]?.comments;
    await expect.poll(() => comments(ada)).toHaveLength(1);
    const [{ commentId }] = await comments(ada);
    const checkRoot = async (page: Page) => {
      const thread = await openThread(page, commentId);
      const root = thread.locator(`[data-comment-id="${commentId}"]`);
      await expectLink(root, "Visitor guide", guide);
      await expectLink(root, missing, missing);
      await expect(root).toContainText("Read ");
      await expect(root).toContainText(". Map:");
      if (page === ada) await expectLink(root, fileName, drive);
      else {
        await expect(root).toContainText("You don't have access");
        await expect(root).not.toContainText(fileName);
        expect((await comments(grace))[0].text).not.toContain(fileName);
      }
      return thread;
    };
    const thread = await checkRoot(ada);
    const root = thread.locator(`[data-comment-id="${commentId}"]`);
    await root.hover();
    await root.getByRole("button", { name: "Reply", exact: true }).click();
    await thread.locator("canvas:visible").last().click();
    await ada.keyboard.press("ControlOrMeta+a");
    await ada.keyboard.type("Also see " + typed);
    await expect(thread.locator(".office-comment-draft-link")).toHaveCount(0);
    expect(requests).not.toContain(typed);
    await thread.getByRole("button", { name: "Reply", exact: true }).last().click();
    await expectLink(thread, "Opening hours", typed);
    await expect.poll(() => comments(ada)).toHaveLength(2);
    expect((await comments(ada))[1].text).toBe("Also see " + typed);
    await openSheet(ada, id);
    const refreshed = await checkRoot(ada);
    await expectLink(refreshed, "Opening hours", typed);
    await openSheet(grace, id);
    await checkRoot(grace);

    // Editing restores the typed address as a single link. Backspace keeps the preceding text.
    const reply = refreshed.locator(`[data-comment-id="${(await comments(ada))[1].commentId}"]`);
    await reply.hover();
    await reply.getByRole("button", { name: "More options", exact: true }).click();
    await ada.getByRole("button", { name: "Edit", exact: true }).filter({ visible: true }).first().click();
    await expect(reply.locator(".office-comment-draft-link")).toHaveText("Opening hours");
    await reply.locator("canvas:visible").first().click();
    await ada.keyboard.press("End");
    await ada.keyboard.press("Backspace");
    await expect(reply.locator(".office-comment-draft-link")).toHaveCount(0);
    await reply.getByRole("button", { name: "Save", exact: true }).click();
    await expect.poll(async () => (await comments(ada))[1].text.trim()).toBe("Also see");
  } finally {
    try { await remove(ada, ...files); }
    finally { await closeAccounts(accounts); }
  }
});
