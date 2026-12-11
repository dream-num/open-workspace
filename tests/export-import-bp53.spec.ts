import { randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, sessionUserId, visit, workIn } from "./support/accounts";
import { createZipArchive } from "../platform/server-core/src/data-export.ts";

/*
 * BP53 Playwright E2E:
 * 1. Member self-service (Grace in Drive): opens "Import from other tools", uploads a realistic Google Takeout
 *    .zip (Drive nested folders + doc + markdown, Calendar .ics, Contacts .vcf, skipped Google Chat), runs dry-run
 *    preview (verifying zero writes + exact chat skip reason), starts queued import, verifies per-item report,
 *    and confirms imported Drive folder/file, Calendar event & Contact exist in Grace's account.
 * 2. Admin-for-member (Hedy in Admin › Security › Data import): selects Grace Hopper, imports a realistic
 *    Feishu/DingTalk export .zip (docs + .ics + Chinese/English address book CSV + skipped chat history),
 *    runs dry-run -> queued import, confirms data landed in Grace's account and audit log recorded it.
 * 3. Responsive checks at desktop 1440x900 and mobile 390x844 with zero horizontal overflow, plus zh-CN check.
 */

function buildTakeoutZip(): Buffer {
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:e2e-takeout-evt-1@example.com",
    "SUMMARY:Takeout Review",
    "LOCATION:Room 101",
    "DTSTART:20261215T100000Z",
    "DTEND:20261215T110000Z",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const vcf = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "UID:e2e-takeout-vcf-1",
    "FN:Katherine Johnson",
    "N:Johnson;Katherine;;;",
    "EMAIL:katherine.e2e@nasa.example",
    "ORG:NASA",
    "END:VCARD",
  ].join("\r\n");

  return createZipArchive([
    { path: "Takeout/Drive/Projects/Q4/BP53TakeoutPlan.docx", data: Buffer.from("e2e-docx-payload") },
    { path: "Takeout/Drive/Projects/Q4/BP53TakeoutPlan.docx.json", data: Buffer.from('{"title":"BP53TakeoutPlan.docx"}') },
    { path: "Takeout/Drive/BP53WelcomeNote.md", data: Buffer.from("# Welcome from Takeout\n") },
    { path: "Takeout/Calendar/primary.ics", data: Buffer.from(ics, "utf8") },
    { path: "Takeout/Contacts/All Contacts/contacts.vcf", data: Buffer.from(vcf, "utf8") },
    { path: "Takeout/Google Chat/Groups/Core/messages.json", data: Buffer.from('[{"text":"chat"}]') },
  ]);
}

function buildFeishuZip(): Buffer {
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:e2e-feishu-evt-1@example.com",
    "SUMMARY:Feishu Planning",
    "DTSTART;TZID=\"China Standard Time\":20261220T090000",
    "DTEND;TZID=\"China Standard Time\":20261220T100000",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const csv = [
    "\u59d3\u540d,\u90ae\u7bb1,\u624b\u673a\u53f7,\u90e8\u95e8,\u804c\u4f4d,\u516c\u53f8",
    "\u5f20\u660e,zhangming.e2e@feishu.example,+86 13800138000,\u7814\u53d1\u90e8,\u67b6\u6784\u5e08,\u661f\u8fb0\u79d1\u6280",
  ].join("\n");

  return createZipArchive([
    { path: "Feishu/Docs/Specs/Architecture.md", data: Buffer.from("# Feishu Architecture\n") },
    { path: "Feishu/Calendar/team.ics", data: Buffer.from(ics, "utf8") },
    { path: "Feishu/\u901a\u8baf\u5f55.csv", data: Buffer.from(csv, "utf8") },
    { path: "Feishu/\u804a\u5929\u8bb0\u5f55.json", data: Buffer.from('[{"text":"chat"}]') },
  ]);
}

