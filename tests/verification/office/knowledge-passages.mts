import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { knowledgeCapabilities, type KnowledgePassage } from "../../../platform/core/src/knowledge.ts";
import { routes } from "../../../platform/core/src/api.ts";
import { passageAnchorHref } from "../../../platform/core/src/anchors.ts";
import { documentRoute } from "../../../platform/core/src/navigation.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { startGateway } from "../../../platform/server-core/src/cluster/gateway.ts";
import { issueCertificate, makeAuthority, makeNodeKeys } from "../../../platform/server-core/src/cluster/x509.ts";
import { installed } from "../../../apps/api/src/server.ts";
import { COLLABORATION, type Collaboration } from "../../../modules/office/server/collaboration.ts";
import type { ServerModule } from "../../../platform/server-core/src/module.ts";
import { accountsServer } from "../../../apps/api/src/testing.ts";

// Build the normal web client first. The real Copilot context card observes the Univer editor's current selection.
for (const engine of ["sqlite", "postgres"] as const) test(engine + ": citations open native ranges, paragraphs, slide elements and comment threads", { timeout: 150_000 }, async t => {
  let address = "";
  const key = makeNodeKeys(), cert = issueCertificate(makeAuthority("office-passages"), { node: "localhost", publicKey: key.publicKey, names: ["127.0.0.1"] });
  const gateway = await startGateway({ tls: { bundle: Buffer.from(cert.certificate + key.privateKey) }, routes: async () => {
    const node = { name: "local", node: "local", address }; return { api: [node], collab: [node] };
  } });
  const origin = "https://127.0.0.1:" + await gateway.listen(0, "127.0.0.1");
  t.after(() => gateway.close(0));
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let main: Collaboration;
  const probe: ServerModule = { manifest: { id: "probe", version: "0.0.1", platform: 1, requires: [COLLABORATION] },
    start(_context, services) { main = services.get(COLLABORATION); return {}; } };
  const app = await accountsServer(t, { WORKSPACE_WEB_ROOT: resolve(process.env.WORKSPACE_WEB_ROOT ?? "dist"), WORKSPACE_URL: origin, WORKSPACE_TESTING: "1",
    WORKSPACE_MODULES: "organization,authorization,files,drive,office,exchange,knowledge,models,copilot,probe", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }, [...installed, probe]).finally(() => { if (pg) t.after(pg.stop); });
  address = new URL(await app.server.app.listen({ host: "127.0.0.1", port: 0 })).host;
  await gateway.reload();
  const owner = await app.person("ada", "owner", "default", 240_000);
  async function call(id: string, input: object) {
    const r = await app.capability(id, input, owner); assert.equal(r.status, 200, id + ": " + JSON.stringify(r.body)); return r.body;
  }
  const make = async (kind: string, name: string) => (await call("office.document.create", { kind, name })).id as string;
  const sheet = await make("sheet", "Forecast book"), doc = await make("doc", "Contract"), deck = await make("slide", "Staff meeting");
  await call("office.sheet.write", { id: sheet, sheet: "Forecast", cell: "G24", rows: [["Regional forecast"], ["November total"]] });
  await call("office.range.name", { id: sheet, sheet: "Forecast", range: "G24:G25", name: "NovemberForecast" });
  await call("office.doc.write", { id: doc, text: "Cover memorandum\nRenewal decision for November." });
  await call("office.slide.add", { id: deck, slides: [{ title: "Staff briefing" }, { title: "Work plan", body: "November milestones" }] });
  async function hit(id: string, query: string, field?: string, kind?: KnowledgePassage["anchor"]["kind"]) {
    const end = Date.now() + 30_000;
    for (;;) {
      const hits = (await call("knowledge.search", { query, ...(field && { field }) })).passages as KnowledgePassage[];
      const selected = hits.find(p => p.resource.id === id && (!kind || p.anchor.kind === kind));
      if (selected) return selected;
      assert.ok(Date.now() < end, "Missing indexed passage: " + query); await wait(80);
    }
  }
  async function comment(action: string, body: object) {
    const res = await fetch("http://" + address + "/universer-api/comment/unit/" + sheet + "/" + action, { method: "POST",
      headers: { ...owner, host: new URL(origin).host, "content-type": "application/json" },
      body: JSON.stringify({ unitId: sheet, memberId: "editor-session", mention: [], ...body }) });
    assert.equal(res.status, 200); return res.json();
  }
  const rootText = "Consider the regional forecast", replyText = "The forecast was reviewed";
  const nativeText = (text: string) => ({ dataStream: text + "\r\n", paragraphs: [{ startIndex: text.length }], textRuns: [] });
  const { comment: root } = await comment("add", { content: JSON.stringify(nativeText(rootText)) });
  const { reply } = await comment("reply", { threadId: root.threadId, content: JSON.stringify(nativeText(replyText)) });
  const sheetId = (await call("office.range.list", { id: sheet })).sheets.find((s: { name: string }) => s.name === "Forecast").id;
  const actor = { workspace: "default", user: "ada", context: { workspace: "default", actor: { id: "ada", name: "Ada", kind: "person" as const },
    channel: "page" as const, scopes: ["read", "write"], requestId: "open-visible-comment" } };
  const head = await main!.open(actor, sheet);
  await main!.submit(actor, sheet, [{ id: "thread-comment.mutation.add-comment", params: { unitId: sheet, subUnitId: sheetId, sync: true, comment: {
    id: root.replies[0].replyId, threadId: root.threadId, ref: "G24", personId: "ada", dT: new Date(0).toISOString(), unitId: sheet, subUnitId: sheetId,
    text: nativeText(rootText), children: [{ id: reply.replyId, threadId: root.threadId, parentId: root.replies[0].replyId, ref: "G24", personId: "ada",
      dT: new Date(1).toISOString(), unitId: sheet, subUnitId: sheetId, text: nativeText(replyText) }],
  } } }], head.revision);
  const sheetHit = await hit(sheet, "NovemberForecast", "namedRange"), docHit = await hit(doc, "Renewal decision"), slideHit = await hit(deck, "November milestones");
  const browser = await chromium.launch({ channel: process.env.WORKSPACE_E2E_BROWSER === "chrome" ? "chrome" : "chromium", args: ["--disable-dev-shm-usage"] });
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 920 }, ignoreHTTPSErrors: true });
  await context.addCookies([{ name: "__Host-ow_session", value: owner.cookie.split("=")[1]!, url: origin, secure: true }]);
  const page = await context.newPage();
  const captures = process.env.WORKSPACE_CAPTURE_DIR;
  if (captures) await mkdir(captures, { recursive: true });
  async function follow(p: KnowledgePassage, query: string, preview = false) {
    await page.goto(origin + "/#/drive");
    const input = page.getByRole("searchbox", { name: "Search in Drive" });
    await input.fill(query);
    await input.press("Enter");
    await page.getByRole("button", { name: "Search inside files across the workspace" }).click();
    const results = page.getByRole("dialog", { name: "Search workspace content" });
    const href = passageAnchorHref(p.resource, p.anchor, { passageId: p.id, revision: p.revision });
    const citation = results.locator('a[href="' + href + '"]');
    await expect(citation).toBeVisible();
    if (captures) await results.screenshot({ path: join(captures, engine + "-drive-" + p.anchor.kind + ".png") });
    const opened = page.waitForResponse(r => r.url().endsWith("/capabilities/" + knowledgeCapabilities.get.id) && r.ok());
    await citation.click();
    assert.equal((await (await opened).json()).id, p.id);
    if (preview) {
      const host = page.getByTestId("drive-office-preview-host");
      await expect(host).toHaveAttribute("data-readonly", "true");
      await expect(host).toHaveAttribute("data-passage-status", "focused", { timeout: 30_000 });
      if (captures) await page.screenshot({ path: join(captures, engine + "-original-" + p.anchor.kind + ".png") });
      return;
    }
    await expect(page.locator(".univer-host canvas:visible").first()).toBeVisible({ timeout: 15_000 });
  }
  async function select(p: KnowledgePassage, query: string) {
    await follow(p, query);
    const panel = page.locator('button[data-panel="copilot"]');
    await expect(panel).toBeVisible();
    const resolved = page.waitForResponse(r => r.url().endsWith("/capabilities/copilot.context.resolve") && r.ok());
    if (await panel.getAttribute("aria-pressed") === "true") await panel.click();
    await panel.click();
    const current = await (await resolved).json();
    await panel.click();
    if (captures) await page.screenshot({ path: join(captures, engine + "-native-" + p.anchor.kind + ".png") });
    return current.selection;
  }
  assert.equal(sheetHit.anchor.kind, "range");
  const selected = await select(sheetHit, "NovemberForecast");
  assert.equal(selected.sheet, "Forecast");
  assert.equal(selected.range, "G24:G25");
  assert.equal(docHit.anchor.kind, "paragraph");
  assert.deepEqual(await select(docHit, "Renewal decision"), { start: docHit.anchor.start, end: docHit.anchor.start + docHit.text.length });
  assert.equal(slideHit.anchor.kind, "slide");
  assert.deepEqual(await select(slideHit, "November milestones"), { slide: slideHit.anchor.slideId, element: slideHit.anchor.elementId });
  for (const word of [rootText, replyText]) {
    const visible = await hit(sheet, word, "comment");
    await follow(visible, word);
    assert.ok(visible.anchor.kind === "comment");
    assert.equal(visible.anchor.commentId, word === rootText ? root.replies[0].replyId : reply.replyId);
    // The comments panel can open while the workbook is still mounting. Verify the highlight
    // survives the loading overlay. A trial click waits for hit testing without changing the selection.
    await page.locator(".univer-host").getByText("Forecast", { exact: true }).first().click({ trial: true, timeout: 15_000 });
    const cited = page.locator('[data-comment-id="' + visible.anchor.commentId + '"][data-reply-highlight]');
    await expect(cited).toBeInViewport();
    await expect(page.getByText(rootText, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(replyText, { exact: true }).first()).toBeVisible();
    if (captures) await page.screenshot({ path: join(captures, engine + (word === rootText ? "-root-comment.png" : "-reply-comment.png")) });
  }
  const bytes = await readFile(resolve("tests/fixtures/sales-chart.xlsx"));
  const mediaType = engine === "postgres" ? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" : "application/octet-stream";
  const upload = await app.call("POST", routes.files, {
    name: engine === "postgres" ? "Forecast" : "Forecast.xlsx", kind: "upload", parentId: null, size: bytes.length, mediaType,
  }, owner);
  assert.equal(upload.status, 201);
  const original = upload.body.id;
  assert.equal((await app.call("PUT", routes.fileBytes(original), bytes, { ...owner, "content-type": "application/octet-stream" })).status, 200);
  const cell = await hit(original, "Revenue", undefined, "cell");
  assert.equal(cell.anchor.kind, "cell");
  await follow(cell, "Revenue", true);
  await expect(page.getByTestId("drive-office-preview-host").locator('[data-u-comp="defined-name"] input')).toHaveValue("B1");
  await follow(await hit(original, "Revenue", "chart"), "Revenue", true);
  assert.equal((await app.call("GET", routes.file(original), undefined, owner)).body.kind, "upload");

  const current = new URL(page.url());
  current.hash = "#" + documentRoute(deck) + "?" + new URLSearchParams({ passage: slideHit.id, revision: "expired" });
  await page.goto(current.href);
  const unavailable = page.locator(".editor-toast[role=status]");
  await expect(unavailable).toHaveAttribute("data-anchor-status", "unavailable");
  await expect(unavailable).toHaveAttribute("data-anchor-reason", "version_not_retained");
});
