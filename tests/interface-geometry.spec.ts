import { expect, test, type Locator } from "@playwright/test";

async function box(control: Locator) {
  await expect(control).toBeVisible();
  return (await control.boundingBox())!;
}

async function expectCenteredIcon(button: Locator, size?: number) {
  // Read both boxes in the same frame while the responsive header settles.
  const glyph = button.locator("svg");
  await expect(glyph).toBeVisible();
  const { target, icon } = await glyph.evaluate(svg => ({
    target: svg.closest("button")!.getBoundingClientRect().toJSON(),
    icon: svg.getBoundingClientRect().toJSON(),
  }));
  expect(Math.abs(icon.x + icon.width / 2 - target.x - target.width / 2)).toBeLessThanOrEqual(1);
  expect(Math.abs(icon.y + icon.height / 2 - target.y - target.height / 2)).toBeLessThanOrEqual(1);
  expect(icon.width).toBe(icon.height);
  if (size !== undefined) expect(icon.width).toBe(size);
}

async function expectRow(controls: Locator[], height: number) {
  const boxes = await Promise.all(controls.map(box));
  for (const [index, rect] of boxes.entries()) {
    expect(rect.height).toBe(height);
    expect(Math.abs(rect.y - boxes[0].y)).toBeLessThanOrEqual(1);
    if (index > 0) {
      const previous = boxes[index - 1];
      expect(rect.x - previous.x - previous.width).toBeGreaterThanOrEqual(7);
    }
  }
  return boxes;
}

test("the Google Chat header keeps its settings symbol centered at the header size", async ({ page }) => {
  await page.goto("/?pack=google#/chat");
  const settings = page.getByRole("button", { name: "Chat settings", exact: true });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expectCenteredIcon(settings, 24);
  }
});

for (const route of ["chat", "files", "mail", "calendar", "doc"]) {
  test(`U6: the Google assistant docks below the full-width ${route} header`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?pack=google#/${route}`);
    const trigger = page.locator('header button[data-panel="copilot"]');
    const header = page.locator("header").filter({ has: page.locator('button[data-panel="copilot"]') });
    const panel = page.locator('aside[data-panel="copilot"]');
    await expect(trigger).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const original = await box(header);
    expect(original.width).toBe(1440);
    const button = await box(trigger);
    const expectDocked = async () => {
      await expect.poll(async () => (await box(panel)).y).toBe(original.y + original.height);
      expect(await box(header)).toEqual(original);
      expect(await box(trigger)).toEqual(button);
    };
    await trigger.click();
    await expectDocked();

    if (route === "chat") {
      const width = (await box(panel)).width;
      const handle = await box(panel.getByRole("separator", { name: "Resize side panel" }));
      await page.mouse.move(handle.x + handle.width / 2, handle.y + 80);
      await page.mouse.down();
      await page.mouse.move(handle.x - 80, handle.y + 80);
      await page.mouse.up();
      expect((await box(panel)).width).toBeGreaterThan(width);
      await expectDocked();
    }

    // A visible account menu can still be underneath the assistant. Exercise its close button.
    await header.getByRole("button", { name: /^Account/ }).click();
    await header.getByRole("button", { name: "Close", exact: true }).click();
    await expect(panel).toBeVisible();
    if (route === "doc") {
      const sort = await box(page.getByLabel("Sort options"));
      expect(sort.x + sort.width).toBeLessThanOrEqual((await box(panel)).x);
    }
    if (route === "calendar" || route === "mail") {
      await page.setViewportSize({ width: 950, height: 844 });
      const wrapped = await box(header);
      expect(wrapped.height).toBeGreaterThan(original.height);
      await expect.poll(async () => (await box(panel)).y).toBe(wrapped.y + wrapped.height);
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await box(panel)).toMatchObject({ x: 0, y: 0, width: 390 });
    }
  });
}

test("resizing keeps the person card on screen and dismisses Drive menus anchored to a point", async ({ page }) => {
  await page.goto("/#/files");
  const modified = page.getByRole("button", { name: "Modified", exact: true });
  await modified.click();
  await expect(page.getByRole("menu")).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("menu")).toHaveCount(0);
  await modified.click();
  await expect(page.getByRole("menu")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");

  await page.setViewportSize({ width: 1280, height: 844 });
  await page.goto("/#/admin/p/organization.users");
  await page.getByRole("button", { name: "Local user", exact: true }).first().click();
  const card = page.getByRole("dialog", { name: "Local user", exact: true });
  await expect(card).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Escape");
  await expect(card).toHaveCount(0);
});

