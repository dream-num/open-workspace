import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";
import { startPushServices } from "./support/push-services.mjs";

/*
 * Notifications (K3): the bell in every header with its list and unread count, desktop notifications through the
 * browser where the person allowed them, the settings per app, and push to phones. The phones are the stand-in for
 * the push services of tests/support, started here and given to the workspace as its credentials: a push it keeps is
 * a push a closed phone would have shown. The package's acceptance is the first case.
 */

interface Push { service: string; token: string; title: string; body?: string; payload: { notification: string; link?: string; unread: number } }
type StandIn = Awaited<ReturnType<typeof startPushServices>>;
let standIn: StandIn;
test.beforeAll(async () => { standIn = await startPushServices(); });
test.afterAll(async () => { await standIn?.close(); });
test.beforeEach(() => standIn.reset());

const MENTION_DELAY = "notifications.mention.delaySeconds";
// The organization's own delay is given up again, so that the files after this one meet the default.
test.afterAll(async ({ browser }) => {
  const [hedy] = await prepareAccounts(browser);
  try {
    const own = (await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" })).find((setting) => setting.key === MENTION_DELAY)?.own;
    if (own) await call(hedy, "admin.setting.change", { key: MENTION_DELAY, expectedVersion: own.version });
  } finally { await closeAccounts([hedy]); }
});

const userId = async (page: Page): Promise<string> => (await (await page.request.get(api("session"))).json()).principal.user.id;
/** A native app signs in through the device grant and can close after its token is registered. */
async function registerPhone(page: Page, input: { service: string; token: string; appId: string; name: string }) {
  const grant = "urn:ietf:params:oauth:grant-type:device_code";
  const registration = await page.request.post(api("oauth/register"), { data: { client_name: input.name, grant_types: [grant, "refresh_token"] } });
  expect(registration.ok()).toBe(true);
  const { client_id } = await registration.json();
  const device = await page.request.post(api("oauth/device"), { form: { client_id, scope: "read write" } });
  expect(device.ok()).toBe(true);
  const { user_code, device_code } = await device.json();
  const consent = await page.evaluate(async (code: string) => {
    const post = (path: string, body: object) => fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    // The page's answer names the account and the organization it showed (AGF-030).
    const asked = await (await post("/workspace-api/oauth/request", { userCode: code })).json();
    const response = await post("/workspace-api/oauth/consent", { userCode: code, approve: true, account: asked.person?.id, workspace: asked.workspace?.id });
    return { status: response.status, detail: response.ok ? "" : await response.text() };
  }, user_code);
  expect(consent.status, consent.detail).toBe(200);
  const token = await page.request.post(api("oauth/token"), { form: { grant_type: grant, client_id, device_code } });
  expect(token.ok()).toBe(true);
  const { access_token } = await token.json();
  const result = await page.request.post(api("capabilities/notifications.device.register"), {
    headers: { authorization: "Bearer " + access_token }, data: input,
  });
  expect(result.ok(), await result.text()).toBe(true);
  return await result.json() as { id: string };
}
/** Gives the organization the stand-in's credentials, as an administrator sets them in Admin, and points the providers at it. */
async function connectPhones(hedy: Page) {
  const { endpoints, values, secrets } = standIn.setup();
  const kept = await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" });
  for (const [key, value] of [...Object.entries(values), ...Object.entries(secrets)]) {
    await call(hedy, "admin.setting.change", { key, value, expectedVersion: kept.find((setting) => setting.key === key)?.own?.version ?? 0 });
  }
  await call(hedy, "notificationsfixture.push.point", { endpoints });
  // These cases are about what is told and to which phone, not when: the organization tells a mention at once here.
  // The delay before a mention is told, its notice and its Undo are in tests/mention-delay.spec.ts (MN1).
  await call(hedy, "admin.setting.change", { key: MENTION_DELAY, value: 0, expectedVersion: kept.find((setting) => setting.key === MENTION_DELAY)?.own?.version ?? 0 });
}
/** Removes what a case left: the person's notifications, and their phones. */
async function clear(page: Page) {
  const { notifications } = await call<{ notifications: { id: string }[] }>(page, "notifications.notification.list", { limit: 100 });
  if (notifications.length) await call(page, "notifications.notification.remove", { ids: notifications.map((entry) => entry.id) });
  for (const device of await call<{ id: string; revokedAt?: number }[]>(page, "notifications.device.list")) {
    if (device.revokedAt === undefined) await call(page, "notifications.device.revoke", { device: device.id });
  }
}
/** Records what the page shows on the desktop, in place of the system's own notifications. */
async function watchDesktop(page: Page) {
  await page.context().grantPermissions(["notifications"]);
  await page.addInitScript(() => {
    const shown: { title: string; body?: string }[] = [];
    class Recorded {
      static permission = "granted";
      static requestPermission = async () => "granted";
      onclick: (() => void) | null = null;
      constructor(title: string, options?: { body?: string }) { shown.push({ title, ...(options?.body ? { body: options.body } : {}) }); }
      close() {}
    }
    Object.assign(window, { Notification: Recorded, shownOnDesktop: shown });
  });
}
const shownOnDesktop = (page: Page) => page.evaluate(() => (window as unknown as { shownOnDesktop: { title: string; body?: string }[] }).shownOnDesktop);

test("an administrator configures mobile push in the console and checks a provider receipt (RAT-31)", async ({ browser }) => {
  const [owner] = await prepareAccounts(browser);
  const route = "#/admin/p/notifications.push";
  try {
    await connectPhones(owner);
    const key = "notifications.fcm.serviceAccount";
    const settings = await call<{ key: string; own?: { version: number } }[]>(owner, "admin.setting.list", { scope: "organization" });
    await call(owner, "admin.setting.change", { key, expectedVersion: settings.find(setting => setting.key === key)!.own!.version });
    await visit(owner, route);
    await expect(owner.getByRole("row", { name: "FCM Incomplete" })).toBeVisible();
    await owner.getByRole("link", { name: "Configure provider credentials" }).click();
    const field = owner.getByRole("region", { name: "FCM service account", exact: true });
    await field.getByRole("button", { name: "Change" }).click();
    const password = field.locator('input[type="password"]');
    await expect(password).toHaveValue("");
    await password.fill(standIn.setup().secrets[key]);
    await field.getByRole("button", { name: "Save" }).click();
    await expect(field.getByText("Set", { exact: true })).toBeVisible();
    const stamp = Date.now(), name = "Diagnostic phone " + stamp;
    await registerPhone(owner, { service: "fcm", token: "r10-diagnostic-phone-" + stamp, name, appId: "org.example.workspace" });
    await visit(owner, route);
    await expect(owner.getByRole("row", { name: "FCM Configured" })).toBeVisible();
    await owner.getByRole("button", { name: "Check call gateway" }).click();
    await expect(owner.getByText("The gateway accepted the credentials and supports the native call protocol.")).toBeVisible();
    await owner.getByRole("button", { name: "Send a test notification" }).click();
    await expect(owner.getByText(name + " (FCM) · Accepted by provider", { exact: true })).toBeVisible();
  } finally { await closeAccounts([owner]); }
});

test("a mention reaches a phone that is closed, a revoked device gets nothing, and the notification is rendered in the recipient's language and zone", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const [hedy, ada, grace] = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  type Preferences = { preferences: Record<"uiLocale" | "formatLocale" | "timeZone", { version: number }> };
  const versions = async () => (await call<Preferences>(grace, "localization.preferences.get", {})).preferences;
  try {
    await connectPhones(hedy);
    await clear(grace);
    const graceId = await userId(grace);
    // Grace reads Chinese and lives in Shanghai. Her phone registered while its app was open; the app is closed now.
    const before = await versions();
    await call(grace, "localization.preferences.update", { changes: {
      uiLocale: { value: "zh-CN", expectedVersion: before.uiLocale.version }, formatLocale: { value: "zh-CN", expectedVersion: before.formatLocale.version },
      timeZone: { value: "Asia/Shanghai", expectedVersion: before.timeZone.version },
    } });
    const phone = await registerPhone(grace, { service: "apns", token: `apns-${stamp}`, appId: "org.example.workspace", name: "Grace's iPhone" });
    const android = await registerPhone(grace, { service: "huawei", token: `huawei-${stamp}`, appId: "org.example.workspace", name: "Grace's Huawei" });
    await visit(grace, "#/files");
    await expect(grace.getByRole("button", { name: "通知", exact: true })).toBeVisible();

    // Ada mentions Grace in a comment: both phones are reached, in Chinese, with Ada named as the directory names her.
    await call(ada, "notificationsfixture.mention.create", { user: graceId, file: `file-${stamp}`, comment: "c1" });
    await expect.poll(() => (standIn.pushes() as Push[]).map((push) => push.service).sort(), { timeout: 15_000 }).toEqual(["apns", "huawei"]);
    for (const push of standIn.pushes() as Push[]) {
      expect(push.title).toBe("Ada Lovelace在评论中提到了你");
      expect(push.payload).toMatchObject({ link: `/d/file-${stamp}`, unread: 1 });
    }
    // Her page shows the same, at once and in her language.
    await grace.getByRole("button", { name: "通知：1 条未读", exact: true }).click();
    await expect(grace.getByRole("list", { name: "通知" }).getByRole("link")).toContainText("Ada Lovelace在评论中提到了你");

    // A meeting planned in Tokyo, told through the port: her own wall clock, with Tokyo's beside it.
    await call(ada, "notificationsfixture.meeting.invite", { users: [graceId], title: "Review", start: "2026-11-24T01:00:00.000Z", timeZone: "Asia/Tokyo", key: `meeting-${stamp}` });
    await expect.poll(() => (standIn.pushes() as Push[]).length, { timeout: 15_000 }).toBe(4);
    const invitation = (standIn.pushes() as Push[]).find((push) => push.title === "Ada Lovelace邀请你参加Review" && push.service === "apns")!;
    expect(invitation.body?.replace(/\b0(\d:)/g, "$1")).toMatch(/^开始时间：11月24日周二 9:00（GMT\+9 10:00）$/);

    // Grace removes her iPhone, and Huawei's service says the other phone is gone: neither gets the next mention.
    await call(grace, "notifications.device.revoke", { device: phone.id });
    standIn.script(`huawei-${stamp}`, [{ gone: true }]);
    await call(ada, "notificationsfixture.mention.create", { user: graceId, file: `file-${stamp}`, comment: "c2" });
    await expect.poll(async () => (await call<{ unread: number }>(grace, "notifications.notification.count")).unread, { timeout: 15_000 }).toBe(3);
    await expect.poll(async () => (await call<{ id: string; revokedBy?: string }[]>(grace, "notifications.device.list")).find((device) => device.id === android.id)?.revokedBy, { timeout: 15_000 }).toBe("service");
    await call(ada, "notificationsfixture.mention.create", { user: graceId, file: `file-${stamp}`, comment: "c3" });
    await expect.poll(async () => (await call<{ unread: number }>(grace, "notifications.notification.count")).unread, { timeout: 15_000 }).toBe(4);
    await grace.waitForTimeout(1_000);
    expect((standIn.pushes() as Push[]).length).toBe(4);
  } finally {
    // Grace reads English again, as the other cases expect her to.
    const after = await versions().catch(() => undefined);
    if (after) await call(grace, "localization.preferences.reset", { expectedVersions: { uiLocale: after.uiLocale.version, formatLocale: after.formatLocale.version, timeZone: after.timeZone.version } }).catch(() => undefined);
    await clear(grace).catch(() => undefined);
    await closeAccounts([hedy, ada, grace]);
  }
});

