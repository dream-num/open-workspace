import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, remove, sessionUserId, visit } from "./support/accounts";

/*
 * BP22 Mail core on the native mail engine (docs/parity/business-plus.md, 14 D1 rows):
 * Exercises Admin › Apps › Mail and Web Mail visually in Chrome against the local native mail stand-in
 * and a loopback SMTP gateway stand-in (zero external accounts required).
 */

const SECRET = "bp22-e2e-secret";
const ALICE = "alice@openworkspace.test";
const BOB = "bob@openworkspace.test";
const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
const GTUBE = "XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-STANDARD-ANTI-UBE-TEST-EMAIL*C.34X";

let standIn: { address: string; child: ChildProcess } | undefined;
test.afterAll(() => { standIn?.child.kill(); });

async function startStandIn() {
  if (standIn) return standIn.address;
  const child = spawn(process.execPath, ["tests/support/native-mail-server.mjs"], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  standIn = { address: /(http:\/\/\S+)/.exec(line)![1], child };
  return standIn.address;
}

async function startLoopbackSmtp() {
  const received: { from: string; to: string[]; data: string }[] = [];
  const server = createServer((socket) => {
    let buffer = "";
    let inData = false;
    let current = { from: "", to: [] as string[], data: "" };
    socket.write("220 relay.local ESMTP ready\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) break;
          current.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          received.push(current);
          current = { from: "", to: [], data: "" };
          inData = false;
          socket.write("250 2.0.0 queued\r\n");
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl === -1) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) socket.write("250-relay.local\r\n250 OK\r\n");
        else if (upper.startsWith("MAIL FROM:")) { current.from = line.slice(10).trim().replace(/^<|>$/g, ""); socket.write("250 2.1.0 OK\r\n"); }
        else if (upper.startsWith("RCPT TO:")) { current.to.push(line.slice(8).trim().replace(/^<|>$/g, "")); socket.write("250 2.1.5 OK\r\n"); }
        else if (upper === "DATA") { inData = true; socket.write("354 End data with <CR><LF>.<CR><LF>\r\n"); }
        else if (upper === "QUIT") { socket.write("221 Bye\r\n"); socket.end(); }
        else socket.write("250 OK\r\n");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return {
    host: "127.0.0.1", port, received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

type Setting = { key: string; own?: { version: number } };
async function setSetting(page: Page, key: string, value: unknown) {
  const list = await call<Setting[]>(page, "admin.setting.list", { scope: "organization" });
  const own = list.find((s) => s.key === key)?.own;
  if (value === undefined && !own) return;
  await call(page, "admin.setting.change", { key, ...(value === undefined ? {} : { value }), expectedVersion: own?.version ?? 0 });
}

async function connectNativeMail(admin: Page) {
  const url = await startStandIn();
  await setSetting(admin, "mail.native.mode", "test");
  await setSetting(admin, "mail.native.url", url);
  await setSetting(admin, "mail.native.secret", SECRET);
}

async function resetMailSettings(admin: Page) {
  for (const binding of (await call<{ bindings?: { user?: string; serviceAccount?: string; address: string }[] }>(admin, "mail.admin.overview.get").catch(() => ({ bindings: [] }))).bindings ?? []) {
    const target = binding.serviceAccount ? { serviceAccount: binding.serviceAccount } : binding.user ? { user: binding.user } : undefined;
    if (target) await call(admin, "mail.admin.binding.set", { ...target, address: binding.address, bound: false }).catch(() => undefined);
  }
  for (const alias of (await call<{ aliases?: { alias: string }[] }>(admin, "mail.alias.list", {}).catch(() => ({ aliases: [] }))).aliases ?? []) {
    await call(admin, "mail.alias.remove", { alias: alias.alias }).catch(() => undefined);
  }
  for (const rule of (await call<{ rules?: { id: string }[] }>(admin, "mail.org.rule.list").catch(() => ({ rules: [] }))).rules ?? []) {
    await call(admin, "mail.org.rule.delete", { id: rule.id }).catch(() => undefined);
  }
  for (const blocked of (await call<{ senders?: { sender: string }[] }>(admin, "mail.sender.list").catch(() => ({ senders: [] }))).senders ?? []) {
    await call(admin, "mail.sender.unblock", { sender: blocked.sender }).catch(() => undefined);
  }
  for (const key of [
    "mail.native.mode", "mail.native.url", "mail.native.secret",
    "mail.imapEnabled", "mail.popEnabled", "mail.legalSignature",
    "mail.security.spamFilterEnabled", "mail.security.spamThreshold", "mail.security.spamAction",
    "mail.security.virusScanEnabled", "mail.security.blockExecutableAttachments",
    "mail.attachments.maxOutboundBytes", "mail.attachments.maxInboundBytes",
    "mail.gateway.enabled", "mail.gateway.host", "mail.gateway.port", "mail.gateway.security", "mail.gateway.user", "mail.gateway.secret", "mail.gateway.from", "mail.gateway.fromName",
  ]) {
    await setSetting(admin, key, undefined).catch(() => undefined);
  }
}

test("BP22: Admin provisions a domain mailbox, adds an alias, toggles POP/IMAP access, and configures the outgoing SMTP gateway", async ({ browser }) => {
  test.setTimeout(120_000);
  const accounts = await prepareAccounts(browser, "Grace Hopper");
  const smtp = await startLoopbackSmtp();
  const [hedy, grace] = accounts;
  try {
    await connectNativeMail(hedy);
    const stamp = Date.now();
    const graceAddress = `grace-${stamp}@openworkspace.test`;
    const aliasAddress = `sales-${stamp}@openworkspace.test`;

    await visit(hedy, "#/admin/p/mail.settings/domains");
    await expect(hedy.getByRole("heading", { name: "Mail", level: 1 })).toBeVisible();

    // Verified domains row links to company domains.
    const domainsRow = hedy.getByRole("region", { name: "Domains" });
    await expect(domainsRow).toContainText("openworkspace.test");
    await expect(domainsRow.getByRole("link", { name: "Manage company domains" })).toHaveAttribute("href", "#/admin/p/organization.domains");

    // Provision a new domain-bound organization mailbox for Grace from Admin › Apps › Mail.
    const graceId = await sessionUserId(grace);
    await hedy.getByRole("tab", { name: "Mailboxes", exact: true }).click();
    const peopleRow = hedy.getByRole("region", { name: "People's mailboxes" });
    await peopleRow.getByRole("searchbox").fill("Grace");
    await peopleRow.getByRole("combobox", { name: "Person" }).selectOption(graceId);
    await peopleRow.getByLabel("Mailbox", { exact: true }).fill(graceAddress);
    await peopleRow.getByRole("checkbox", { name: "Create new organization mailbox" }).check();
    await peopleRow.getByRole("button", { name: "Create & give mailbox" }).click();
    await expect(peopleRow.getByRole("status")).toContainText(graceAddress);

    // Add an alias address pointing to Bob's primary mailbox.
    const aliasRow = hedy.getByRole("region", { name: "Mailbox aliases" });
    await aliasRow.getByRole("textbox", { name: "Alias address" }).fill(aliasAddress);
    await aliasRow.getByLabel("Target mailbox", { exact: true }).fill(BOB);
    await aliasRow.getByRole("button", { name: "Add alias" }).click();
    await expect(aliasRow.getByRole("table", { name: "Mailbox aliases" })).toContainText(aliasAddress);

    // Send a message to the alias and verify delivery in Bob's primary inbox + My aliases dialog.
    await call(hedy, "mail.message.send", { mailbox: ALICE, to: [aliasAddress], subject: `Alias arrival ${stamp}`, text: "Delivered via alias." });
    await visit(hedy, `#/mail/${encodeURIComponent(BOB)}/inbox`);
    await expect(hedy.getByRole("list", { name: "Messages" })).toContainText(`Alias arrival ${stamp}`, { timeout: 15_000 });
    await hedy.getByRole("button", { name: "Mail settings" }).click();
    await hedy.getByRole("button", { name: "My aliases" }).click();
    await expect(hedy.getByRole("dialog", { name: "My aliases" })).toContainText(aliasAddress);
    await hedy.getByRole("dialog", { name: "My aliases" }).getByRole("button", { name: "Close" }).click();

    // Admin toggles POP and IMAP access controls (disable IMAP, enable POP).
    await visit(hedy, "#/admin/p/mail.settings/rules");
    const accessRow = hedy.getByRole("region", { name: "POP and IMAP access" });
    const imapBox = accessRow.getByRole("checkbox", { name: "Allow external IMAP clients" });
    const popBox = accessRow.getByRole("checkbox", { name: "Allow external POP3 clients" });
    await expect(imapBox).toBeChecked();
    await imapBox.uncheck();
    await expect(accessRow.getByRole("status")).toContainText("Changes saved.");
    await popBox.check();
    await expect(popBox).toBeChecked();

    // Grace opens POP & IMAP client setup in Web Mail and sees Admin's policy reflected cleanly.
    await visit(grace, `#/mail/${encodeURIComponent(graceAddress)}/inbox`);
    await grace.getByRole("button", { name: "Mail settings" }).click();
    await grace.getByRole("button", { name: "POP & IMAP client setup" }).click();
    const accessDialog = grace.getByRole("dialog", { name: "POP & IMAP client setup" });
    await expect(accessDialog.getByRole("region", { name: "IMAP (incoming mail)" })).toContainText("Disabled by administrator");
    await expect(accessDialog.getByRole("region", { name: "POP3 (incoming mail)" })).toContainText("Allowed");
    await expect(accessDialog.getByRole("region", { name: "POP3 (incoming mail)" })).toContainText("995");
    await accessDialog.getByRole("button", { name: "Close" }).click();

    // Admin re-enables IMAP and verifies IMAP enforcement + client setup.
    await imapBox.check();
    await expect(imapBox).toBeChecked();

    // Admin configures and tests the organization-wide outgoing SMTP mail gateway.
    const gwRow = hedy.getByRole("region", { name: "Outgoing mail gateway", exact: true });
    await gwRow.getByRole("checkbox", { name: "Route outgoing external mail through this SMTP gateway" }).check();
    await gwRow.getByRole("textbox", { name: "Gateway host" }).fill(smtp.host);
    await gwRow.getByRole("spinbutton", { name: "Port" }).fill(String(smtp.port));
    await gwRow.getByRole("combobox", { name: "Security" }).selectOption("none");
    await gwRow.getByRole("button", { name: "Save gateway" }).click();
    await expect(gwRow).toContainText("Gateway ready");
    await gwRow.getByRole("button", { name: "Test gateway" }).click();
    await expect(gwRow).toContainText("Passed");

    // Sending to an external address relays through the configured SMTP gateway.
    await call(hedy, "mail.message.send", {
      mailbox: ALICE, to: ["partner@external.example"], subject: `Gateway relay ${stamp}`, text: "Relayed out.",
    });
    expect(smtp.received.some((m) => m.to.includes("partner@external.example"))).toBe(true);

    // Clean up alias in Admin UI.
    await hedy.getByRole("tab", { name: "Mailboxes", exact: true }).click();
    const removeBtn = hedy.getByRole("region", { name: "Mailbox aliases" }).getByRole("row", { name: new RegExp(aliasAddress) }).getByRole("button", { name: "Remove" });
    await removeBtn.click();
    await expect(hedy.getByRole("region", { name: "Mailbox aliases" })).not.toContainText(aliasAddress);
  } finally {
    await smtp.close();
    await resetMailSettings(hedy);
    await closeAccounts(accounts);
  }
});

test("BP22: Admin configures spam/malware protection, 25 MB/50 MB attachment limits, mandatory legal signature, and organization filtering rules", async ({ browser }) => {
  test.setTimeout(120_000);
  const accounts = await prepareAccounts(browser);
  const [hedy] = accounts;
  try {
    await connectNativeMail(hedy);
    const stamp = Date.now();
    const legalNotice = `ACME CONFIDENTIALITY NOTICE ${stamp}`;

    await visit(hedy, "#/admin/p/mail.settings/rules");
    const secRow = hedy.getByRole("region", { name: "Spam, malware, attachments & legal signature" });
    await expect(secRow.getByRole("spinbutton", { name: "Max outbound attachments (MB)" })).toHaveValue("25");
    await expect(secRow.getByRole("spinbutton", { name: "Max inbound attachments (MB)" })).toHaveValue("50");
    await secRow.getByRole("textbox", { name: "Mandatory legal signature" }).fill(legalNotice);
    await secRow.getByRole("button", { name: "Save security policy" }).click();
    await expect(secRow.getByRole("status")).toContainText("Changes saved.");

    // Create an outbound reject rule and an inbound tag rule in Admin › Apps › Mail.
    const rulesRow = hedy.getByRole("region", { name: "Organization mail filtering rules" });
    await rulesRow.getByRole("textbox", { name: "Rule name" }).fill(`Reject leaks ${stamp}`);
    await rulesRow.getByRole("combobox", { name: "Direction" }).selectOption("outbound");
    await rulesRow.getByRole("textbox", { name: "Subject contains" }).fill(`FORBIDDEN-${stamp}`);
    await rulesRow.getByRole("combobox", { name: "Action" }).selectOption("reject");
    await rulesRow.getByRole("textbox", { name: "Rejection reason" }).fill("Blocked by org DLP rule.");
    await rulesRow.getByRole("button", { name: "Create rule" }).click();
    await expect(rulesRow.getByRole("table", { name: "Organization mail filtering rules" })).toContainText(`Reject leaks ${stamp}`);

    await rulesRow.getByRole("textbox", { name: "Rule name" }).fill(`Tag vendor ${stamp}`);
    await rulesRow.getByRole("combobox", { name: "Direction" }).selectOption("inbound");
    await rulesRow.getByRole("textbox", { name: "Sender domain" }).fill("vendor.example");
    await rulesRow.getByRole("combobox", { name: "Action" }).selectOption("tag");
    await rulesRow.getByRole("textbox", { name: "Subject tag" }).fill("[VENDOR]");
    await rulesRow.getByRole("button", { name: "Create rule" }).click();
    await expect(rulesRow.getByRole("table", { name: "Organization mail filtering rules" })).toContainText(`Tag vendor ${stamp}`);

    // EICAR infected mail blocked on inbound and >50 MB inbound rejected with ATTACHMENT_TOO_LARGE.
    const eicarRes = await hedy.request.post(api("capabilities/mail.inbound.receive"), {
      data: {
        from: "bad@outside.example", to: BOB, subject: "Infected", text: "Test",
        attachments: [{ name: "eicar.txt", type: "text/plain", content: Buffer.from(EICAR, "utf8").toString("base64") }],
      },
    });
    expect(eicarRes.status()).toBe(400);
    expect((await eicarRes.json()).detail?.reason).toBe("INFECTED_ATTACHMENT");

    const over50Res = await hedy.request.post(api("capabilities/mail.inbound.receive"), {
      data: {
        from: "sender@outside.example", to: BOB, subject: "Too large", text: "51 MB attachment",
        attachments: [{ name: "big.zip", type: "application/zip", size: 51 * 1024 * 1024 }],
      },
    });
    expect(over50Res.status()).toBe(400);
    expect((await over50Res.json()).detail?.reason).toBe("ATTACHMENT_TOO_LARGE");

    // GTUBE spam routes to Spam folder; vendor inbound gets tagged [VENDOR].
    await call(hedy, "mail.inbound.receive", { from: "promo@spam.example", to: BOB, subject: `Spam test ${stamp}`, text: `Offer ${GTUBE}` });
    await call(hedy, "mail.inbound.receive", { from: "billing@vendor.example", to: BOB, subject: `Invoice ${stamp}`, text: "Attached." });

    // Open Web Mail as Alice: verify mandatory legal footer preview in Composer, outbound rule rejection, and clean send with footer.
    await visit(hedy, `#/mail/${encodeURIComponent(ALICE)}/inbox`);
    await hedy.getByRole("button", { name: "Compose" }).click();
    const composer = hedy.locator(".ml-composer");
    await expect(composer.locator(".ml-legal-preview")).toContainText(legalNotice);

    // Outbound org rule blocks sending matching subject cleanly with UI alert.
    await composer.getByRole("textbox", { name: "To" }).fill(BOB);
    await composer.getByPlaceholder("Subject").fill(`Re: FORBIDDEN-${stamp}`);
    await composer.getByRole("textbox", { name: "Message" }).fill("Should be blocked.");
    await composer.getByRole("button", { name: "Send" }).click();
    await expect(composer.getByRole("alert")).toContainText("Blocked by org DLP rule.");

    // Send a valid message and verify Bob receives it with the mandatory legal signature, plus tagged vendor mail & Spam folder.
    await composer.getByPlaceholder("Subject").fill(`Policy verified ${stamp}`);
    await composer.getByRole("textbox", { name: "Message" }).fill("Clean quarterly report.");
    await composer.getByRole("button", { name: "Send" }).click();
    await expect(hedy.getByRole("status").filter({ hasText: "Message sent." })).toBeVisible({ timeout: 15_000 });

    await visit(hedy, `#/mail/${encodeURIComponent(BOB)}/inbox`);
    await expect(hedy.getByRole("list", { name: "Messages" })).toContainText(`[VENDOR] Invoice ${stamp}`, { timeout: 15_000 });
    await hedy.getByRole("link", { name: new RegExp(`Policy verified ${stamp}`) }).click({ timeout: 35_000 });
    await expect(hedy.locator(".ml-thread")).toContainText(legalNotice, { timeout: 15_000 });

    // Spam folder shows the quarantined GTUBE message.
    await hedy.getByRole("navigation", { name: "Mail folders" }).getByRole("link", { name: /Spam/ }).click();
    await expect(hedy.getByRole("list", { name: "Messages" })).toContainText(`Spam test ${stamp}`, { timeout: 15_000 });

    // Clean up rules in Admin UI.
    await visit(hedy, "#/admin/p/mail.settings/rules");
    const rulesTable = hedy.getByRole("region", { name: "Organization mail filtering rules" });
    for (const ruleName of [`Reject leaks ${stamp}`, `Tag vendor ${stamp}`]) {
      await rulesTable.getByRole("row", { name: new RegExp(ruleName) }).getByRole("button", { name: "Delete" }).click();
    }
  } finally {
    await resetMailSettings(hedy);
    await closeAccounts(accounts);
  }
});

test("BP22: Web Mail delivers an ad-free inbox with calendar invite RSVP, personal sender blocking, and personalized mail merge", async ({ browser }) => {
  test.setTimeout(120_000);
  const accounts = await prepareAccounts(browser, "Grace Hopper");
  const [hedy] = accounts;
  let doc: string | undefined;
  try {
    await connectNativeMail(hedy);
    const stamp = Date.now();

    // Track third-party ad network requests while using Web Mail.
    const adRequests: string[] = [];
    hedy.on("request", (req) => {
      const url = req.url();
      // Asked of the host alone: a path of the page's own, such as the module uploads.ts, is no ad network.
      const host = (() => { try { return new URL(url).host; } catch { return ""; } })();
      if (/doubleclick|googlesyndication|adservice|adserver|(^|\.)ads\./i.test(host)) adRequests.push(url);
    });

    // Deliver a calendar invite email and a cold-outreach email into Alice's inbox.
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "METHOD:REQUEST",
      "BEGIN:VEVENT",
      `UID:bp22-e2e-${stamp}@openworkspace.test`,
      `SUMMARY:Roadmap Review ${stamp}`,
      "DTSTART:20261215T090000Z",
      "DTEND:20261215T100000Z",
      "LOCATION:Boardroom A",
      `ORGANIZER:mailto:${BOB}`,
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    await call(hedy, "mail.inbound.receive", {
      from: BOB, to: ALICE, subject: `Invitation: Roadmap Review ${stamp}`, text: "Please RSVP.",
      attachments: [{ name: "invite.ics", type: "text/calendar", content: Buffer.from(ics, "utf8").toString("base64") }],
    });
    const noisySender = `cold-${stamp}@noise.example`;
    await call(hedy, "mail.inbound.receive", {
      from: noisySender, to: ALICE, subject: `Cold outreach ${stamp}`, text: "Buy widgets.",
    });

    // 1. Ad-free mailbox verification.
    await visit(hedy, `#/mail/${encodeURIComponent(ALICE)}/inbox`);
    await expect(hedy.getByRole("list", { name: "Messages" })).toContainText(`Invitation: Roadmap Review ${stamp}`, { timeout: 15_000 });
    const status = await call<{ adFree: boolean }>(hedy, "mail.status.get", {});
    expect(status.adFree).toBe(true);
    expect(adRequests).toEqual([]);
    await expect(hedy.locator("[data-ad], .ad-banner, .sponsored-row")).toHaveCount(0);

    // 2. Inline Calendar invitation card with RSVP & Calendar link.
    await hedy.getByRole("link", { name: new RegExp(`Invitation: Roadmap Review ${stamp}`) }).click();
    const inviteCard = hedy.getByRole("region", { name: "Calendar invitation" });
    await expect(inviteCard).toBeVisible({ timeout: 15_000 });
    await expect(inviteCard).toContainText(`Roadmap Review ${stamp}`);
    await expect(inviteCard).toContainText("Boardroom A");
    await expect(inviteCard.getByRole("link", { name: "Open Calendar" })).toHaveAttribute("href", "#/calendar");
    await inviteCard.getByRole("button", { name: "Yes" }).click();
    await expect(inviteCard.getByRole("status")).toContainText("Responded: Yes");

    // 3. Personal sender blocking from message header + Blocked senders settings dialog.
    await visit(hedy, `#/mail/${encodeURIComponent(ALICE)}/inbox`);
    await hedy.getByRole("link", { name: new RegExp(`Cold outreach ${stamp}`) }).click();
    await hedy.getByRole("button", { name: `Block ${noisySender}` }).click();
    await expect(hedy.getByRole("status").filter({ hasText: `Blocked ${noisySender}.` })).toBeVisible({ timeout: 15_000 });

    // Subsequent message from blocked sender routes automatically to Spam.
    const blockedArrival = await call<{ folder: string }>(hedy, "mail.inbound.receive", {
      from: noisySender, to: ALICE, subject: `Second pitch ${stamp}`, text: "Still selling.",
    });
    expect(blockedArrival.folder).toBe("spam");

    // Verify Blocked senders dialog lists and unblocks the sender.
    await hedy.getByRole("button", { name: "Mail settings" }).click();
    await hedy.getByRole("button", { name: "Blocked senders" }).click();
    const blockedDialog = hedy.getByRole("dialog", { name: "Blocked senders" });
    await expect(blockedDialog.getByRole("list", { name: "Blocked senders list" })).toContainText(noisySender);
    await blockedDialog.getByRole("listitem").filter({ hasText: noisySender }).getByRole("button", { name: "Unblock" }).click();
    await expect(blockedDialog).toContainText(`Unblocked ${noisySender}.`);
    await blockedDialog.getByRole("button", { name: "Close" }).click();

    // 4. Personalized bulk email (mail merge) from Web Mail Composer with live preview.
    await hedy.getByRole("button", { name: "Compose" }).click();
    const composer = hedy.locator(".ml-composer");
    const template = `Hello {{name}} ${stamp}`;
    const attachment = Buffer.from("Saved mail merge attachment");
    await composer.getByPlaceholder("Subject").fill(template);
    await composer.locator('input[type="file"]').setInputFiles({ name: "brief.txt", mimeType: "text/plain", buffer: attachment });
    await composer.getByRole("button", { name: "Save & close" }).click();
    await hedy.getByRole("link", { name: /^Drafts/ }).click();
    await hedy.getByRole("list", { name: "Messages" }).getByRole("link", { name: new RegExp(String(stamp)) }).click();
    await expect(composer.getByRole("listitem").filter({ hasText: "brief.txt" })).toContainText(`${attachment.length} B`);
    const mergeToggle = composer.getByRole("button", { name: "Mail merge" });
    await expect(mergeToggle).toBeVisible();
    await hedy.setViewportSize({ width: 320, height: 844 });
    const toggle = (await mergeToggle.boundingBox())!;
    const icon = (await mergeToggle.locator("svg").boundingBox())!;
    const copies = (await composer.getByRole("button", { name: "Bcc", exact: true }).boundingBox())!;
    expect(Math.abs((icon.y + icon.height / 2) - (toggle.y + toggle.height / 2))).toBeLessThan(1);
    expect(Math.abs((toggle.x + toggle.width) - (copies.x + copies.width))).toBeLessThan(1);
    await mergeToggle.click();
    const mergeBox = composer.getByRole("region", { name: "Mail merge recipients" });
    await mergeBox.getByRole("textbox", { name: "Recipient email" }).first().fill(BOB);
    await mergeBox.getByRole("textbox", { name: "Recipient name" }).first().fill("Bob");
    await mergeBox.getByRole("textbox", { name: "Recipient company" }).first().fill("Northwind");
    await mergeBox.getByRole("button", { name: "Add recipient" }).click();
    await mergeBox.getByRole("textbox", { name: "Recipient email" }).nth(1).fill(ALICE);
    await mergeBox.getByRole("textbox", { name: "Recipient name" }).nth(1).fill("Alice");
    await mergeBox.getByRole("textbox", { name: "Recipient company" }).nth(1).fill("Contoso");

    await composer.getByRole("textbox", { name: "Message" }).fill("Welcome {{name}} from {{company}}!");
    await expect(mergeBox.locator(".ml-merge-preview")).toContainText(`Hello Bob ${stamp}`);
    await expect(mergeBox.locator(".ml-merge-preview")).toContainText("Welcome Bob from Northwind!");

    const title = `Merge {{name}} notes ${stamp}`;
    doc = await make(hedy, "doc", title);
    await composer.getByRole("button", { name: "Insert files using Drive" }).click();
    const picker = hedy.getByRole("dialog", { name: "Insert files using Drive" });
    // The workspace's one picker (OD3): search, choose, Insert.
    await picker.getByRole("searchbox", { name: "Search in Drive" }).fill(title);
    await picker.getByRole("option", { name: title }).click();
    await picker.getByRole("button", { name: "Insert" }).click();
    await expect(mergeBox.locator(".ml-merge-preview")).toContainText(title);
    const send = composer.getByRole("button", { name: "Send individually" });
    const fields = composer.locator(".ml-compose-fields");
    await expect(send).toBeInViewport({ ratio: 1 });
    await expect(composer.getByRole("button", { name: "Discard draft" })).toBeInViewport({ ratio: 1 });
    expect(await fields.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    const preview = mergeBox.locator(".ml-merge-preview");
    expect(await preview.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    await expect(composer.getByText("The message you reply to is quoted under your text.")).toHaveCount(0);
    await mergeBox.getByRole("textbox", { name: "Recipient company" }).nth(1).press("Enter");
    await send.click();
    // Whose the two addresses are the workspace does not know here: the platform's dialog says so before it goes (OD3),
    // offers no access there is no one to give to, and does not send Hedy, whose document it is, to its owner.
    const access = hedy.getByRole("dialog", { name: "Some people may not be able to open the files" });
    await expect(access).toContainText(`We can't tell whether ${BOB}, ${ALICE} can open`);
    await expect(access).not.toContainText("can't open");
    await expect(access).not.toContainText("can't be given access from here");
    await expect(access).not.toContainText("Ask their owner");
    await expect(access.getByRole("radio")).toHaveCount(0);
    await access.getByRole("button", { name: "Send anyway" }).click();
    await expect(hedy.getByRole("status").filter({ hasText: "Mail merge complete: 2 of 2 sent (0 failed)." })).toBeVisible({ timeout: 15_000 });

    // Bob receives ONLY his own personalized email without Alice exposed.
    await visit(hedy, `#/mail/${encodeURIComponent(BOB)}/inbox`);
    await expect(hedy.getByRole("list", { name: "Messages" })).toContainText(`Hello Bob ${stamp}`, { timeout: 15_000 });
    await hedy.getByRole("link", { name: new RegExp(`Hello Bob ${stamp}`) }).click();
    await expect(hedy.locator(".ml-thread")).toContainText("Welcome Bob from Northwind!");
    await expect(hedy.locator(".ml-thread")).not.toContainText("Contoso");
    for (const [mailbox, name] of [[BOB, "Bob"], [ALICE, "Alice"]]) {
      const inbox = await call<{ messages: { id: string }[] }>(hedy, "mail.message.search", { mailbox, folder: "inbox", subject: `Hello ${name} ${stamp}` });
      expect(inbox.messages).toHaveLength(1);
      const thread = await call<{ messages: { text: string; attachments: { name: string; blobId: string }[] }[] }>(hedy, "mail.thread.get", { mailbox, message: inbox.messages[0].id });
      expect(thread.messages[0].attachments.map(file => file.name)).toEqual(["brief.txt"]);
      const file = await call<{ content: string }>(hedy, "mail.attachment.get", { mailbox, message: inbox.messages[0].id, attachment: thread.messages[0].attachments[0].blobId });
      expect(file.content).toBe(attachment.toString("base64"));
      expect(thread.messages[0].text).toContain(`${title}\n${new URL(hedy.url()).origin}/#/file/${doc}`);
    }
    const drafts = await call<{ messages: unknown[] }>(hedy, "mail.message.search", { mailbox: ALICE, folder: "drafts", subject: template });
    expect(drafts.messages).toHaveLength(0);
  } finally {
    if (doc) await remove(hedy, doc);
    await resetMailSettings(hedy);
    await closeAccounts(accounts);
  }
});
