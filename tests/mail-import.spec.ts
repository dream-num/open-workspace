import { spawn, type ChildProcess } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * BP23 Mail import E2E tests (MIG-001 to MIG-005, MIG-AT-01 to MIG-AT-03):
 * Exercises Admin › Apps › Mail › Bulk mail migration (<100 people) wizard and
 * Web Mail › Mail settings › Import old mail (policy-disabled state, IMAP & MBOX/EML personal import)
 * against a deterministic local fake IMAP server and Stalwart JMAP stand-in at 1440×900 and 390×844.
 */

const SECRET = "bp23-e2e-stalwart-secret";
const ALICE = "alice@openworkspace.test";
const GRACE_PASS = "Grace-E2E-Secret-1234!";
const ALICE_PASS = "Alice-E2E-Secret-5678!";

let standIn: { address: string; child: ChildProcess } | undefined;
test.afterAll(() => { standIn?.child.kill(); });

async function startStandIn() {
  if (standIn) return standIn.address;
  const child = spawn(process.execPath, ["tests/support/jmap-server.mjs"], {
    env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}` },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const line = await new Promise<string>((resolve) => createInterface({ input: child.stdout! }).once("line", resolve));
  standIn = { address: /(http:\/\/\S+)/.exec(line)![1], child };
  return standIn.address;
}

interface FakeMessage { uid: number; flags: string[]; internalDate: string; raw: string }
interface FakeMailbox { password: string; folders: Record<string, { flags: string[]; messages: FakeMessage[] }> }

async function startFakeImap(mailboxes: Record<string, FakeMailbox>) {
  const server = createServer((socket) => {
    let buffer = "";
    let currentUser: string | undefined;
    let currentFolder: string | undefined;
    const write = (line: string) => socket.write(`${line}\r\n`);
    write("* OK BP23 E2E Fake IMAP4rev1 ready");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        const end = buffer.indexOf("\r\n");
        if (end < 0) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const space = line.indexOf(" ");
        if (space < 0) continue;
        const tag = line.slice(0, space);
        const rest = line.slice(space + 1).trim();
        const parts = rest.match(/"(?:\\.|[^"])*"|\S+/g) ?? [];
        const cmd = (parts[0] ?? "").toUpperCase();
        const unquote = (v = "") => v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).replace(/\\(.)/g, "$1") : v;
        if (cmd === "CAPABILITY") {
          write("* CAPABILITY IMAP4rev1 SPECIAL-USE");
          write(`${tag} OK CAPABILITY completed`);
        } else if (cmd === "LOGIN") {
          const user = unquote(parts[1]).toLowerCase();
          const pass = unquote(parts[2]);
          if (mailboxes[user]?.password === pass) { currentUser = user; write(`${tag} OK LOGIN completed`); }
          else write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
        } else if (cmd === "LIST") {
          const box = currentUser ? mailboxes[currentUser] : undefined;
          if (!box) { write(`${tag} NO Not authenticated`); continue; }
          for (const [name, meta] of Object.entries(box.folders)) write(`* LIST (${meta.flags.join(" ")}) "/" "${name}"`);
          write(`${tag} OK LIST completed`);
        } else if (cmd === "EXAMINE" || cmd === "SELECT") {
          const folder = unquote(parts[1]);
          const box = currentUser ? mailboxes[currentUser] : undefined;
          if (!box || !box.folders[folder]) { write(`${tag} NO No such folder`); continue; }
          currentFolder = folder;
          write(`* ${box.folders[folder].messages.length} EXISTS`);
          write("* OK [UIDVALIDITY 3001] UIDs valid");
          write(`${tag} OK [READ-ONLY] ${cmd} completed`);
        } else if (cmd === "UID") {
          const sub = (parts[1] ?? "").toUpperCase();
          const box = currentUser && currentFolder ? mailboxes[currentUser]?.folders[currentFolder] : undefined;
          if (!box) { write(`${tag} NO No folder selected`); continue; }
          if (sub === "SEARCH") {
            const uids = box.messages.map((m) => m.uid).join(" ");
            write(`* SEARCH${uids ? ` ${uids}` : ""}`);
            write(`${tag} OK UID SEARCH completed`);
          } else if (sub === "FETCH") {
            const wanted = new Set((parts[2] ?? "").split(",").map(Number));
            for (let i = 0; i < box.messages.length; i++) {
              const msg = box.messages[i];
              if (!wanted.has(msg.uid)) continue;
              const rawBuf = Buffer.from(msg.raw, "utf8");
              socket.write(`* ${i + 1} FETCH (UID ${msg.uid} FLAGS (${msg.flags.join(" ")}) INTERNALDATE "${msg.internalDate}" BODY[] {${rawBuf.byteLength}}\r\n`);
              socket.write(rawBuf);
              socket.write(")\r\n");
            }
            write(`${tag} OK UID FETCH completed`);
          } else write(`${tag} BAD Unknown UID`);
        } else if (cmd === "LOGOUT") {
          write("* BYE");
          write(`${tag} OK LOGOUT`);
          socket.end();
        } else write(`${tag} OK`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { host: "127.0.0.1", port, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

type Setting = { key: string; own?: { version: number } };
async function setSetting(page: Page, key: string, value: unknown) {
  const list = await call<Setting[]>(page, "admin.setting.list", { scope: "organization" });
  const own = list.find((s) => s.key === key)?.own;
  if (value === undefined && !own) return;
  await call(page, "admin.setting.change", { key, ...(value === undefined ? {} : { value }), expectedVersion: own?.version ?? 0 });
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
  expect(overflow).toBe(false);
}

test("BP23: Admin runs bulk <100-person IMAP migration wizard with CSV, folder preservation, partial error recovery, and zero overflow", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const fakeBoxes: Record<string, FakeMailbox> = {
    "alice@legacy.test": {
      password: ALICE_PASS,
      folders: {
        INBOX: {
          flags: ["\\HasNoChildren"],
          messages: [
            {
              uid: 1, flags: ["\\Seen", "\\Flagged"], internalDate: "01-Dec-2025 09:00:00 +0000",
              raw: `From: ceo@legacy.test\r\nTo: alice@legacy.test\r\nSubject: Bulk Migrated Memo ${stamp}\r\nDate: Mon, 01 Dec 2025 09:00:00 +0000\r\nMessage-ID: <bulk-${stamp}-1@legacy.test>\r\n\r\nImported from legacy IMAP.`,
            },
            {
              uid: 2, flags: [], internalDate: "02-Dec-2025 09:00:00 +0000",
              raw: "malformed-raw-payload",
            },
          ],
        },
        LegacyWork: {
          flags: ["\\HasNoChildren"],
          messages: [
            {
              uid: 3, flags: ["\\Seen"], internalDate: "02-Dec-2025 10:00:00 +0000",
              raw: `From: team@legacy.test\r\nTo: alice@legacy.test\r\nSubject: Custom Folder Note ${stamp}\r\nDate: Tue, 02 Dec 2025 10:00:00 +0000\r\nMessage-ID: <bulk-${stamp}-3@legacy.test>\r\n\r\nPreserved in custom label.`,
            },
          ],
        },
      },
    },
  };
  const imap = await startFakeImap(fakeBoxes);
  const accounts = await prepareAccounts(browser, "Grace Hopper");
  const [hedy] = accounts;
  try {
    const jmapUrl = await startStandIn();
    await setSetting(hedy, "mail.stalwart.mode", "test");
    await setSetting(hedy, "mail.stalwart.url", jmapUrl);
    await setSetting(hedy, "mail.stalwart.secret", SECRET);

    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/admin/p/mail.settings");
    const wizard = hedy.getByRole("region", { name: "Bulk mail migration (<100 people)" });
    await expect(wizard).toBeVisible({ timeout: 20_000 });
    await assertNoHorizontalOverflow(hedy);

    // Fill IMAP server & folder map, load CSV mapping.
    await wizard.getByLabel("Migration name").fill(`Team Move ${stamp}`);
    await wizard.getByLabel("IMAP host").fill(imap.host);
    await wizard.getByLabel("Connection security").selectOption("none");
    await wizard.getByLabel("IMAP port").fill(String(imap.port));
    await wizard.getByLabel("Folder mapping (optional)").fill("LegacyWork=MigratedWork");

    await wizard.getByText("Upload or paste CSV mailbox mapping").click();
    await wizard.getByLabel("Paste CSV rows").fill(`sourceAddress,targetAddress,sourceUser,password\nalice@legacy.test,${ALICE},alice@legacy.test,${ALICE_PASS}`);
    await wizard.getByRole("button", { name: "Load CSV rows" }).click();
    await expect(wizard.getByRole("status").first()).toContainText("Loaded 1 mailbox mappings from CSV.");

    // Start bulk migration: expect Completed with errors (2 copied, 1 malformed error).
    await wizard.getByRole("button", { name: "Start bulk migration" }).click();
    const jobCard = wizard.locator("article.mail-wizard-job", { hasText: `Team Move ${stamp}` });
    await expect(jobCard).toContainText("Completed with errors", { timeout: 20_000 });
    await expect(jobCard).toContainText("LegacyWork → MigratedWork: 1/1");
    await expect(jobCard).toContainText("UID 2");
    // Ensure plaintext password never appears in the page DOM.
    expect(await hedy.content()).not.toContain(ALICE_PASS);

    // Fix malformed message on fake IMAP and click Resume / retry failed -> idempotent completion!
    fakeBoxes["alice@legacy.test"].folders.INBOX.messages[1].raw =
      `From: ops@legacy.test\r\nTo: alice@legacy.test\r\nSubject: Recovered Memo ${stamp}\r\nDate: Tue, 02 Dec 2025 11:00:00 +0000\r\nMessage-ID: <bulk-${stamp}-2@legacy.test>\r\n\r\nRecovered cleanly.`;
    await jobCard.getByRole("button", { name: "Resume / retry failed" }).click();
    await expect(jobCard).toContainText("Completed", { timeout: 20_000 });
    await expect(jobCard).toContainText("3 copied · 2 skipped · 0 failed");

    // Verify mobile viewport (390×844) has zero horizontal overflow!
    await hedy.setViewportSize({ width: 390, height: 844 });
    await wizard.scrollIntoViewIfNeeded();
    await assertNoHorizontalOverflow(hedy);

    // Verify imported mail appears in Web Mail Inbox.
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, `#/mail/${encodeURIComponent(ALICE)}/inbox`);
    await expect(hedy.getByRole("list", { name: "Messages" })).toContainText(`Bulk Migrated Memo ${stamp}`, { timeout: 15_000 });
  } finally {
    await imap.close();
    for (const binding of (await call<{ bindings?: { user?: string; serviceAccount?: string; address: string }[] }>(hedy, "mail.admin.overview.get").catch(() => ({ bindings: [] }))).bindings ?? []) {
      const target = binding.serviceAccount ? { serviceAccount: binding.serviceAccount } : binding.user ? { user: binding.user } : undefined;
      if (target) await call(hedy, "mail.admin.binding.set", { ...target, address: binding.address, bound: false }).catch(() => undefined);
    }
    await setSetting(hedy, "mail.stalwart.mode", undefined).catch(() => undefined);
    await setSetting(hedy, "mail.stalwart.url", undefined).catch(() => undefined);
    await setSetting(hedy, "mail.stalwart.secret", undefined).catch(() => undefined);
    await closeAccounts(accounts);
  }
});