test("the bell puts a live mention first in All and waits for Show more before loading on scroll", async ({ browser }) => {
  test.setTimeout(120_000);
  const [hedy, ada, grace] = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  try {
    await connectPhones(hedy);
    await clear(ada);
    for (let i = 0; i < 20; i++) {
      await call(ada, "notifications.attention.create", {
        kind: "notifications.notice", title: `Priority notice ${i}`, level: "P1", decision: i === 0,
      });
    }
    await visit(ada, "#/files");
    const bell = ada.locator(".nt-bell > .popover-trigger");
    await bell.click();
    const panel = ada.locator(".nt-panel");
    await expect(panel.getByRole("button", { name: "All", exact: true })).toHaveAttribute("aria-pressed", "true");
    const list = panel.getByRole("list");
    const rows = list.getByRole("listitem");
    const more = panel.getByRole("button", { name: "Show more" });
    const mention = "Grace Hopper mentioned you in a comment";
    await expect(rows).toHaveCount(10);
    await call(grace, "notificationsfixture.mention.create", { user: await userId(ada), file: `file-${Date.now()}`, comment: "c1" });
    await expect(rows.first()).toContainText(mention, { timeout: 10_000 });
    await expect(panel.getByRole("button", { name: "Mark all as read (21)" })).toBeVisible();
    await expect(rows.first()).toBeInViewport();
    await rows.last().scrollIntoViewIfNeeded();
    await expect(more).toBeVisible();
    await expect(rows).toHaveCount(10);
    await more.click();
    await expect(rows).toHaveCount(20);
    await expect(panel.getByRole("status")).toHaveText("Scroll down to load more");
    await rows.last().scrollIntoViewIfNeeded();
    await expect(rows).toHaveCount(21);
    await expect(panel.getByRole("status")).toHaveCount(0);
    await expect(more).toHaveCount(0);
    await expect(list.getByText(mention)).toHaveCount(1);
    await panel.getByRole("button", { name: "Unread", exact: true }).click();
    await expect(rows).toHaveCount(10);
    await expect(list).toHaveJSProperty("scrollTop", 0);
    await expect(rows.first()).toBeInViewport();
    await panel.getByRole("button", { name: "To do", exact: true }).click();
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText("Priority notice 0");
    await expect(more).toHaveCount(0);
    await panel.getByRole("button", { name: "All", exact: true }).click();
    await panel.getByRole("combobox").selectOption("notifications.mention");
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(mention);
    await expect(more).toHaveCount(0);
    await panel.getByRole("combobox").selectOption("");
    await expect(rows.first()).toContainText(mention);
    await more.click();
    await expect(rows).toHaveCount(20);
    await bell.click();
    await expect(panel).toHaveCount(0);
    await bell.click();
    await expect(rows).toHaveCount(10);
    await expect(more).toBeVisible();
    await panel.getByRole("combobox").selectOption("notifications.mention");
    await expect(rows).toHaveCount(1);
    await panel.getByRole("button", { name: "Mark all as read (21)" }).click();
    await expect(panel.getByRole("button", { name: "Mark all as read", exact: true })).toBeDisabled();
    await expect(bell.locator(".nt-badge")).toHaveCount(0);
    expect((await call<{ unread: number }>(ada, "notifications.notification.count")).unread).toBe(0);
  } finally {
    await clear(ada);
    await closeAccounts([hedy, ada, grace]);
  }
});

