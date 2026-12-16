import { expect, test } from "@playwright/test";
import { clearAttention, menuItem } from "./support/workspace";

for (const pack of ["google", "slack"]) {
  test(`${pack} attention switches respond while saving and stay in place through success and failure`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/notifications/settings`);
    const toggle = page.getByRole("switch", { name: /Allow P0 interruptions/ });
    const original = await toggle.isChecked();
    const position = await toggle.boundingBox();
    const time = (await page.getByLabel("Add digest time").boundingBox())!;
    const add = (await page.getByRole("button", { name: "Add time" }).boundingBox())!;
    expect(add.y + add.height / 2).toBe(time.y + time.height / 2);

    const update = "**/notifications.attention.preferences.update";
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let count = 0;
    await page.route(update, async route => {
      await (++count === 1 ? first : second).promise;
      await route.continue();
    }, { times: 2 });
    const saved = page.getByRole("status").filter({ hasText: "Attention preferences saved." });
    try {
      await toggle.click();
      await expect(toggle).toBeChecked({ checked: !original });
      expect(await toggle.boundingBox()).toEqual(position);
      await toggle.click();
      await expect(toggle).toBeChecked({ checked: original });
      first.resolve();
      await expect.poll(() => count).toBe(2);
      expect(await saved.count()).toBe(0);
    } finally {
      first.resolve();
      second.resolve();
    }
    await expect(saved).toBeVisible();
    expect(await toggle.boundingBox()).toEqual(position);
    await page.route(update, route => route.abort(), { times: 1 });
    await toggle.click();
    await expect(page.getByRole("alert")).toBeVisible();
    await expect(toggle).toBeChecked({ checked: original });
    expect(await toggle.boundingBox()).toEqual(position);
  });

  test(`${pack} personal settings separate the cards and use the same dropdown indicator`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/settings`);
    const language = page.getByLabel("Interface language");
    const region = page.getByLabel("Format region", { exact: true });
    const start = page.getByLabel("Start page", { exact: true });
    await expect(start).toBeVisible();
    const arrow = await language.evaluate(el => getComputedStyle(el).backgroundImage);
    expect(arrow).not.toBe("none");
    for (const field of [region, start]) {
      await expect(field).toHaveCSS("background-image", arrow);
      await expect(field).toHaveCSS("background-size", "10px 5px");
    }
    const form = (await page.locator("form").filter({ has: language }).boundingBox())!;
    const general = (await page.getByRole("region", { name: "General" }).boundingBox())!;
    expect(general.y - form.y - form.height).toBe(16);
    for (const width of [1024, 900, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      for (const field of [language, region, start]) {
        await expect.poll(() => field.evaluate(el => {
          const rect = el.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= innerWidth && el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth;
        })).toBe(true);
      }
    }
  });

  test(`${pack} notification filters keep the previous result until its replacement is ready`, async ({ page, request, baseURL }) => {
    // A pending card from another test can mount above the inbox after the first measurement on phones.
    await clearAttention(request, baseURL);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/?pack=${pack}#/notifications`);
    const inbox = page.getByRole("region", { name: "Notifications" });
    const filters = inbox.getByRole("group", { name: "Show" });
    const unread = filters.getByRole("button", { name: "Unread" });
    const kind = inbox.getByRole("combobox", { name: "Filter by kind" });
    const result = inbox.locator("[aria-busy]");
    await expect(result).toHaveAttribute("aria-busy", "false");
    await page.evaluate(() => document.fonts.ready);
    const position = await unread.boundingBox();
    const previous = await result.elementHandle();
    const release = Promise.withResolvers<void>();
    await page.route("**/notifications.attention.list", async route => {
      await release.promise;
      await route.continue();
    });
    try {
      await unread.focus();
      await unread.press("Space");
      await expect(result).toHaveAttribute("aria-busy", "true");
      expect(await previous.evaluate(el => el.isConnected)).toBe(true);
      expect(await unread.boundingBox()).toEqual(position);
      await expect(unread).toBeFocused();
    } finally {
      release.resolve();
    }
    await expect(result).toHaveAttribute("aria-busy", "false");
    const before = await kind.boundingBox();
    const [learning] = await kind.selectOption({ label: "Learning proposals" });
    await expect(kind).toHaveValue(learning);
    expect(await kind.boundingBox()).toEqual(before);
    expect(await kind.evaluate(el => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true);
  });

  test(`${pack} a narrow select keeps the arrow beside an ellipsized label and saves without moving the card`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/settings`);
    const start = page.getByLabel("Start page", { exact: true });
    const general = page.getByRole("region", { name: "General" });
    await expect(start).toBeEnabled();
    await page.evaluate(() => document.fonts.ready);
    const original = await start.inputValue();
    await start.evaluate(el => { el.style.inlineSize = "188px"; });
    await start.scrollIntoViewIfNeeded();
    const before = await general.boundingBox();
    if (await start.evaluate(el => getComputedStyle(el).appearance === "base-select")) {
      const text = start.locator("selectedcontent");
      await expect(text).toHaveCSS("text-overflow", "ellipsis");
      await expect(text).toHaveCSS("white-space", "nowrap");
      expect(await text.evaluate(el => el.scrollHeight === el.clientHeight && el.scrollWidth > el.clientWidth)).toBe(true);
    }
    const saved = general.getByRole("status");
    try {
      await start.focus();
      await start.selectOption("calendar");
      await expect(saved).toHaveText("Start page preference saved.");
      await expect(start).toBeFocused();
      expect(await general.boundingBox()).toEqual(before);
    } finally {
      const updated = page.waitForResponse("**/workspace.startpage.set");
      await start.selectOption(original);
      await updated;
    }
  });

  test(`${pack} a failed queued start page change never shows an earlier save as successful`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/settings`);
    const start = page.getByLabel("Start page", { exact: true });
    const saved = page.getByRole("region", { name: "General" }).getByRole("status");
    const original = await start.inputValue();
    const update = "**/workspace.startpage.set";
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    let count = 0;
    await page.route(update, async route => {
      if (++count === 1) {
        await first.promise;
        await route.continue();
      } else {
        await second.promise;
        await route.abort();
      }
    }, { times: 2 });
    try {
      await start.selectOption("drive");
      await start.selectOption("calendar");
      first.resolve();
      await expect.poll(() => count).toBe(2);
      await expect(start).toHaveValue("calendar");
      expect(await saved.count()).toBe(0);
      second.resolve();
      await expect(page.getByRole("alert")).toBeVisible();
      await expect(start).toHaveValue("drive");
      expect(await saved.count()).toBe(0);
    } finally {
      first.resolve();
      second.resolve();
      await page.unroute(update);
      const restored = page.waitForResponse(update);
      await start.selectOption(original);
      await restored;
    }
  });

  test(`${pack} sharing settings show the full comment permission on one line at desktop and phone widths`, async ({ page, request }) => {
    const name = `Share settings ${Date.now()}`;
    const made = await request.post("/workspace-api/files", { data: { kind: "base", name, parentId: null } });
    expect(made.status()).toBe(201);
    const path = `/workspace-api/files/${(await made.json()).id}`;
    try {
      await page.goto(`/?pack=${pack}#/files`);
      // A one-file grid's outer row inherits the same name. Only the item carries the label.
      await page.getByLabel(name, { exact: true }).click({ button: "right" });
      await menuItem(page, "Share").hover();
      await page.getByRole("menu", { name: "Share" }).getByRole("menuitem", { name: "Share", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Settings" }).click();
      const comment = dialog.getByRole("combobox", { name: "Who can comment" });
      await expect(comment).toHaveValue("commenter");
      for (const width of [1440, 768, 390, 320]) {
        await page.setViewportSize({ width, height: 844 });
        await expect(comment).toHaveCSS("white-space", "nowrap");
        expect(await comment.evaluate(el => {
          const text = el.querySelector("selectedcontent") ?? el;
          return text.scrollWidth <= text.clientWidth && text.scrollHeight <= text.clientHeight;
        })).toBe(true);
        await expect(comment).toBeInViewport({ ratio: 1 });
      }
    } finally {
      await request.patch(path, { data: { trashedAt: Date.now() } });
      await request.delete(path);
    }
  });
}
