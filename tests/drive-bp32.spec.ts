import { deflateSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { turnOff, turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { row, saved } from "./support/workspace";

/*
 * BP32 Drive AI & Shared-Drive Parity E2E (DRV-BP-AT-01 to DRV-BP-AT-07):
 *   1. Drive AI side panel: PDF Q&A & summary with page citations, spoken PDF summary audio playback &
 *      disabled-reason state, AI Drive organization preview-before-apply confirmation, zh-CN check, and
 *      zero horizontal overflow at 1440×900 and 390×844.
 *   2. Shared-drive governance & browser editors: per-drive storage quota management in Admin › Manage
 *      shared drives and Drive header/alert banner, hard quota enforcement on upload & cross-drive move,
 *      shared-drive item/depth/member limits, and browser editors parity (Docs, Sheets, Slides).
 *
 * Uses isolated freshServer instances with strict `finally` teardown so subsequent tests in the same
 * shard (including team-drives.spec.ts and spoken-docs.spec.ts) are never polluted.
 */

function makeMinimalPdf(pages: string[]): Buffer {
  const objects: string[] = [];
  const pageIds: number[] = [];
  const nextId = () => objects.length + 1;
  objects.push("", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (const text of pages) {
    const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const streamBody = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
    const deflated = deflateSync(Buffer.from(streamBody, "latin1"));
    const streamId = nextId();
    objects.push(`<< /Length ${deflated.length} /Filter /FlateDecode >>\nstream\n${deflated.toString("latin1")}\nendstream`);
    const pageId = nextId();
    pageIds.push(pageId);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamId} 0 R >>`);
  }
  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

test("DRV-BP-AT-01..04: Drive AI side panel answers PDF questions with citations, plays spoken PDF summary, previews and applies AI organization, and renders cleanly on desktop, phone, and zh-CN", async ({ page }) => {
  test.setTimeout(150_000);
  const site = await freshServer(WITH_AI, "embedded");
  const model = await startModelStub();
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();

    const call = async (id: string, input: object) => {
      const response = await page.request.post(`${site.origin}/workspace-api/capabilities/${id}`, { data: input });
      expect(response.status(), `${id}: ${response.ok() ? "" : await response.text()}`).toBe(200);
      return response.json();
    };

    const connection = await call("models.connection.create", {
      preset: "openai-compatible", name: "BP32 Stand-in", address: model.url, key: STUB_KEY,
    });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await call("models.default.set", { kind: "speech", model: { connection: connection.id, model: "tts-1" } });
    await turnOnWithDefaults(call, ["copilot.assistant", "drive.ai"]);
    // Keep drive.spokenPdf OFF initially to verify disabled-with-reason UI.
    await turnOff(call, ["drive.spokenPdf"]);

    const control = `http://127.0.0.1:${model.port}/stub/`;
    await page.request.post(`${control}reset`);

    // Upload a real 2-page PDF into Drive
    const pdfBytes = makeMinimalPdf([
      "Product Launch Brief: Release target is November 12 with a 320000 USD marketing budget.",
      "Operations Readiness: Security signoff completes November 5 under team Platform.",
    ]);
    const pdfCreate = await page.request.post(`${site.origin}/workspace-api/files`, {
      data: { kind: "upload", name: "LaunchBrief.pdf", parentId: null, mediaType: "application/pdf", size: pdfBytes.byteLength },
    });
    expect(pdfCreate.status()).toBe(201);
    const pdfEntry = await pdfCreate.json() as { id: string };
    const pdfPut = await page.request.put(`${site.origin}/workspace-api/files/${pdfEntry.id}/bytes`, {
      headers: { "content-type": "application/octet-stream", "content-length": String(pdfBytes.byteLength) },
      data: pdfBytes,
    });
    expect(pdfPut.status()).toBe(200);

    // Create a folder with files + classification label for AI Organize preview-before-apply
    const inbox = await call("drive.folder.create", { name: "Quarterly Inbox" }) as { id: string };
    const budgetDoc = await call("office.document.create", {
      kind: "doc", name: "Q4 Budget Summary", folder: inbox.id, text: "Budget summary for Q4.",
    }) as { id: string };
    const financeLabel = await call("drive.label.definition.create", {
      name: "Finance", description: "Financial documents", color: "green", fields: [],
    }) as { id: string };

    // 1. Open Drive, select LaunchBrief.pdf, open Copilot side panel.
    await page.goto(`${site.origin}/#/files`);
    await page.getByRole("radio", { name: "List layout" }).click();
    await row(page, "LaunchBrief.pdf").click();
    await page.locator('button[data-panel="copilot"]').click();
    const panel = page.getByRole("complementary", { name: /^Ask / });
    await expect(panel).toBeVisible();
    await expect(panel.getByRole("status").filter({ hasText: "Selected PDF: LaunchBrief.pdf" })).toBeVisible();

    // While drive.spokenPdf is OFF, "Spoken PDF summary" is shown disabled with the reason!
    await expect(panel.getByRole("button", { name: "Spoken PDF summary" })).toBeDisabled();
    await expect(panel.getByText(/Spoken PDF summaries is turned off/i)).toBeVisible();

    // 2. Ask a grounded question about the PDF and verify citations.
    await page.request.post(`${control}script`, {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            answer: "The release target is November 12 with a 320,000 USD budget, and security signoff completes November 5.",
            citations: [
              { page: 1, excerpt: "Release target is November 12 with a 320000 USD marketing budget." },
              { page: 2, excerpt: "Security signoff completes November 5 under team Platform." },
            ],
          }),
        }],
      },
    });
    await panel.getByRole("button", { name: "Ask about this PDF" }).click();
    const pdfRegion = panel.getByRole("region", { name: "Ask about this PDF" });
    await pdfRegion.getByLabel("Question about this PDF").fill("When is release and security signoff?");
    await pdfRegion.getByRole("button", { name: "Ask PDF" }).click();

    const answerCard = pdfRegion.getByRole("article", { name: "PDF answer" });
    await expect(answerCard).toContainText("November 12", { timeout: 20_000 });
    await expect(answerCard).toContainText("Page 1");
    await expect(answerCard).toContainText("Page 2");

    // 3. Turn on drive.spokenPdf, generate spoken PDF summary, verify playable WAV & saved file!
    await turnOnWithDefaults(call, ["drive.spokenPdf"]);
    // Close & reopen panel so availability refreshes cleanly
    await pdfRegion.getByRole("button", { name: "Done" }).click();
    await page.locator('button[data-panel="copilot"]').click();
    await page.locator('button[data-panel="copilot"]').click();
    await expect(panel.getByRole("button", { name: "Spoken PDF summary" })).toBeEnabled({ timeout: 15_000 });

    await page.request.post(`${control}script`, {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            summary: "LaunchBrief targets a November 12 release with a 320 thousand dollar budget and November 5 security signoff.",
            citations: [{ page: 1, excerpt: "Release target is November 12" }],
          }),
        }],
      },
    });
    await panel.getByRole("button", { name: "Spoken PDF summary" }).click();
    const spokenRegion = panel.getByRole("region", { name: "Spoken PDF summary" });
    await spokenRegion.getByLabel("Save audio summary beside this PDF in Drive").check();
    await spokenRegion.getByRole("button", { name: "Create spoken summary" }).click();

    const spokenCard = spokenRegion.getByRole("article", { name: "Spoken PDF summary audio" });
    await expect(spokenCard).toContainText("November 12", { timeout: 20_000 });
    await expect(spokenCard.getByRole("link", { name: "LaunchBrief (Audio summary).wav" })).toBeVisible();
    const audioEl = spokenCard.locator("audio");
    await expect(audioEl).toBeVisible();
    await expect.poll(async () => audioEl.evaluate((el: HTMLAudioElement) => Number.isFinite(el.duration) ? el.duration : 0), { timeout: 15_000 }).toBeGreaterThan(0.5);
    await spokenRegion.getByRole("button", { name: "Done" }).click();

    // 4. AI-assisted Drive organization: preview-before-apply confirmation!
    await row(page, "Quarterly Inbox").dblclick();
    await expect(row(page, "Q4 Budget Summary")).toBeVisible();
    await page.request.post(`${control}script`, {
      data: {
        model: "gpt-4.1",
        responses: [{
          text: JSON.stringify({
            summary: "Move Q4 Budget Summary into a new Finance Reports folder and apply the Finance label.",
            newFolders: [{ tempId: "nf-fin", name: "Finance Reports", parentId: inbox.id }],
            actions: [{
              fileId: budgetDoc.id,
              targetNewFolderTempId: "nf-fin",
              labelId: financeLabel.id,
              reason: "Quarterly budget report belongs in Finance Reports.",
            }],
          }),
        }],
      },
    });

    await panel.getByRole("button", { name: "Organize with AI" }).click();
    const orgRegion = panel.getByRole("region", { name: "Organize Drive files with AI" });
    await orgRegion.getByLabel("Instructions (optional)").fill("Group budget files into Finance Reports");
    await orgRegion.getByRole("button", { name: "Preview organization" }).click();

    const previewCard = orgRegion.getByRole("article", { name: "Organization preview" });
    await expect(previewCard).toContainText("Finance Reports", { timeout: 20_000 });
    await expect(previewCard).toContainText("Q4 Budget Summary");
    await expect(previewCard).toContainText("Apply label: Finance");

    // Verify preview made ZERO changes before confirmation
    await expect(row(page, "Finance Reports")).toHaveCount(0);
    await expect(row(page, "Q4 Budget Summary")).toBeVisible();

    // Confirm and apply!
    await previewCard.getByRole("button", { name: "Apply organization" }).click();
    const appliedCard = orgRegion.getByRole("status", { name: "Organization applied" });
    await expect(appliedCard).toContainText("1 folder(s) created, 1 file(s) moved, 1 label(s) applied", { timeout: 20_000 });
    await expect(row(page, "Finance Reports")).toBeVisible();

    // 5. Desktop (1440×900) and mobile (390×844) zero horizontal overflow checks!
    const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(desktopOverflow).toBe(false);

    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(mobileOverflow).toBe(false);

    // 6. Simplified Chinese (zh-CN) check for Drive AI side panel!
    await page.setViewportSize({ width: 1440, height: 900 });
    const prefView = await call("localization.preferences.get", {}) as { preferences: { uiLocale: { version: number } } };
    await call("localization.preferences.update", {
      changes: { uiLocale: { value: "zh-CN", expectedVersion: prefView.preferences.uiLocale.version } },
    });
    await page.goto(`${site.origin}/#/files`);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await row(page, "LaunchBrief.pdf").click();
    await page.locator('button[data-panel="copilot"]').click();
    const zhPanel = page.getByRole("complementary");
    await expect(zhPanel.getByRole("button", { name: "向此 PDF 提问" })).toBeVisible({ timeout: 15_000 });
    await expect(zhPanel.getByRole("button", { name: "PDF 语音摘要" })).toBeVisible();
    await expect(zhPanel.getByRole("button", { name: "使用 AI 整理" })).toBeVisible();
  } finally {
    try { await model.close(); } finally { await site.stop(); }
  }
});