test("BP53: member self-service Google Takeout & admin-for-member Feishu imports, responsive layout, and zh-CN UI", async ({ browser }) => {
  test.setTimeout(150_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const memberContext = await browser.newContext();
  const grace = await memberContext.newPage();
  let memberId: string | undefined;

  try {
    const stamp = Date.now();
    const org = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `BP53 Import Org ${stamp}`,
    });
    await workIn(hedy, org.id);

    // Invite a fresh isolated member (Grace Hopper) into this isolated organization.
    const email = `grace.bp53.${stamp}@example.com`;
    const password = `${randomBytes(9).toString("base64url")}A1!`;
    const invited = await call<{ link: string }>(hedy, "organization.invitation.create", {
      email,
      role: "member",
      link: true,
    });
    const token = /#\/join\/([\w-]+)/.exec(invited.link)![1];
    const made = await grace.request.post(api("account/create"), {
      data: { token, name: "Grace Hopper", password },
      headers: { origin: PAGE },
    });
    expect(made.ok(), await made.text()).toBe(true);
    memberId = await sessionUserId(grace);
    await workIn(grace, org.id);

    // -------------------------------------------------------------------------
    // 1. Member self-service (Grace in Drive): Google Takeout dry-run -> queued import
    // -------------------------------------------------------------------------
    await grace.setViewportSize({ width: 1440, height: 900 });
    await visit(grace, "#/files");
    await grace.getByRole("button", { name: "New", exact: true }).click();
    await grace.getByRole("menuitem", { name: "Import from other tools" }).click();

    const dialog = grace.getByRole("dialog", { name: "Import from other tools" });
    await expect(dialog).toBeVisible();

    const takeoutBuffer = buildTakeoutZip();
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "takeout-grace.zip",
      mimeType: "application/zip",
      buffer: takeoutBuffer,
    });

    const filesBeforePreview = await call<{ id: string; name: string }[]>(grace, "drive.file.list", {});
    const calBeforePreview = await call<{ occurrences: { title: string }[] }>(grace, "calendar.event.list", {
      from: "2026-12-01T00:00:00.000Z",
      to: "2027-01-01T00:00:00.000Z",
      timeZone: "UTC",
    });
    const contactsBeforePreviewRaw = await call<{ contacts?: { id: string }[] } | { id: string }[]>(grace, "contacts.contact.list", {});
    const contactsBeforePreview = Array.isArray(contactsBeforePreviewRaw) ? contactsBeforePreviewRaw : contactsBeforePreviewRaw.contacts ?? [];

    await dialog.getByRole("button", { name: "Run dry-run preview" }).click();
    await expect(dialog.getByText("Dry-run preview ready. No files, events, or contacts have been written yet.")).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByText("Chat history is not imported.")).toBeVisible();
    await expect(dialog.getByText("Google Takeout Import/Projects/Q4/BP53TakeoutPlan.docx")).toBeVisible();

    // Verify zero writes happened during dry-run!
    const filesDuringDryRun = await call<{ id: string; name: string }[]>(grace, "drive.file.list", {});
    expect(filesDuringDryRun.length).toBe(filesBeforePreview.length);
    expect(filesDuringDryRun.some((f) => f.name === "Google Takeout Import" || f.name === "BP53TakeoutPlan" || f.name === "BP53WelcomeNote.md")).toBe(false);
    const calDuringDryRun = await call<{ occurrences: { title: string }[] }>(grace, "calendar.event.list", {
      from: "2026-12-01T00:00:00.000Z",
      to: "2027-01-01T00:00:00.000Z",
      timeZone: "UTC",
    });
    expect(calDuringDryRun.occurrences.length).toBe(calBeforePreview.occurrences.length);
    const contactsDuringDryRunRaw = await call<{ contacts?: { id: string }[] } | { id: string }[]>(grace, "contacts.contact.list", {});
    const contactsDuringDryRun = Array.isArray(contactsDuringDryRunRaw) ? contactsDuringDryRunRaw : contactsDuringDryRunRaw.contacts ?? [];
    expect(contactsDuringDryRun.length).toBe(contactsBeforePreview.length);

    // Desktop 1440x900 zero horizontal overflow inside Drive dialog.
    expect(await grace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)).toBe(false);

    // Mobile 390x844 zero horizontal overflow inside Drive dialog.
    await grace.setViewportSize({ width: 390, height: 844 });
    expect(await grace.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)).toBe(false);
    await grace.setViewportSize({ width: 1440, height: 900 });

    // Confirm and start queued import!
    await dialog.getByRole("button", { name: "Start queued import" }).click();
    await expect(dialog.locator(".ow-iw-badges")).toContainText("Completed", { timeout: 25_000 });
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(dialog).toBeHidden();

    // Verify imported Drive folder/file, Calendar event & Contact exist in Grace's account!
    const graceFiles = await call<{ id: string; name: string; kind: string; parentId: string | null }[]>(grace, "drive.file.list", {});
    const takeoutRoot = graceFiles.find((f) => f.kind === "folder" && f.name === "Google Takeout Import");
    expect(takeoutRoot).toBeTruthy();
    expect(graceFiles.some((f) => f.name === "BP53TakeoutPlan" && f.kind === "doc")).toBe(true);
    expect(graceFiles.some((f) => f.name === "BP53WelcomeNote.md")).toBe(true);

    const graceCal = await call<{ occurrences: { title: string }[] }>(grace, "calendar.event.list", {
      from: "2026-12-01T00:00:00.000Z",
      to: "2027-01-01T00:00:00.000Z",
      timeZone: "UTC",
    });
    expect(graceCal.occurrences.some((ev) => ev.title === "Takeout Review")).toBe(true);

    const graceContactsRaw = await call<{ contacts?: { name: { full: string } }[] } | { name: { full: string } }[]>(grace, "contacts.contact.list", {});
    const graceContacts = Array.isArray(graceContactsRaw) ? graceContactsRaw : graceContactsRaw.contacts ?? [];
    expect(graceContacts.some((c) => c.name.full === "Katherine Johnson")).toBe(true);

    // -------------------------------------------------------------------------
    // 2. Admin-for-Member (Hedy in Admin › Security › Data import): Feishu export for Grace
    // -------------------------------------------------------------------------
    await hedy.setViewportSize({ width: 1440, height: 900 });
    await visit(hedy, "#/admin");
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Data import", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "Data import", level: 1 })).toBeVisible();

    // Select Feishu / Lark source and target Grace Hopper.
    await hedy.getByLabel("Source format").selectOption("feishu");
    const memberSelect = hedy.getByLabel("Import into member account");
    await expect(memberSelect).toContainText("Grace Hopper", { timeout: 10_000 });
    const graceOptionValue = await memberSelect.locator("option", { hasText: "Grace Hopper" }).first().getAttribute("value");
    expect(graceOptionValue).toBeTruthy();
    await memberSelect.selectOption(graceOptionValue!);

    await hedy.locator('input[type="file"]').setInputFiles({
      name: "feishu-grace.zip",
      mimeType: "application/zip",
      buffer: buildFeishuZip(),
    });

    await hedy.getByRole("button", { name: "Run dry-run preview" }).click();
    await expect(hedy.getByText("Dry-run preview ready. No files, events, or contacts have been written yet.")).toBeVisible({ timeout: 20_000 });
    await expect(hedy.getByText("Chat history is not imported.")).toBeVisible();

    await hedy.getByRole("button", { name: "Start queued import" }).click();
    await expect(hedy.locator(".ow-iw-badges")).toContainText("Completed", { timeout: 25_000 });

    // Confirm Feishu files, event & contact landed in Grace's account!
    const graceFilesAfterFeishu = await call<{ name: string }[]>(grace, "drive.file.list", {});
    expect(graceFilesAfterFeishu.some((f) => f.name === "Architecture.md")).toBe(true);
    const graceCalAfterFeishu = await call<{ occurrences: { title: string }[] }>(grace, "calendar.event.list", {
      from: "2026-12-01T00:00:00.000Z",
      to: "2027-01-01T00:00:00.000Z",
      timeZone: "UTC",
    });
    expect(graceCalAfterFeishu.occurrences.some((ev) => ev.title === "Feishu Planning")).toBe(true);

    const graceContactsAfterFeishuRaw = await call<{ contacts?: { name: { full: string } }[] } | { name: { full: string } }[]>(grace, "contacts.contact.list", {});
    const graceContactsAfterFeishu = Array.isArray(graceContactsAfterFeishuRaw) ? graceContactsAfterFeishuRaw : graceContactsAfterFeishuRaw.contacts ?? [];
    expect(graceContactsAfterFeishu.some((c) => c.name.full === "\u5f20\u660e")).toBe(true);

    // Check Admin Audit and investigation shows the admin-for-member import!
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Audit and investigation", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "Audit and investigation", level: 1 })).toBeVisible();
    await expect(hedy.locator("table")).toContainText("admin.import.complete");

    // Return to Data import and verify desktop 1440x900 + mobile 390x844 zero horizontal overflow!
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Data import", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "Data import", level: 1 })).toBeVisible();
    expect(await hedy.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)).toBe(false);

    await hedy.setViewportSize({ width: 390, height: 844 });
    expect(await hedy.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)).toBe(false);
    await hedy.setViewportSize({ width: 1440, height: 900 });

    // -------------------------------------------------------------------------
    // 3. zh-CN localization check on Admin › Data import
    // -------------------------------------------------------------------------
    const prefBefore = await call<{ preferences: { uiLocale: { version: number } } }>(hedy, "localization.preferences.get", {});
    await call(hedy, "localization.preferences.update", {
      changes: { uiLocale: { value: "zh-CN", expectedVersion: prefBefore.preferences.uiLocale.version } },
    });
    try {
      await hedy.reload();
      await expect(hedy.locator("html")).toHaveAttribute("lang", "zh-CN");
      await expect(hedy.getByRole("heading", { name: "\u6570\u636e\u5bfc\u5165", level: 1 })).toBeVisible({ timeout: 15_000 });
      await expect(hedy.getByRole("button", { name: "\u8fd0\u884c\u9884\u6f14\u68c0\u67e5" })).toBeVisible();
      await expect(hedy.getByText("\u804a\u5929\u8bb0\u5f55\u6587\u4ef6\u4e0d\u4f1a\u88ab\u5bfc\u5165\uff0c\u5e76\u5728\u9884\u6f14\u68c0\u67e5\u4e2d\u6807\u8bb0\u4e3a\u5df2\u8df3\u8fc7\u3002")).toBeVisible();
      await hedy.setViewportSize({ width: 390, height: 844 });
      expect(await hedy.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)).toBe(false);
    } finally {
      const prefAfter = await call<{ preferences: { uiLocale: { own?: unknown; version: number } } }>(hedy, "localization.preferences.get", {}).catch(() => undefined);
      if (prefAfter?.preferences.uiLocale.own !== undefined) {
        await call(hedy, "localization.preferences.reset", {
          expectedVersions: { uiLocale: prefAfter.preferences.uiLocale.version },
        }).catch(() => undefined);
      }
    }
  } finally {
    // Open admission also adds the imported account to the shared directory alongside the test directory's Grace.
    if (memberId) {
      await workIn(hedy);
      await call(hedy, "organization.member.remove", { userId: memberId });
    }
    await memberContext.close().catch(() => undefined);
    await closeAccounts(pages);
  }
});
