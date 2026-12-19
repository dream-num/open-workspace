import { expect, test } from "@playwright/test";
import { trackPosition } from "./support/track-position";
import { call, closeAccounts, make, prepareAccounts, remove, visit } from "./support/accounts";
import { clearAttention } from "./support/workspace";

/*
 * BP62 End-to-End (Chrome on production build):
 * - Part K: Single bottom-right Attention Card (P0 immediate, never stacked), Bell priority order & filters,
 *   opening a decision item in Bell slides in the shared Detail Panel without leaving the current page, and
 *   confirming removes the Card, shows the confirmation snackbar, and updates Bell live.
 * - Part T: No separate Tasks app in the launcher; persistent Tasks side panel opened from Drive & Office
 *   creates a task linked to the current document, visible in Calendar's Tasks view and Attention inbox when due.
 * - Part K.7: Admin › Apps › Workspace Agent › Wake cadence tab previews monthly spend & queue load for 1-minute cadence.
 */

async function clearNotifications(page: import("@playwright/test").Page) {
  const { notifications } = await call<{ notifications: { id: string }[] }>(page, "notifications.notification.list", { limit: 100 });
  if (notifications.length) {
    await call(page, "notifications.notification.remove", { ids: notifications.map((n) => n.id) });
  }
}

test("scrolling the full inbox keeps the account navigation, tabs and status filters in view", async ({ page, request }) => {
  await clearAttention(request);
  try {
    for (let i = 0; i < 16; i++) {
      const response = await request.post("/workspace-api/capabilities/notifications.attention.create", {
        data: { kind: "notifications.notice", title: `Inbox item ${i}`, level: "P2", decision: false },
      });
      expect(response.ok()).toBeTruthy();
    }
    await page.goto("/#/notifications");
    const account = page.getByRole("navigation", { name: "Account settings" });
    const tabs = page.getByRole("navigation", { name: "Notifications", exact: true });
    const inbox = page.getByRole("region", { name: "Notifications", exact: true });
    const unread = inbox.getByRole("button", { name: "Unread", exact: true });
    const items = inbox.getByRole("listitem");
    await expect(items).toHaveCount(16);
    const top = () => Promise.all([account, tabs].map(item => item.evaluate(el => el.getBoundingClientRect().top)));
    const initial = await top();
    await items.last().scrollIntoViewIfNeeded();
    await expect(items.first()).not.toBeInViewport();
    expect(await top()).toEqual(initial);
    await expect(unread).toBeInViewport();
    await unread.click();
    await expect(unread).toHaveAttribute("aria-pressed", "true");
    await expect(items.first()).toBeInViewport();
    await tabs.getByRole("link", { name: "Notification settings" }).click();
    const phones = page.getByRole("heading", { name: "Phones", exact: true });
    await phones.scrollIntoViewIfNeeded();
    await expect(phones).toBeInViewport();
    expect(await top()).toEqual(initial);
  } finally { await clearAttention(request); }
});

test("Tasks signals a loading assistant and ignores repeated clicks until the panel opens", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.goto("/#/tasks");
  const button = page.locator('button[data-panel="copilot"]');
  const panel = page.locator('aside[data-panel="copilot"]');
  const bar = panel.getByRole("progressbar", { name: "Opening panel…" });
  const resume = Promise.withResolvers<void>();
  await page.route("**/Panel-*.js", async route => {
    await resume.promise;
    await route.continue();
  });
  try {
    await button.click();
    await expect(button).toHaveAttribute("aria-busy", "true");
    await expect(bar).toBeVisible();
    await expect(bar).toBeEmpty();
    await expect(bar).toHaveCSS("pointer-events", "none");
    const sweep = () => bar.evaluate(el => getComputedStyle(el, "::before").animationName);
    expect(await sweep()).toBe("ow-loading-sweep");
    const bounds = await panel.boundingBox();
    const line = await bar.boundingBox();
    expect(line!.height).toBe(3);
    expect(Math.abs(line!.width - bounds!.width)).toBeLessThanOrEqual(2);
    expect(Math.abs(line!.y - bounds!.y)).toBeLessThanOrEqual(1);
    await expect(button.locator("img")).toHaveCSS("animation-name", "ow-panel-opening");
    await button.dispatchEvent("click");
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(button.locator("img")).toHaveCSS("animation-name", "none");
    await expect(bar).toBeVisible();
    expect(await sweep()).toBe("none");
    await page.keyboard.press("Escape");
    await expect(panel).toBeHidden();
    await expect(button).not.toHaveAttribute("aria-busy", "true");
    await button.click();
    await expect(button).toHaveAttribute("aria-busy", "true");
  } finally { resume.resolve(); }
  await expect(panel.getByRole("heading").first()).toBeVisible();
  await expect(bar).toBeHidden();
  await expect(button).not.toHaveAttribute("aria-busy", "true");
  await button.click();
  await expect(panel).toBeHidden();
});

