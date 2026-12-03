import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { knowledgeCapabilities, type KnowledgePassage } from "../../../platform/core/src/knowledge.ts";
import { documentRoute } from "../../../platform/core/src/navigation.ts";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { startGateway } from "../../../platform/server-core/src/cluster/gateway.ts";
import { issueCertificate, makeAuthority, makeNodeKeys } from "../../../platform/server-core/src/cluster/x509.ts";
import { accountsServer } from "../../../apps/api/src/testing.ts";

// Build the normal web client first. The real Copilot context card observes the Univer editor's current selection.
for (const engine of ["sqlite", "postgres"] as const) test(engine + ": citations open the native worksheet range, document paragraph and slide element", { timeout: 150_000 }, async t => {
  let address = "";
  const key = makeNodeKeys(), cert = issueCertificate(makeAuthority("office-passages"), { node: "localhost", publicKey: key.publicKey, names: ["127.0.0.1"] });
  const gateway = await startGateway({ tls: { bundle: Buffer.from(cert.certificate + key.privateKey) }, routes: async () => {
    const node = { name: "local", node: "local", address }; return { api: [node], collab: [node] };
  } });
  const origin = "https://127.0.0.1:" + await gateway.listen(0, "127.0.0.1");
  t.after(() => gateway.close(0));
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const app = await accountsServer(t, { WORKSPACE_WEB_ROOT: resolve(process.env.WORKSPACE_WEB_ROOT ?? "dist"), WORKSPACE_URL: origin, WORKSPACE_TESTING: "1",
    WORKSPACE_MODULES: "organization,authorization,files,drive,office,exchange,knowledge,models,copilot", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }) }).finally(() => { if (pg) t.after(pg.stop); });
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
  async function hit(id: string, query: string, field?: string) {
    const end = Date.now() + 30_000;
    for (;;) {
      const hits = (await call("knowledge.search", { query, ...(field && { field }) })).passages as KnowledgePassage[];
      const selected = hits.find(p => p.resource.id === id);
      if (selected) return selected;
      assert.ok(Date.now() < end, "Missing indexed passage: " + query); await wait(80);
    }
  }
  const sheetHit = await hit(sheet, "NovemberForecast", "namedRange"), docHit = await hit(doc, "Renewal decision"), slideHit = await hit(deck, "November milestones");
  const browser = await chromium.launch({ channel: "chromium", args: ["--disable-dev-shm-usage"] });
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1440, height: 920 }, ignoreHTTPSErrors: true });
  await context.addCookies([{ name: "__Host-ow_session", value: owner.cookie.split("=")[1]!, url: origin, secure: true }]);
  const page = await context.newPage();
  const captures = process.env.WORKSPACE_CAPTURE_DIR;
  if (captures) await mkdir(captures, { recursive: true });
  async function select(p: KnowledgePassage, query: string) {
    await page.goto(origin + "/#/drive");
    const input = page.getByRole("searchbox", { name: "Search in Drive" });
    await input.fill(query);
    await input.press("Enter");
    const results = page.getByRole("dialog", { name: "Search workspace content" });
    const href = "#" + documentRoute(p.resource.id) + "?" + new URLSearchParams({ passage: p.id, revision: p.revision });
    const citation = results.locator('a[href="' + href + '"]');
    await expect(citation).toBeVisible();
    if (captures) await results.screenshot({ path: join(captures, engine + "-drive-" + p.anchor.kind + ".png") });
    const opened = page.waitForResponse(r => r.url().endsWith("/capabilities/" + knowledgeCapabilities.get.id) && r.ok());
    await citation.click();
    await opened;
    await expect(page.locator(".univer-host canvas:visible").first()).toBeVisible({ timeout: 15_000 });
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
  const current = new URL(page.url());
  current.hash = "#" + documentRoute(deck) + "?" + new URLSearchParams({ passage: slideHit.id, revision: "expired" });
  await page.goto(current.href);
  await expect(page.locator(".editor-toast[role=status]")).toHaveText("This source location is unavailable. Search again to find its current location.");
});
