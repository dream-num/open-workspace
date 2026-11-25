import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * The workspace's own mail and administrators' notices as a person sees them (K3, the owner's decision of 2026-11-25).
 * Apps › Workspace mail says nothing leaves until a way is chosen, guides through verifying the domain and the DNS
 * records it needs, and shows a test that could not be handed over with the reason; the module's settings are drawn
 * under it. Directory › Notices sends one notice to a group, which each member finds under their bell in their own
 * language, and lists it as sent to them. The relay of the test is a port nothing listens on, so the test fails as a
 * relay out of reach does.
 */

type Setting = { key: string; own?: { version: number } };
/** Sets the organization's settings as Admin does, each against the version it has now. */
async function settle(hedy: Page, values: Record<string, unknown>) {
  const kept = await call<Setting[]>(hedy, "admin.setting.list", { scope: "organization" });
  for (const [key, value] of Object.entries(values)) {
    const own = kept.find((setting) => setting.key === key)?.own;
    // Nothing of its own to take away: it inherits already.
    if (value === undefined && !own) continue;
    await call(hedy, "admin.setting.change", { key, ...(value === undefined ? {} : { value }), expectedVersion: own?.version ?? 0 });
  }
}
const off = { "outbound.route": undefined, "outbound.smtp.host": undefined, "outbound.smtp.port": undefined, "outbound.smtp.security": undefined, "outbound.from.address": undefined };

test("Apps › Workspace mail: nothing leaves until a way is chosen, the domain's records are shown, and a failed test says why", async ({ browser }) => {
  test.setTimeout(90_000);
  const [hedy] = await prepareAccounts(browser);
  try {
    await settle(hedy, off);
    await visit(hedy, "#/admin/p/outbound.settings");
    await expect(hedy.getByRole("heading", { name: "Workspace mail", exact: true, level: 1 })).toBeVisible();
    const state = hedy.getByRole("table", { name: "Status" });
    await expect(state).toContainText("Not configured");
    await expect(state).toContainText("No way to send is chosen");
    await expect(hedy.getByRole("button", { name: "Send test message" })).toBeDisabled();
    // The guide, in steps, starting from the domain.
    for (const step of ["1. Verify your domain", "2. Choose how mail leaves", "3. Add an SPF record", "4. Turn on DKIM", "5. Add a DMARC record", "6. Send a test message"]) {
      await expect(hedy.getByRole("heading", { name: step, exact: true })).toBeVisible();
    }
    await expect(hedy.getByRole("link", { name: "Open Domains" })).toHaveAttribute("href", "#/admin/p/organization.domains");
    // The module's settings, drawn by the console under the page.
    await expect(hedy.locator(".ad-setting").filter({ has: hedy.getByRole("heading", { name: "How the workspace sends mail", exact: true }) })).toBeVisible();
    await expect(hedy.locator(".ad-setting").filter({ has: hedy.getByRole("heading", { name: "SMTP relay's password", exact: true }) })).toBeVisible();

    // A relay chosen, with an address of the organization's: ready, and the records the domain needs.
    await settle(hedy, { "outbound.route": "smtp", "outbound.smtp.host": "127.0.0.1", "outbound.smtp.port": 9, "outbound.smtp.security": "none", "outbound.from.address": "it@example.com" });
    await visit(hedy, "#/admin/p/outbound.settings");
    await expect(state).toContainText("Ready");
    await expect(state).toContainText("it@example.com");
    await expect(state).toContainText("not at a domain your organization verified");
    const records = hedy.getByRole("table", { name: "DNS records" });
    const record = (name: string) => records.getByRole("row").filter({ has: hedy.getByRole("rowheader", { name, exact: true }) });
    await expect(record("DMARC")).toContainText("_dmarc.example.com");
    await expect(record("DMARC")).toContainText("v=DMARC1; p=none; rua=mailto:dmarc-reports@example.com");
    await expect(record("SPF")).toContainText("Your relay's provider names what to include");
    await expect(record("DKIM")).toContainText("selector._domainkey.example.com");

    // A test to an address: queued, tried once, and the relay out of reach is shown with the reason.
    await hedy.getByRole("textbox", { name: "Send a test message to" }).fill("hedy@example.com");
    await hedy.getByRole("button", { name: "Send test message" }).click();
    await expect(hedy.getByRole("status").filter({ hasText: "The test message is on its way." })).toBeVisible();
    await expect.poll(async () => {
      await hedy.getByRole("button", { name: "Check again" }).click();
      return await state.textContent();
    }, { timeout: 20_000 }).toContain("Last message failed");
    await expect(state).toContainText("could not be reached");
  } finally {
    await settle(hedy, off).catch(() => undefined);
    await closeAccounts([hedy]);
  }
});

test("Directory › Notices: a notice to a group reaches each member under the bell in their own language, and is listed as sent", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const [hedy, ada, grace] = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  type Preferences = { preferences: Record<"uiLocale", { version: number }> };
  try {
    const id = async (page: Page) => (await (await page.request.get("http://127.0.0.1:4383/workspace-api/session")).json()).principal.user.id as string;
    const group = await call<{ id: string }>(hedy, "organization.group.save", { name: `Engineering ${stamp}` });
    for (const page of [ada, grace]) await call(hedy, "organization.group.add", { id: group.id, kind: "user", member: await id(page) });
    const before = (await call<Preferences>(grace, "localization.preferences.get", {})).preferences;
    await call(grace, "localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: before.uiLocale.version } } });

    await visit(hedy, "#/admin/p/notifications.notices");
    await expect(hedy.getByRole("heading", { name: "Notices", exact: true, level: 1 })).toBeVisible();
    const form = hedy.getByRole("form", { name: "Write a notice" });
    await form.getByRole("radio", { name: "A group" }).check();
    await form.getByRole("combobox").selectOption({ label: `Engineering ${stamp}` });
    await form.getByRole("textbox", { name: "Title", exact: true }).fill(`Server maintenance ${stamp}`);
    await form.getByRole("textbox", { name: "Notice", exact: true }).fill("The servers are down for maintenance on Saturday from 08:00 to 10:00.");
    await expect(form.getByRole("checkbox", { name: "In notifications" })).toBeChecked();
    await form.getByRole("checkbox", { name: "By mail" }).check();
    await expect(form.getByRole("link", { name: "Workspace mail" })).toHaveAttribute("href", "#/admin/p/outbound.settings");
    await form.getByRole("button", { name: "Send notice" }).click();
    await expect(form.getByRole("status")).toHaveText("The notice is on its way.");
    const sent = hedy.getByRole("table", { name: "Notices sent" }).getByRole("row").filter({ hasText: `Server maintenance ${stamp}` });
    await expect(sent).toContainText(`Group: Engineering ${stamp}`);
    await expect(sent).toContainText("In notifications, By mail");
    await expect(sent).toContainText("Sent to 2 people", { timeout: 20_000 });

    // Ada reads English, Grace Chinese: the same words, with the organization's name and the app in each one's language.
    await visit(ada, "#/files");
    await ada.getByRole("button", { name: /^Notifications: \d+ unread$/ }).click();
    await expect(ada.getByRole("list", { name: "Notifications" })).toContainText(`: Server maintenance ${stamp}`);
    await expect(ada.getByRole("list", { name: "Notifications" })).toContainText("Notices from your organization");
    await visit(grace, "#/files");
    await grace.getByRole("button", { name: /^通知：\d+ 条未读$/ }).click();
    await expect(grace.getByRole("list", { name: "通知" })).toContainText(`：Server maintenance ${stamp}`);
    await expect(grace.getByRole("list", { name: "通知" })).toContainText("组织公告");
  } finally {
    const now = (await call<Preferences>(grace, "localization.preferences.get", {}).catch(() => undefined))?.preferences;
    if (now) await call(grace, "localization.preferences.update", { changes: { uiLocale: { value: "en-US", expectedVersion: now.uiLocale.version } } }).catch(() => undefined);
    await closeAccounts([hedy, ada, grace]);
  }
});