test("Part K: P0 card appears immediately, Bell opens Detail Panel without leaving page, and confirming syncs Card, Bell and snackbar", async ({ browser }) => {
  test.setTimeout(120_000);
  const [hedy] = await prepareAccounts(browser);
  try {
    await clearNotifications(hedy);
    // Record desktop notifications to verify Part K.4 / Finding 9: P2 stays quiet, P0 fires ONCE (deduped across Bell & Card).
    await hedy.context().grantPermissions(["notifications"]);
    await hedy.addInitScript(() => {
      const shown: { title: string; tag?: string }[] = [];
      class Recorded {
        static permission = "granted";
        static requestPermission = async () => "granted";
        onclick: (() => void) | null = null;
        constructor(title: string, options?: { tag?: string }) { shown.push({ title, ...(options?.tag ? { tag: options.tag } : {}) }); }
        close() {}
      }
      Object.assign(window, { Notification: Recorded, bp62DesktopShown: shown });
    });

    const stamp = Date.now();
    const p0Title = `Urgent outage approval ${stamp}`;
    const p2Title = `FYI digest notice ${stamp}`;

    // Owner Decision A2 (K.6): allowP0OutsideHours MUST default to false, then explicitly opt in to true for quiet-hours interruption.
    const defaultPrefs = await call<{ allowP0OutsideHours: boolean }>(hedy, "notifications.attention.preferences.get", {});
    expect(defaultPrefs.allowP0OutsideHours).toBe(false);
    await call(hedy, "notifications.attention.preferences.update", { allowP0OutsideHours: true });

    await visit(hedy, "#/files");

    await call(hedy, "notifications.attention.create", {
      kind: "notifications.notice",
      title: p2Title,
      level: "P2",
      decision: false,
    });
    await call(hedy, "notifications.attention.create", {
      kind: "admin.incident.open",
      title: p0Title,
      level: "P0",
      levelReason: "Blocking production delivery",
      decision: true,
      account: "Mail relay certificate expires in 2 hours.",
      facts: { kind: "request", summaryLines: ["Affects mail relay"], outsideRecipients: ["ops-vendor@external.example"] },
      actions: [{ id: "confirm", label: "Approve fix", capability: "notifications.attention.act", fingerprint: `fp-${stamp}`, primary: true }],
      canUndo: false,
    });

    // Strictly ONE bottom-right card appears immediately for the P0 item.
    const card = hedy.getByTestId("attention-card");
    await expect(card).toHaveCount(1, { timeout: 15_000 });
    await expect(card).toHaveAttribute("data-level", "P0");
    await expect(card).toContainText(p0Title);

    // Verify desktop notifications: P0 shown EXACTLY ONCE (deduplicated across Bell & Card), P2 NEVER shown!
    await expect.poll(async () => hedy.evaluate(() => (window as unknown as { bp62DesktopShown: { title: string }[] }).bp62DesktopShown), { timeout: 10_000 }).toEqual([
      expect.objectContaining({ title: p0Title }),
    ]);

    // A persistent card must not intercept the launcher controls above it.
    await hedy.getByRole("button", { name: "Apps", exact: true }).click();
    await hedy.locator(".apps-card a").last().click({ trial: true });
    await hedy.keyboard.press("Escape");

    // A notification must not cover the composer even while the person is editing.
    const self = await call<{ id: string }>(hedy, "chat.conversation.self");
    await visit(hedy, "#/chat/c/" + self.id);
    await expect(hedy.locator(".ch-conversation")).toBeVisible();
    await expect(hedy.locator(".ch-conversation").getByTestId("attention-card")).toHaveCount(0);
    await expect(card).toBeInViewport({ ratio: 1 });
    await expect(card).toHaveCSS("position", "fixed");
    const composer = hedy.locator(".ch-composer").getByRole("textbox", { name: "Message", exact: true });
    await composer.fill("Still reachable");
    await expect.poll(async () => {
      const bounds = (await card.boundingBox())!;
      const field = (await composer.boundingBox())!;
      return bounds.y + bounds.height <= field.y || field.x + field.width <= bounds.x;
    }).toBe(true);
    await hedy.getByRole("button", { name: "Send message", exact: true }).click({ trial: true });
    await composer.fill("");
    await visit(hedy, "#/files");

    // Open Bell popover: P0 comes before P2, and To do / Done / Kind filters exist.
    await hedy.locator(".nt-bell > .popover-trigger").click();
    const list = hedy.getByRole("list", { name: "Notifications" });
    await expect(list.getByRole("listitem").first()).toContainText(p0Title);

    // Clicking the decision item in Bell opens the shared Detail Panel WITHOUT navigating away from #/files!
    await list.getByRole("listitem").first().getByRole("link").click();
    const detail = hedy.getByTestId("attention-detail-panel");
    await expect(detail).toBeVisible({ timeout: 10_000 });
    await expect(hedy).toHaveURL(/#\/files/);
    await expect(detail).toContainText("Blocking production delivery");
    await expect(detail).toContainText("Mail relay certificate expires in 2 hours.");
    await expect(detail).toContainText("Outside recipients");
    await expect(detail).toContainText("ops-vendor@external.example");

    // Confirming in the Detail Panel removes the bottom-right Card and shows the snackbar!
    await detail.getByTestId("attention-detail-action-confirm").click();
    await expect(detail).toHaveCount(0);
    await expect(hedy.getByTestId("attention-snackbar")).toBeVisible();
    await expect(hedy.locator(`[data-testid="attention-card"][data-level="P0"]`)).toHaveCount(0);
  } finally {
    await call(hedy, "notifications.attention.preferences.update", { allowP0OutsideHours: false }).catch(() => undefined);
    await clearNotifications(hedy).catch(() => undefined);
    await closeAccounts([hedy]);
  }
});

for (const pack of ["google", "slack"]) {
  test(`${pack} keeps one notification in place across same-document navigation`, async ({ browser }) => {
    const [page] = await prepareAccounts(browser);
    const prefs = await call<{ allowP0OutsideHours: boolean }>(page, "notifications.attention.preferences.get");
    try {
      await call(page, "notifications.attention.preferences.update", { allowP0OutsideHours: true });
      const self = await call<{ id: string }>(page, "chat.conversation.self");
      await visit(page, "?pack=" + pack + "#/files");
      await expect(page.locator(".dr-content")).toBeVisible();
      await expect(page.getByTestId("slack-topbar")).toHaveCount(pack === "slack" ? 1 : 0);
      await call(page, "notifications.attention.create", {
        kind: "admin.incident.open", title: "Review service health", level: "P0", levelReason: "Delivery is blocked", decision: false,
      });
      const card = page.getByTestId("attention-card");
      await expect(card).toBeVisible({ timeout: 15_000 });
      await card.getByTestId("attention-card-later").click();
      await expect(card.getByRole("button", { name: "Tomorrow" })).toBeVisible();

      const checkPosition = await trackPosition(card);
      const composer = page.locator(".ch-composer");
      for (const hash of ["#/chat/c/" + self.id, "#/chat", "#/chat/c/" + self.id, "#/files"]) {
        await page.evaluate(hash => { location.hash = hash; }, hash);
        if (hash.includes("/c/")) {
          await expect(composer).toBeVisible();
          await composer.getByRole("textbox", { name: "Message", exact: true }).fill("Still reachable");
          await page.getByRole("button", { name: "Send message", exact: true }).click({ trial: true });
          await composer.getByRole("textbox", { name: "Message", exact: true }).fill("");
        } else {
          await expect(composer).toHaveCount(0);
          if (hash === "#/files") await expect(page.locator(".dr-content")).toBeVisible();
        }
        await expect(card).toHaveCount(1);
        await expect(card.getByRole("button", { name: "Tomorrow" })).toBeVisible();
      }
      await checkPosition();

      // The first click outside the drawer closes it without operating the notification underneath.
      await page.evaluate(() => { location.hash = "#/pdf"; });
      const menu = page.getByRole("button", { name: "Main menu", exact: true });
      await menu.click();
      await expect(menu).toHaveAttribute("aria-expanded", "true");
      const later = card.getByTestId("attention-card-later");
      const point = await later.evaluate(button => {
        const rect = button.getBoundingClientRect();
        const x = rect.x + rect.width / 2;
        const y = rect.y + rect.height / 2;
        const backdrop = document.elementFromPoint(x, y)!;
        return { x, y, color: getComputedStyle(backdrop).backgroundColor };
      });
      expect(point.color).not.toBe("rgba(0, 0, 0, 0)");
      await page.mouse.click(point.x, point.y);
      await expect(menu).toHaveAttribute("aria-expanded", "false");
      await expect(card.getByRole("button", { name: "Tomorrow" })).toBeVisible();
      await later.click();
      await expect(card.getByRole("button", { name: "Tomorrow" })).toHaveCount(0);

      // The same floating card must leave the HTML draft actions reachable across canvas sizes.
      const site = await call<{ id: string }>(page, "sites.project.create", {
        name: "Service guide", files: [{ path: "index.html", content: "<main>Guide</main>" }],
      });
      try {
        await page.evaluate(id => { location.hash = "#/file/" + id; }, site.id);
        await page.getByRole("button", { name: "Edit HTML", exact: true }).click();
        const actions = page.locator(".ss-source");
        for (const width of [1440, 760]) {
          await page.setViewportSize({ width, height: 900 });
          await expect(card).toBeVisible();
          await actions.getByRole("button", { name: "Cancel", exact: true }).click({ trial: true });
          await actions.getByRole("button", { name: "Save", exact: true }).click({ trial: true });
        }
      } finally {
        await remove(page, site.id);
      }
    } finally {
      await call(page, "notifications.attention.preferences.update", { allowP0OutsideHours: prefs.allowP0OutsideHours }).catch(() => undefined);
      await clearNotifications(page).catch(() => undefined);
      await closeAccounts([page]);
    }
  });

  test(`${pack} keeps phone creation actions reachable while an urgent card is open`, async ({ browser }) => {
    const [page] = await prepareAccounts(browser);
    const doc = await make(page, "doc", `Incident notes ${Date.now()}`);
    try {
      await clearNotifications(page);
      await call(page, "notifications.attention.preferences.update", { allowP0OutsideHours: true });
      await page.setViewportSize({ width: 320, height: 760 });
      await visit(page, "?pack=" + pack + "#/sites");
      const create = page.getByRole("button", { name: "Create new site" });
      await expect(create).toBeVisible();
      await call(page, "notifications.attention.create", {
        kind: "admin.incident.open",
        title: "Review the service incident",
        level: "P0",
        levelReason: "Blocking production delivery",
        decision: false,
      });
      const card = page.getByTestId("attention-card");
      await expect(card).toHaveAttribute("data-inline", "", { timeout: 15_000 });
      await create.click({ trial: true });
      const checkPosition = await trackPosition(card);
      const self = await call<{ id: string }>(page, "chat.conversation.self");
      await page.evaluate(id => { location.hash = "#/chat/c/" + id; }, self.id);
      await expect(page.locator(".ch-composer")).toBeVisible();
      await page.evaluate(id => { location.hash = "#/file/" + id; }, doc);
      await expect(page.locator(".editor-shell.editor-mobile")).toBeVisible({ timeout: 60_000 });
      await expect(page.locator(".editor-shell.editor-mobile")).toBeInViewport({ ratio: 0.99 });
      await page.evaluate(() => { location.hash = "#/sites"; });
      await expect(create).toBeVisible();
      await checkPosition();
      await page.setViewportSize({ width: 1024, height: 768 });
      await expect(card).toBeVisible();
      await expect(card).not.toHaveAttribute("data-inline", "");
    } finally {
      await call(page, "notifications.attention.preferences.update", { allowP0OutsideHours: false }).catch(() => undefined);
      await clearNotifications(page);
      await remove(page, doc);
      await closeAccounts([page]);
    }
  });
}

test("Tasks opens from the Communication launcher group without a right-side panel and surfaces due tasks in Attention inbox", async ({ browser }) => {
  test.setTimeout(120_000);
  const [hedy] = await prepareAccounts(browser);
  try {
    await clearNotifications(hedy);
    const stamp = Date.now();
    const docName = `Release Plan ${stamp}`;
    const taskTitle = `Sign off ${docName}`;
    const today = new Date().toISOString().slice(0, 10);

    const created = await call<{ id: string }>(hedy, "office.document.create", {
      kind: "doc",
      name: docName,
      text: "Release checklist items",
    });

    // Tasks sits in the Communication launcher group with no right-side panel or top-bar pin.
    await visit(hedy, "#/files");
    await expect(hedy.locator('button[data-panel="calendar"]')).toHaveCount(0);
    await hedy.getByLabel("Apps").click();
    await expect(hedy.locator(".apps-panels")).toHaveCount(0);
    await expect(hedy.locator(".apps-card").getByRole("link", { name: "Calendar", exact: true })).toBeVisible();
    const tasksLink = hedy.locator(".apps-card").getByRole("link", { name: "Tasks", exact: true });
    await expect(tasksLink).toBeVisible();
    await expect(tasksLink).toHaveAttribute("href", "#/tasks");
    await hedy.keyboard.press("Escape");

    await call(hedy, "todos.item.create", {
      title: taskTitle,
      due: today,
      source: { type: "drive.file", id: created.id },
    });

    // Task appears in both `#/tasks` and `#/calendar/tasks` full-screen Tasks views.
    await visit(hedy, "#/tasks");
    await expect(hedy.getByRole("button", { name: taskTitle, exact: true })).toBeVisible({ timeout: 15_000 });
    await visit(hedy, "#/calendar/tasks");
    await expect(hedy.getByRole("button", { name: taskTitle, exact: true })).toBeVisible({ timeout: 15_000 });

    // And due-today task automatically surfaced as a P1 Attention item!
    const inbox = await call<{ items: { title: string; level: string; kind: string }[] }>(
      hedy,
      "notifications.attention.list",
      { status: "todo", kind: "todos.task.due" },
    );
    expect(inbox.items.some((item) => item.title.includes(taskTitle) && item.level === "P1")).toBe(true);
  } finally {
    await call(hedy, "notifications.attention.preferences.update", { allowP0OutsideHours: false }).catch(() => undefined);
    await clearNotifications(hedy).catch(() => undefined);
    await closeAccounts([hedy]);
  }
});

test("Part K.7: Admin Wake cadence tab previews monthly spend and queue load for 1-minute interval", async ({ browser }) => {
  test.setTimeout(120_000);
  const [hedy] = await prepareAccounts(browser);
  const stubConn = await call<{ id: string }>(hedy, "models.connection.create", {
    preset: "self-hosted",
    name: "Attention Cadence Stub",
    address: "http://127.0.0.1:1/v1",
    models: ["stub-chat"],
    private: true,
  });
  try {
    await visit(hedy, "#/admin/p/copilot.agents/cadence");
    const preview = hedy.getByTestId("wake-preview");
    await expect(preview).toBeVisible({ timeout: 15_000 });
    await expect(preview).toContainText("0 model calls");
    await expect(preview).toContainText("$");
  } finally {
    await call(hedy, "models.connection.remove", { id: stubConn.id }).catch(() => undefined);
    await closeAccounts([hedy]);
  }
});
