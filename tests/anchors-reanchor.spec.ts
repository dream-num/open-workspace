import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { knowledgePdf } from "../apps/api/src/knowledge-pdf.testing";
import type { KnowledgePassage, KnowledgeSearchPage } from "../platform/core/src/knowledge";
import { menu, openProduct, saved, SERVER, startEmpty } from "./support/workspace";

/*
 * BP86 Acceptance #4 (DEC-AT-104) and E.9 navigation click-landing verification:
 *   1. Quote sheet comment on A1 -> edit sheet so commented cell moves -> click evidence re-anchors via quote
 *      and displays "This passage moved." -> delete comment -> opens retained pinned revision read-only
 *      ("This passage has changed since.") and explains unretained revisions ("The source location is unavailable...").
 *   2. Click-landing verification for cell, chart, baseRecord, boardElement, and PDF page anchors.
 */

test.beforeEach(startEmpty);

async function cap<T = Record<string, unknown>>(request: APIRequestContext, id: string, input: object): Promise<T> {
  const res = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(res.status(), `${id}: ${await res.text()}`).toBe(200);
  return (await res.json()) as T;
}

async function waitForPassage(
  request: APIRequestContext,
  fileId: string,
  query: string,
  predicate: (p: KnowledgePassage) => boolean,
  field?: "comment" | "chart" | "record" | "body",
): Promise<KnowledgePassage> {
  let found: KnowledgePassage | undefined;
  await expect.poll(async () => {
    const page = await cap<KnowledgeSearchPage>(request, "knowledge.search", {
      query,
      ranking: "keyword",
      ...(field ? { field } : {}),
    });
    found = page.passages.find((p) => p.resource.id === fileId && predicate(p));
    return Boolean(found);
  }, { timeout: 30_000 }).toBe(true);
  return found!;
}

async function clickSearchCitation(page: Page, query: string, fileId: string, passageId: string, revision: string) {
  await page.goto("/#/drive");
  const box = page.getByRole("searchbox", { name: "Search in Drive" });
  await box.fill(query);
  await box.press("Enter");
  await page.getByRole("button", { name: "Search inside files across the workspace" }).click();
  const dialog = page.getByRole("dialog", { name: "Search workspace content" });
  const expectedHref = `#/file/${fileId}?${new URLSearchParams({ passage: passageId, revision }).toString()}`;
  const link = dialog.locator(`a[href="${expectedHref}"]`).first();
  await expect(link).toBeVisible({ timeout: 20_000 });
  await link.click();
  await expect(page).toHaveURL(new RegExp(`#/file/${fileId}`));
  await expect(page.locator(".univer-host canvas:visible").first()).toBeVisible({ timeout: 30_000 });
}