test("the card and bell dismiss to the same list and See all keeps both filters for restoration", async ({ browser }) => {
  test.setTimeout(120_000);
  const [page] = await prepareAccounts(browser);
  const prefs = await call<{ allowP0OutsideHours: boolean }>(page, "notifications.attention.preferences.get");
  try {
    await clear(page);
    await call(page, "notifications.attention.preferences.update", { allowP0OutsideHours: true });
    await visit(page, "#/files");
    const title = "Service interruption";
    await call(page, "notifications.attention.create", {
      kind: "admin.incident.open", title, level: "P0", levelReason: "Service unavailable", decision: true,
    });
    const card = page.getByTestId("attention-card");
    await expect(card).toContainText(title, { timeout: 15_000 });
    await card.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(card).toHaveCount(0);
    await page.getByTestId("attention-snackbar").getByRole("button", { name: "Undo" }).click();
    await page.locator(".nt-bell > .popover-trigger").click();
    const panel = page.locator(".nt-panel");
    await panel.getByRole("button", { name: "To do", exact: true }).click();
    await expect(panel.getByRole("listitem")).toContainText(title);
    await panel.getByRole("listitem").hover();
    await panel.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(panel.getByText("No pending tasks or decisions.")).toBeVisible();
    await panel.getByRole("button", { name: "Dismissed", exact: true }).click();
    await expect(panel.getByRole("listitem")).toContainText(title);
    await panel.getByRole("button", { name: "Restore" }).click();
    await expect(panel.getByText("No dismissed notifications.")).toBeVisible();
    await panel.getByRole("button", { name: "All", exact: true }).click();
    await expect(panel.getByRole("listitem")).toContainText(title);
    await expect(card).toHaveCount(0);
    await call(page, "notifications.attention.create", {
      kind: "notifications.mention", title: "Project timeline", level: "P2", decision: false,
    });
    const mention = panel.getByRole("listitem").filter({ hasText: "Project timeline" });
    await mention.hover();
    await mention.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(mention).toHaveCount(0);
    await panel.getByRole("button", { name: "Dismissed", exact: true }).click();
    await panel.getByRole("combobox").selectOption("notifications.mention");
    await expect(mention).toBeVisible();
    await panel.getByRole("link", { name: "See all notifications" }).click();
    const center = page.getByRole("region", { name: "Notifications", exact: true });
    await expect(center.getByRole("button", { name: "Dismissed" })).toHaveAttribute("aria-pressed", "true");
    await expect(center.getByRole("combobox")).toHaveValue("notifications.mention");
    await expect(center.getByRole("button", { name: "Mark all as read" })).toHaveCount(0);
    await expect(center.getByRole("heading", { name: "Today" })).toBeVisible();
    await expect(center.getByRole("listitem")).toContainText("Project timeline");
    await expect(center.locator(".nt-level")).toHaveCount(0);
    await center.getByRole("button", { name: "Restore" }).click();
    await expect(center.getByText("No dismissed notifications.")).toBeVisible();
    await center.getByRole("button", { name: "All", exact: true }).click();
    await expect(center.getByRole("listitem")).toContainText("Project timeline");
    await center.getByRole("button", { name: "More actions" }).click();
    await expect(center.getByRole("button", { name: "Build digest" })).toBeVisible();
    await page.keyboard.press("Escape");
    await center.getByRole("listitem").hover();
    await center.getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(center.getByRole("listitem")).toHaveCount(0);
    await page.getByTestId("attention-snackbar").getByRole("button", { name: "Undo" }).click();
    await expect(center.getByRole("listitem")).toContainText("Project timeline");
    await expect(page.locator(".nt-badge")).toHaveCount(0);
    await expect(card).toHaveCount(0);
  } finally {
    await call(page, "notifications.attention.preferences.update", { allowP0OutsideHours: prefs.allowP0OutsideHours });
    await clear(page);
    await closeAccounts([page]);
  }
});