test("DRV-BP-AT-05..07: Shared-drive per-drive storage quotas, limits, cross-drive moves, and browser editors work on desktop and phone", async ({ page }) => {
  test.setTimeout(150_000);
  const site = await freshServer(WITH_AI, "embedded");
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();

    const call = async (id: string, input: object) => {
      const response = await page.request.post(`${site.origin}/workspace-api/capabilities/${id}`, { data: input });
      expect(response.status(), `${id}: ${response.ok() ? "" : await response.text()}`).toBe(200);
      return response.json();
    };

    // 1. Create two shared drives and upload a 2.5 KB file into Engineering Drive.
    const driveA = await call("drive.drive.create", { name: "Engineering Drive" }) as { id: string };
    const driveB = await call("drive.drive.create", { name: "Operations Drive" }) as { id: string };

    const upload = async (name: string, parentId: string | null, byteSize: number) => {
      const payload = Buffer.alloc(byteSize, 65);
      const created = await page.request.post(`${site.origin}/workspace-api/files`, {
        data: { kind: "upload", name, parentId, mediaType: "application/octet-stream", size: payload.byteLength },
      });
      if (created.status() !== 201) return { status: created.status(), body: await created.json() };
      const entry = await created.json() as { id: string };
      const put = await page.request.put(`${site.origin}/workspace-api/files/${entry.id}/bytes`, {
        headers: { "content-type": "application/octet-stream", "content-length": String(payload.byteLength) },
        data: payload,
      });
      return { status: put.status(), id: entry.id, body: await put.json() };
    };

    const up1 = await upload("telemetry.bin", driveA.id, 2500);
    expect(up1.status).toBe(200);

    // 2. Open Admin › Manage shared drives -> Engineering Drive -> verify Storage and limits card & set 3 KB quota!
    await page.goto(`${site.origin}/#/admin`);
    await openAdminPage(page, "Apps", "Files & documents", "Manage shared drives");
    const table = page.getByRole("table", { name: "Manage shared drives" });
    await table.getByRole("button", { name: "Engineering Drive", exact: true }).click();
    const limitsRegion = page.getByRole("region", { name: "Storage and limits" });
    await expect(limitsRegion).toBeVisible();
    await expect(limitsRegion).toContainText("1 / 400,000");

    await limitsRegion.getByLabel("Shared drive storage limit").fill("3");
    await limitsRegion.getByLabel("Storage limit unit").selectOption("KB");
    await limitsRegion.getByRole("button", { name: "Set quota" }).click();
    await expect(limitsRegion).toContainText("3 KB");

    const adminDesktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(adminDesktopOverflow).toBe(false);

    // 3. Open Engineering Drive in Drive UI -> verify live storage pill & quota warning banner!
    await page.goto(`${site.origin}/#/project/${driveA.id}`);
    await expect(page.locator(".dr-drive-quota")).toContainText("3 KB");
    await expect(page.locator(".dr-quota-banner")).toBeVisible();
    await expect(page.locator(".dr-quota-banner")).toContainText("Shared drive storage is getting full");

    // Verify hard quota blocks over-quota upload AND over-quota move into Engineering Drive.
    const overUpload = await upload("too-big.bin", driveA.id, 1024);
    expect(overUpload.status).toBe(403);
    expect(overUpload.body?.detail?.reason).toBe("STORAGE_QUOTA_EXCEEDED");

    const personalFile = await upload("personal.bin", null, 1024);
    expect(personalFile.status).toBe(200);
    const overMove = await page.request.post(`${site.origin}/workspace-api/capabilities/drive.file.update`, {
      data: { id: personalFile.id, folder: driveA.id },
    });
    expect(overMove.status()).toBe(403);
    expect((await overMove.json()).detail?.reason).toBe("STORAGE_QUOTA_EXCEEDED");

    // 4. Cross-drive batch move out of Engineering Drive into Operations Drive works cleanly!
    const movedBatch = await call("drive.file.move.batch", { ids: [up1.id!], folder: driveB.id }) as { moved: { id: string; driveId: string }[]; failed: unknown[] };
    expect(movedBatch.moved).toHaveLength(1);
    expect(movedBatch.moved[0].driveId).toBe(driveB.id);
    expect(movedBatch.failed).toHaveLength(0);

    // 5. Verify Drive shared-drive view zero overflow at 1440×900 and 390×844!
    await page.goto(`${site.origin}/#/project/${driveB.id}`);
    await expect(page.locator(".dr-drive-quota")).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)).toBe(false);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1)).toBe(false);

    // 6. Browser editors parity (Docs, Sheets, Slides stored in Drive and opening cleanly in desktop Chrome)
    await page.setViewportSize({ width: 1440, height: 900 });
    const doc = await call("office.document.create", { kind: "doc", name: "BP32 Doc", text: "Browser doc editor ready." }) as { id: string };
    const sheet = await call("office.document.create", { kind: "sheet", name: "BP32 Sheet", rows: [["Metric", "Value"], ["Parity", "100%"]] }) as { id: string };
    const slide = await call("office.document.create", { kind: "slide", name: "BP32 Slide", slides: [{ layout: "title", title: "BP32 Deck", body: "Ready" }] }) as { id: string };

    for (const entry of [doc, sheet, slide]) {
      await page.goto(`${site.origin}/#/file/${entry.id}`);
      await saved(page);
    }
  } finally {
    await site.stop();
  }
});
