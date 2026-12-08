import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { expect, test, type Page } from "@playwright/test";
import type { KnowledgePassage, KnowledgeSearchPage } from "../platform/core/src/knowledge.ts";
import { mailPartAnchorHref, MAIL_HTML_MIME_PART, MAIL_PLAIN_MIME_PART } from "../modules/mail/contracts/anchors.ts";
import { call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

/*
 * BP87 Playwright Chrome E2E (Z.17 E.8, E.9, P.7 #5 / DEC-AT-105):
 * Creates multi-paragraph plain-text and HTML emails, cites paragraph #2 via its `mailPart` anchor,
 * clicks the evidence navigation link from outside Mail, and asserts Mail opens that exact message with
 * paragraph #2 scrolled into view and highlighted in light & dark mode, re-anchors moved offsets with
 * "This passage moved.", and refuses unauthorized or deleted anchors with clear unavailable status banners.
 */

const SECRET = "mail-part-anchor-e2e-secret";
const ALICE = "alice@openworkspace.test";
const BOB = "bob@openworkspace.test";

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

async function setting(page: Page, key: string, value: unknown) {
  const settings = await call<{ key: string; own?: { version: number } }[]>(page, "admin.setting.list", { scope: "organization" });
  await call(page, "admin.setting.change", { key, value, expectedVersion: settings.find((entry) => entry.key === key)?.own?.version ?? 0 });
}

async function seedHtml(mailbox: string, message: { from: string; subject: string; text: string; html: string }) {
  const login = `Basic ${Buffer.from(`${mailbox}%admin:${SECRET}`).toString("base64")}`;
  const session = await (await fetch(`${standIn!.address}/.well-known/jmap`, { headers: { authorization: login } })).json() as {
    primaryAccounts: Record<string, string>;
  };
  const accountId = session.primaryAccounts["urn:ietf:params:jmap:mail"];
  await fetch(`${standIn!.address}/jmap/`, {
    method: "POST",
    headers: { authorization: login, "content-type": "application/json" },
    body: JSON.stringify({
      using: ["urn:ietf:params:jmap:core", "urn:ietf:params:jmap:mail"],
      methodCalls: [[
        "Email/set",
        {
          accountId,
          create: {
            m: {
              mailboxIds: { inbox: true },
              keywords: {},
              from: [{ email: message.from }],
              to: [{ email: mailbox }],
              subject: message.subject,
              bodyValues: { t: { value: message.text }, h: { value: message.html } },
              textBody: [{ partId: "t", type: "text/plain" }],
              htmlBody: [{ partId: "h", type: "text/html" }],
            },
          },
        },
        "s",
      ]],
    }),
  });
}

/** Renders a real clickable evidence anchor link on the current page and clicks it. */
async function clickEvidenceLink(page: Page, href: string, label: string) {
  await page.evaluate(({ linkHref, linkLabel }) => {
    document.getElementById("bp87-evidence-link")?.remove();
    const anchor = document.createElement("a");
    anchor.id = "bp87-evidence-link";
    anchor.href = linkHref;
    anchor.textContent = linkLabel;
    anchor.style.position = "fixed";
    anchor.style.top = "12px";
    anchor.style.left = "12px";
    anchor.style.zIndex = "99999";
    anchor.style.padding = "8px 12px";
    anchor.style.background = "#ffffff";
    anchor.style.color = "#0b57d0";
    document.body.appendChild(anchor);
  }, { linkHref: href, linkLabel: label });
  await page.locator("#bp87-evidence-link").click();
  await page.evaluate(() => { document.getElementById("bp87-evidence-link")?.remove(); });
}

test("DEC-AT-105 (BP87): clicking a cited mailPart anchor opens Mail, scrolls paragraph #2 into view, highlights it, and enforces live ACLs", async ({ browser }) => {
  test.setTimeout(240_000);
  const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = accounts;
  try {
    const address = await startStandIn();
    await setting(hedy, "mail.stalwart.mode", "test");
    await setting(hedy, "mail.stalwart.url", address);
    await setting(hedy, "mail.stalwart.secret", SECRET);

    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
    const idOf = (name: string) => members.find((member) => member.name === name)!.userId;
    await call(hedy, "mail.admin.binding.set", { user: idOf("Ada Lovelace"), address: ALICE, bound: true });
    await call(hedy, "mail.admin.binding.set", { user: idOf("Grace Hopper"), address: BOB, bound: true });

    // Create a tall multi-paragraph plain-text mail so paragraph #2 starts below the fold and must scroll into view.
    const fillerLines = Array.from({ length: 45 }, (_, i) => `Background line ${i + 1}: preliminary commercial review notes for the quarterly account plan.`).join("\n");
    const paragraph2 = "AmberParagraphCitation: 85% renewal discount is approved for this order only, with a full year paid in advance.";
    const paragraph3 = "Final closing paragraph confirming contract delivery by Friday afternoon.";
    const subject = `Renewal Evidence ${Date.now()}`;
    await call(ada, "mail.message.send", {
      mailbox: ALICE,
      to: [ALICE],
      subject,
      text: `${fillerLines}\n\n${paragraph2}\n\n${paragraph3}`,
    });

    // Retrieve the server-produced `mailPart` anchor for paragraph #2 via knowledge.search.
    const searchPage = await call<KnowledgeSearchPage>(ada, "knowledge.search", {
      query: "AmberParagraphCitation",
      module: "mail",
      ranking: "keyword",
    });
    expect(searchPage.passages.length).toBeGreaterThanOrEqual(1);
    const passage: KnowledgePassage = searchPage.passages[0];
    expect(passage.anchor.kind).toBe("mailPart");
    if (passage.anchor.kind !== "mailPart") throw new Error("Expected mailPart anchor");
    expect(passage.anchor.mailboxId).toBe(ALICE);
    expect(passage.anchor.mimePart).toBe(MAIL_PLAIN_MIME_PART);
    expect(passage.anchor.quote?.exact).toBe(paragraph2);

    const exactHref = mailPartAnchorHref(passage.anchor, passage.revision);

    // Start outside Mail (#/files), click the evidence link, and assert Mail lands on paragraph #2 highlighted & scrolled into view.
    await visit(ada, "#/files");
    await clickEvidenceLink(ada, exactHref, "Open cited mail paragraph #2");

    await expect(ada.getByRole("heading", { name: subject, level: 2 })).toBeVisible();
    const highlighted = ada.locator('[data-anchor-highlight="true"]');
    await expect(highlighted).toBeVisible();
    await expect(highlighted).toContainText(paragraph2);
    await expect(highlighted).toHaveAttribute("data-anchor-part", MAIL_PLAIN_MIME_PART);
    await expect(highlighted).toHaveAttribute("data-anchor-offset", String(passage.anchor.startOffset));
    await expect(highlighted).toBeInViewport();
    const scrolled = await ada.locator(".ml-panel").evaluate((el) => el.scrollTop);
    expect(scrolled).toBeGreaterThan(0);

    // Light & dark mode highlight styles both render a non-transparent GM3 highlight token.
    const lightBg = await highlighted.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(lightBg).not.toBe("rgba(0, 0, 0, 0)");
    await ada.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
    const darkBg = await highlighted.evaluate((el) => getComputedStyle(el).backgroundColor);
    expect(darkBg).not.toBe("rgba(0, 0, 0, 0)");
    expect(darkBg).not.toBe(lightBg);
    await ada.evaluate(() => { delete document.documentElement.dataset.theme; });

    // Quote re-anchoring: drifted startOffset=0 still highlights paragraph #2 and displays "This passage moved.".
    const driftedHref = mailPartAnchorHref({ ...passage.anchor, startOffset: 0 }, passage.revision);
    await visit(ada, "#/files");
    await clickEvidenceLink(ada, driftedHref, "Open moved mail paragraph");
    await expect(ada.locator('.ml-anchor-banner[data-anchor-status="moved"]')).toContainText("This passage moved.");
    await expect(ada.locator('[data-anchor-highlight="true"]')).toContainText(paragraph2);
    await expect(ada.locator('[data-anchor-highlight="true"]')).toBeInViewport();

    // HTML multi-paragraph email: clicking its `mailPart` anchor highlights paragraph #2 inside the sandboxed HTML iframe.
    const htmlPara2 = "QuartzHtmlCitation: approved legal addendum attached for countersignature.";
    const htmlSubject = `HTML Evidence ${Date.now()}`;
    await seedHtml(ALICE, {
      from: "legal@partner.test",
      subject: htmlSubject,
      text: `Intro HTML note.\n\n${htmlPara2}\n\nRegards.`,
      html: `<p>Intro HTML note.</p><p>${htmlPara2}</p><p>Regards.</p>`,
    });
    const htmlSearch = await call<KnowledgeSearchPage>(ada, "knowledge.search", {
      query: "QuartzHtmlCitation",
      module: "mail",
      ranking: "keyword",
    });
    expect(htmlSearch.passages).toHaveLength(1);
    const htmlPassage = htmlSearch.passages[0];
    expect(htmlPassage.anchor.kind).toBe("mailPart");
    if (htmlPassage.anchor.kind !== "mailPart") throw new Error("Expected HTML mailPart anchor");
    expect(htmlPassage.anchor.mimePart).toBe(MAIL_HTML_MIME_PART);

    await visit(ada, "#/files");
    await clickEvidenceLink(ada, mailPartAnchorHref(htmlPassage.anchor, htmlPassage.revision), "Open HTML mail paragraph #2");
    await expect(ada.getByRole("heading", { name: htmlSubject, level: 2 })).toBeVisible();
    const htmlFrame = ada.frameLocator('iframe[title="Body of the message from legal@partner.test"]');
    const htmlHighlight = htmlFrame.locator('[data-anchor-highlight="true"]');
    await expect(htmlHighlight).toBeVisible();
    await expect(htmlHighlight).toContainText(htmlPara2);

    // Unauthorized user (Grace) opening Alice's `mailPart` anchor sees unavailable/unreadable banner and zero email content.
    await visit(grace, "#/files");
    await clickEvidenceLink(grace, exactHref, "Open unauthorized mail paragraph");
    const unreadable = grace.locator('[data-anchor-status="unavailable"][data-anchor-reason="unreadable"]');
    await expect(unreadable).toContainText("The source location is unavailable: you do not currently have permission to read this message.");
    await expect(grace.getByText(paragraph2)).toHaveCount(0);
    await expect(grace.getByRole("heading", { name: subject })).toHaveCount(0);

    // Moving the cited message to Trash causes the anchor to show the unavailable/deleted banner cleanly.
    await call(ada, "mail.message.move", { mailbox: ALICE, messages: [passage.anchor.messageId], to: "trash" });
    await visit(ada, "#/files");
    await clickEvidenceLink(ada, exactHref, "Open deleted mail paragraph");
    const deletedBanner = ada.locator('[data-anchor-status="unavailable"][data-anchor-reason="deleted"]');
    await expect(deletedBanner).toContainText("The source location is unavailable: this message was deleted.");
  } finally {
    for (const binding of (await call<{ bindings?: { user: string; address: string }[] }>(hedy, "mail.admin.overview.get").catch(() => ({ bindings: [] }))).bindings ?? []) {
      await call(hedy, "mail.admin.binding.set", { ...binding, bound: false }).catch(() => undefined);
    }
    await setting(hedy, "mail.stalwart.mode", "off").catch(() => undefined);
    await closeAccounts(accounts);
  }
});