test("the bell counts what is unread, shows it on the desktop where allowed, and its list marks, dismisses and leads on", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const [hedy, ada, grace] = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  try {
    await connectPhones(hedy);
    await clear(ada);
    const adaId = await userId(ada);
    const target = await call<{ id: string }>(ada, "drive.folder.create", { name: "Notification destination " + stamp });
    await watchDesktop(ada);
    // Part K.4: desktop notifications default to P0 only plus the person's chosen kinds; opt mentions in here.
    await call(ada, "notifications.attention.preferences.update", { desktopKinds: ["notifications.mention"] });
    await visit(ada, "#/files");
    // Nothing unread: the bell stands before the launcher, without a count.
    const bell = ada.getByRole("button", { name: "Notifications", exact: true });
    await expect(bell).toBeVisible();
    await expect(ada.locator(".nt-badge")).toHaveCount(0);

    // Grace mentions Ada twice: the count follows without a reload, and the desktop shows each as it comes.
    await call(grace, "notificationsfixture.mention.create", { user: adaId, file: target.id, comment: "c1" });
    await expect(ada.getByRole("button", { name: "Notifications: 1 unread", exact: true })).toBeVisible({ timeout: 10_000 });
    await call(grace, "notificationsfixture.mention.create", { user: adaId, file: `file-${stamp}`, comment: "c2", readable: false });
    const counted = ada.getByRole("button", { name: "Notifications: 2 unread", exact: true });
    await expect(counted).toBeVisible({ timeout: 10_000 });
    await expect(ada.locator(".nt-badge")).toHaveText("2");
    await expect.poll(() => shownOnDesktop(ada), { timeout: 10_000 }).toEqual([
      { title: "Grace Hopper mentioned you in a comment" },
      { title: "Grace Hopper mentioned you in a comment", body: "You cannot open where it was written yet. Ask Grace Hopper to share it with you." },
    ]);

    // The panel: newest first, unread in bold with a dot, who and how long ago.
    await counted.click();
    const list = ada.getByRole("list", { name: "Notifications" });
    await expect(list.getByRole("listitem")).toHaveCount(2);
    await expect(list.getByRole("listitem").first()).toContainText("You cannot open where it was written yet.");
    await expect(list.getByRole("img", { name: "Unread" })).toHaveCount(2);
    // Marking one read keeps the panel open and lowers the count; marking it unread brings it back.
    await list.getByRole("listitem").first().hover();
    await list.getByRole("listitem").first().getByRole("button", { name: "Mark as read" }).click();
    await expect(ada.locator(".nt-badge")).toHaveText("1");
    await expect(list.getByRole("img", { name: "Unread" })).toHaveCount(1);
    await list.getByRole("listitem").first().hover();
    await list.getByRole("listitem").first().getByRole("button", { name: "Mark as unread" }).click();
    await expect(ada.locator(".nt-badge")).toHaveText("2");
    // Dismissing removes it from All and clears just its unread mark.
    await list.getByRole("listitem").first().hover();
    await list.getByRole("listitem").first().getByRole("button", { name: "Dismiss", exact: true }).click();
    await expect(list.getByRole("listitem")).toHaveCount(1);
    await expect(ada.locator(".nt-badge")).toHaveText("1");
    // Opening a notification marks it read and goes where it leads.
    await expect(list.getByRole("link")).toHaveAttribute("href", "/d/" + target.id);
    const opened = ada.waitForEvent("popup");
    await list.getByRole("link").click();
    const destination = await opened;
    await expect(destination).toHaveURL(new RegExp(`/#/folder/${target.id}$`));
    await destination.close();
    await expect(ada).toHaveURL(/#\/files$/);
    await expect.poll(async () => (await call<{ unread: number }>(ada, "notifications.notification.count")).unread).toBe(0);

    // The page: everything, or the unread ones; all marked read at once.
    await call(grace, "notificationsfixture.mention.create", { user: adaId, file: `file-${stamp}`, comment: "c3" });
    await visit(ada, "#/notifications");
    const page = ada.getByRole("region", { name: "Notifications" });
    await expect(page.getByRole("listitem")).toHaveCount(2);
    await page.getByRole("button", { name: "Unread", exact: true }).click();
    await expect(page.getByRole("listitem")).toHaveCount(1);
    await page.getByRole("button", { name: "Mark all as read (1)" }).click();
    await expect(page.getByText("You're all caught up.")).toBeVisible();
    await expect(ada.locator(".nt-badge")).toHaveCount(0);
  } finally {
    await clear(ada).catch(() => undefined);
    await closeAccounts([hedy, ada, grace]);
  }
});