test("BP23: Member self-service mail import respects org policy and imports personal MBOX/EML and IMAP into own mailbox", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const graceAddress = `grace-bp23-${stamp}@openworkspace.test`;
  const fakeBoxes: Record<string, FakeMailbox> = {
    "grace@personal.test": {
      password: GRACE_PASS,
      folders: {
        INBOX: {
          flags: ["\\HasNoChildren"],
          messages: [
            {
              uid: 1, flags: ["\\Seen"], internalDate: "05-Dec-2025 08:00:00 +0000",
              raw: `From: friend@personal.test\r\nTo: grace@personal.test\r\nSubject: Personal IMAP Hello ${stamp}\r\nDate: Fri, 05 Dec 2025 08:00:00 +0000\r\nMessage-ID: <pimap-${stamp}@personal.test>\r\n\r\nPersonal IMAP body.`,
            },
          ],
        },
      },
    },
  };
  const imap = await startFakeImap(fakeBoxes);
  const accounts = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = accounts;
  try {
    const jmapUrl = await startStandIn();
    await setSetting(hedy, "mail.stalwart.mode", "test");
    await setSetting(hedy, "mail.stalwart.url", jmapUrl);
    await setSetting(hedy, "mail.stalwart.secret", SECRET);
    await setSetting(hedy, "mail.import.personal", false);

    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list", {});
    const graceId = members.find((m) => /Grace Hopper/i.test(m.name))!.userId;
    await call(hedy, "mail.admin.mailbox.create", { user: graceId, address: graceAddress, name: "Grace Hopper" });

    // 1. With mail.import.personal disabled, Grace sees disabled banner + disabled Start import button.
    await grace.setViewportSize({ width: 1440, height: 900 });
    await visit(grace, `#/mail/${encodeURIComponent(graceAddress)}/inbox`);
    await grace.getByRole("button", { name: "Mail settings" }).click();
    await grace.getByRole("button", { name: "Import old mail" }).click();
    const dialog = grace.getByRole("dialog", { name: "Import old mail" });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText("Personal mail import is disabled by your organization administrator.");
    await expect(dialog.getByRole("button", { name: "Start import" })).toBeDisabled();
    await dialog.getByRole("button", { name: "Dismiss" }).click();

    // 2. Admin enables personal imports; Grace imports an MBOX archive and an IMAP mailbox!
    await setSetting(hedy, "mail.import.personal", true);
    await grace.getByRole("button", { name: "Mail settings" }).click();
    await grace.getByRole("button", { name: "Import old mail" }).click();
    await expect(dialog).toBeVisible();

    const personalSection = dialog.getByRole("region", { name: "Import personal mail" });
    await personalSection.getByLabel("Import source").selectOption("mbox");
    await personalSection.getByLabel("Destination folder or label").fill("INBOX");
    const mbox = [
      `From archive@old.test Fri Dec 05 10:00:00 2025`,
      `From: Archive <archive@old.test>`,
      `To: ${graceAddress}`,
      `Subject: Personal MBOX Note ${stamp}`,
      `Date: Fri, 05 Dec 2025 10:00:00 +0000`,
      `Message-ID: <pmbox-${stamp}@old.test>`,
      ``,
      `Imported via MBOX upload.`,
    ].join("\r\n");
    await personalSection.getByLabel("Archive or message content").fill(mbox);
    await personalSection.getByRole("button", { name: "Start import" }).click();
    await expect(personalSection.getByRole("status")).toContainText("Imported 1 messages (0 duplicates skipped).", { timeout: 15_000 });

    // Repeat IMAP personal import too.
    await personalSection.getByLabel("Import source").selectOption("imap");
    await personalSection.getByLabel("Old email address").fill("grace@personal.test");
    await personalSection.getByLabel("IMAP host").fill(imap.host);
    await personalSection.getByLabel("Connection security").selectOption("none");
    await personalSection.getByLabel("IMAP port").fill(String(imap.port));
    await personalSection.getByLabel("Private password or token").fill(GRACE_PASS);
    await personalSection.getByRole("button", { name: "Start import" }).click();
    await expect(personalSection.getByRole("status")).toContainText("Imported 1 messages (0 duplicates skipped).", { timeout: 15_000 });
    expect(await grace.content()).not.toContain(GRACE_PASS);

    // Check mobile viewport (390×844) inside dialog has zero horizontal overflow.
    await grace.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(grace);

    await dialog.getByRole("button", { name: "Dismiss" }).click();
    await grace.setViewportSize({ width: 1440, height: 900 });
    await grace.reload();
    await expect(grace.getByRole("list", { name: "Messages" })).toContainText(`Personal MBOX Note ${stamp}`, { timeout: 15_000 });
    await expect(grace.getByRole("list", { name: "Messages" })).toContainText(`Personal IMAP Hello ${stamp}`, { timeout: 15_000 });
  } finally {
    await imap.close();
    for (const binding of (await call<{ bindings?: { user?: string; serviceAccount?: string; address: string }[] }>(hedy, "mail.admin.overview.get").catch(() => ({ bindings: [] }))).bindings ?? []) {
      const target = binding.serviceAccount ? { serviceAccount: binding.serviceAccount } : binding.user ? { user: binding.user } : undefined;
      if (target) await call(hedy, "mail.admin.binding.set", { ...target, address: binding.address, bound: false }).catch(() => undefined);
    }
    await setSetting(hedy, "mail.import.personal", undefined).catch(() => undefined);
    await setSetting(hedy, "mail.stalwart.mode", undefined).catch(() => undefined);
    await setSetting(hedy, "mail.stalwart.url", undefined).catch(() => undefined);
    await setSetting(hedy, "mail.stalwart.secret", undefined).catch(() => undefined);
    await closeAccounts(accounts);
  }
});
