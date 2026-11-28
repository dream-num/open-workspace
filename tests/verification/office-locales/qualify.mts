import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { chromium } from "@playwright/test";
import { build, preview } from "vite";

// Compile only Sheets and Docs. The production manifest identifies locale chunks without relying on their generated hashes.
const root = fileURLToPath(new URL(".", import.meta.url));
const out = await mkdtemp(join(tmpdir(), "ows-office-locale-"));
let server: Awaited<ReturnType<typeof preview>> | undefined;
let browser: Awaited<ReturnType<typeof chromium.launch>> | undefined;
try {
  await build({ root, configFile: false, plugins: [react()], logLevel: "warn", worker: { format: "es" }, build: { outDir: out, manifest: true } });
  const manifest = JSON.parse(await readFile(join(out, ".vite/manifest.json"), "utf8")) as Record<string, { file: string }>;
  const chunks = new Map<string, Set<string>>();
  for (const [key, value] of Object.entries(manifest)) {
    const tag = /\/locales?\/([a-z]{2}-[A-Z]{2})(?:\.(?:js|mjs))?$/.exec(key)?.[1];
    if (!tag) continue;
    const files = chunks.get(tag) ?? new Set<string>();
    files.add("/" + value.file);
    chunks.set(tag, files);
  }
  for (const tag of ["en-US", "zh-CN", "ja-JP", "zh-TW", "ko-KR", "fr-FR", "es-ES", "de-DE", "pt-BR", "ar-SA"]) assert.ok(chunks.get(tag)?.size, "No dedicated " + tag + " package chunks in the production manifest");
  server = await preview({ root, configFile: false, logLevel: "silent", build: { outDir: out }, preview: { host: "127.0.0.1", port: 0 } });
  browser = await chromium.launch({ channel: "chrome" });
  const address = server.httpServer.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const englishFields = Object.entries(manifest).filter(([path]) => path.includes("/docs-sdt-ui/") && /\/locales?\/en-US(?:\.m?js)?$/.test(path));
  assert.equal(englishFields.length, 1);
  const fieldChunk = "/" + englishFields[0][1].file;
  for (const [locale, tag, bold, copyLabel] of [
    ["en-US", "en-US", "Bold", "Copy"], ["zh-CN", "zh-CN", "粗体", "复制"], ["ja-JP", "ja-JP", "太字", "コピー"], ["zh-TW", "zh-TW", "粗體", "複製"],
    ["ko-KR", "ko-KR", "굵게", "복사"], ["fr-FR", "fr-FR", "Gras", "Copier"], ["es-ES", "es-ES", "Negrita", "Copiar"],
    ["de-DE", "de-DE", "Fett", "Kopieren"], ["pt-BR", "pt-BR", "Negrito", "Copiar"], ["ar-SA", "ar-SA", "غامق", "نسخ"], ["it-IT", "en-US", "Bold", "Copy"],
  ]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.addInitScript(() => performance.setResourceTimingBufferSize(8000));
      const resources = () => page.evaluate(() => performance.getEntriesByType("resource").map(entry => {
        const resource = entry as PerformanceResourceTiming;
        return { path: new URL(resource.name).pathname, bytes: resource.encodedBodySize, decoded: resource.decodedBodySize };
      }));
      const used = (paths: { path: string; bytes: number; decoded: number }[], tag: string) => paths.filter(entry => chunks.get(tag)!.has(entry.path));
      await page.goto(origin);
      await page.waitForFunction(() => "openSheet" in window);
      const initial = await resources();
      assert.equal([...chunks.keys()].flatMap(tag => used(initial, tag)).length, 0, "The host loaded native locale data before opening a sheet");
      const active = await page.evaluate(async tag => {
        const host = window as unknown as { openSheet(tag: string): Promise<{ locale: string; bold: string; sheet: string }> };
        return host.openSheet(tag);
      }, locale);
      assert.equal(active.locale, tag.replace("-", ""));
      assert.equal(active.bold, bold);
      assert.ok(active.sheet);
      const grid = page.locator('canvas[id^="univer-sheet-main-canvas_"]');
      await grid.click({ button: "right", position: { x: 76, y: 35 } });
      const actual = page.getByRole("button", { name: copyLabel, exact: true }).filter({ visible: true });
      await actual.waitFor({ state: "visible", timeout: 5000 });
      if (locale === "ar-SA") {
        const structure = await actual.evaluate(el => {
          const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
          let node = walker.nextNode();
          while (node && node.textContent?.trim() !== "نسخ") node = walker.nextNode();
          if (!node?.textContent) throw new Error("Arabic menu has no rendered Copy text");
          const label = node.textContent, start = label.indexOf(label.trim());
          const range = document.createRange();
          range.setStart(node, start); range.setEnd(node, start + 1);
          const first = range.getBoundingClientRect();
          range.setStart(node, start + label.trim().length - 1); range.setEnd(node, start + label.trim().length);
          const last = range.getBoundingClientRect(), bounds = el.getBoundingClientRect();
          return { direction: getComputedStyle(el).direction, first: first.x, last: last.x, width: bounds.width, left: bounds.left, right: bounds.right };
        });
        console.log(JSON.stringify({ arabicMenu: structure }));
        assert.equal(structure.direction, "rtl");
        assert.ok(structure.first > structure.last && structure.left >= 0 && structure.right <= 1440);
      }
      const entries = await resources();
      const fetched = used(entries, tag);
      assert.ok(fetched.length > 0, "The selected native locale was not fetched");
      const off = [...chunks.keys()].filter(other => other !== tag).flatMap(other => used(entries, other));
      assert.deepEqual(off, [], "An unselected locale was downloaded");
      console.log(JSON.stringify({ requested: locale, selected: tag, initialLocaleBytes: 0, offLocaleBytes: 0, selectedChunks: fetched.length,
        selectedBytes: fetched.reduce((sum, item) => sum + item.bytes, 0), decodedBytes: fetched.reduce((sum, item) => sum + item.decoded, 0), nativeBoldLabel: active.bold, visibleCopy: (await actual.innerText()).trim() }));
    } finally { await page.close(); }
  }
  for (const [locale, bold] of [["de-DE", "Fett"], ["pt-BR", "Negrito"], ["ar-SA", "غامق"]]) {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    try {
      await page.addInitScript(() => performance.setResourceTimingBufferSize(8000));
      await page.goto(origin);
      await page.waitForFunction(() => "openDoc" in window);
      const active = await page.evaluate(async tag => {
        const host = window as unknown as { openDoc(tag: string): Promise<{ locale: string; bold: string; field: string }> };
        return host.openDoc(tag);
      }, locale);
      assert.deepEqual(active, { locale: locale.replace("-", ""), bold, field: "Content Control" });
      const paths = await page.evaluate(() => performance.getEntriesByType("resource").map(entry => new URL(entry.name).pathname));
      const other = [...chunks].filter(([tag]) => tag !== locale).flatMap(([, files]) => paths.filter(path => files.has(path)));
      assert.deepEqual(other, [fieldChunk], "Only the structured-field package should use another language");
      console.log(JSON.stringify({ document: locale, nativeBold: active.bold, fieldFallback: active.field, otherLanguageChunks: other.length }));
    } finally { await page.close(); }
  }
} finally {
  try { await browser?.close(); } finally {
    try { await server?.close(); } finally { await rm(out, { recursive: true, force: true }); }
  }
}