test("the settings choose what each app tells, list the phones push reaches, and remove one", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const [hedy, ada, grace] = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  try {
    await connectPhones(hedy);
    await clear(ada);
    const adaId = await userId(ada);
    const phoneName = "Ada’s Pixel " + stamp;
    await registerPhone(ada, { service: "fcm", token: `fcm-${stamp}`, appId: "org.example.workspace", name: phoneName });
    await call(grace, "notificationsfixture.mention.create", { user: adaId, file: `file-${stamp}`, comment: "c1" });
    await expect.poll(() => (standIn.pushes() as Push[]).length, { timeout: 15_000 }).toBe(1);

    // From the bell to the settings.
    await visit(ada, "#/files");
    await ada.getByRole("button", { name: "Notifications: 1 unread", exact: true }).click();
    await ada.getByRole("link", { name: "Notification settings" }).click();
    await expect(ada).toHaveURL(/#\/notifications\/settings$/);
    await expect(ada.getByRole("heading", { name: "Desktop notifications" })).toBeVisible();
    await expect(ada.getByRole("switch", { name: /Show notifications on the desktop/ })).toBeVisible();

    // The phone is listed, and a test notification reaches it.
    const phones = ada.getByRole("region", { name: "Phones" });
    const phoneRow = phones.getByRole("listitem").filter({ hasText: phoneName });
    await expect(phoneRow).toContainText(phoneName);
    await expect(phoneRow).toContainText("Android");
    await phones.getByRole("button", { name: "Send a test notification" }).click();
    await expect(ada.getByRole("status").filter({ hasText: "Added to your list. Queued for 1 phone." })).toBeVisible();
    await expect.poll(() => (standIn.pushes() as Push[]).map((push) => push.title), { timeout: 15_000 }).toEqual(["Grace Hopper mentioned you in a comment", "Test notification"]);

    // Off for phones: the next mention is in the list and leaves for no phone.
    const apps = ada.getByRole("region", { name: "What each app tells you" });
    await apps.getByRole("checkbox", { name: "notificationsfixture: on my phones" }).uncheck();
    await expect(apps.getByRole("checkbox", { name: "notificationsfixture: on my phones" })).not.toBeChecked();
    await expect(apps.getByRole("checkbox", { name: "notificationsfixture: in the list" })).toBeEnabled();
    await call(grace, "notificationsfixture.mention.create", { user: adaId, file: `file-${stamp}`, comment: "c2" });
    await expect.poll(async () => (await call<{ unread: number }>(ada, "notifications.notification.count")).unread, { timeout: 15_000 }).toBe(3);
    // Off for the list: nothing at all, and the phones' box says why it is off.
    await apps.getByRole("checkbox", { name: "notificationsfixture: in the list" }).uncheck();
    await expect(apps.getByRole("checkbox", { name: "notificationsfixture: on my phones" })).toBeDisabled();
    await expect(apps.getByRole("checkbox", { name: "notificationsfixture: in the list" })).toBeEnabled();
    await call(grace, "notificationsfixture.mention.create", { user: adaId, file: `file-${stamp}`, comment: "c3" });
    await ada.waitForTimeout(1_500);
    expect((await call<{ unread: number }>(ada, "notifications.notification.count")).unread).toBe(3);
    expect((standIn.pushes() as Push[]).length).toBe(2);
    await apps.getByRole("checkbox", { name: "notificationsfixture: in the list" }).check();
    await apps.getByRole("checkbox", { name: "notificationsfixture: on my phones" }).check();
    await expect(apps.getByRole("checkbox", { name: "notificationsfixture: on my phones" })).toBeChecked();

    // Removed, the phone gets nothing more, and the list says by whom.
    await phones.getByRole("button", { name: "Remove " + phoneName }).click();
    await expect(phoneRow).toContainText("removed by you");
    await call(grace, "notificationsfixture.mention.create", { user: adaId, file: `file-${stamp}`, comment: "c4" });
    await expect.poll(async () => (await call<{ unread: number }>(ada, "notifications.notification.count")).unread, { timeout: 15_000 }).toBe(4);
    await ada.waitForTimeout(1_000);
    expect((standIn.pushes() as Push[]).length).toBe(2);
  } finally {
    await call(ada, "notifications.preference.update", { app: "notificationsfixture", inApp: true, push: true }).catch(() => undefined);
    await clear(ada).catch(() => undefined);
    await closeAccounts([hedy, ada, grace]);
  }
});

