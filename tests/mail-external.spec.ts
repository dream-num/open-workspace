import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * BP40 — External mail accounts (MAT-EXT-02): Admin toggles `mail.externalAccounts.allowed` and provider allowlist;
 * Web Mail shows Gmail and Microsoft 365 disabled with exact reasons when unconfigured or forbidden by org policy,
 * connects both accounts via OAuth 2.0 + PKCE against deterministic local fakes, switches between unified All inboxes
 * and per-account inboxes, triggers Sync now updating sync status, verifies responsive layouts at 1440x900 and 390x844
 * with zero horizontal overflow, and disconnects cleanly.
 */

let providers: { http: string; imap: number; smtp: number; child: ChildProcess } | undefined;
test.afterAll(() => { providers?.child.kill(); });

async function startProviders() {
  if (providers) return providers;
  const child = spawn(process.execPath, ["tests/support/mail-providers.mjs"], {
    env: { ...process.env, PORT: "0", CLIENT_ID: "org-app", CLIENT_SECRET: "org-app-secret" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  providers = { ...JSON.parse(line.slice(line.indexOf("{"))), child };
  return providers!;
}

const control = (path: string, body: object) =>
  fetch(`${providers!.http}/control/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function setting(page: Page, key: string, value: unknown) {
  const settings = await call<{ key: string; own?: { version: number } }[]>(page, "admin.setting.list", { scope: "organization" });
  const expectedVersion = settings.find((entry) => entry.key === key)?.own?.version ?? 0;
  await call(page, "admin.setting.change", value === undefined ? { key, expectedVersion } : { key, value, expectedVersion });
}

async function saveSetting(page: Page, name: string, value: string) {
  const row = page.getByRole("region", { name, exact: true });
  const change = row.getByRole("button", { name: "Change", exact: true });
  await change.click();
  await row.getByLabel(name, { exact: true }).fill(value);
  await row.getByRole("button", { name: "Save", exact: true }).click();
  await expect(change).toBeVisible();
}

test("MAIL-010: saving allowed servers enables Mail setup without a reload and the iCloud preset uses both hosts", async ({ browser }) => {
  const accounts = await prepareAccounts(browser);
  const [admin] = accounts;
  try {
    await admin.setViewportSize({ width: 390, height: 844 });
    await setting(admin, "mail.imap.servers", []);
    await visit(admin, "#/admin/p/mail.settings/external");
    await admin.getByRole("link", { name: /^iCloud Mail/ }).click();
    const providers = admin.getByRole("list", { name: "Where people may connect a mailbox" });
    const imap = providers.getByRole("listitem").filter({ hasText: "IMAP" });
    await expect(imap).toContainText("Not offered");
    await saveSetting(admin, "IMAP and SMTP servers allowed", "imap.mail.me.com, smtp.mail.me.com");
    await expect(imap).toContainText("Offered");
    await admin.getByRole("link", { name: "Connect my mailbox in Mail" }).click();
    const dialog = admin.getByRole("dialog", { name: "Add a mailbox" });
    await dialog.getByRole("button", { name: "Other mail (IMAP)" }).click();
    await dialog.getByRole("button", { name: "iCloud Mail" }).click();
    for (const [name, host, port, security] of [
      ["Incoming mail (IMAP)", "imap.mail.me.com", "993", "tls"],
      ["Outgoing mail (SMTP)", "smtp.mail.me.com", "587", "starttls"],
    ]) {
      const server = dialog.getByRole("group", { name });
      await expect(server.getByLabel("Server")).toHaveValue(host);
      await expect(server.getByLabel("Port")).toHaveValue(port);
      await expect(server.getByLabel("Security")).toHaveValue(security);
    }
    await expect(dialog.getByLabel("Password for apps")).toBeVisible();
    expect(await admin.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  } finally {
    await setting(admin, "mail.imap.servers", undefined).catch(() => undefined);
    await closeAccounts(accounts);
  }
});

test("MAT-EXT-02: Admin toggles external mail accounts policy while Web Mail connects Gmail and Microsoft 365, switches unified and per-account inboxes, syncs, and disconnects", async ({ browser }) => {
  test.setTimeout(240_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace");
  const [hedy, ada] = accounts;
  try {
    const stand = await startProviders();
    await call(hedy, "mailfixture.provider.point", {
      endpoints: {
        "mail.google.authorizeEndpoint": `${stand.http}/google/authorize`,
        "mail.google.tokenEndpoint": `${stand.http}/google/token`,
        "mail.google.revokeEndpoint": `${stand.http}/google/revoke`,
        "mail.google.apiEndpoint": stand.http,
        "mail.microsoft.loginEndpoint": `${stand.http}/microsoft`,
        "mail.microsoft.graphEndpoint": stand.http,
      },
    });
    // Ensure OAuth credentials start unset so Ada sees disabled buttons with exact unconfigured reasons.
    await setting(hedy, "mail.google.clientId", undefined);
    await setting(hedy, "mail.microsoft.clientId", undefined);
    await call(hedy, "mail.external.policy.set", { allowed: true, providers: ["gmail", "microsoft", "imap"] });

    // 1. Unconfigured OAuth apps: Ada opens Add another mailbox and sees Gmail & Microsoft 365 disabled with exact reasons.
    await visit(ada, "#/mail");
    await ada.getByRole("button", { name: "Add another mailbox" }).click();
    const unconfiguredDialog = ada.getByRole("dialog", { name: "Add a mailbox" });
    await expect(unconfiguredDialog.getByRole("button", { name: "Gmail" })).toBeDisabled();
    await expect(unconfiguredDialog.getByRole("button", { name: "Microsoft 365" })).toBeDisabled();
    await expect(unconfiguredDialog).toContainText("The organization has not set its application at Google.");
    await expect(unconfiguredDialog).toContainText("The organization has not set its application at Microsoft.");
    await expect(unconfiguredDialog.getByRole("button", { name: "Close" })).toBeFocused();
    await ada.keyboard.press("Escape");
    await expect(unconfiguredDialog).toHaveCount(0);

    // 2. Configure Google & Microsoft OAuth apps, then Admin disables external mail accounts org-wide in Admin › Apps › Mail.
    await visit(hedy, "#/admin/p/mail.settings/external");
    const connectedRegion = hedy.getByRole("region", { name: "Mailboxes people connect" });
    const providersList = connectedRegion.getByRole("list", { name: "Where people may connect a mailbox" });
    for (const [provider, name] of [["Google", "Gmail"], ["Microsoft", "Microsoft 365"]]) {
      await hedy.getByRole("link", { name: new RegExp(`^${name}`) }).click();
      await saveSetting(hedy, `${provider} application's client id`, "org-app");
      await saveSetting(hedy, `${provider} application's client secret`, "org-app-secret");
      await expect(providersList.getByRole("listitem").filter({ hasText: name })).toContainText("Offered");
    }
    const allowCheckbox = connectedRegion.getByLabel("Allow external mail accounts");
    await expect(allowCheckbox).toBeChecked();
    await allowCheckbox.uncheck();
    await expect(connectedRegion).toContainText("Disabled by organization policy.");

    // Ada reloads Mail -> Add another mailbox shows both Gmail and Microsoft 365 disabled with org-policy reason.
    await visit(ada, "#/mail");
    await ada.getByRole("button", { name: "Add another mailbox" }).click();
    const policyDialog = ada.getByRole("dialog", { name: "Add a mailbox" });
    await expect(policyDialog.getByRole("button", { name: "Gmail" })).toBeDisabled();
    await expect(policyDialog.getByRole("button", { name: "Microsoft 365" })).toBeDisabled();
    await expect(policyDialog).toContainText("External mail accounts are disabled by your organization administrator.");
    await policyDialog.getByRole("button", { name: "Close" }).click();

    // 3. Admin re-enables external mail accounts in Admin › Apps › Mail.
    await allowCheckbox.check();
    await expect(connectedRegion.getByRole("list", { name: "Where people may connect a mailbox" })).toContainText("Offered");

    // Seed fake messages for both Gmail and Microsoft 365.
    await control("next", { provider: "gmail", address: "ada@gmail.test" });
    await control("next", { provider: "microsoft", address: "ada@contoso.test" });
    await control("deliver", { provider: "gmail", to: "ada@gmail.test", from: "dave@example.com", subject: "Gmail Launch Brief", text: "Ready for launch." });
    await control("deliver", { provider: "microsoft", to: "ada@contoso.test", from: "erin@contoso.test", subject: "M365 Budget Sheet", text: "Budget approved." });

    // 4. Ada connects Gmail and Microsoft 365 through OAuth callbacks.
    await visit(ada, "#/mail");
    await ada.getByRole("button", { name: "Add another mailbox" }).click();
    await ada.getByRole("dialog", { name: "Add a mailbox" }).getByRole("button", { name: "Gmail" }).click();
    await expect(ada).toHaveURL(/#\/mail\/ada%40gmail\.test\/inbox$/);
    await expect(ada.getByRole("list", { name: "Messages" })).toContainText("Gmail Launch Brief");

    // Trigger manual Sync now and verify sync notice & Last synced metadata.
    await ada.getByRole("button", { name: "Sync now" }).click();
    await expect(ada.getByRole("status").filter({ hasText: /Synced \(1 messages, 1 unread\)\./ })).toBeVisible();
    await expect(ada.locator(".ml-sync-meta")).toContainText("Last synced");

    // Connect Microsoft 365 via Accounts switcher.
    await ada.getByRole("button", { name: "Mailbox: ada@gmail.test" }).click();
    await ada.getByRole("menu", { name: "Mailboxes" }).getByRole("menuitem", { name: "Add another mailbox" }).click();
    await ada.getByRole("dialog", { name: "Add a mailbox" }).getByRole("button", { name: "Microsoft 365" }).click();
    await expect(ada).toHaveURL(/#\/mail\/ada%40contoso\.test\/inbox$/);
    await expect(ada.getByRole("list", { name: "Messages" })).toContainText("M365 Budget Sheet");

    // 5. Switch to Unified ("All inboxes") view and verify messages from both accounts appear with account pills.
    await ada.getByRole("button", { name: "Mailbox: ada@contoso.test" }).click();
    await ada.getByRole("menu", { name: "Mailboxes" }).getByRole("menuitemradio", { name: /All inboxes/ }).click();
    await expect(ada).toHaveURL(/#\/mail\/__all__\/inbox$/);
    const unifiedList = ada.getByRole("list", { name: "Messages" });
    await expect(unifiedList).toContainText("Gmail Launch Brief");
    await expect(unifiedList).toContainText("M365 Budget Sheet");
    await expect(unifiedList).toContainText("ada@gmail.test");
    await expect(unifiedList).toContainText("ada@contoso.test");

    // Open a message from unified inbox -> routes to its owning account.
    await unifiedList.getByRole("link", { name: /Gmail Launch Brief/ }).click();
    await expect(ada).toHaveURL(/#\/mail\/ada%40gmail\.test\/inbox\//);

    // 6. Responsive zero-overflow checks at 1440x900 and 390x844.
    await ada.setViewportSize({ width: 1440, height: 900 });
    expect(await ada.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await ada.setViewportSize({ width: 390, height: 844 });
    const sender = ada.getByRole("region", { name: "Message from dave@example.com" }).locator(".ml-message-who");
    await expect(sender).toBeVisible();
    expect(await sender.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    expect(await ada.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await ada.setViewportSize({ width: 1440, height: 900 });

    // Admin sees connected accounts with Last synced column and zero overflow at 390x844.
    await visit(hedy, "#/admin/p/mail.settings/external");
    const table = hedy.getByRole("table", { name: "Connected mailboxes" });
    await expect(table).toContainText("ada@gmail.test");
    await expect(table).toContainText("ada@contoso.test");
    await hedy.setViewportSize({ width: 390, height: 844 });
    expect(await hedy.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await hedy.setViewportSize({ width: 1440, height: 900 });

    // 7. Disconnect Gmail cleanly from Web Mail sidebar.
    await visit(ada, `#/mail/${encodeURIComponent("ada@gmail.test")}/inbox`);
    ada.once("dialog", (dialog) => dialog.accept());
    await ada.getByRole("button", { name: "Disconnect mailbox" }).click();
    await expect(ada).toHaveURL(/#\/mail\/ada%40contoso\.test\/inbox$/);
    await ada.getByRole("button", { name: "Mailbox: ada@contoso.test" }).click();
    await expect(ada.getByRole("menu", { name: "Mailboxes" })).not.toContainText("ada@gmail.test");
  } finally {
    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list").catch(() => []);
    const adaId = members.find((member) => member.name === "Ada Lovelace")?.userId;
    if (adaId) await call(hedy, "mail.admin.account.end", { user: adaId }).catch(() => undefined);
    await call(hedy, "mail.external.policy.set", { allowed: true, providers: ["gmail", "microsoft", "imap"] }).catch(() => undefined);
    await setting(hedy, "mail.google.clientId", undefined).catch(() => undefined);
    await setting(hedy, "mail.google.clientSecret", undefined).catch(() => undefined);
    await setting(hedy, "mail.microsoft.clientId", undefined).catch(() => undefined);
    await setting(hedy, "mail.microsoft.clientSecret", undefined).catch(() => undefined);
    await call(hedy, "mailfixture.provider.point", { endpoints: {} }).catch(() => undefined);
    await closeAccounts(accounts);
  }
});
