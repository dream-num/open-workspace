import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { chromium } from "@playwright/test";
import { build, preview } from "vite";

// Compile the sheet client alone. Its production manifest names the requested locale chunks independently of their hashes.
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
  for (const tag of ["en-US", "zh-CN", "ja-JP", "zh-TW", "ko-KR", "fr-FR", "es-ES"]) assert.ok(chunks.get(tag)?.size, "No dedicated " + tag + " package chunks in the production manifest");
  server = await preview({ root, configFile: false, logLevel: "silent", build: { outDir: out }, preview: { host: "127.0.0.1", port: 0 } });
  browser = await chromium.launch({ channel: "chrome" });
  const address = server.httpServer.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  for (const [locale, tag, bold, copyLabel] of [
    ["en-US", "en-US", "Bold", "Copy"], ["zh-CN", "zh-CN", "粗体", "复制"], ["ja-JP", "ja-JP", "太字", "コピー"], ["zh-TW", "zh-TW", "粗體", "複製"],
    ["ko-KR", "ko-KR", "굵게", "복사"], ["fr-FR", "fr-FR", "Gras", "Copier"], ["es-ES", "es-ES", "Negrita", "Copiar"], ["de-DE", "en-US", "Bold", "Copy"],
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
      const entries = await resources();
      const fetched = used(entries, tag);
      assert.ok(fetched.length > 0, "The selected native locale was not fetched");
      const off = [...chunks.keys()].filter(other => other !== tag).flatMap(other => used(entries, other));
      assert.deepEqual(off, [], "An unselected locale was downloaded");
      console.log(JSON.stringify({ requested: locale, selected: tag, initialLocaleBytes: 0, offLocaleBytes: 0, selectedChunks: fetched.length,
        selectedBytes: fetched.reduce((sum, item) => sum + item.bytes, 0), decodedBytes: fetched.reduce((sum, item) => sum + item.decoded, 0), nativeBoldLabel: active.bold, visibleCopy: (await actual.innerText()).trim() }));
    } finally { await page.close(); }
  }
} finally {
  try { await browser?.close(); } finally {
    try { await server?.close(); } finally { await rm(out, { recursive: true, force: true }); }
  }
}
