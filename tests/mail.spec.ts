import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import { trackPosition } from "./support/track-position";
import { openAdminPage } from "./support/admin";
import type { LocalizationPreferencesView } from "@open-workspace/core/localization-settings";
import { signaturePage } from "./support/signature-page";
import { vacationPage } from "./support/vacation-page";
import { compressRtf, writeMsg } from "../modules/mail/server/msg-fixture.ts";
import { nativeClient } from "../modules/mail/server/providers/native.ts";
import { PAGE, api, call, closeAccounts, make, prepareAccounts, remove, sessionUserId, visit } from "./support/accounts";

/*
 * Mail in Admin (E1; MAIL-010, MAT-01): with no mail server connected, the deployment's administrator finds Mail under
 * Apps, not configured, with the three ways on and its settings under them; a member of the organization reaches none
 * of it, in the page or through its capabilities. The local test with Alice and Bob runs against the native mail stand-in
 * in apps/api/src/mail.test.ts and apps/server/mail.test.ts, since the servers here have no mail server.
 *
 * Web Mail (E2; MAT-02, MAT-04's switching, MAT-15's search) runs against the native mail stand-in of tests/support,
 * started here as a process of its own and connected as the local test by the organization's settings, then set off again.
 */

test("Mail search fits the Slack top bar after switching from Drive and keeps Google's full height", async ({ browser }) => {
  test.setTimeout(120_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace");
  const [admin, page] = accounts;
  const user = await sessionUserId(page);
  try {
    await setting(admin, "mail.native.mode", "test");
    await setting(admin, "mail.native.url", await startStandIn());
    await setting(admin, "mail.native.secret", SECRET);
    await call(admin, "mail.admin.binding.set", { user, address: ALICE, bound: true });
    await page.goto(`${PAGE}/?pack=slack#/files`);
    const bar = page.getByTestId("slack-topbar");
    const search = bar.getByRole("search");
    await search.getByRole("searchbox", { name: "Search in Drive" }).focus();
    await expect(search).toHaveCSS("height", "28px");
    await page.keyboard.press("Escape");
    await page.getByTestId("slack-rail").getByRole("link", { name: "Mail", exact: true }).click();
    await search.getByRole("searchbox", { name: "Search mail" }).fill("budget");
    for (const width of [1440, 1024, 390]) {
      await page.setViewportSize({ width, height: 844 });
      await expect(bar).toHaveCSS("height", "40px");
      await expect(search).toHaveCSS("height", "28px");
      const bounds = (await bar.boundingBox())!;
      const field = (await search.boundingBox())!;
      expect(field.y - bounds.y).toBe(6);
      for (const control of await search.locator("input, button").all()) {
        const box = (await control.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(field.y);
        expect(box.y + box.height).toBeLessThanOrEqual(field.y + field.height);
      }
      // Advanced search shares the top bar slot, but must fit its own fields and actions.
      await search.getByRole("button", { name: "Show search options" }).click();
      const dialog = page.getByRole("dialog", { name: "Show search options" });
      const cancel = dialog.getByRole("button", { name: "Cancel" });
      await expect(cancel).toBeInViewport();
      const after = (await dialog.getByLabel("Date after").boundingBox())!;
      const before = (await dialog.getByLabel("Date until").boundingBox())!;
      if (width === 1440) expect(before.y).toBe(after.y);
      else expect(before.y).toBeGreaterThanOrEqual(after.y + after.height);
      const panel = (await dialog.boundingBox())!;
      const action = (await cancel.boundingBox())!;
      expect(panel.y).toBeGreaterThanOrEqual(field.y + field.height);
      expect(action.y + action.height).toBeLessThanOrEqual(panel.y + panel.height);
      await expect(search).toHaveCSS("height", "28px");
      await cancel.click();
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${PAGE}/?pack=google#/mail`);
    await expect(page.getByRole("search").filter({ has: page.getByRole("searchbox", { name: "Search mail" }) })).toHaveCSS("height", "48px");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Show search options" }).click();
    const options = page.getByRole("dialog", { name: "Show search options" });
    await expect(options.getByRole("button", { name: "Cancel" })).toBeInViewport();
    await options.getByRole("combobox").click();
    await page.keyboard.press("Escape");
    await expect(options).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(options).toBeHidden();
    await expect(page.getByRole("button", { name: "Show search options" })).toBeFocused();
  } finally {
    await call(admin, "mail.admin.binding.set", { user, address: ALICE, bound: false }).catch(() => undefined);
    await setting(admin, "mail.native.mode", "off").catch(() => undefined);
    await closeAccounts(accounts);
  }
});

test("MAT-01: an administrator sees Mail not configured in Admin, and a member cannot reach it", async ({ browser }) => {
  const accounts = await prepareAccounts(browser, "Grace Hopper");
  try {
    const [hedy, grace] = accounts;
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Apps", "Mail, chat & calendar", "Mail");
    await expect(hedy).toHaveURL(/#\/admin\/p\/mail\.settings$/);
    await expect(hedy.getByRole("heading", { name: "Mail", level: 1 })).toBeVisible();
    const status = hedy.getByRole("region", { name: "Status" });
    await expect(status).toContainText("Not configured");
    await hedy.getByRole("tab", { name: "Mail server", exact: true }).click();
    await hedy.getByText("Connection guide and local testing").click();
    const local = hedy.getByRole("region", { name: "Start a local test" });
    await expect(local.getByText("ows add mail --test", { exact: true })).toBeVisible();
    await expect(hedy.getByRole("region", { name: "Connect an existing mail server" })).toBeVisible();
    // Nothing to test yet; Mail's settings are drawn under the page, the secret among them without its value.
    await expect(hedy.getByRole("button", { name: "Test the connection" })).toHaveCount(0);
    await expect(hedy.getByRole("heading", { name: "Mail server address" })).toBeVisible();
    await expect(hedy.getByRole("heading", { name: "Mail server internal secret" })).toBeVisible();
    // On a phone's width the page stays inside it.
    await hedy.setViewportSize({ width: 390, height: 844 });
    await hedy.getByRole("tab", { name: "Setup" }).click();
    await expect(status).toBeInViewport();
    expect(await hedy.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await hedy.setViewportSize({ width: 1440, height: 900 });

    // A member reaches neither the page nor Mail's administration, and sees only whether Mail works.
    await visit(grace, "#/admin/p/mail.settings");
    await expect(grace.getByRole("alert")).toContainText("You do not have permission to open this Admin page.");
    await expect(grace.getByRole("heading", { name: "Mail", level: 1 })).toHaveCount(0);
    for (const id of ["mail.admin.overview.get", "mail.admin.connection.test"]) {
      const refused = await grace.request.post(api(`capabilities/${id}`), { data: {} });
      expect(refused.status(), id).toBe(403);
    }
    const status2 = await grace.request.post(api("capabilities/mail.status.get"), { data: {} });
    expect(status2.ok()).toBe(true);
    expect(await status2.json()).toMatchObject({ mode: "off", configured: false });
  } finally {
    await closeAccounts(accounts);
  }
});

const SECRET = "mail-spec-secret";
const png = "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGOsNvrAQApgIkn1qIZRDUNKAwAhfAG9746y8gAAAABJRU5ErkJggg==";
const ALICE = "alice@openworkspace.test", BOB = "bob@openworkspace.test", SUPPORT = "support@openworkspace.test";
let standIn: { address: string; child: ChildProcess } | undefined;
test.afterAll(() => { standIn?.child.kill(); });

async function startStandIn() {
  if (standIn) return standIn.address;
  const child = spawn(process.execPath, ["tests/support/native-mail-server.mjs"], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET }, stdio: ["ignore", "pipe", "inherit"],
  });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  standIn = { address: /(http:\/\/\S+)/.exec(line)![1], child };
  return standIn.address;
}
/** Sets one of the organization's settings against the version it has now. */
async function setting(page: Page, key: string, value: unknown) {
  const settings = await call<{ key: string; own?: { version: number } }[]>(page, "admin.setting.list", { scope: "organization" });
  await call(page, "admin.setting.change", { key, value, expectedVersion: settings.find((entry) => entry.key === key)?.own?.version ?? 0 });
}
/** Opens the menu of mailboxes from the current mailbox's address at the top right, and chooses one. */
async function switchTo(page: Page, from: string, to: string) {
  await page.getByRole("button", { name: `Mailbox: ${from}` }).click();
  const menu = page.getByRole("menu", { name: "Mailboxes" });
  await expect(menu.getByRole("menuitemradio", { name: new RegExp(from.replace(/[.@]/g, "\\$&")) })).toHaveAttribute("aria-checked", "true");
  await menu.getByRole("menuitemradio", { name: new RegExp(to.replace(/[.@]/g, "\\$&")) }).click();
  await expect(page.getByRole("button", { name: `Mailbox: ${to}` })).toBeVisible();
}

test("an administrator sets the Undo Send period and a member can override it or follow the organization again", async ({ browser }) => {
  const accounts = await prepareAccounts(browser, "Ada Lovelace");
  const [admin, member] = accounts;
  const user = await sessionUserId(member);
  const key = "mail.undoSendSeconds";
  try {
    await setting(admin, "mail.native.mode", "test");
    await setting(admin, "mail.native.url", await startStandIn());
    await setting(admin, "mail.native.secret", SECRET);
    await call(admin, "mail.admin.binding.set", { user, address: ALICE, bound: true });
    await visit(admin, "#/admin/p/mail.settings/rules");
    const row = admin.getByRole("region", { name: "Undo Send period", exact: true });
    await row.getByRole("button", { name: "Change", exact: true }).click();
    await row.getByRole("combobox").selectOption("20");
    await row.getByRole("button", { name: "Save", exact: true }).click();
    await expect(row.getByRole("button", { name: "Change", exact: true })).toBeVisible();
    await visit(member, `#/mail/${encodeURIComponent(ALICE)}/inbox`);
    const open = async () => {
      await member.getByRole("button", { name: "Mail settings" }).click();
      await member.getByRole("button", { name: "Undo Send", exact: true }).click();
    };
    const dialog = member.getByRole("dialog", { name: "Undo Send" });
    const period = dialog.getByRole("combobox", { name: "Cancellation period" });
    const save = dialog.getByRole("button", { name: "Save changes" });
    await open();
    await expect(period).toHaveValue("");
    await expect(period.locator("option:checked")).toHaveText("Follow organization (20 seconds)");
    await expect(period.getByRole("option")).toHaveText(["Follow organization (20 seconds)", "5 seconds", "10 seconds", "15 seconds", "20 seconds", "30 seconds"]);
    await dialog.screenshot({ path: test.info().outputPath("undo-period-desktop.png") });
    await test.info().attach("undo-period-desktop", { path: test.info().outputPath("undo-period-desktop.png"), contentType: "image/png" });
    await period.selectOption("5");
    await save.click();
    await expect(dialog).toHaveCount(0);
    await setting(admin, key, "30");
    await member.reload();
    await member.setViewportSize({ width: 390, height: 844 });
    await open();
    await expect(period).toHaveValue("5");
    await expect(period.getByRole("option", { name: "Follow organization (30 seconds)" })).toHaveCount(1);
    const bounds = await dialog.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390);
    await dialog.screenshot({ path: test.info().outputPath("undo-period-phone.png") });
    await test.info().attach("undo-period-phone", { path: test.info().outputPath("undo-period-phone.png"), contentType: "image/png" });
    await period.selectOption("");
    await save.click();
    await expect(dialog).toHaveCount(0);
    await expect(member.getByRole("button", { name: "Mail settings" })).toBeFocused();
    expect(await call(member, "mail.undo.preference.get")).toMatchObject({ personalSeconds: null, effectiveSeconds: 30 });
  } finally {
    await setting(admin, key, undefined);
    await call(admin, "mail.admin.binding.set", { user, address: ALICE, bound: false });
    await setting(admin, "mail.native.mode", "off");
    await closeAccounts(accounts);
  }
});

test("CAL-013: a task opens the original message in its mailbox and drops the subject when access ends", async ({ browser }) => {
  test.setTimeout(120_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [admin, alice, bob] = accounts;
  const sender = await sessionUserId(alice), receiver = await sessionUserId(bob);
  let item: string | undefined;
  try {
    await setting(admin, "mail.native.mode", "test");
    await setting(admin, "mail.native.url", await startStandIn());
    await setting(admin, "mail.native.secret", SECRET);
    for (const [user, address] of [[sender, ALICE], [receiver, BOB]]) await call(admin, "mail.admin.binding.set", { user, address, bound: true });
    const subject = "Supplier estimate " + Date.now();
    await call(bob, "mail.message.send", { mailbox: BOB, to: [ALICE], subject, text: "Previous estimate\n".repeat(90) });
    const inbox = await call<{ messages: { id: string }[] }>(alice, "mail.message.search", { mailbox: ALICE, folder: "inbox", subject });
    await call(alice, "mail.message.reply", { mailbox: ALICE, message: inbox.messages[0].id, text: "Review the updated estimate." });
    const { messages } = await call<{ messages: { id: string }[] }>(bob, "mail.message.search", { mailbox: BOB, folder: "inbox", subject });
    const thread = await call<{ messages: { id: string; text: string }[] }>(bob, "mail.thread.get", { mailbox: BOB, message: messages[0].id });
    expect(thread.messages).toHaveLength(2);
    const message = thread.messages[1].id;
    expect(thread.messages[1].text).toContain("Review the updated estimate.");
    const task = await call<{ id: string }>(bob, "todos.item.create", {
      title: "Reply to the supplier", source: { type: "mail.mailbox", id: BOB, anchor: { kind: "message", id: message } },
    });
    item = task.id;
    await visit(bob, "#/tasks");
    const row = bob.locator(`[data-task-id="${item}"]`);
    const link = row.getByRole("link", { name: "Re: " + subject, exact: true });
    await expect(link).toHaveAttribute("href", `#/mail/message/${encodeURIComponent(message)}?mailbox=${encodeURIComponent(BOB)}`);
    await test.info().attach("mail-source", { body: await bob.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await link.getByText("Re: " + subject).click();
    await expect(bob.getByRole("heading", { name: subject, level: 2 })).toBeVisible();
    const reply = bob.locator(".ml-message").filter({ hasText: "Review the updated estimate." });
    await expect(reply.locator("header").first()).toBeInViewport();
    await test.info().attach("mail-return", { body: await bob.screenshot({ animations: "disabled" }), contentType: "image/png" });
    await call(admin, "mail.admin.binding.set", { user: receiver, address: BOB, bound: false });
    await visit(bob, "#/tasks");
    await expect(row.getByText("Where it came from cannot be opened")).toBeVisible();
    await expect(row.getByRole("link")).toHaveCount(0);
    await expect(row).not.toContainText(subject);
    await test.info().attach("mail-revoked", { body: await bob.screenshot({ animations: "disabled" }), contentType: "image/png" });
  } finally {
    if (item) await call(bob, "todos.item.delete", { item });
    for (const [user, address] of [[sender, ALICE], [receiver, BOB]]) await call(admin, "mail.admin.binding.set", { user, address, bound: false }).catch(() => undefined);
    await setting(admin, "mail.native.mode", "off");
    await closeAccounts(accounts);
  }
});

test("Mail undo restores the original draft and the worker delivers only the later send after the tab closes", async ({ browser }) => {
  test.setTimeout(120_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [admin, alice, bob] = accounts;
  const sender = await sessionUserId(alice), receiver = await sessionUserId(bob);
  try {
    await setting(admin, "mail.native.mode", "test");
    await setting(admin, "mail.native.url", await startStandIn());
    await setting(admin, "mail.native.secret", SECRET);
    for (const [user, address] of [[sender, ALICE], [receiver, BOB]]) await call(admin, "mail.admin.binding.set", { user, address, bound: true });
    const subject = "Undo delivery " + Date.now();
    const delivered = async () => (await call<{ messages: { subject: string }[] }>(bob, "mail.message.search", { mailbox: BOB, folder: "inbox", subject })).messages.map(message => message.subject);
    const [tab] = await Promise.all([alice.context().waitForEvent("page"), alice.evaluate(() => { window.open("about:blank", "_blank"); })]);
    await visit(tab, `#/mail/${encodeURIComponent(ALICE)}/inbox`);
    await tab.getByRole("button", { name: "Compose" }).click();
    const composer = tab.locator(".ml-composer");
    await composer.getByRole("textbox", { name: "To", exact: true }).fill(BOB);
    await composer.getByPlaceholder("Subject").fill(subject);
    await composer.getByRole("textbox", { name: "Message", exact: true }).fill("First version");
    await composer.locator('input[type="file"]').setInputFiles({ name: "agenda.txt", mimeType: "text/plain", buffer: Buffer.from("Keep this attachment") });
    const queued = tab.waitForResponse(response => response.url().includes("/capabilities/mail.message.send"));
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    const first = await (await queued).json() as { send: string; undoUntil: number };
    const undo = tab.getByRole("button", { name: "Undo", exact: true });
    await expect(undo).toBeVisible();
    const bar = tab.locator(".ml-send-snackbar");
    const bounds = await bar.boundingBox();
    expect(bounds!.x).toBeLessThan(32);
    expect(tab.viewportSize()!.height - bounds!.y - bounds!.height).toBeLessThan(32);
    const viewport = tab.viewportSize()!;
    const capture = async (name: string) => {
      const path = test.info().outputPath(name + ".png");
      await bar.screenshot({ path });
      await test.info().attach(name, { path, contentType: "image/png" });
    };
    await capture("undo-send-desktop");
    await tab.setViewportSize({ width: 390, height: 844 });
    await expect(undo).toBeVisible();
    const phone = await bar.boundingBox();
    expect(phone!.x).toBeGreaterThanOrEqual(0);
    expect(phone!.x + phone!.width).toBeLessThanOrEqual(390);
    expect(844 - phone!.y - phone!.height).toBeLessThan(32);
    await capture("undo-send-phone");
    await tab.setViewportSize(viewport);
    await undo.click();
    await expect(composer.getByRole("textbox", { name: "Message", exact: true })).toBeFocused();
    await expect(composer.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("First version");
    await expect(composer.getByRole("textbox", { name: "To", exact: true })).toHaveValue(BOB);
    await expect(composer.getByText("agenda.txt", { exact: true })).toBeVisible();
    await expect.poll(() => Date.now(), { timeout: 25_000 }).toBeGreaterThan(first.undoUntil);
    expect(await delivered()).toEqual([]);
    expect(await call(alice, "mail.outbox.get", { mailbox: ALICE, send: first.send })).toMatchObject({ state: "cancelled" });
    await composer.getByPlaceholder("Subject").fill(subject + " final");
    await composer.getByRole("textbox", { name: "Message", exact: true }).fill("Second version");
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(undo).toBeVisible();
    await tab.getByRole("navigation", { name: "Mail folders" }).getByRole("link", { name: "Sent", exact: true }).click();
    await expect(undo).toHaveCount(0);
    await tab.close();
    await expect.poll(delivered, { timeout: 35_000 }).toEqual([subject + " final"]);
  } finally {
    for (const [user, address] of [[sender, ALICE], [receiver, BOB]]) await call(admin, "mail.admin.binding.set", { user, address, bound: false }).catch(() => undefined);
    await setting(admin, "mail.native.mode", "off");
    await closeAccounts(accounts);
  }
});

test("MAT-02, MAT-04, MAT-15: a shared mailbox opened from the avatar menu, replied to as it, searched, and taken away", async ({ browser }) => {
  test.setTimeout(240_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = accounts;
  try {
    // The organization's mail server is the local test on this machine: the stand-in, with Alice and Bob.
    const address = await startStandIn();
    await setting(hedy, "mail.native.mode", "test");
    await setting(hedy, "mail.native.url", address);
    await setting(hedy, "mail.native.secret", SECRET);
    // What an earlier run left behind is cleared: the workspace keeps shared mailboxes, the stand-in starts afresh.
    for (const shared of (await call<{ shared: { address: string }[] }>(hedy, "mail.shared.list")).shared) await call(hedy, "mail.shared.remove", { mailbox: shared.address });
    const [adaId, graceId] = await Promise.all([sessionUserId(ada), sessionUserId(grace)]);
    await call(hedy, "mail.admin.binding.set", { user: adaId, address: ALICE, bound: true });
    await call(hedy, "mail.admin.binding.set", { user: graceId, address: BOB, bound: true });

    // The administrator makes support@ in Admin › Apps › Mail, lets Ada read and send, and Grace only read.
    await visit(hedy, "#/admin/p/mail.settings");
    await expect(hedy.getByRole("region", { name: "Status" })).toContainText("Local test running");
    await hedy.getByRole("tab", { name: "Migration" }).click();
    const imports = hedy.getByRole("region", { name: "Bring mail in" });
    await expect(imports.getByLabel("Target mailbox")).toBeVisible();
    await expect(imports.getByRole("button", { name: "Test both mailboxes" })).toBeDisabled();
    await hedy.getByRole("tab", { name: "Mailboxes", exact: true }).click();
    const people = hedy.getByRole("table", { name: "People's mailboxes" });
    await expect(people.getByRole("row", { name: /Ada Lovelace/ })).toContainText(ALICE);
    const sharedRegion = hedy.getByRole("region", { name: "Shared mailboxes" });
    await sharedRegion.getByLabel("Address", { exact: true }).fill(SUPPORT);
    await sharedRegion.getByLabel("Name", { exact: true }).fill("Support");
    await sharedRegion.getByRole("button", { name: "Create shared mailbox" }).click();
    await sharedRegion.getByRole("button", { name: new RegExp(SUPPORT) }).click();
    const support = sharedRegion.getByRole("region", { name: SUPPORT });
    await expect(support).toContainText("No members yet.");
    for (const [id, name] of [[adaId, "Ada Lovelace"], [graceId, "Grace Hopper"]]) {
      await support.getByRole("searchbox").fill(name);
      await support.getByLabel("Add a member, who may read").selectOption(id);
      await support.getByRole("button", { name: "Add", exact: true }).click();
      await expect(support.getByRole("checkbox", { name: `${name} may read its mail` })).toBeChecked();
    }
    await support.getByRole("checkbox", { name: "Ada Lovelace may send as its address" }).click();
    await expect(support.getByRole("checkbox", { name: "Ada Lovelace may send as its address" })).toBeChecked();
    await expect(support.getByRole("checkbox", { name: "Grace Hopper may send as its address" })).not.toBeChecked();

    // A customer, here Grace from bob@, writes to support@ with a file.
    await call(grace, "mail.message.send", { mailbox: BOB, to: [SUPPORT], subject: "Help please", text: "My sheet will not open.", attachments: [{ name: "screen.txt", type: "text/plain", content: Buffer.from("screenshot").toString("base64") }] });

    // Ada's Web Mail opens her own inbox; support@ is one step away in the menu of mailboxes.
    await visit(ada, "#/mail");
    await expect(ada.getByRole("button", { name: `Mailbox: ${ALICE}` })).toBeVisible();
    await expect(ada.getByRole("link", { name: "Inbox" })).toHaveAttribute("aria-current", "page");
    await switchTo(ada, ALICE, SUPPORT);
    await expect(ada).toHaveURL(/#\/mail\/support%40openworkspace\.test\/inbox$/);
    const adaList = ada.getByRole("list", { name: "Messages" });
    await adaList.getByRole("link", { name: /Help please/ }).click();
    await expect(ada.getByRole("heading", { name: "Help please", level: 2 })).toBeVisible();
    await expect(ada.getByText("My sheet will not open.")).toBeVisible();
    await expect(ada.getByRole("list", { name: "Attachments" })).toContainText("screen.txt");

    // Ada replies: the composer says it goes from support@, and it does.
    await ada.getByRole("button", { name: "Reply", exact: true }).click();
    const composer = ada.getByRole("dialog", { name: "Re: Help please" });
    await expect(composer.locator("output")).toHaveText(`Support <${SUPPORT}>`);
    await composer.getByRole("textbox", { name: "Message" }).fill("Try reloading it.");
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(ada.getByRole("status").filter({ hasText: "Message sent." })).toBeVisible();
    await expect(ada.getByRole("region", { name: `Message from ${SUPPORT}` })).toContainText("Try reloading it.", { timeout: 35_000 });

    // Grace opens support@ from her menu and finds Ada's reply in its sent mail; she may not reply as it.
    await visit(grace, "#/mail");
    await switchTo(grace, BOB, SUPPORT);
    const inbox = grace.getByRole("list", { name: "Messages" });
    await expect(inbox).toContainText("Help please");
    const searchUrl = api("capabilities/mail.message.search");
    const loadSent = Promise.withResolvers<void>();
    await grace.route(searchUrl, async route => {
      if (route.request().postDataJSON()?.folder === "sent") await loadSent.promise;
      await route.continue();
    });
    try {
      await grace.getByRole("navigation", { name: "Mail folders" }).getByRole("link", { name: "Sent" }).click();
      await expect(grace.getByRole("main").getByRole("progressbar", { name: "Loading…" })).toBeVisible();
      await expect(inbox).toHaveCount(0);
    } finally {
      loadSent.resolve();
      await grace.unrouteAll({ behavior: "wait" });
    }
    await grace.getByRole("list", { name: "Messages" }).getByRole("link", { name: /Re: Help please/ }).click();
    await expect(grace.getByText("Try reloading it.")).toBeVisible();
    await expect(grace.getByRole("button", { name: "Reply", exact: true })).toBeDisabled();
    await expect(grace.getByText("You may read this mailbox, not send as it.").first()).toBeVisible();
    // The server refuses her send as support@ all the same.
    const refused = await grace.request.post(api("capabilities/mail.message.send"), { data: { mailbox: SUPPORT, to: [ALICE], subject: "From Grace", text: "?" } });
    expect(refused.status()).toBe(403);
    // The audit names Ada as who sent as support@.
    const audit = await call<{ actor: { id: string }; capability: string }[]>(hedy, "admin.audit.list", { resource: SUPPORT });
    expect(audit.length).toBeGreaterThan(0);
    expect(audit.map((record) => [record.actor.id, record.capability])).toContainEqual([adaId, "mail.message.reply"]);
    expect(audit.every((record) => record.actor.id === adaId)).toBe(true);

    // MAT-15's search, in the mailbox in use: by sender, dates and files together in support@, and nothing of it in alice@.
    await visit(ada, `#/mail/${encodeURIComponent(SUPPORT)}/inbox`);
    const today = new Date();
    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
    const day = (date: Date) => `${date.getFullYear()}/${String(date.getMonth() + 1).padStart(2, "0")}/${String(date.getDate()).padStart(2, "0")}`;
    const search = ada.getByRole("searchbox", { name: "Search mail" });
    await search.fill(`from:bob has:attachment after:${day(yesterday)}`);
    await search.press("Enter");
    await expect(ada.getByText(/^Results for /)).toBeVisible();
    await expect(ada.getByRole("list", { name: "Messages" }).getByRole("link")).toHaveCount(1);
    await expect(ada.getByRole("list", { name: "Messages" })).toContainText("Help please");
    await search.fill(`from:bob has:attachment before:${day(yesterday)}`);
    await search.press("Enter");
    await expect(ada.getByText("No messages matched your search.")).toBeVisible();
    // The options say the same, each condition offered.
    await ada.getByRole("button", { name: "Show search options" }).click();
    const options = ada.getByRole("dialog", { name: "Show search options" });
    await expect(options.getByLabel("From")).toHaveValue("bob");
    await expect(options.getByLabel("Has attachment")).toBeChecked();
    await options.getByRole("button", { name: "Cancel" }).click();
    const submitted = await search.inputValue();
    await ada.getByRole("navigation", { name: "Mail folders" }).getByRole("link", { name: "Inbox" }).click();
    await expect(search).toHaveValue("");
    await ada.goBack();
    await expect(search).toHaveValue(submitted);
    await expect(ada.getByText("No messages matched your search.")).toBeVisible();
    await switchTo(ada, SUPPORT, ALICE);
    await expect(ada).toHaveURL(/#\/mail\/alice%40openworkspace\.test\/inbox$/);
    await expect(ada.getByText("Help please")).toHaveCount(0);

    // MAT-04's switching: a draft keeps the mailbox it was started in, and each mailbox shows only its own.
    await switchTo(ada, ALICE, SUPPORT);
    await ada.getByRole("button", { name: "Compose" }).click();
    const fresh = ada.getByRole("dialog", { name: "New Message" });
    await expect(fresh.locator("output")).toHaveText(`Support <${SUPPORT}>`);
    await fresh.getByPlaceholder("Subject").fill("Draft for support");
    await switchTo(ada, SUPPORT, ALICE);
    await expect(ada.getByRole("dialog")).toHaveCount(0);
    await ada.getByRole("button", { name: "Compose" }).click();
    await expect(ada.getByRole("dialog", { name: "New Message" }).locator("output")).toHaveText(`Ada Lovelace <${ALICE}>`);
    await ada.getByRole("button", { name: "Discard draft" }).click();
    await switchTo(ada, ALICE, SUPPORT);
    await expect(ada.getByRole("list", { name: "Messages" })).toContainText("Help please");
    await ada.getByRole("button", { name: "Compose" }).click();
    await expect(ada.getByRole("dialog", { name: "Draft for support" }).locator("output")).toHaveText(`Support <${SUPPORT}>`);
    await ada.getByRole("button", { name: "Discard draft" }).click();

    // On a phone, the search field and each neighboring action remain usable.
    await ada.setViewportSize({ width: 390, height: 844 });
    expect(await ada.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await search.fill("Help please");
    expect((await search.boundingBox())!.width).toBeGreaterThan(150);
    await search.press("Enter");
    await expect(ada.getByRole("list", { name: "Messages" }).getByRole("link", { name: /Help please/ }).first()).toBeVisible();
    await ada.getByRole("button", { name: "Show search options" }).click();
    await expect(ada.getByRole("dialog", { name: "Show search options" })).toBeInViewport();
    await ada.getByRole("button", { name: "Cancel", exact: true }).click();
    const assistant = ada.getByRole("banner").getByRole("button", { name: "Mail AI panel" });
    await assistant.click();
    await expect(assistant).toHaveAttribute("aria-pressed", "true");
    await assistant.click();
    await ada.getByRole("button", { name: "Mail settings" }).click();
    await expect(ada.getByRole("dialog", { name: "Mail settings" })).toBeInViewport();
    await ada.keyboard.press("Escape");
    await ada.getByRole("button", { name: `Mailbox: ${SUPPORT}` }).click();
    await expect(ada.getByRole("menu", { name: "Mailboxes" })).toBeInViewport();
    await ada.keyboard.press("Escape");
    await ada.setViewportSize({ width: 1440, height: 900 });

    // The workspace result opens the actual shared mailbox thread, even from Drive.
    await visit(ada, "#/files");
    const bar = ada.getByTestId("drive-search-suggestions");
    await ada.getByRole("searchbox", { name: "Search in Drive" }).fill("Help please");
    await bar.getByRole("button", { name: "Search workspace content" }).click();
    const sources = ada.getByRole("dialog", { name: "Search workspace content" });
    const source = sources.locator('a[href^="#/mail/support%40openworkspace.test/all/"]').first();
    await expect(sources.locator('.ws-result-head:has(a[href^="#/mail/"]) .product-icon').first()).toBeVisible();
    await source.click();
    await expect(ada.getByRole("heading", { name: /Help please/, level: 2 })).toBeVisible();

    // Grace's access is taken away: after a refresh the menu no longer lists support@, and opening it is refused.
    await visit(hedy, "#/admin/p/mail.settings/mailboxes");
    await hedy.getByRole("button", { name: new RegExp(SUPPORT) }).click();
    await hedy.getByRole("region", { name: SUPPORT }).getByRole("button", { name: "Remove Grace Hopper" }).click();
    await expect(hedy.getByRole("region", { name: SUPPORT }).getByRole("checkbox", { name: "Grace Hopper may read its mail" })).toHaveCount(0);
    await visit(grace, "#/mail");
    await grace.getByRole("button", { name: `Mailbox: ${BOB}` }).click();
    await expect(grace.getByRole("menu", { name: "Mailboxes" }).getByRole("menuitemradio")).toHaveCount(1);
    await grace.keyboard.press("Escape");
    await visit(grace, `#/mail/${encodeURIComponent(SUPPORT)}/inbox`);
    await expect(grace.getByRole("alert")).toContainText(`You may not use the mailbox ${SUPPORT}`);
  } finally {
    // The organization's mail is left as other tests expect it: no shared mailbox, nobody's mailbox, no mail server.
    for (const shared of (await call<{ shared: { address: string }[] }>(hedy, "mail.shared.list").catch(() => ({ shared: [] }))).shared) await call(hedy, "mail.shared.remove", { mailbox: shared.address }).catch(() => undefined);
    for (const binding of (await call<{ bindings?: { user: string; address: string }[] }>(hedy, "mail.admin.overview.get").catch(() => ({ bindings: [] }))).bindings ?? []) {
      await call(hedy, "mail.admin.binding.set", { ...binding, bound: false }).catch(() => undefined);
    }
    await setting(hedy, "mail.native.mode", "off").catch(() => undefined);
    await closeAccounts(accounts);
  }
});

/*
 * Delivery, originals, sheet cards and remote content (E4; MAT-03, MAT-04, MAT-09, MAT-10), against the native mail stand-in:
 * defer@ is refused for now and retried, nobody@ does not exist. A sender's server is a small HTTP server here, which
 * the tests' fixture lets the workspace reach on this machine.
 */
/** Puts a message with HTML straight into a mailbox of the stand-in, as one from another mail program would arrive. */
async function seedHtml(mailbox: string, message: { from: string; subject: string; text: string; html: string }) {
  await nativeClient({ url: standIn!.address, secret: SECRET }).deliverInbound(mailbox, {
    from: message.from,
    to: [mailbox],
    subject: message.subject,
    text: message.text,
    html: message.html,
    folder: "inbox",
  });
}

test("MAT-03, MAT-04, MAT-09, MAT-10: a sheet card, a message forwarded whole, each recipient's delivery and remote pictures on request", async ({ browser }) => {
  test.setTimeout(300_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = accounts;
  // The sender's server, which records who asks it for the message's pictures.
  const asked: { url: string; headers: IncomingHttpHeaders }[] = [];
  const sender = createServer((request, response) => {
    asked.push({ url: request.url ?? "", headers: request.headers });
    response.writeHead(200, { "content-type": "image/png" });
    // A 1×1 PNG.
    response.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
  });
  await new Promise<void>((resolve) => sender.listen(0, "127.0.0.1", resolve));
  const senderAt = `http://127.0.0.1:${(sender.address() as AddressInfo).port}`;
  let sheet: string | undefined;
  try {
    const address = await startStandIn();
    await setting(hedy, "mail.native.mode", "test");
    await setting(hedy, "mail.native.url", address);
    await setting(hedy, "mail.native.secret", SECRET);
    const [adaId, graceId] = await Promise.all([sessionUserId(ada), sessionUserId(grace)]);
    await call(hedy, "mail.admin.binding.set", { user: adaId, address: ALICE, bound: true });
    await call(hedy, "mail.admin.binding.set", { user: graceId, address: BOB, bound: true });
    await call(hedy, "mailfixture.provider.point", { endpoints: {}, remoteHosts: ["127.0.0.1"] });
    sheet = (await call<{ id: string }>(ada, "office.document.create", { kind: "sheet", name: "Budget 2027", rows: [["First budget"]] })).id;

    await call(grace, "mail.label.create", { mailbox: BOB, name: "Reviewed card" });

    // Grace writes to Alice with notes; Ada forwards that message whole to Grace, with the sheet as a card.
    await call(grace, "mail.message.send", { mailbox: BOB, to: [ALICE], subject: "Notes", text: "The notes.", attachments: [{ name: "notes.txt", type: "text/plain", content: Buffer.from("step one").toString("base64") }] });
    await visit(ada, "#/mail");
    await ada.getByRole("list", { name: "Messages" }).getByRole("link", { name: /Notes/ }).click();
    await expect(ada.getByText("Ordinary mail: encrypted between servers only where both support it, and not end-to-end encrypted.")).toBeVisible();
    await ada.getByRole("button", { name: "Forward as attachment" }).click();
    const composer = ada.getByRole("dialog", { name: "Fwd: Notes" });
    await expect(composer.getByText("Notes.eml", { exact: true })).toBeVisible();
    await composer.getByLabel("To", { exact: true }).fill(`${BOB}, defer@openworkspace.test, nobody@openworkspace.test, carol@outside.example`);
    await composer.getByRole("button", { name: "Insert files using Drive" }).click();
    const picker = ada.getByRole("dialog", { name: "Insert files using Drive" });
    await picker.getByRole("option", { name: "Budget 2027" }).click();
    await picker.getByRole("button", { name: "Insert" }).click();
    const cards = composer.getByRole("list", { name: "Drive files in this message" });
    await expect(cards).toContainText("Budget 2027");
    // The composer says who cannot open it, and that sending outside follows the organization's rules.
    await expect(cards).toContainText(`${BOB} can't open this file.`);
    // Whose an address is that no mailbox here has is not known, and it is said so.
    await expect(cards).toContainText("We can't tell whether defer@openworkspace.test, nobody@openworkspace.test can open this file.");
    await expect(cards).toContainText("carol@outside.example is outside your organization");
    await expect(cards.getByRole("button", { name: "Share in Drive" })).toBeVisible();
    await composer.getByRole("button", { name: "Save & close" }).click();
    await expect(composer).toHaveCount(0);
    const [draftTab] = await Promise.all([
      ada.context().waitForEvent("page"),
      ada.getByRole("navigation", { name: "Mail folders" }).getByRole("link", { name: /^Drafts/ }).click({ button: "middle" }),
    ]);
    try {
      await draftTab.getByRole("list", { name: "Messages" }).getByRole("link", { name: /Fwd: Notes/ }).click();
      const reopened = draftTab.getByRole("dialog", { name: "Fwd: Notes" });
      await expect(reopened.getByText("Notes.eml", { exact: true })).toHaveCount(1);
      await reopened.getByRole("button", { name: "Send", exact: true }).click();
      // At Send the platform's dialog says who cannot open the card, and that people from outside are here (OD3).
      const access = draftTab.getByRole("dialog", { name: "People outside your organization are here" });
      await expect(access).toContainText("carol@outside.example can't be given access from here.");
      await access.getByRole("radio", { name: "Don't give access" }).check();
      await access.getByRole("button", { name: "Send anyway" }).click();
      await expect(draftTab.getByRole("status").filter({ hasText: "Message sent, except to" })).toContainText("nobody@openworkspace.test", { timeout: 35_000 });
    } finally { await draftTab.close(); }

    // Ada sees each recipient's delivery under what she sent (MAT-03).
    await ada.getByRole("navigation", { name: "Mail folders" }).getByRole("link", { name: "Sent" }).click();
    await ada.getByRole("list", { name: "Messages" }).getByRole("link", { name: /Fwd: Notes/ }).click();
    const delivery = ada.getByRole("region", { name: "Delivery" });
    await expect(delivery.getByRole("listitem").filter({ hasText: BOB })).toContainText("Delivered to a local mailbox");
    await expect(delivery.getByRole("listitem").filter({ hasText: "defer@openworkspace.test" })).toContainText("Retrying");
    // The mail server's queue says how many times it tried and when it tries next (MAIL-031).
    await expect(delivery.getByRole("listitem").filter({ hasText: "defer@openworkspace.test" })).toContainText("2 tries");
    await expect(delivery.getByRole("listitem").filter({ hasText: "defer@openworkspace.test" })).toContainText("Next try");
    await expect(delivery.getByRole("listitem").filter({ hasText: "nobody@openworkspace.test" })).toContainText("Bounced");

    // The administrator finds it in Admin › Apps › Mail by its recipient.
    await visit(hedy, "#/admin/p/mail.settings/delivery");
    const search = hedy.getByRole("search", { name: "Find sent mail" });
    await search.getByLabel("Recipient", { exact: true }).fill("nobody");
    await search.getByRole("button", { name: "Search" }).click();
    const results = hedy.getByRole("table", { name: "Delivery of sent mail" });
    await expect(results.getByRole("row").filter({ hasText: "nobody@openworkspace.test" })).toContainText("Bounced");
    await expect(results.getByRole("row").filter({ hasText: "nobody@openworkspace.test" })).toContainText(ALICE);

    // Grace may not open the sheet: a restricted card, with nothing of it, and Drive refuses her the link (MAT-04).
    await visit(grace, "#/mail");
    await grace.getByRole("list", { name: "Messages" }).getByRole("link", { name: /Fwd: Notes/ }).click();
    const files = grace.getByRole("group", { name: "Files in this message" });
    const restricted = files.getByRole("link", { name: /Restricted file/ });
    await expect(restricted.locator(".ow-restricted-file-cover svg")).toBeVisible();
    await expect(restricted.locator("img")).toHaveCount(0);
    await expect(restricted).toContainText("You don't have access to this file");
    await expect(restricted).not.toContainText("Budget 2027");
    await expect(restricted).toHaveAttribute("href", new RegExp(`/#/file/${sheet}$`));
    await expect(restricted).toHaveAttribute("target", "_blank");
    expect([403, 404]).toContain((await grace.request.get(api(`files/${sheet}`))).status());
    // The message's source holds the title and the link, and no picture or data of the sheet.
    const [received] = (await call<{ messages: { id: string }[] }>(grace, "mail.message.search", { mailbox: BOB, subject: "Fwd: Notes" })).messages;
    const source = Buffer.from((await call<{ content: string }>(grace, "mail.message.original.get", { mailbox: BOB, message: received.id })).content, "base64").toString();
    expect(source).not.toMatch(/image\//);

    // The attached message opens in place, with its text and its file.
    await grace.getByRole("button", { name: "Open Notes.eml" }).click();
    const attached = grace.getByRole("dialog", { name: "Notes" });
    await expect(attached.getByText("The notes.")).toBeVisible();
    await expect(attached.getByRole("list", { name: "Attachments" })).toContainText("notes.txt");
    await attached.getByRole("button", { name: "Close" }).click();

    // Shared through Drive, the card shows the sheet and opens it in a new tab; taken back, it is restricted again (MAT-09).
    await call(ada, "drive.access.grant", { id: sheet, subject: { kind: "user", id: graceId }, role: "viewer" });
    const open = files.getByRole("link", { name: /Open Budget 2027/ });
    await expect(open).toContainText("Budget 2027");
    await expect(open.locator(".ow-restricted-file-cover")).toHaveCount(0);
    const [tab] = await Promise.all([grace.context().waitForEvent("page"), open.click()]);
    await expect(tab).toHaveURL(new RegExp(`#/file/${sheet}`));
    await tab.close();
    const covers = (await (await grace.request.get(api("server"))).json()).modules.covers?.ready;
    if (process.env.WORKSPACE_TEST_EXPECT_COVERS === "ready") expect(covers).toBe(true);
    const picture = open.locator("img.file-cover");
    const coverBytes = () => picture.evaluate(async (image: HTMLImageElement) => {
      await image.decode();
      const bytes = await (await fetch(image.currentSrc)).arrayBuffer();
      return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))).join(",");
    });
    const firstCover = covers ? await coverBytes() : undefined;
    await call(ada, "office.sheet.write", { id: sheet, cell: "A1", rows: [["Revised budget after delivery"]] });
    await call(ada, "drive.file.update", { id: sheet, name: "Budget 2027 revised" });
    await expect(open).toHaveAccessibleName("Open Budget 2027 revised in a new tab");
    if (firstCover) await expect.poll(coverBytes, { timeout: 30_000 }).not.toBe(firstCover);
    // Applying a label rereads this open conversation, including its current authorization for each card.
    const rereadCard = async (access: "open" | "restricted") => {
      await grace.getByRole("button", { name: "Labels", exact: true }).click();
      const answer = grace.waitForResponse(api("capabilities/mail.thread.get"));
      await grace.getByRole("menuitemcheckbox", { name: "Reviewed card" }).click();
      const { messages } = await (await answer).json();
      expect(messages).toEqual(expect.arrayContaining([expect.objectContaining({
        cards: expect.arrayContaining([expect.objectContaining({ file: sheet, access })]),
      })]));
      await grace.keyboard.press("Escape");
    };
    await rereadCard("open");
    // An older successful Drive reply arriving after Mail reports a revocation must not reveal the card again.
    const fileUrl = api(`files/${sheet}`);
    const pending = Promise.withResolvers<void>();
    const releaseOld = Promise.withResolvers<void>();
    const releaseNew = Promise.withResolvers<void>();
    await grace.route(fileUrl, async route => {
      const response = await route.fetch();
      if (response.ok()) pending.resolve();
      await (response.ok() ? releaseOld : releaseNew).promise;
      await route.fulfill({ response });
    });
    try {
      await pending.promise;
      await call(ada, "drive.access.revoke", { id: sheet, subject: { kind: "user", id: graceId } });
      await rereadCard("restricted");
      await expect(restricted).toBeVisible();
      const oldReply = grace.waitForResponse(response => response.url() === fileUrl && response.ok());
      releaseOld.resolve();
      await (await oldReply).finished();
      await grace.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(restricted).toBeVisible();
      await expect(restricted.locator(".ow-restricted-file-cover svg")).toBeVisible();
      await expect(files.locator("img")).toHaveCount(0);
      await expect(files).not.toContainText("Budget 2027 revised");
      expect([403, 404]).toContain((await grace.request.get(fileUrl)).status());
    } finally {
      releaseOld.resolve();
      releaseNew.resolve();
      await grace.unrouteAll({ behavior: "wait" });
    }

    // A message with remote pictures and a tracking pixel shows neither until asked, then through the workspace (MAT-10).
    await seedHtml(BOB, {
      from: "news@sender.example", subject: "Our news", text: "News.",
      html: `<p>Our news <img src="${senderAt}/logo.png" alt="Logo"></p><img src="${senderAt}/open.gif?u=grace" width="1" height="1" alt="">`,
    });
    await visit(grace, `#/mail/${encodeURIComponent(BOB)}/inbox`);
    await grace.getByRole("list", { name: "Messages" }).getByRole("link", { name: /Our news/ }).click();
    await expect(grace.getByText("Images are not displayed.")).toBeVisible();
    const body = grace.frameLocator('iframe[title="Body of the message from news@sender.example"]');
    await expect(body.getByText("Our news")).toBeVisible();
    await expect(body.getByRole("img", { name: "Logo" })).not.toHaveAttribute("src", /.+/);
    expect(asked).toHaveLength(0);
    await grace.getByRole("button", { name: "Display images below" }).click();
    await expect(body.getByRole("img", { name: "Logo" })).toHaveAttribute("src", /^data:image\/png;base64,/);
    expect(asked.map((request) => request.url).sort()).toEqual(["/logo.png", "/open.gif?u=grace"]);
    for (const request of asked) {
      expect(request.headers["user-agent"]).toBe("Open Workspace image proxy");
      expect(request.headers.cookie).toBeUndefined();
    }

    // An Outlook .msg attached to a message opens in place as an .eml does, with its people, its text and its file (MAIL-040).
    const outlook = await writeMsg({
      subject: "Outlook figures", from: { address: "dan@outlook.example" }, to: [ALICE], date: new Date("2026-11-20T10:00:00Z"),
      text: "The figures, from Outlook.", files: [{ name: "figures.csv", type: "text/csv", bytes: Buffer.from("a,b\n1,2") }],
    });
    await call(ada, "mail.message.send", { mailbox: ALICE, to: [BOB], subject: "From Outlook", text: "Attached.", attachments: [
      { name: "Figures.msg", type: "application/vnd.ms-outlook", content: Buffer.from(outlook).toString("base64") },
      { name: "Broken.msg", type: "application/vnd.ms-outlook", content: Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 1, 2, 3]).toString("base64") },
    ] });
    await visit(grace, `#/mail/${encodeURIComponent(BOB)}/inbox`);
    await grace.getByRole("list", { name: "Messages" }).getByRole("link", { name: /From Outlook/ }).click();
    await grace.getByRole("button", { name: "Open Figures.msg" }).click();
    const fromOutlook = grace.getByRole("dialog", { name: "Outlook figures" });
    await expect(fromOutlook.getByText("dan@outlook.example")).toBeVisible();
    await expect(fromOutlook.getByText("The figures, from Outlook.")).toBeVisible();
    await expect(fromOutlook.getByRole("list", { name: "Attachments" })).toContainText("figures.csv");
    await fromOutlook.getByRole("button", { name: "Close" }).click();
    // A damaged one says why it cannot be opened, and can still be downloaded.
    await grace.getByRole("button", { name: "Open Broken.msg" }).click();
    const damaged = grace.getByRole("dialog", { name: "Broken.msg" });
    await expect(damaged.getByRole("alert")).toContainText("This Outlook .msg file cannot be opened in place");
    await damaged.getByRole("button", { name: "Close" }).click();
    await expect(grace.getByRole("button", { name: "Download Broken.msg" })).toBeVisible();
  } finally {
    sender.close();
    if (sheet) await remove(ada, sheet).catch(() => undefined);
    await call(hedy, "mailfixture.provider.point", { endpoints: {} }).catch(() => undefined);
    for (const binding of (await call<{ bindings?: { user: string; address: string }[] }>(hedy, "mail.admin.overview.get").catch(() => ({ bindings: [] }))).bindings ?? []) {
      await call(hedy, "mail.admin.binding.set", { ...binding, bound: false }).catch(() => undefined);
    }
    await setting(hedy, "mail.native.mode", "off").catch(() => undefined);
    await closeAccounts(accounts);
  }
});

test("MAIL-051: resolve a directory address and send a Drive upload as an Excel attachment", async ({ browser }) => {
  test.setTimeout(150_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [admin, ada, grace] = accounts;
  const bindings = [[await sessionUserId(ada), ALICE], [await sessionUserId(grace), BOB]];
  const subject = "Quarterly price review";
  const bytes = readFileSync("tests/fixtures/prices.xlsx");
  let upload: string | undefined;
  try {
    await setting(admin, "mail.native.mode", "test");
    await setting(admin, "mail.native.url", await startStandIn());
    await setting(admin, "mail.native.secret", SECRET);
    for (const [user, address] of bindings) await call(admin, "mail.admin.binding.set", { user, address, bound: true });
    await visit(ada, "#/mail");
    await ada.getByRole("button", { name: "Compose" }).click();
    await ada.getByPlaceholder("Subject").fill(subject);
    const composer = ada.getByRole("dialog", { name: subject });
    const to = composer.getByRole("textbox", { name: "To", exact: true });
    await to.fill("grace@example.com");
    await composer.getByRole("button", { name: "Insert files using Drive" }).click();
    const picker = ada.getByRole("dialog", { name: "Insert files using Drive" });
    await picker.getByRole("tab", { name: "Upload" }).click();
    await picker.locator('input[type="file"]').setInputFiles("tests/fixtures/prices.xlsx");
    await expect(picker.getByRole("list", { name: "Uploads" })).toContainText("Uploaded");
    await picker.getByRole("button", { name: "Insert" }).click();
    const cards = composer.getByRole("list", { name: "Drive files in this message" });
    await expect(cards).toContainText("grace@example.com can't open this file.");
    await expect(cards.locator('use[href$="#file-sheet"]')).toHaveCount(1);
    const mode = cards.getByRole("combobox", { name: "Send prices.xlsx as" });
    await expect(mode).toHaveValue("link");
    await to.fill(BOB);
    await composer.getByRole("textbox", { name: "Message", exact: true }).fill("Hi Grace,\n\nPlease review the updated prices before Friday.");
    await expect(cards).toContainText(`${BOB} can't open this file.`);
    await composer.locator('input[type="file"]').setInputFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4") });
    const attachments = composer.getByRole("list", { name: "Attachments" });
    await expect(attachments.locator('use[href$="#file-pdf"]')).toHaveCount(1);
    await expect(attachments.getByText("Attachment", { exact: true })).toBeVisible();
    await expect(cards.getByRole("button", { name: "Share in Drive" })).toBeInViewport({ ratio: 1 });
    await test.info().attach("attachment-and-drive-link", { body: await composer.screenshot(), contentType: "image/png" });
    await composer.getByRole("button", { name: "Save & close" }).click();
    const drafts = await call<{ messages: { id: string }[] }>(ada, "mail.message.search", { mailbox: ALICE, folder: "drafts", subject });
    const saved = await call<{ draft: { text: string } }>(ada, "mail.draft.get", { mailbox: ALICE, draft: drafts.messages[0].id });
    upload = saved.draft.text.split("/#/file/")[1]?.trim();
    expect(upload).toBeTruthy();

    // A different tab restores the delivery control from the provider's title and URL alone.
    const prefs = await call<LocalizationPreferencesView>(ada, "localization.preferences.get");
    await call(ada, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: prefs.preferences.uiLocale.version } } });
    await ada.reload();
    const [tab] = await Promise.all([
      ada.context().waitForEvent("page"),
      ada.getByRole("link", { name: /^草稿/ }).click({ button: "middle" }),
    ]);
    await tab.getByRole("link", { name: subject }).click();
    const reopened = tab.getByRole("dialog", { name: subject });
    const restored = reopened.getByRole("combobox", { name: "prices.xlsx 的发送方式" });
    await expect(restored).toHaveValue("link");
    await reopened.getByRole("textbox", { name: "正文", exact: true }).focus();
    await tab.setViewportSize({ width: 390, height: 844 });
    await expect(reopened).toContainText(`${BOB} 无法打开此文件`);
    await expect(restored).toBeInViewport();
    await test.info().attach("attachment-and-drive-link-zh", { body: await reopened.screenshot(), contentType: "image/png" });
    await tab.route(api(`files/${upload}`), async route => {
      const reply = await route.fetch();
      await route.fulfill({ response: reply, json: { ...await reply.json(), size: 51 * 1024 * 1024 } });
    }, { times: 1 });
    await restored.selectOption("copy");
    await expect(reopened.getByRole("alert")).toContainText("附件合计最多");
    await expect(restored).toHaveValue("link");
    await tab.route(api(`files/${upload}/content`), route => route.fulfill({ status: 403 }), { times: 1 });
    await restored.selectOption("copy");
    await expect(reopened.getByRole("alert")).toContainText("邮件中已保留云端硬盘链接");
    await expect(restored).toHaveValue("link");
    await restored.selectOption("copy");
    await expect(restored).toHaveCount(0);
    await expect(reopened.getByText("附件", { exact: true })).toHaveCount(2);
    await expect(reopened.getByRole("alert")).toHaveCount(0);
    await expect(reopened.getByText("prices.xlsx", { exact: true })).toBeVisible();
    await reopened.getByRole("button", { name: "发送", exact: true }).click();
    const inbox = async () => (await call<{ messages: { id: string }[] }>(grace, "mail.message.search", { mailbox: BOB, folder: "inbox", subject })).messages;
    await expect.poll(async () => (await inbox()).length, { timeout: 35_000 }).toBe(1);
    const message = (await inbox())[0].id;
    const received = await call<{ messages: { text: string; attachments: { name: string; blobId: string }[] }[] }>(grace, "mail.thread.get", { mailbox: BOB, message });
    expect(received.messages[0].text).not.toContain("/#/file/");
    const copy = received.messages[0].attachments.find(file => file.name === "prices.xlsx")!;
    const file = await call<{ content: string }>(grace, "mail.attachment.get", { mailbox: BOB, message, attachment: copy.blobId });
    expect(Buffer.from(file.content, "base64").equals(bytes)).toBe(true);
  } finally {
    const prefs = await call<LocalizationPreferencesView>(ada, "localization.preferences.get");
    if (prefs.preferences.uiLocale.own) await call(ada, "localization.preferences.reset", { expectedVersions: { uiLocale: prefs.preferences.uiLocale.version } });
    if (upload) await remove(ada, upload).catch(() => undefined);
    for (const [user, address] of bindings) await call(admin, "mail.admin.binding.set", { user, address, bound: false }).catch(() => undefined);
    await setting(admin, "mail.native.mode", "off");
    await closeAccounts(accounts);
  }
});

/*
 * What E4 left (MAIL-051, MAIL-040): a document put in from the composer as a card, which a reader without access sees
 * restricted and, once Drive shares it, as the document; and an Outlook .msg whose only body is compressed RTF with
 * HTML in it, opened in place.
 */
test("MAIL-051, MAIL-040: a document's card from the composer, and an Outlook .msg whose body is only compressed RTF", async ({ browser }) => {
  test.setTimeout(240_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = accounts;
  let doc: string | undefined;
  try {
    const address = await startStandIn();
    await setting(hedy, "mail.native.mode", "test");
    await setting(hedy, "mail.native.url", address);
    await setting(hedy, "mail.native.secret", SECRET);
    const [adaId, graceId] = await Promise.all([sessionUserId(ada), sessionUserId(grace)]);
    await call(hedy, "mail.admin.binding.set", { user: adaId, address: ALICE, bound: true });
    await call(hedy, "mail.admin.binding.set", { user: graceId, address: BOB, bound: true });
    const plan = `Plan notes ${Date.now()}`;
    doc = await make(ada, "doc", plan);

    // Ada puts the document in from Drive: any Drive file, not only a sheet, with its own icon and the same warning.
    await visit(ada, "#/mail");
    await ada.getByRole("button", { name: "Compose" }).click();
    // The composer is named by its subject once one is typed, as Gmail's is.
    const composer = ada.getByRole("dialog", { name: "The plan" });
    const fields = ada.getByRole("dialog", { name: "New Message" });
    const to = fields.getByLabel("To", { exact: true });
    await to.fill(BOB);
    await to.press("Enter");
    await fields.getByRole("button", { name: "Cc", exact: true }).click();
    await fields.getByRole("button", { name: "Bcc", exact: true }).click();
    for (const name of ["Cc", "Bcc"]) {
      const copy = fields.getByRole("textbox", { name, exact: true });
      await copy.press("Enter");
      await copy.fill("Grace Hopper");
      await expect(fields.getByRole("listbox", { name, exact: true }).getByRole("option").first()).toContainText("Grace Hopper");
      await copy.press("Enter");
      await expect(copy).toHaveValue(/@/);
      await copy.fill("");
    }
    await fields.getByPlaceholder("Subject").fill("The plan");
    await composer.getByPlaceholder("Subject").press("Enter");
    const messageBody = composer.getByRole("textbox", { name: "Message", exact: true });
    await messageBody.fill("Please review the plan.");
    await messageBody.press("Enter");
    await expect(messageBody).toHaveValue("Please review the plan.\n");
    const insert = composer.getByRole("button", { name: "Insert files using Drive" });
    await insert.click();
    const picker = ada.getByRole("dialog", { name: "Insert files using Drive" });
    const findFile = picker.getByRole("searchbox", { name: "Search in Drive" });
    await expect(findFile).toBeFocused();
    await findFile.press("Shift+Tab");
    await ada.keyboard.press("Shift+Tab");
    await expect.poll(() => picker.evaluate(element => element.contains(document.activeElement))).toBe(true);
    await ada.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    await expect(insert).toBeFocused();
    await insert.press("Enter");
    await picker.getByRole("searchbox", { name: "Search in Drive" }).fill(plan);
    await picker.getByRole("option", { name: plan }).click();
    await picker.getByRole("button", { name: "Insert" }).click();
    const cards = composer.getByRole("list", { name: "Drive files in this message" });
    await expect(cards).toContainText(plan);
    await expect(cards).toContainText(`${BOB} can't open this file.`);
    // OD3: the shared picker's Upload puts a file from the device into Mail/<mailbox> in Ada's Drive, and it goes in as a card.
    await insert.click();
    await picker.getByRole("tab", { name: "Upload" }).click();
    await picker.locator('input[type="file"]').setInputFiles({ name: `minutes-${plan}.txt`, mimeType: "text/plain", buffer: Buffer.from("minutes") });
    await expect(picker.getByRole("list", { name: "Uploads" })).toContainText("Uploaded");
    await picker.getByRole("button", { name: "Insert" }).click();
    await expect(cards).toContainText(`minutes-${plan}.txt`);
    const { folder: mailFolder } = await call<{ folder: string }>(ada, "mail.upload.prepare", { mailbox: ALICE });
    const adasFiles = await (await ada.request.get(api("files"))).json() as { id: string; name: string; parentId: string | null }[];
    const uploadedCard = adasFiles.find((file) => file.name === `minutes-${plan}.txt`)!;
    expect(uploadedCard.parentId).toBe(mailFolder);
    expect(adasFiles.find((file) => file.id === mailFolder)?.name).toBe(ALICE);
    await composer.getByRole("button", { name: `Remove minutes-${plan}.txt` }).click();
    await composer.locator('input[type="file"]').setInputFiles({ name: "agenda.txt", mimeType: "text/plain", buffer: Buffer.from("Draft attachment") });
    await expect(composer.getByText("Draft saved")).toBeVisible();
    await composer.getByRole("button", { name: "Save & close" }).click();
    await expect(composer).toHaveCount(0);
    // A different tab has no session draft to supply the Drive card.
    const [draftsTab] = await Promise.all([
      ada.context().waitForEvent("page"),
      ada.getByRole("navigation", { name: "Mail folders" }).getByRole("link", { name: /^Drafts/ }).click({ button: "middle" }),
    ]);
    try {
      await draftsTab.getByRole("list", { name: "Messages" }).getByRole("link", { name: /The plan/ }).click();
      const reopened = draftsTab.getByRole("dialog", { name: "The plan" });
      await expect(reopened.getByRole("list", { name: "Drive files in this message" })).toContainText(plan);
      await expect(reopened.getByText("agenda.txt", { exact: true })).toBeVisible();
      await reopened.getByRole("button", { name: "Cc", exact: true }).click();
      await reopened.getByRole("button", { name: "Bcc", exact: true }).click();
      for (const field of ["To", "Cc", "Bcc"]) {
        const input = reopened.getByRole("textbox", { name: field, exact: true });
        await input.fill(field === "To" ? `${BOB}, incomplete@` : "incomplete@");
        await reopened.getByRole("button", { name: "Send", exact: true }).click();
        await expect(reopened.getByRole("alert")).toContainText("incomplete@");
        await expect(input).toHaveValue(/incomplete@/);
        const inbox = await call<{ messages: unknown[] }>(grace, "mail.message.search", { mailbox: BOB, folder: "inbox", subject: "The plan" });
        expect(inbox.messages).toHaveLength(0);
        await input.fill(field === "To" ? BOB : "");
      }
      await reopened.getByRole("button", { name: "Send", exact: true }).press("Enter");
      const access = draftsTab.getByRole("dialog", { name: "Share with them?" });
      await access.getByRole("radio", { name: "Don't give access" }).check();
      await access.getByRole("button", { name: "Send anyway" }).click();
      await expect(draftsTab.getByRole("status").filter({ hasText: "Message sent." })).toBeVisible();

      await test.step("Compose in the original tab starts a new message after the other tab sends its draft", async () => {
        await ada.bringToFront();
        await ada.getByRole("button", { name: "Compose" }).click();
        const fresh = ada.getByRole("dialog", { name: "New Message", exact: true });
        await expect(fresh).toBeVisible();
        await expect(fresh.getByRole("textbox", { name: "To", exact: true })).toHaveValue("");
        await expect(fresh.getByPlaceholder("Subject")).toHaveValue("");
        await expect(fresh.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("");
        await expect(fresh.getByRole("list", { name: "Drive files in this message" })).toHaveCount(0);
        await expect(fresh.getByText("agenda.txt", { exact: true })).toHaveCount(0);
        await test.info().attach("new-message-after-cross-tab-send", { body: await fresh.screenshot(), contentType: "image/png" });
        await fresh.getByRole("textbox", { name: "To", exact: true }).fill(BOB);
        await fresh.getByPlaceholder("Subject").fill("A separate message");
        const separate = ada.getByRole("dialog", { name: "A separate message" });
        // Its base64 content alone exceeds Chrome's sessionStorage quota.
        const payload = Buffer.alloc(4 * 1024 * 1024, 65);
        await separate.locator('input[type="file"]').setInputFiles({ name: "brief.txt", mimeType: "text/plain", buffer: payload });
        await expect(separate.getByText("brief.txt", { exact: true })).toBeVisible();
        await separate.getByRole("button", { name: "Save & close" }).click();
        await expect(separate).toHaveCount(0);
        await ada.getByRole("button", { name: "Compose" }).click();
        await expect(separate.getByText("brief.txt", { exact: true })).toBeVisible();
        // A previous client saved an empty attachment list after its session quota was exceeded.
        await separate.getByRole("button", { name: "Save & close" }).click();
        await expect(separate).toHaveCount(0);
        await ada.evaluate(({ user, mailbox }) => {
          const key = `ow-mail.draft.${user}.${mailbox}`;
          const cached = JSON.parse(sessionStorage.getItem(key)!);
          sessionStorage.setItem(key, JSON.stringify({ ...cached, attachments: [] }));
        }, { user: adaId, mailbox: ALICE });
        await ada.getByRole("button", { name: "Compose" }).click();
        await expect(separate.getByText("brief.txt", { exact: true })).toBeVisible();
        await separate.getByRole("button", { name: "Send", exact: true }).click();
        await expect(ada.getByRole("status").filter({ hasText: "Message sent." })).toBeVisible();
        const receivedMail = () => call<{ messages: { id: string }[] }>(grace, "mail.message.search", { mailbox: BOB, folder: "inbox", subject: "A separate message" });
        await expect.poll(async () => (await receivedMail()).messages.length, { timeout: 35_000 }).toBe(1);
        const inbox = await receivedMail();
        const thread = await call<{ messages: { id: string; attachments: { name: string; blobId: string }[] }[] }>(grace, "mail.thread.get", { mailbox: BOB, message: inbox.messages[0].id });
        const received = thread.messages.find(message => message.id === inbox.messages[0].id)!;
        expect(received.attachments.map(file => file.name)).toEqual(["brief.txt"]);
        const download = await grace.request.post(api("capabilities/mail.attachment.get"), { data: { mailbox: BOB, message: received.id, attachment: received.attachments[0].blobId } });
        expect(download.ok()).toBe(true);
        expect(Buffer.from((await download.json()).content, "base64").equals(payload)).toBe(true);
      });
    } finally { await draftsTab.close(); }

    // Grace may not open it: restricted, with nothing of it. Shared through Drive, it is the document, in a new tab.
    await visit(grace, "#/mail");
    await expect(grace.getByRole("list", { name: "Messages" }).getByRole("link", { name: /A separate message/ })).toBeVisible();
    await grace.getByRole("list", { name: "Messages" }).getByRole("link", { name: /The plan/ }).click();
    const files = grace.getByRole("group", { name: "Files in this message" });
    await expect(files.getByRole("link", { name: /Restricted file/ })).not.toContainText(plan);
    await call(ada, "drive.access.grant", { id: doc, subject: { kind: "user", id: graceId }, role: "viewer" });
    await grace.reload();
    const open = files.getByRole("link", { name: `Open ${plan} in a new tab` });
    await expect(open).toHaveAttribute("data-kind", "doc");
    await expect(open).toHaveAttribute("target", "_blank");
    await expect(open).toHaveAttribute("href", new RegExp(`/#/file/${doc}$`));
    await expect(grace.getByRole("button", { name: "Download agenda.txt" })).toBeVisible();

    // An Outlook .msg with no body but its compressed RTF, which carries HTML, opens in place with that HTML.
    const rtf = "{\\rtf1\\ansi\\ansicpg1252\\fromhtml1 {\\*\\htmltag64 <p>}Figures from {\\*\\htmltag0 <b>}Outlook RTF{\\*\\htmltag0 </b>}{\\*\\htmltag72 </p>}}";
    const outlook = await writeMsg({ subject: "RTF figures", from: { address: "dan@outlook.example" }, to: [ALICE], rtf: compressRtf(rtf) });
    await call(ada, "mail.message.send", { mailbox: ALICE, to: [BOB], subject: "Outlook RTF", text: "Attached.", attachments: [
      { name: "Figures.msg", type: "application/vnd.ms-outlook", content: Buffer.from(outlook).toString("base64") },
    ] });
    await visit(grace, `#/mail/${encodeURIComponent(BOB)}/inbox`);
    await grace.getByRole("list", { name: "Messages" }).getByRole("link", { name: /Outlook RTF/ }).click();
    await grace.getByRole("button", { name: "Open Figures.msg" }).click();
    const fromOutlook = grace.getByRole("dialog", { name: "RTF figures" });
    const body = fromOutlook.frameLocator('iframe[title="Body of the message from dan@outlook.example"]');
    await expect(body.locator("b")).toHaveText("Outlook RTF");
    await expect(body.locator("p")).toContainText("Figures from");
    await fromOutlook.getByRole("button", { name: "Close" }).click();
  } finally {
    if (doc) await remove(ada, doc).catch(() => undefined);
    for (const binding of (await call<{ bindings?: { user: string; address: string }[] }>(hedy, "mail.admin.overview.get").catch(() => ({ bindings: [] }))).bindings ?? []) {
      await call(hedy, "mail.admin.binding.set", { ...binding, bound: false }).catch(() => undefined);
    }
    await setting(hedy, "mail.native.mode", "off").catch(() => undefined);
    await closeAccounts(accounts);
  }
});

/*
 * The mailboxes people already have (E3; MAT-06 to MAT-08), against the stand-in of tests/support/mail-providers.mjs
 * for Google, Microsoft and an IMAP and SMTP server, started here. The addresses of Google's and Microsoft's services
 * are the deployment's settings, which the tests' fixture points at the stand-in.
 */
let providers: { http: string; imap: number; smtp: number; child: ChildProcess } | undefined;
test.afterAll(() => { providers?.child.kill(); });
async function startProviders() {
  if (providers) return providers;
  const child = spawn(process.execPath, ["tests/support/mail-providers.mjs"], { env: { ...process.env, PORT: "0", CLIENT_ID: "org-app", CLIENT_SECRET: "org-app-secret" }, stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  providers = { ...JSON.parse(line.slice(line.indexOf("{"))), child };
  return providers!;
}
const control = (path: string, body: object) => fetch(`${providers!.http}/control/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

test("MAT-06, MAT-07, MAT-08: a person adds an IMAP mailbox, Gmail and Microsoft 365 in Web Mail, reconnects one and is refused where Microsoft says so", async ({ browser }) => {
  test.setTimeout(240_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace");
  const [hedy, ada] = accounts;
  try {
    const stand = await startProviders();
    await call(hedy, "mailfixture.provider.point", { endpoints: {
      "mail.google.authorizeEndpoint": `${stand.http}/google/authorize`, "mail.google.tokenEndpoint": `${stand.http}/google/token`, "mail.google.apiEndpoint": stand.http,
      "mail.microsoft.loginEndpoint": `${stand.http}/microsoft`, "mail.microsoft.graphEndpoint": stand.http,
    } });
    await setting(hedy, "mail.imap.servers", ["127.0.0.1"]);
    for (const prefix of ["mail.google", "mail.microsoft"]) {
      await setting(hedy, `${prefix}.clientId`, "org-app");
      await setting(hedy, `${prefix}.clientSecret`, "org-app-secret");
    }
    await control("next", { provider: "gmail", address: "ada@gmail.test" });
    await control("deliver", { provider: "imap", to: "grace@imap.test", from: "carol@example.com", subject: "Plan by IMAP", text: "The plan is ready." });
    await control("deliver", { provider: "gmail", to: "ada@gmail.test", from: "dave@example.com", subject: "Hello in Gmail", text: "Welcome." });

    // The administrator sees what people may connect and the address to register at Google and Microsoft.
    await visit(hedy, "#/admin/p/mail.settings/external");
    const connected = hedy.getByRole("region", { name: "Mailboxes people connect" });
    await expect(connected).toContainText("/workspace-api/mail/oauth/callback");
    await expect(connected.getByRole("list", { name: "Where people may connect a mailbox" })).toContainText("Gmail");

    // MAT-08: Ada has no mailbox yet and adds one by IMAP; a wrong password says so.
    await visit(ada, "#/mail");
    await expect(ada.getByRole("heading", { name: "You have no mailbox yet" })).toBeVisible();
    await ada.getByRole("button", { name: "Add another mailbox" }).click();
    const dialog = ada.getByRole("dialog", { name: "Add a mailbox" });
    await dialog.getByRole("button", { name: "Other mail (IMAP)" }).click();
    await dialog.getByLabel("Email address").fill("grace@imap.test");
    await dialog.getByLabel("Password for apps").fill("not-the-password");
    for (const [group, port] of [["Incoming mail (IMAP)", stand.imap], ["Outgoing mail (SMTP)", stand.smtp]] as const) {
      const server = dialog.getByRole("group", { name: group });
      await server.getByLabel("Security").selectOption("none");
      await server.getByLabel("Server").fill("127.0.0.1");
      await server.getByLabel("Port").fill(String(port));
    }
    await dialog.getByRole("button", { name: "Add mailbox" }).click();
    await expect(dialog.getByRole("alert")).toContainText("refused the user name or the password");
    await expect(dialog.getByRole("alert")).not.toContainText("not-the-password");
    await dialog.getByLabel("Password for apps").fill("imap-app-password");
    await dialog.getByRole("button", { name: "Add mailbox" }).click();
    await expect(ada).toHaveURL(/#\/mail\/grace%40imap\.test\/inbox$/);
    await expect(ada.getByRole("list", { name: "Messages" })).toContainText("Plan by IMAP");
    await expect(ada.getByText("Connected at IMAP")).toBeVisible();

    // MAT-06: Gmail through the organization's application; Google sends her back to the mailbox.
    await ada.getByRole("button", { name: "Mailbox: grace@imap.test" }).click();
    await ada.getByRole("menu", { name: "Mailboxes" }).getByRole("menuitem", { name: "Add another mailbox" }).click();
    await ada.getByRole("dialog", { name: "Add a mailbox" }).getByRole("button", { name: "Gmail" }).click();
    await expect(ada).toHaveURL(/#\/mail\/ada%40gmail\.test\/inbox$/);
    const list = ada.getByRole("list", { name: "Messages" });
    await list.getByRole("link", { name: /Hello in Gmail/ }).click();
    await ada.getByRole("button", { name: "Reply", exact: true }).click();
    const composer = ada.getByRole("dialog", { name: "Re: Hello in Gmail" });
    await composer.getByRole("textbox", { name: "Message" }).fill("Thank you.");
    await composer.getByRole("button", { name: "Send", exact: true }).click();
    await expect(ada.getByRole("status").filter({ hasText: "Message sent." })).toBeVisible();
    // Its delivery is not known at Gmail, and Web Mail says so.
    await expect(ada.getByRole("region", { name: "Message from ada@gmail.test" })).toContainText("Delivery information unavailable", { timeout: 35_000 });
    // Switching back to the IMAP mailbox is one step in the menu.
    await switchTo(ada, "ada@gmail.test", "grace@imap.test");

    // Revoked at Google, the mailbox says reconnect, and signing in again brings it back.
    await control("revoke", { provider: "gmail", address: "ada@gmail.test" });
    // The next call to Gmail finds the grant gone.
    await call(ada, "mail.message.search", { mailbox: "ada@gmail.test" }).catch(() => undefined);
    await visit(ada, `#/mail/${encodeURIComponent("ada@gmail.test")}/inbox`);
    await expect(ada.getByRole("alert").filter({ hasText: "needs to be reconnected" })).toBeVisible();
    await ada.getByRole("button", { name: "Reconnect", exact: true }).click();
    await ada.getByRole("dialog", { name: "Reconnect a mailbox" }).getByRole("button", { name: "Gmail" }).click();
    await expect(ada).toHaveURL(/#\/mail\/ada%40gmail\.test\/inbox$/);
    await expect(ada.getByRole("list", { name: "Messages" })).toContainText("Hello in Gmail");

    // MAT-07: Microsoft 365, and a shared mailbox it gives her where she may read and not send as.
    await ada.getByRole("button", { name: "Mailbox: ada@gmail.test" }).click();
    await ada.getByRole("menu", { name: "Mailboxes" }).getByRole("menuitem", { name: "Add another mailbox" }).click();
    await ada.getByRole("dialog", { name: "Add a mailbox" }).getByRole("button", { name: "Microsoft 365" }).click();
    await expect(ada).toHaveURL(/#\/mail\/ada%40contoso\.test\/inbox$/);
    await ada.getByRole("button", { name: "Mailbox: ada@contoso.test" }).click();
    await ada.getByRole("menu", { name: "Mailboxes" }).getByRole("menuitem", { name: "Add another mailbox" }).click();
    const share = ada.getByRole("dialog", { name: "Add a mailbox" });
    await share.getByRole("button", { name: "A mailbox Microsoft 365 shares with you" }).click();
    await share.getByLabel("Shared mailbox").fill("board@contoso.test");
    await share.getByRole("button", { name: "Open", exact: true }).click();
    await expect(ada).toHaveURL(/#\/mail\/board%40contoso\.test\/inbox$/);
    await ada.getByRole("button", { name: "Compose" }).click();
    // The window takes its subject's name once one is typed, as Gmail's does.
    const fresh = ada.getByRole("dialog", { name: /^(New Message|Minutes)$/ });
    await expect(fresh.locator("output")).toContainText("board@contoso.test");
    await fresh.getByLabel("To").fill("someone@contoso.test");
    await fresh.getByPlaceholder("Subject").fill("Minutes");
    await fresh.getByRole("button", { name: "Send", exact: true }).click();
    await expect(fresh.getByRole("alert")).toContainText("does not let you send as board@contoso.test", { timeout: 35_000 });
    await fresh.getByRole("button", { name: "Discard draft" }).click();

    // On a phone's width the dialog stays inside it.
    await ada.setViewportSize({ width: 390, height: 844 });
    await ada.getByRole("button", { name: "Mailbox: board@contoso.test" }).click();
    await ada.getByRole("menu", { name: "Mailboxes" }).getByRole("menuitem", { name: "Add another mailbox" }).click();
    await expect(ada.getByRole("dialog", { name: "Add a mailbox" })).toBeInViewport();
    expect(await ada.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await ada.getByRole("dialog", { name: "Add a mailbox" }).getByRole("button", { name: "Close" }).click();
    await ada.setViewportSize({ width: 1440, height: 900 });
  } finally {
    // Ada's connections end, and the organization's settings and the server's addresses are as other tests expect.
    const adaId = await sessionUserId(ada).catch(() => undefined);
    if (adaId) await call(hedy, "mail.admin.account.end", { user: adaId }).catch(() => undefined);
    await setting(hedy, "mail.imap.servers", []).catch(() => undefined);
    await call(hedy, "mailfixture.provider.point", { endpoints: {} }).catch(() => undefined);
    await closeAccounts(accounts);
  }
});

test("MAIL-007, MAIL-025: a person signs in to an IMAP server by OAuth, opens a shared mailbox Microsoft 365 gives from those found, and one delegated in Gmail", async ({ browser }) => {
  test.setTimeout(240_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace");
  const [hedy, ada] = accounts;
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  try {
    const stand = await startProviders();
    await call(hedy, "mailfixture.provider.point", { endpoints: {
      "mail.google.authorizeEndpoint": `${stand.http}/google/authorize`, "mail.google.tokenEndpoint": `${stand.http}/google/token`, "mail.google.apiEndpoint": stand.http,
      "mail.microsoft.loginEndpoint": `${stand.http}/microsoft`, "mail.microsoft.graphEndpoint": stand.http,
    } });
    await setting(hedy, "mail.imap.servers", ["127.0.0.1"]);
    for (const prefix of ["mail.google", "mail.microsoft", "mail.imap.oauth"]) {
      await setting(hedy, `${prefix}.clientId`, "org-app");
      await setting(hedy, `${prefix}.clientSecret`, "org-app-secret");
    }
    await setting(hedy, "mail.imap.oauth.authorizeEndpoint", `${stand.http}/imap-oauth/authorize`);
    await setting(hedy, "mail.imap.oauth.tokenEndpoint", `${stand.http}/imap-oauth/token`);
    await setting(hedy, "mail.imap.oauth.scope", "imap smtp offline_access");
    await setting(hedy, "mail.microsoft.sharedMailboxes", ["Team <team@contoso.test>", "board@contoso.test", "payroll@contoso.test"]);
    await control("service-account", { clientEmail: "mail@org.iam.gserviceaccount.test", publicKey: publicKey.export({ type: "spki", format: "pem" }) });
    await setting(hedy, "mail.google.serviceAccount", JSON.stringify({ type: "service_account", client_email: "mail@org.iam.gserviceaccount.test", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }));
    for (const [provider, address] of [["imap", "grace@imap.test"], ["gmail", "ada@gmail.test"], ["microsoft", "ada@contoso.test"]]) await control("next", { provider, address });
    await control("delegate", { delegator: "boss@gmail.test", delegate: "ada@gmail.test", status: "accepted" });
    await control("deliver", { provider: "imap", to: "grace@imap.test", from: "carol@example.com", subject: "Signed in by OAuth", text: "No password here." });
    await control("deliver", { provider: "gmail", to: "boss@gmail.test", from: "client@example.com", subject: "For the boss", text: "Please sign." });
    const addAnother = async (from: string) => {
      await ada.getByRole("button", { name: `Mailbox: ${from}` }).click();
      await ada.getByRole("menu", { name: "Mailboxes" }).getByRole("menuitem", { name: "Add another mailbox" }).click();
      return ada.getByRole("dialog", { name: "Add a mailbox" });
    };

    // MAIL-007: the IMAP server by the organization's sign-in service, with no password asked for.
    await visit(ada, "#/mail");
    await ada.getByRole("button", { name: "Add another mailbox" }).click();
    const dialog = ada.getByRole("dialog", { name: "Add a mailbox" });
    await dialog.getByRole("button", { name: "Other mail (IMAP)" }).click();
    await dialog.getByLabel("Email address").fill("grace@imap.test");
    await dialog.getByRole("radio", { name: "Your account at the mail service" }).check();
    await expect(dialog.getByLabel("Password for apps", { exact: true }).and(dialog.locator("input[type=password]"))).toHaveCount(0);
    for (const [group, port] of [["Incoming mail (IMAP)", stand.imap], ["Outgoing mail (SMTP)", stand.smtp]] as const) {
      const server = dialog.getByRole("group", { name: group });
      await server.getByLabel("Security").selectOption("none");
      await server.getByLabel("Server").fill("127.0.0.1");
      await server.getByLabel("Port").fill(String(port));
    }
    await dialog.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(ada).toHaveURL(/#\/mail\/grace%40imap\.test\/inbox$/);
    await expect(ada.getByRole("list", { name: "Messages" })).toContainText("Signed in by OAuth");

    // MAIL-025: the shared mailboxes Microsoft 365 lets her open are offered; one it does not is not.
    await (await addAnother("grace@imap.test")).getByRole("button", { name: "Microsoft 365" }).click();
    await expect(ada).toHaveURL(/#\/mail\/ada%40contoso\.test\/inbox$/);
    const share = await addAnother("ada@contoso.test");
    await share.getByRole("button", { name: "A mailbox Microsoft 365 shares with you" }).click();
    const found = share.getByRole("list", { name: "Shared mailboxes you may open" });
    await expect(found.getByRole("listitem")).toHaveCount(2);
    await expect(found).toContainText("Team");
    await expect(found).not.toContainText("payroll@contoso.test");
    await found.getByRole("button", { name: "Open team@contoso.test" }).click();
    await expect(ada).toHaveURL(/#\/mail\/team%40contoso\.test\/inbox$/);

    // MAIL-025: a mailbox delegated to her in Gmail, once she has her own Gmail; one whose delegation waits says why.
    await (await addAnother("team@contoso.test")).getByRole("button", { name: "Gmail" }).click();
    await expect(ada).toHaveURL(/#\/mail\/ada%40gmail\.test\/inbox$/);
    const delegated = await addAnother("ada@gmail.test");
    await delegated.getByRole("button", { name: "A mailbox delegated to you in Gmail" }).click();
    await delegated.getByLabel("Delegated mailbox").fill("ceo@gmail.test");
    await delegated.getByRole("button", { name: "Open", exact: true }).click();
    await expect(delegated.getByRole("alert")).toContainText("has not accepted yet");
    await delegated.getByLabel("Delegated mailbox").fill("boss@gmail.test");
    await delegated.getByRole("button", { name: "Open", exact: true }).click();
    await expect(ada).toHaveURL(/#\/mail\/boss%40gmail\.test\/inbox$/);
    await expect(ada.getByRole("list", { name: "Messages" })).toContainText("For the boss");
  } finally {
    const adaId = await sessionUserId(ada).catch(() => undefined);
    if (adaId) await call(hedy, "mail.admin.account.end", { user: adaId }).catch(() => undefined);
    await setting(hedy, "mail.imap.servers", []).catch(() => undefined);
    await setting(hedy, "mail.microsoft.sharedMailboxes", []).catch(() => undefined);
    await call(hedy, "mailfixture.provider.point", { endpoints: {} }).catch(() => undefined);
    await closeAccounts(accounts);
  }
});

test("MAT-16 and MAT-17: a member schedules a vacation reply and sends an editable signature", async ({ browser }) => {
  const accounts = await prepareAccounts(browser, "Ada Lovelace");
  const [owner, ada] = accounts;
  let addedBinding: string | undefined;
  let restorePreferences: (() => Promise<void>) | undefined;
  try {
    await setting(owner, "mail.native.mode", "test");
    await setting(owner, "mail.native.url", await startStandIn());
    await setting(owner, "mail.native.secret", SECRET);
    const user = await sessionUserId(ada);
    const overview = await call<{ bindings: { user: string; address: string }[] }>(owner, "mail.admin.overview.get");
    if (!overview.bindings.some(binding => binding.user === user && binding.address === ALICE)) {
      await call(owner, "mail.admin.binding.set", { user, address: ALICE, bound: true });
      addedBinding = user;
    }
    const before = (await call<LocalizationPreferencesView>(ada, "localization.preferences.get")).preferences;
    const saved = (await call<LocalizationPreferencesView>(ada, "localization.preferences.update", { changes: {
      timeZone: { value: "America/New_York", expectedVersion: before.timeZone.version },
      followDevice: { value: false, expectedVersion: before.followDevice.version },
    } })).preferences;
    restorePreferences = async () => {
      for (const field of ["timeZone", "followDevice"] as const) {
        const value = before[field].own, expectedVersion = saved[field].version;
        if (value !== undefined) await call(ada, "localization.preferences.update", { changes: { [field]: { value, expectedVersion } } });
        else await call(ada, "localization.preferences.reset", { expectedVersions: { [field]: expectedVersion } });
      }
    };
    await vacationPage(ada, PAGE, ALICE);
    await signaturePage(ada, PAGE, ALICE, BOB);
  } finally {
    try { await restorePreferences?.(); } finally {
      if (addedBinding) await call(owner, "mail.admin.binding.set", { user: addedBinding, address: ALICE, bound: false }).catch(() => undefined);
      await setting(owner, "mail.native.mode", "off").catch(() => undefined);
      await closeAccounts(accounts);
    }
  }
});

test("MAT-03, MAT-15: preview attachments and act on the same inbox row with a mouse, keyboard or phone", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [admin, owner, sender] = accounts;
  let sheet: string | undefined;
  try {
    await setting(admin, "mail.native.mode", "test");
    await setting(admin, "mail.native.url", await startStandIn());
    await setting(admin, "mail.native.secret", SECRET);
    await call(admin, "mail.admin.binding.set", { user: await sessionUserId(owner), address: ALICE, bound: true });
    await call(admin, "mail.admin.binding.set", { user: await sessionUserId(sender), address: BOB, bound: true });
    // Exercise the available-cover state even when the optional renderer is absent from CI.
    await owner.route("**/workspace-api/server", async route => {
      const response = await route.fetch();
      const status = await response.json();
      status.modules.covers = { ready: true };
      await route.fulfill({ response, json: status });
    });
    sheet = (await call<{ id: string }>(owner, "office.document.create", { kind: "sheet", name: "Quarterly forecast", rows: [["Quarter", "Total"]] })).id;
    await owner.route("**/workspace-api/files/" + sheet + "/cover", route => route.fulfill({ contentType: "image/png", body: Buffer.from(png, "base64") }));
    const adjacent = "May planning notes";
    await call(sender, "mail.message.send", { mailbox: BOB, to: [ALICE], subject: adjacent, text: "Review the schedule before Friday." });
    const subject = "April receipts and forecast";
    const text = "Please find the April receipts attached. ".repeat(12) + PAGE + "/#/file/" + sheet;
    const note = "Procurement approved the April total.";
    await call(sender, "mail.message.send", { mailbox: BOB, to: [ALICE], subject, text, attachments: [
      { name: "Receipt-April.png", type: "image/png", content: png },
      { name: "Approval-for-the-quarter-ending-April.txt", type: "text/plain", content: Buffer.from(note).toString("base64") },
      { name: "Totals.csv", type: "text/csv", content: Buffer.from("Month,Total\nApril,400").toString("base64") },
    ] });
    await visit(owner, "#/mail/" + encodeURIComponent(ALICE) + "/inbox");
    const row = owner.getByRole("listitem").filter({ has: owner.locator(".ml-row-subject", { hasText: subject }) });
    const image = row.getByRole("button", { name: "Receipt-April.png" });
    const notes = row.getByRole("button", { name: /Approval-for-the-quarter/ });
    const more = row.getByRole("button", { name: "Show 2 more files" });
    await expect(more).toBeVisible();
    const rail = owner.getByRole("navigation", { name: "Communication apps" });
    const folders = owner.getByRole("navigation", { name: "Mail folders" });
    const menu = owner.getByRole("button", { name: "Main menu" });
    const list = owner.getByRole("list", { name: "Messages" });
    const next = list.getByRole("listitem").filter({ hasText: adjacent });
    await expect(next).toBeVisible();
    if (process.env.WORKSPACE_E2E_PACK === "slack") {
      await expect(rail).toHaveCount(0);
      await expect(owner.getByRole("navigation", { name: "Workspace navigation" })).toBeVisible();
    } else {
      const mail = rail.getByRole("link", { name: "Mail", exact: true });
      const chat = rail.getByRole("link", { name: "Chat", exact: true });
      const meet = rail.getByRole("link", { name: "Meet", exact: true });
      await expect(rail.getByRole("link")).toHaveText([/^\d*Mail$/, "Chat", "Meet"]);
      await expect(mail).toHaveAccessibleDescription(/unread/);
      await expect(rail).toHaveCSS("width", "68px");
      await expect(folders).toBeVisible();
      await menu.click();
      await expect(menu).toHaveAttribute("aria-expanded", "false");
      await expect(folders).toBeHidden();
      await expect(rail).toBeVisible();
      const folded = await list.boundingBox();
      expect(folded?.x).toBe(84);
      await mail.hover();
      await expect(folders).toBeVisible();
      await folders.getByRole("link", { name: "Sent" }).hover();
      expect(await list.boundingBox()).toEqual(folded);
      await owner.keyboard.press("Escape");
      await expect(folders).toBeHidden();
      await chat.hover();
      const mentions = rail.getByRole("link", { name: "Mentions" });
      await expect(mentions).toHaveAttribute("href", "#/chat/mentions");
      await mentions.hover();
      await expect(mentions).toBeVisible();
      await meet.hover();
      await rail.getByRole("button", { name: "New meeting" }).hover();
      await expect(rail.getByRole("heading", { name: "My meetings" })).toBeVisible();
      await expect(mentions).toBeHidden();
      await menu.hover();
      await expect(rail.getByRole("group")).toHaveCount(0);
      await mail.press("ArrowDown");
      await expect(folders.getByRole("button", { name: "Compose" })).toBeFocused();
      await owner.keyboard.press("Escape");
      await expect(mail).toBeFocused();
      await menu.click();
      await expect(folders).toBeVisible();
      await expect(rail.getByRole("group")).toHaveCount(0);
      await expect(next).toHaveCSS("height", "40px");
      await expect(row).toHaveCSS("height", "80px");
      const before = await row.boundingBox();
      await row.hover();
      await expect(row.getByRole("group", { name: "Message actions" })).toBeVisible();
      expect(await row.boundingBox()).toEqual(before);
      await expect(row.locator("time")).toBeHidden();
      await next.hover();
      await expect(row.locator("time")).toBeVisible();
      await expect(list.getByRole("group", { name: "Message actions" })).toHaveCount(1);
      await expect(next.getByRole("button", { name: "Archive" })).toBeVisible();
      await menu.hover();
      await row.getByRole("button", { name: "Star message" }).focus();
      await owner.keyboard.press("Tab");
      await expect(row.getByRole("link").filter({ hasText: subject })).toBeFocused();
      await owner.keyboard.press("Tab");
      await expect(row.getByRole("button", { name: "Archive" })).toBeFocused();
    }
    await expect(row).toHaveClass(/unread/);
    let reads = 0;
    owner.on("request", request => { if (request.url().endsWith("/capabilities/mail.attachment.get")) reads++; });
    await image.focus();
    await expect(owner.locator(".ml-file-cover img")).toBeVisible();
    await image.press("Enter");
    const preview = owner.getByRole("dialog", { name: "Receipt-April.png" });
    await expect(preview.getByRole("img", { name: "Receipt-April.png" })).toBeVisible();
    await expect(preview.getByRole("progressbar", { includeHidden: true })).toHaveCount(0);
    expect(reads).toBe(1);
    await owner.keyboard.press("Escape");
    await expect(image).toBeFocused();
    await owner.keyboard.press("Escape");
    await expect(owner.locator(".ml-file-cover")).toHaveCount(0);
    // The focused image reused its cover request. Hold an uncached attachment to exercise the waiting state.
    const resume = Promise.withResolvers<void>();
    await owner.route(api("capabilities/mail.attachment.get"), async route => {
      await resume.promise;
      await route.continue();
    }, { times: 1 });
    const dialog = owner.getByRole("dialog", { name: /Approval-for-the-quarter/ });
    const loading = dialog.getByRole("progressbar");
    try {
      await notes.press("Enter");
      await expect(loading).toBeVisible();
      const stage = await dialog.locator(".ml-file-stage").boundingBox();
      expect(await loading.boundingBox()).toEqual({ ...stage, height: 3 });
      await expect(dialog.getByText("Loading…")).toHaveCount(0);
      await testInfo.attach("Attachment loading", { body: await owner.screenshot(), contentType: "image/png" });
    } finally { resume.resolve(); }
    await expect(dialog).toContainText(note);
    await expect(loading).toHaveCount(0);
    await owner.keyboard.press("Escape");
    await expect(notes).toBeFocused();
    await expect(row).toHaveClass(/unread/);
    await more.click();
    const card = row.getByRole("link", { name: "Quarterly forecast" });
    await expect(card).toHaveAttribute("href", PAGE + "/#/file/" + sheet);
    await card.focus();
    await expect(owner.locator(".ml-file-cover img.file-cover")).toBeVisible({ timeout: 15_000 });
    await owner.keyboard.press("Escape");
    const sent = await call<{ messages: { subject: string; cards?: unknown[] }[] }>(sender, "mail.message.search", { mailbox: BOB, folder: "sent", subject });
    expect(sent.messages.find(message => message.subject === subject)?.cards ?? []).toEqual([]);
    await row.hover();
    const quick = row.getByRole("group", { name: "Message actions" });
    const actions = quick.locator(".ml-quick-buttons button");
    expect(await actions.evaluateAll(elements => elements.map(button => button.getAttribute("aria-label")))).toEqual(["Archive", "Delete", "Mark as read"]);
    const centers = await actions.evaluateAll(elements => elements.map(button => {
      const rect = button.querySelector("svg")!.getBoundingClientRect();
      return rect.y + rect.height / 2;
    }));
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(1);
    await testInfo.attach("Desktop inbox actions and files", { body: await row.screenshot(), contentType: "image/png" });
    await quick.getByRole("button", { name: "Mark as read" }).click();
    await expect(row).not.toHaveClass(/unread/);
    await row.getByRole("checkbox").check();
    await owner.locator(".ml-bulk-actions").getByRole("button", { name: "Mark as unread" }).click();
    await expect(row).toHaveClass(/unread/);
    for (const width of [390, 320]) {
      await owner.setViewportSize({ width, height: 844 });
      await expect(menu).toHaveAttribute("aria-expanded", "false");
      await expect(folders).toBeHidden();
      await expect(rail).toBeHidden();
      await expect(image).toBeInViewport();
      expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(row.getByRole("button", { name: "Message actions" })).toBeVisible();
      const centers = await row.locator(".ml-select-hit input, .ml-star svg, .ml-quick-toggle svg").evaluateAll(elements =>
        elements.map(element => { const { y, height } = element.getBoundingClientRect(); return y + height / 2; }));
      expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(1);
    }
    await testInfo.attach("Phone inbox files", { body: await row.screenshot(), contentType: "image/png" });
    await notes.click();
    await expect(dialog).toContainText(note);
    await dialog.getByRole("button", { name: "Close" }).click();
    await row.getByRole("button", { name: "Message actions" }).click();
    await quick.getByRole("button", { name: "Delete" }).click();
    await expect(row).toHaveCount(0);
    await menu.click();
    await folders.getByRole("link", { name: "Trash" }).click();
    await expect(folders).toBeHidden();
    await row.getByRole("button", { name: "Message actions" }).click();
    await quick.getByRole("button", { name: "Move to Inbox" }).click();
    await expect(row).toHaveCount(0);
    await menu.click();
    await folders.getByRole("link", { name: /^Inbox/ }).click();
    await expect(folders).toBeHidden();
    await expect(image).toBeVisible();
    await row.getByRole("button", { name: "Message actions" }).click();
    await quick.getByRole("button", { name: "Archive" }).click();
    await expect(row).toHaveCount(0);
  } finally {
    if (sheet) await remove(owner, sheet);
    await setting(admin, "mail.native.mode", "off");
    await closeAccounts(accounts);
  }
});

test("MAIL-020, RTC-057: use Meet from Mail without creating a room on hover", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  test.skip(process.env.WORKSPACE_E2E_PACK === "slack", "Slack uses the workspace rail.");
  const accounts = await prepareAccounts(browser, "Ada Lovelace");
  const [admin, owner] = accounts;
  try {
    await setting(admin, "mail.native.mode", "test");
    await setting(admin, "mail.native.url", await startStandIn());
    await setting(admin, "mail.native.secret", SECRET);
    await call(admin, "mail.admin.binding.set", { user: await sessionUserId(owner), address: ALICE, bound: true });
    const inbox = "#/mail/" + encodeURIComponent(ALICE) + "/inbox";
    await visit(owner, inbox);
    const rail = owner.getByRole("navigation", { name: "Communication apps" });
    const meet = rail.getByRole("link", { name: "Meet", exact: true });
    const mail = rail.getByRole("link", { name: "Mail", exact: true });
    const menu = owner.getByRole("button", { name: "Main menu" });
    const preview = rail.getByRole("group", { name: "Meet" });
    let created = 0;
    owner.on("request", request => { if (request.url().endsWith("/capabilities/meet.meeting.create")) created++; });
    await menu.click();
    await meet.hover();
    await expect(preview.getByRole("heading", { name: "My meetings" })).toBeVisible();
    await expect(preview.getByRole("status")).toHaveCount(0);
    expect(created).toBe(0);
    await preview.getByRole("button", { name: "Join a meeting" }).click();
    const join = owner.getByRole("dialog", { name: "Join a meeting" });
    const input = join.getByRole("textbox");
    await expect(input).toBeFocused();
    await expect(join.getByRole("button", { name: "Join", exact: true })).toBeDisabled();
    await input.fill("oops");
    await input.press("Enter");
    await expect(join.getByRole("alert")).toBeVisible();
    await owner.keyboard.press("Escape");
    await expect(meet).toBeFocused();
    await meet.press("ArrowDown");
    const create = preview.getByRole("button", { name: "New meeting" });
    await expect(create).toBeFocused();
    await create.press("Enter");
    const invite = owner.getByRole("dialog", { name: "New meeting" });
    const link = invite.locator(".ml-meet-link span");
    await expect(link).toHaveText(/#\/meet\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/);
    expect(created).toBe(1);
    const url = await link.innerText();
    await owner.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: PAGE });
    await invite.getByRole("button", { name: "Copy meeting invite" }).click();
    await expect(invite.getByRole("button", { name: "Link copied" })).toBeVisible();
    expect(await owner.evaluate(() => navigator.clipboard.readText())).toBe(url);
    await invite.getByRole("button", { name: "Send invite" }).click();
    const draft = owner.getByRole("dialog", { name: "Meeting invitation" });
    await expect(draft.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(url);
    await draft.getByRole("button", { name: "Discard draft" }).click();

    const start = Date.now() + 3_600_000;
    const title = "Quarterly planning " + start;
    const { meeting } = await call<{ meeting: { code: string } }>(owner, "meet.meeting.create", { title, start, end: start + 1_800_000 });
    await meet.click();
    await expect(meet).toHaveAttribute("aria-current", "page");
    const scheduled = owner.getByRole("button", { name: new RegExp(title) }).first();
    await expect(scheduled).toBeVisible();
    await expect(owner.locator(".ml-meet-menu")).not.toContainText(url.split("/").pop()!);
    await scheduled.hover();
    await expect(owner.locator(".ml-meet-menu").getByRole("button", { name: "Join now" }).first()).toBeVisible();
    await scheduled.click();
    const panel = owner.getByRole("main");
    await expect(panel.getByRole("heading", { name: title })).toBeVisible();
    await expect(panel).toContainText(meeting.code);
    await testInfo.attach("Scheduled meeting in Mail", { body: await owner.screenshot(), contentType: "image/png" });
    await menu.click();
    await expect(scheduled).toBeHidden();
    await mail.click();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await expect(mail).toHaveAttribute("aria-current", "page");
    await meet.hover();
    await preview.getByRole("button", { name: "Join a meeting" }).click();
    await input.fill(url);
    await input.press("Enter");
    await expect(owner).toHaveURL(url);
    await expect(owner.getByRole("heading", { name: "Ready to join?" })).toBeVisible();
  } finally {
    await setting(admin, "mail.native.mode", "off");
    await closeAccounts(accounts);
  }
});

for (const pack of ["google", "slack"]) {
  test(`${pack} keeps the notification and navigation steady between Chat, Mail and Meet`, async ({ browser }) => {
    const accounts = await prepareAccounts(browser, "Ada Lovelace");
    const [admin, page] = accounts;
    const prefs = await call<{ allowP0OutsideHours: boolean }>(page, "notifications.attention.preferences.get");
    try {
      await setting(admin, "mail.native.mode", "test");
      await setting(admin, "mail.native.url", await startStandIn());
      await setting(admin, "mail.native.secret", SECRET);
      await call(admin, "mail.admin.binding.set", { user: await sessionUserId(page), address: ALICE, bound: true });
      await call(page, "notifications.attention.preferences.update", { allowP0OutsideHours: true });
      await visit(page, "?pack=" + pack + "#/chat");
      const communication = page.getByRole("navigation", { name: "Communication apps" });
      const rail = pack === "google" ? communication : page.getByTestId("slack-rail");
      const drawer = page.getByRole("navigation", { name: "Chat", exact: true });
      const inbox = page.getByRole("main", { name: "Mail of " + ALICE });
      await expect(drawer).toBeVisible();
      const { ids } = await call<{ ids: string[] }>(admin, "notifications.attention.create", {
        recipients: [await sessionUserId(page)], kind: "admin.incident.open", title: "Check delivery", level: "P0", levelReason: "Delivery is blocked", decision: false,
      });
      const card = page.getByTestId("attention-card");
      await expect(card).toContainText("Check delivery");
      await expect(communication).toHaveCount(0);
      const checkCard = await trackPosition(card);
      await page.evaluate(() => { location.hash = "#/mail"; });
      await expect(inbox).toBeVisible();
      await expect(rail).toBeVisible();
      const link = (name: string) => rail.getByRole("link", { name, exact: true });
      const checkRail = await trackPosition(rail, "navigation");
      // Hold each status read until the loading layout has painted, even on a fast local server.
      async function openWhileLoading(name: "Mail" | "Chat") {
        const capability = name === "Mail" ? "mail.status.get" : "chat.status.get";
        const panel = page.locator(name === "Mail" ? ".ml-panel" : ".ch-content");
        const release = Promise.withResolvers<void>();
        await page.route("**/capabilities/" + capability, async route => {
          await release.promise;
          await route.continue();
        }, { times: 1 });
        try {
          await link(name).click();
          await expect(panel.getByRole("status").first()).toBeVisible();
          await expect(rail).toBeVisible();
          const left = (await panel.boundingBox())!.x;
          release.resolve();
          await expect(name === "Mail" ? inbox : drawer).toBeVisible();
          expect((await panel.boundingBox())!.x).toBe(left);
        } finally {
          release.resolve();
        }
      }
      for (const destination of ["Mail", "Meet"]) {
        await openWhileLoading("Chat");
        await drawer.getByRole("link", { name: "Mentions", exact: true }).click();
        await expect(page).toHaveURL(/#\/chat\/mentions$/);
        if (destination === "Mail") {
          await openWhileLoading("Mail");
        } else {
          await link("Meet").click();
          if (pack === "google") await expect(page.locator(".ml-meet-panel")).toBeVisible();
          else await expect(page.getByRole("navigation", { name: "Meet", exact: true })).toBeVisible();
          await link("Mail").click();
          await expect(inbox).toBeVisible();
        }
      }
      await page.goBack();
      await expect(link("Meet")).toHaveAttribute("aria-current", "page");
      await page.goBack();
      await expect(drawer).toBeVisible();
      await expect(link("Chat")).toHaveAttribute("aria-current", "page");
      await page.goForward();
      await expect(link("Meet")).toHaveAttribute("aria-current", "page");
      await page.goForward();
      await expect(inbox).toBeVisible();
      await checkRail();
      await page.evaluate(() => { location.hash = "#/chat"; });
      await expect(drawer).toBeVisible();
      await expect(communication).toHaveCount(0);
      await page.evaluate(() => { location.hash = "#/meet"; });
      await expect(page.getByRole("navigation", { name: "Meet", exact: true })).toBeVisible();
      await expect(communication).toHaveCount(0);
      await checkCard();
      await call(page, "notifications.notification.remove", { ids });
    } finally {
      await call(page, "notifications.attention.preferences.update", { allowP0OutsideHours: prefs.allowP0OutsideHours });
      await setting(admin, "mail.native.mode", "off");
      await closeAccounts(accounts);
    }
  });
}

test("MAIL-020: switch between Mail, conversations and scheduled meetings on the Google rail", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [admin, owner, grace] = accounts;
  const capture = async (name: string) => testInfo.attach(name, { body: await owner.screenshot(), contentType: "image/png" });
  try {
    await setting(admin, "mail.native.mode", "test");
    await setting(admin, "mail.native.url", await startStandIn());
    await setting(admin, "mail.native.secret", SECRET);
    await call(admin, "mail.admin.binding.set", { user: await sessionUserId(owner), address: ALICE, bound: true });
    const inbox = "#/mail/" + encodeURIComponent(ALICE) + "/inbox";
    await visit(owner, inbox);
    const rail = owner.getByRole("navigation", { name: "Communication apps" });
    const messages = owner.getByRole("list", { name: "Messages" }).or(owner.getByText("Your inbox is empty.", { exact: true }));
    await expect(messages).toBeVisible();
    if (process.env.WORKSPACE_E2E_PACK === "slack") {
      const workspace = owner.getByRole("navigation", { name: "Workspace navigation" });
      await expect(workspace).toBeVisible();
      await expect(rail).toHaveCount(0);
      await capture("Slack Mail");
      await visit(owner, "#/chat");
      await expect(owner.getByRole("navigation", { name: "Chat", exact: true })).toBeVisible();
      await expect(workspace).toBeVisible();
      await expect(rail).toHaveCount(0);
      await capture("Slack Chat");
      return;
    }

    const guest = await sessionUserId(grace);
    const members = [guest, await sessionUserId(admin)];
    const other = await call<{ id: string }>(owner, "chat.conversation.create", { kind: "direct", people: [members[1]] });
    await call(owner, "chat.message.send", { conversation: other.id, text: "The review is on the calendar." });
    const direct = await call<{ id: string }>(owner, "chat.conversation.create", { kind: "direct", people: [guest] });
    const group = await call<{ id: string }>(owner, "chat.conversation.create", { kind: "group", people: members });
    const room = await call<{ id: string }>(owner, "chat.conversation.create", { kind: "space", name: "Design studio", people: members });
    await call(owner, "chat.message.send", { conversation: direct.id, text: "Can we review the designs together?" });
    await call(owner, "chat.message.send", { conversation: group.id, text: "Let’s compare the two proposals." });
    await call(owner, "chat.message.send", { conversation: room.id, text: "The latest review is ready." });
    const start = Date.now() + 1_800_000;
    const title = "Design review";
    const { meeting } = await call<{ meeting: { code: string; calendarEventId: string } }>(owner, "meet.meeting.create", {
      title, start, end: start + 2_700_000, invitees: members, access: "trusted",
    });
    const event = meeting.calendarEventId;
    const { version } = await call<{ version: number }>(owner, "calendar.event.get", { event });
    const description = "Review the two proposals and agree on the next prototype.";
    await call(owner, "calendar.event.update", { event, expectedVersion: version, location: "Studio B", description });
    const menu = owner.getByRole("button", { name: "Main menu" });
    const chat = rail.getByRole("link", { name: "Chat", exact: true });
    const mail = rail.getByRole("link", { name: "Mail", exact: true });
    const meet = rail.getByRole("link", { name: "Meet", exact: true });
    const preview = rail.getByRole("group", { name: "Chat" });
    const composer = owner.getByRole("textbox", { name: "Message", exact: true });
    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await capture("01 Folded Mail");
    await chat.hover();
    await expect(preview.getByRole("heading", { name: "Direct messages" })).toBeVisible();
    await expect(preview.getByRole("heading", { name: "Group chats and spaces" })).toBeVisible();
    const link = (id: string) => preview.locator(`a[href="#/chat/c/${id}"]`);
    await expect(link(direct.id)).toContainText("Grace Hopper");
    await expect(link(other.id)).toContainText("Hedy Lamarr");
    await expect(link(group.id)).toContainText("Hedy Lamarr");
    await expect(link(room.id)).toContainText("Design studio");
    const avatar = (id: string) => link(id).getByTestId("conversation-avatar");
    for (const id of [group.id, room.id]) {
      await expect(avatar(id)).toHaveAttribute("data-mode", "collage");
      await expect(avatar(id)).toHaveAttribute("data-collage-count", "3");
      await expect(avatar(id)).toHaveCSS("width", "24px");
      await expect(avatar(id)).toHaveCSS("display", /^(inline-)?flex$/);
    }
    await expect(avatar(direct.id)).toHaveCount(0);
    await capture("02 Chat shortcuts");
    await testInfo.attach("Chat avatar preview", { body: await preview.screenshot(), contentType: "image/png" });
    await link(direct.id).click();
    await expect(composer).toBeVisible();
    await expect(chat).toHaveAttribute("aria-current", "page");
    await expect(owner.getByRole("article").filter({ hasText: "Can we review the designs together?" })).toBeVisible();
    await capture("03 Direct conversation");
    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await chat.press("ArrowDown");
    await expect(link(group.id)).toBeVisible();
    await expect(avatar(group.id)).toHaveAttribute("data-mode", "collage");
    await capture("04 Folded Chat");
    await link(group.id).click();
    await expect(owner).toHaveURL(PAGE + "/#/chat/c/" + group.id);
    await expect(composer).toBeVisible();
    await expect(owner.getByRole("article").filter({ hasText: "Let’s compare the two proposals." })).toBeVisible();
    await capture("05 Group conversation");
    await mail.hover();
    await expect(rail.getByRole("link", { name: "Sent" })).toBeVisible();
    await capture("06 Mail shortcuts in Chat");
    await mail.click();
    await expect(messages).toBeVisible();
    await expect(mail).toHaveAttribute("aria-current", "page");
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await capture("07 Back to Mail");
    await chat.click();
    await expect(owner.getByRole("navigation", { name: "Chat", exact: true })).toBeVisible();
    await expect(chat).toHaveAttribute("aria-current", "page");
    await expect(owner.getByRole("navigation", { name: "Chat", exact: true })).toContainText("Design studio");
    await capture("08 Chat home");
    await meet.hover();
    const scheduled = rail.getByRole("button", { name: new RegExp(title) }).first();
    await expect(scheduled).toBeVisible();
    await capture("09 Meet shortcuts in Chat");
    await scheduled.click();
    const panel = owner.getByRole("main");
    await expect(panel.getByRole("heading", { name: title })).toBeVisible();
    await expect(panel).toContainText("45 min");
    await expect(panel).toContainText("Ada Lovelace");
    await expect(panel).toContainText("Grace Hopper");
    await expect(panel).toContainText(meeting.code);
    await expect(panel.getByRole("link", { name: "View in Calendar" })).toHaveAttribute("href", /^#\/calendar\/day\/.+\?event=/);
    await expect(panel).toContainText(description);
    await expect(panel).toContainText("Studio B");
    await capture("10 Meeting details");
    await panel.getByRole("link", { name: "View in Calendar" }).click();
    await expect(owner.getByRole("dialog", { name: title, exact: true })).toBeVisible();
    await capture("10a Calendar invitation");
    await owner.goBack();
    await expect(panel).toContainText(description);
    await owner.setViewportSize({ width: 820, height: 900 });
    await expect(panel.getByRole("button", { name: "Join now" })).toBeVisible();
    expect(await panel.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
    await capture("10b Narrow meeting details");
    await owner.setViewportSize({ width: 1440, height: 900 });
    await menu.click();
    await expect(menu).toHaveAttribute("aria-expanded", "false");
    await capture("11 Folded Meet");
    await mail.click();
    await expect(messages).toBeVisible();
    await expect(mail).toHaveAttribute("aria-current", "page");
    await capture("12 Meet to Mail");
    await chat.hover();
    await link(room.id).click();
    await expect(owner.getByRole("article").filter({ hasText: "The latest review is ready." })).toBeVisible();
    await capture("13 Space");
    await meet.click();
    await expect(meet).toHaveAttribute("aria-current", "page");
    await expect(panel.getByRole("button", { name: "Join now" })).toBeVisible();
    await expect(panel.getByRole("heading", { name: "Organizer" })).toBeVisible();
    await capture("14 Chat to Meet");
    await mail.click();
    await expect(messages).toBeVisible();
    await capture("15 Back to inbox");
    await chat.click();
    await expect(chat).toHaveAttribute("aria-current", "page");
    await mail.hover();
    await rail.getByRole("link", { name: "Sent" }).click();
    await expect(owner).toHaveURL(PAGE + "/" + inbox.replace("/inbox", "/sent"));
    await expect(mail).toHaveAttribute("aria-current", "page");
    await expect(owner.getByText("No sent messages.").or(messages)).toBeVisible();
    await capture("16 Sent from Chat");

    await call(owner, "chat.conversation.avatar.set", { conversation: room.id, content: png });
    await chat.hover();
    await expect(avatar(room.id)).toHaveAttribute("data-mode", "cover");
    await expect.poll(() => avatar(room.id).locator("img").evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
    await expect(avatar(group.id)).toHaveAttribute("data-mode", "collage");
    await capture("17 Custom space cover");
    await owner.keyboard.press("Escape");
    await call(owner, "chat.conversation.avatar.clear", { conversation: room.id });
    await mail.hover();
    await chat.hover();
    await expect(avatar(room.id)).toHaveAttribute("data-mode", "collage");
    await capture("18 Restored collage");
  } finally {
    await setting(admin, "mail.native.mode", "off");
    await closeAccounts(accounts);
  }
});