test("DEC-AT-104 (Acceptance #4): quote sheet comment re-anchors after cell move, opens pinned revision read-only after delete, and explains unavailable", async ({ page, request }) => {
  test.setTimeout(180_000);
  const quoteText = "85% is fine, this order only, with a full year paid in advance";
  const uniqueCellText = `QuoteDiscount85-${Date.now()}`;

  const sheet = await cap<{ id: string }>(request, "office.document.create", {
    kind: "sheet",
    name: "Quote sheet",
    rows: [[uniqueCellText, "80%"], ["Customer", "Acme Corp"]],
  });

  // Open quote sheet and comment on cell A1 through the real Sheets editor UI.
  await page.goto(`/#/file/${sheet.id}`);
  await saved(page, 40_000);
  const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
  await grid.click({ position: { x: 76, y: 35 } });
  await menu(page, "Insert", "Comment");
  await page.keyboard.type(quoteText);
  await page.getByRole("button", { name: "Comment", exact: true }).click();
  await saved(page, 20_000);

  // Wait for canonical indexing of both the A1 cell and the A1 comment with normalized quotes.
  const commentPassage = await waitForPassage(
    request,
    sheet.id,
    "full year paid in advance",
    (p) => p.anchor.kind === "comment",
    "comment",
  );
  expect(commentPassage.anchor.kind).toBe("comment");
  if (commentPassage.anchor.kind === "comment") {
    expect(commentPassage.anchor.quote?.exact).toBe(quoteText);
  }

  const cellPassage = await waitForPassage(
    request,
    sheet.id,
    uniqueCellText,
    (p) => p.anchor.kind === "cell",
  );
  expect(cellPassage.anchor.kind).toBe("cell");
  if (cellPassage.anchor.kind === "cell") {
    expect(cellPassage.anchor.quote?.exact).toBe(uniqueCellText);
  }

  const pinnedCommentRevision = commentPassage.revision;
  const pinnedCellRevision = cellPassage.revision;
  const historyBeforeReshape = await request.get(`${SERVER}/universer-api/history/${sheet.id}/list?length=50`);
  const historyBody = historyBeforeReshape.ok()
    ? (await historyBeforeReshape.json()) as { entities?: { datas?: Record<string, { endRevision?: number }> } }
    : undefined;
  const pinnedNativeRev = Math.max(
    1,
    ...Object.values(historyBody?.entities?.datas ?? {})
      .map((entry) => entry?.endRevision ?? 1),
  );
  const commentEvidenceHref = `/#/file/${sheet.id}?${new URLSearchParams({
    passage: commentPassage.id,
    revision: pinnedCommentRevision,
    nativeRevision: String(pinnedNativeRev),
    quote: quoteText,
    anchorKind: "comment",
  }).toString()}`;
  const cellEvidenceHref = `/#/file/${sheet.id}?${new URLSearchParams({
    passage: cellPassage.id,
    revision: pinnedCellRevision,
    nativeRevision: String(pinnedNativeRev),
    quote: uniqueCellText,
    anchorKind: "cell",
  }).toString()}`;

  // Step 1 (Exact match): pinned revision === current revision -> opens exact comment with no moved/error toast.
  await page.goto("/#/drive");
  await page.goto(commentEvidenceHref);
  await expect(page.getByText(quoteText, { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.locator(".editor-toast[role=status]")).toHaveCount(0);

  // Step 2 (Moved): edit the quote sheet so cell A1 (and its comment) move to B3 (insert 2 rows & 1 column).
  await cap(request, "office.sheet.reshape", { id: sheet.id, change: "insert_rows", at: 1, count: 2 });
  await cap(request, "office.sheet.reshape", { id: sheet.id, change: "insert_columns", at: "A", count: 1 });

  // Wait for the sheet's index to advance to a newer revision where the cell is now at B3 (row 2, col 1).
  const movedCellPassage = await waitForPassage(
    request,
    sheet.id,
    uniqueCellText,
    (p) => p.anchor.kind === "cell" && p.anchor.row === 2 && p.anchor.column === 1 && p.revision !== pinnedCellRevision,
  );
  expect(movedCellPassage.revision).not.toBe(pinnedCellRevision);

  // Click the original pinned comment evidence link -> re-anchors by quote to the moved comment & says "This passage moved."
  await page.goto("/#/drive");
  await page.goto(commentEvidenceHref);
  const movedToast = page.locator('.editor-toast[role="status"]');
  await expect(movedToast).toHaveText("This passage moved.", { timeout: 30_000 });
  await expect(movedToast).toHaveAttribute("data-anchor-status", "moved");
  await expect(page.getByText(quoteText, { exact: true }).first()).toBeVisible({ timeout: 20_000 });

  // Click the original pinned cell evidence link -> re-anchors by quote to moved cell B3 & says "This passage moved."
  await page.goto("/#/drive");
  await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible({ timeout: 15_000 });
  await page.goto(cellEvidenceHref);
  await expect(movedToast).toHaveText("This passage moved.", { timeout: 30_000 });
  await expect(movedToast).toHaveAttribute("data-anchor-status", "moved");
  // Verify the active sheet selection actually landed on B3 via the editor surface context.
  const copilotBtn = page.locator('button[data-panel="copilot"]');
  await expect(copilotBtn).toBeVisible({ timeout: 15_000 });
  const surfaceResolved = page.waitForResponse((r) => r.url().endsWith("/capabilities/copilot.context.resolve") && r.ok());
  if (await copilotBtn.getAttribute("aria-pressed") === "true") await copilotBtn.click();
  await copilotBtn.click();
  const surface = await (await surfaceResolved).json() as { selection?: { range?: string } };
  await copilotBtn.click();
  expect(surface.selection?.range).toBe("B3");

  // Regression check (E.8): when URL omits `?quote=` and revision changed, do NOT self-match the new revision's quote.
  const noQuoteChangedHref = `/#/file/${sheet.id}?${new URLSearchParams({
    passage: movedCellPassage.id,
    revision: pinnedCellRevision,
    nativeRevision: String(pinnedNativeRev),
    anchorKind: "cell",
  }).toString()}`;
  await page.goto("/#/drive");
  await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible({ timeout: 15_000 });
  await page.goto(noQuoteChangedHref);
  const changedToast = page.locator('.editor-toast[role="status"]');
  await expect(changedToast).toHaveText("This passage has changed since.", { timeout: 30_000 });
  await expect(changedToast).toHaveAttribute("data-anchor-status", "changed_readonly");

  // Step 3 (Deleted comment, retained pinned revision): delete the comment and wait for index update.
  if (commentPassage.anchor.kind !== "comment") throw new Error("Expected comment anchor");
  const delRes = await request.post(`${SERVER}/universer-api/comment/unit/${sheet.id}/delete`, {
    data: {
      unitId: sheet.id,
      memberId: "editor-session",
      threadId: commentPassage.anchor.threadId,
      replyId: commentPassage.anchor.commentId,
    },
  });
  expect(delRes.status()).toBe(200);
  await expect.poll(async () => {
    const res = await cap<KnowledgeSearchPage>(request, "knowledge.search", {
      query: "full year paid in advance",
      field: "comment",
      ranking: "keyword",
    });
    return res.passages.filter((p) => p.resource.id === sheet.id).length;
  }, { timeout: 30_000 }).toBe(0);

  // Open the original pinned comment evidence link -> opens retained pinned revision read-only & says "This passage has changed since."
  await page.goto("/#/drive");
  await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible({ timeout: 15_000 });
  await page.goto(commentEvidenceHref);
  await expect(changedToast).toHaveText("This passage has changed since.", { timeout: 30_000 });
  await expect(changedToast).toHaveAttribute("data-anchor-status", "changed_readonly");
  await expect(page.getByText("Edit History").first()).toBeVisible({ timeout: 20_000 });

  // Step 4 (Unretained revision): a bogus 64-char SHA-256 without a matching Drive version or native revision is NOT accepted as retained.
  const unretainedHref = `/#/file/${sheet.id}?${new URLSearchParams({
    passage: commentPassage.id,
    revision: "a".repeat(64),
    quote: quoteText,
    anchorKind: "comment",
  }).toString()}`;
  await page.goto("/#/drive");
  await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible({ timeout: 15_000 });
  await page.goto(unretainedHref);
  const unavailToast = page.locator('.editor-toast[role="status"]');
  await expect(unavailToast).toHaveText("The source location is unavailable: version not retained.", { timeout: 30_000 });
  await expect(unavailToast).toHaveAttribute("data-anchor-status", "unavailable");
  await expect(unavailToast).toHaveAttribute("data-anchor-reason", "version_not_retained");

  // Step 5 (Rights-first fail-closed): when batch_allowed denies View OR fails, navigation fails closed to
  // "no longer readable" WITHOUT falling through to knowledge.passage.get, knowledge.search, drive.approval.get, or history/:id/list.
  const leakedRoutes: string[] = [];
  const trackLeaks = (req: { url(): string }) => {
    const url = req.url();
    if (
      url.includes("knowledge.passage.get")
      || url.includes("knowledge.search")
      || url.includes("drive.approval.get")
      || url.includes("/universer-api/history/")
    ) {
      leakedRoutes.push(url);
    }
  };
  let authMode: "deny" | "abort" = "deny";
  await page.route("**/universer-api/authz/-/object/-/batch_allowed", async (route) => {
    const body = route.request().postDataJSON() as { requests?: { unitID: string; objectID: string; actions: number[] }[] } | null;
    const isNavCheck = Boolean(
      body?.requests?.length === 1
      && body.requests[0].unitID === sheet.id
      && body.requests[0].actions.length === 2
      && body.requests[0].actions.includes(0)
      && body.requests[0].actions.includes(44),
    );
    if (!isNavCheck) {
      await route.continue();
      return;
    }
    if (authMode === "abort") {
      await route.abort("failed");
      return;
    }
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({
        error: { code: 1, message: "" },
        objectActions: [{
          unitID: sheet.id,
          objectID: sheet.id,
          actions: [{ action: 0, allowed: false }, { action: 44, allowed: false }],
        }],
      }),
    });
  });
  page.on("request", trackLeaks);
  try {
    for (const mode of ["deny", "abort"] as const) {
      authMode = mode;
      await page.goto("/#/drive");
      await expect(page.getByRole("searchbox", { name: "Search in Drive" })).toBeVisible({ timeout: 15_000 });
      leakedRoutes.length = 0;
      await page.goto(commentEvidenceHref);
      await expect(unavailToast).toHaveText("The source location is unavailable: no longer readable.", { timeout: 30_000 });
      await expect(unavailToast).toHaveAttribute("data-anchor-status", "unavailable");
      await expect(unavailToast).toHaveAttribute("data-anchor-reason", "unreadable");
      expect(leakedRoutes).toEqual([]);
    }
  } finally {
    page.off("request", trackLeaks);
    await page.unroute("**/universer-api/authz/-/object/-/batch_allowed");
  }
});