for (const [pack, height] of [["google", 40], ["slack", 36]] as const) {
  test(`${pack} directory tabs keep their bounds when selected and invitation fields share both edges`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?pack=${pack}#/admin/p/organization.users`);
    const active = page.getByRole("tab", { name: /^Active users/ });
    const former = page.getByRole("tab", { name: /^Former members/ });
    await expect(former).toHaveText(/\(\d+\)/);
    await page.evaluate(() => document.fonts.ready);
    const initial = await expectRow([active, former], height);
    await former.click();
    await expect(former).toHaveAttribute("aria-selected", "true");
    expect(await expectRow([active, former], height)).toEqual(initial);
    await active.press("Enter");
    await expect(active).toHaveAttribute("aria-selected", "true");
    await expect(active).toBeFocused();
    expect(await expectRow([active, former], height)).toEqual(initial);
    await page.getByRole("button", { name: "Invite new user" }).click();
    const dialog = page.getByRole("dialog");
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const email = await box(dialog.getByRole("textbox", { name: "Email" }));
      const role = await box(dialog.getByRole("combobox", { name: "Role" }));
      expect(role).toMatchObject({ x: email.x, width: email.width, height });
      expect(email.height).toBe(height);
      expect(role.x).toBeGreaterThanOrEqual(0);
      expect(role.x + role.width).toBeLessThanOrEqual(width);
      const [, send] = await expectRow(["Cancel", "Send invitation"].map(name => dialog.getByRole("button", { name })), height);
      expect(Math.abs(send.x + send.width - role.x - role.width)).toBeLessThanOrEqual(1);
    }
  });

  test(`${pack} form actions keep their icon sizes and centers when the rail moves to the bottom`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/forms`);
    await page.getByRole("button", { name: /Blank form/ }).click();
    await page.getByLabel("Question type").selectOption("multiple_choice");
    const rail = page.getByRole("complementary", { name: "Form tools" });
    const tools = ["Add question", "Import questions", "Add title and description", "Add image", "Add video", "Add section"];
    const card = ["Duplicate question", "Delete question", "More options"];
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      for (const name of tools) await expectCenteredIcon(rail.getByRole("button", { name, exact: true }), 24);
      for (const name of card) await expectCenteredIcon(button(name), 20);
      for (const name of ["Add option", "Generate options with AI"]) {
        expect(await box(button(name).locator("svg"))).toMatchObject({ width: 16, height: 16 });
      }
      const theme = button("Customize theme");
      await expectCenteredIcon(theme, 24);
      await expectCenteredIcon(button("Share with collaborators"), 24);
      const target = await box(theme);
      expect(target).toMatchObject({ width: height, height });
      if (width < 720) {
        const publish = await box(button("Publish"));
        expect(Math.abs(publish.y + publish.height / 2 - target.y - target.height / 2)).toBeLessThanOrEqual(1);
        const save = button("Save");
        await save.scrollIntoViewIfNeeded();
        const bottom = await box(save);
        expect(bottom.y + bottom.height).toBeLessThanOrEqual((await box(rail)).y);
      }
    }
  });

  test(`${pack} Drive search icons stay centered when the search bar shrinks`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/files`);
    const search = page.getByRole("search");
    const advanced = search.getByRole("button", { name: "Advanced search" });
    for (const width of [1440, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expectCenteredIcon(search.getByRole("button", { name: "Search", exact: true }));
      await expectCenteredIcon(advanced);
    }
    await advanced.click();
    const dialog = page.getByRole("dialog", { name: "Advanced search" });
    await expectRow(["Reset", "Search"].map(name => dialog.getByRole("button", { name, exact: true })), height);
    expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  });

  test(`${pack} digest controls and notification switches align across cards`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?pack=${pack}#/notifications/settings`);
    const desktop = page.getByRole("switch", { name: /^Show notifications on the desktop/ });
    const urgent = page.getByRole("switch", { name: /^Allow P0 interruptions/ });
    const time = page.getByLabel("Add digest time");
    const add = page.getByRole("button", { name: "Add time" });
    await expectRow([time, add], height);
    for (const width of [1440, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const switches = desktop.or(urgent);
      await expect(switches).toHaveCount(2);
      const [first, second] = await switches.evaluateAll(elements => elements.map(el => {
        const { x, width, height } = el.getBoundingClientRect();
        return { x, width, height };
      }));
      expect(first.height).toBeGreaterThan(0);
      expect(second).toEqual(first);
      for (const control of [time, add]) {
        const rect = await box(control);
        expect(rect.height).toBe(height);
        expect(rect.x + rect.width).toBeLessThanOrEqual(width);
      }
    }
  });

  test(`${pack} group creation keeps fields spaced and stationary while editing the optional email`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/groups`);
    await page.getByRole("button", { name: "Create group" }).click();
    const dialog = page.getByRole("dialog", { name: "Create group" });
    const email = dialog.getByLabel("Group email");
    const nextStep = dialog.getByRole("button", { name: "Next", exact: true });
    const description = dialog.getByLabel("Description");
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(email).toBeVisible();
      await dialog.getByLabel("Name", { exact: true }).fill("Research");
      await page.evaluate(() => document.fonts.ready);
      const field = await box(email);
      const next = await box(dialog.locator("label").filter({ has: page.getByLabel("Description") }));
      expect(next.y - field.y - field.height).toBeGreaterThanOrEqual(12);
      const before = await box(description);
      await email.fill("group@example.com");
      await expect(nextStep).toBeEnabled();
      expect(await box(description)).toEqual(before);
      await email.clear();
      await expect(nextStep).toBeEnabled();
      expect(await box(description)).toEqual(before);
      await expectRow([dialog.getByRole("button", { name: "Cancel", exact: true }), nextStep], height);
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    }
  });

  test(`${pack} contact editor keeps icon targets square and aligns phone fields on narrow screens`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/?pack=${pack}#/contacts`);
    const create = { name: "Create contact", exact: true };
    await page.getByRole("button", create).first().click();
    const dialog = page.getByRole("dialog");
    if (pack === "slack") await dialog.getByRole("button", create).click();
    const cancel = dialog.getByRole("button", { name: "Cancel" });
    const favorite = dialog.getByRole("button", { name: "Favorite" });
    const save = dialog.getByRole("button", { name: "Save", exact: true });
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const [back, star] = await expectRow([cancel, favorite, save], height);
      expect(back.width).toBe(height);
      expect(star.width).toBe(height);
      await expectCenteredIcon(cancel);
      await expectCenteredIcon(favorite);
      await expectRow([dialog.getByRole("combobox", { name: "Calling code" }), dialog.getByLabel("Phone number")], height);
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    }
  });

  test(`${pack} language search spans the dialog and stays put when no choices match`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/settings`);
    await page.getByLabel("Interface language").click();
    const dialog = page.getByRole("dialog", { name: "Choose a language" });
    const search = dialog.getByRole("searchbox", { name: "Search languages" });
    const save = dialog.getByRole("button", { name: "Save" });
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const field = await box(search);
      const action = await box(save);
      expect(Math.abs(action.x + action.width - field.x - field.width)).toBeLessThanOrEqual(1);
      await search.fill("no such language");
      await expect(dialog.getByRole("status")).toBeVisible();
      expect(await box(search)).toEqual(field);
      expect(await box(save)).toEqual(action);
      await search.clear();
    }
  });

  test(`${pack} radio buttons align with the first line of a multi-line option`, async ({ page }) => {
    await page.goto(`/?pack=${pack}#/admin/p/organization.account`);
    const radio = page.getByRole("radio", { name: /^Only invited people/ });
    for (const width of [1440, 320]) {
      await page.setViewportSize({ width, height: 900 });
      await expect(radio).toBeVisible();
      const { mark, firstLine } = await radio.evaluate(el => {
        const label = el.closest("label")!.querySelector("strong")!;
        return {
          mark: el.getBoundingClientRect().toJSON(),
          firstLine: label.getBoundingClientRect().top + parseFloat(getComputedStyle(label).lineHeight) / 2,
        };
      });
      expect(mark.width).toBe(pack === "google" ? 20 : 18);
      expect(mark.height).toBe(mark.width);
      expect(Math.abs(mark.y + mark.height / 2 - firstLine)).toBeLessThanOrEqual(1);
    }
  });
}

test("Dynamic group rules fit a phone and dismiss one layer at a time", async ({ page }) => {
  await page.goto("/#/admin/p/organization.groups");
  const trigger = page.getByRole("button", { name: "Create dynamic group" });
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "Create dynamic group" });
  const name = dialog.getByRole("textbox").first();
  await name.fill("Europe");
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 700 });
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await dialog.locator("select").first().click();
  await page.keyboard.press("Escape");
  await expect(name).toHaveValue("Europe");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});