test("the bell keeps its own surface colors and fits the viewport in both interface packs", async ({ browser }) => {
  test.setTimeout(120_000);
  const [page] = await prepareAccounts(browser);
  try {
    for (const pack of ["google", "slack"]) {
      await clear(page);
      // Dismissals tune priority per kind across runs. Keep this label measurement independent of that history.
      await call(page, "notifications.attention.create", {
        kind: `notifications.layout.${Date.now()}`, title: "Test notification", level: "P1", decision: false,
      });
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(`${PAGE}/?pack=${pack}#/files`);
      if (pack === "slack") await expect(page.getByTestId("slack-topbar")).toBeVisible();
      await page.getByRole("button", { name: "Notifications: 1 unread" }).click();
      const panel = page.locator(".nt-panel");
      const title = panel.getByText("Test notification", { exact: true });
      await expect(title).toBeVisible();
      const unread = panel.getByRole("button", { name: "Unread", exact: true });
      await unread.click();
      await expect(unread).toHaveAttribute("aria-pressed", "true");
      await expect(panel.locator(".nt-level")).toBeVisible();
      const offset = await panel.locator(".nt-level").evaluate(label => {
        const text = label.previousElementSibling!.getBoundingClientRect();
        const badge = label.getBoundingClientRect();
        return Math.abs(text.y + text.height / 2 - badge.y - badge.height / 2);
      });
      expect(offset).toBeLessThanOrEqual(1);
      for (const theme of ["light", "dark"]) {
        await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
        // The top bar can be dark even when the menu surface is light.
        const colors = await title.evaluate(element => {
          const token = "--ow-color-on-surface";
          return [element, document.documentElement].map(node => getComputedStyle(node).getPropertyValue(token).trim());
        });
        expect(colors[0], `${pack} ${theme}`).toBe(colors[1]);
      }
      await page.setViewportSize({ width: 375, height: 760 });
      await expect(unread).toBeInViewport();
      await panel.getByRole("button", { name: "Mark as read", exact: true }).click();
      await expect(panel.getByText("You're all caught up.")).toBeVisible();
      await panel.getByRole("button", { name: "All", exact: true }).click();
      await panel.getByRole("button", { name: "Mark as unread", exact: true }).click();
      await unread.click();
      await expect(panel.getByRole("button", { name: "Mark as read", exact: true })).toBeInViewport();
      await expect(panel.getByRole("link", { name: "See all notifications" })).toBeInViewport();
      expect(await panel.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await panel.getByRole("link", { name: "See all notifications" }).click();
      const center = page.getByRole("region", { name: "Notifications", exact: true });
      await expect(center.getByRole("button", { name: "Unread", exact: true })).toHaveAttribute("aria-pressed", "true");
      await expect(center.getByRole("button", { name: "Dismissed" })).toBeInViewport();
      await center.getByRole("button", { name: "Dismiss", exact: true }).click();
      await center.getByRole("button", { name: "Dismissed" }).click();
      await expect(center.getByRole("button", { name: "Restore" })).toBeInViewport();
      await center.getByRole("button", { name: "Restore" }).click();
      await expect(center.getByText("No dismissed notifications.")).toBeVisible();
    }
  } finally {
    await clear(page);
    await closeAccounts([page]);
  }
});

test("on a phone the bell stands in the header and the page keeps its actions in reach", async ({ browser }) => {
  const [hedy, ada] = await prepareAccounts(browser, "Ada Lovelace");
  try {
    await clear(ada);
    await call(ada, "notifications.notification.test");
    await ada.setViewportSize({ width: 390, height: 844 });
    await visit(ada, "#/notifications");
    await expect(ada.getByRole("button", { name: "Notifications: 1 unread", exact: true })).toBeVisible();
    const page = ada.getByRole("region", { name: "Notifications" });
    await expect(page.getByRole("listitem")).toContainText("Test notification");
    // Without a pointer to hover with, each entry's actions are shown.
    await page.getByRole("button", { name: "Mark as read" }).click();
    await expect(ada.locator(".nt-badge")).toHaveCount(0);
  } finally {
    await clear(ada).catch(() => undefined);
    await closeAccounts([hedy, ada]);
  }
});