test("E.9 click-landing verification: chart, baseRecord, boardElement, and PDF page citations navigate cleanly", async ({ page, request }) => {
  test.setTimeout(180_000);
  const stamp = Date.now();

  // 1. Sheet chart anchor click-landing.
  const chartSheet = await cap<{ id: string }>(request, "office.document.create", {
    kind: "sheet",
    name: `ChartBook-${stamp}`,
    rows: [[`Metric${stamp}`, "Value"], ["Q1", 10], ["Q2", 25]],
  });
  await page.goto(`/#/file/${chartSheet.id}`);
  await saved(page, 40_000);
  const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
  await grid.click({ position: { x: 76, y: 35 } });
  await page.keyboard.press("Shift+ArrowRight");
  await page.keyboard.press("Shift+ArrowDown");
  await page.keyboard.press("Shift+ArrowDown");
  await menu(page, "Insert", "Chart");
  const chartDialog = page.getByRole("dialog", { name: "Insert chart" });
  await expect(chartDialog).toBeVisible();
  await chartDialog.getByRole("button", { name: "Insert", exact: true }).click();
  await expect(chartDialog).toHaveCount(0);
  await saved(page, 20_000);
  const chartPassage = await waitForPassage(
    request,
    chartSheet.id,
    `Metric${stamp}`,
    (p) => p.anchor.kind === "chart",
    "chart",
  );
  await clickSearchCitation(page, `Metric${stamp}`, chartSheet.id, chartPassage.id, chartPassage.revision);
  await expect(page.locator('.editor-toast[role="status"]')).toHaveCount(0);

  // 2. Smart Table (baseRecord) anchor click-landing.
  const baseWord = `CedarBase${stamp}`;
  const baseFile = await cap<{ id: string }>(request, "office.document.create", {
    kind: "base",
    name: `Clients-${stamp}`,
  });
  await cap(request, "office.base.write", {
    id: baseFile.id,
    records: [{ values: { Name: baseWord } }],
  });
  const basePassage = await waitForPassage(
    request,
    baseFile.id,
    baseWord,
    (p) => p.anchor.kind === "baseRecord",
    "record",
  );
  await clickSearchCitation(page, baseWord, baseFile.id, basePassage.id, basePassage.revision);
  await expect(page.locator('.editor-toast[role="status"]')).toHaveCount(0);

  // 3. Whiteboard (boardElement) anchor click-landing.
  const boardWord = `StickyBoard${stamp}`;
  const boardFile = await cap<{ id: string }>(request, "office.document.create", {
    kind: "board",
    name: `Board-${stamp}`,
  });
  await cap(request, "office.board.add", {
    id: boardFile.id,
    items: [{ type: "text", text: boardWord, left: 120, top: 120, width: 220, height: 80 }],
  });
  const boardPassage = await waitForPassage(
    request,
    boardFile.id,
    boardWord,
    (p) => p.anchor.kind === "boardElement",
  );
  await clickSearchCitation(page, boardWord, boardFile.id, boardPassage.id, boardPassage.revision);
  await expect(page.locator('.editor-toast[role="status"]')).toHaveCount(0);

  // 4. PDF (page) anchor click-landing: import multi-page PDF and navigate directly to page 2 citation.
  await openProduct(page, "PDF");
  await page.getByRole("button", { name: /Blank PDF/ }).click();
  await saved(page, 40_000);
  const blankPdfId = new URL(page.url()).hash.replace(/^#\/file\//, "").split("?")[0];
  const [chooser] = await Promise.all([
    page.waitForEvent("filechooser"),
    menu(page, "File", "Import"),
  ]);
  await chooser.setFiles({
    name: `Contract-${stamp}.pdf`,
    mimeType: "application/pdf",
    buffer: Buffer.from(knowledgePdf()),
  });
  await expect(page).not.toHaveURL(new RegExp(`#/file/${blankPdfId}`), { timeout: 30_000 });
  await saved(page, 40_000);
  const pdfId = new URL(page.url()).hash.replace(/^#\/file\//, "").split("?")[0];
  const pdfPassage = await waitForPassage(
    request,
    pdfId,
    "February contract",
    (p) => p.anchor.kind === "page" && p.anchor.page === 2,
  );
  await clickSearchCitation(page, "February contract", pdfId, pdfPassage.id, pdfPassage.revision);
  await expect(page.locator('.editor-toast[role="status"]')).toHaveCount(0);
});
