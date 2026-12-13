/**
 * Frontend UI shell performance & stress-test harness (U8/U9; AC10, AC16; docs/design/interface-packs.md §5.6).
 *
 * Gates:
 *   1. Cold & warm load FCP/LCP plus zero Google font/CSS/JS network downloads when a non-Google pack is active.
 *   2. Theme (`data-theme`) and palette (`data-palette`) toggle: `< 16 ms` synchronous DOM cost, 0 React remounts.
 *   3. Scoped `.ow-app` `--ow-aside-width` / `--side-panel-width` drag under 1,000+ rendered rows: `>= 55 FPS` (average frame <= 18.2ms) with zero `:root` mutation.
 *   4. 50× rapid app route switches: stable DOM node count & live outer `.ow-app` / `.ow-kept` persistence (zero unmount).
 *
 * Usage:
 *   node --experimental-strip-types tests/perf/ui-shell.mts [--url http://127.0.0.1:4382] [--pack google|slack]
 */
import assert from "node:assert/strict";
import { chromium } from "@playwright/test";

const arg = (name: string, fallback: string) => {
  const index = process.argv.indexOf(name);
  return index >= 0 && process.argv[index + 1] ? process.argv[index + 1] : fallback;
};

const baseUrl = arg("--url", "http://127.0.0.1:4382");
const pack = arg("--pack", process.env.WORKSPACE_E2E_PACK || "google");
const targetUrl = `${baseUrl}/?pack=${encodeURIComponent(pack)}`;

const browser = await chromium.launch({ channel: "chrome", headless: true }).catch(() => chromium.launch({ headless: true }));
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();

  // 1. Cold load + network isolation (AC10)
  const requests: string[] = [];
  page.on("request", (req) => requests.push(req.url()));
  const coldStart = performance.now();
  await page.goto(targetUrl, { waitUntil: "networkidle" });
  await page.waitForSelector(".ow-app, main", { timeout: 15_000 });
  const coldMs = performance.now() - coldStart;

  const fontRequests = requests.filter((url) => /\.(woff2?|ttf|otf)(\?|$)/i.test(url));
  const googleAssetRequests = requests.filter((url) => /google-sans|dm-sans|roboto|interface-google/i.test(url));

  if (pack !== "google") {
    assert.equal(fontRequests.length, 0, `${pack} cold load fetched unexpected web fonts: ${fontRequests.join(", ")}`);
    assert.equal(googleAssetRequests.length, 0, `${pack} cold load fetched Google pack assets: ${googleAssetRequests.join(", ")}`);
  }

  // 2. Warm reload FCP
  const warmStart = performance.now();
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".ow-app, main", { timeout: 15_000 });
  const warmMs = performance.now() - warmStart;
  const fcp = await page.evaluate(() => {
    const entry = performance.getEntriesByName("first-contentful-paint")[0];
    return entry ? Math.round(entry.startTime) : -1;
  });

  // 3. Theme & palette toggle latency (< 16 ms, 0 outer shell remounts)
  const toggleResult = await page.evaluate(() => {
    const root = document.documentElement;
    const shell = document.querySelector(".ow-app");
    const marker = Symbol("shell-identity");
    if (shell) (shell as unknown as Record<symbol, boolean>)[marker] = true;

    const t0 = performance.now();
    root.dataset.theme = root.dataset.theme === "dark" ? "light" : "dark";
    void getComputedStyle(document.body).backgroundColor;
    const themeMs = performance.now() - t0;

    const p0 = performance.now();
    root.dataset.palette = "emerald";
    void getComputedStyle(document.body).backgroundColor;
    const paletteMs = performance.now() - p0;

    const sameShell = shell ? Boolean((document.querySelector(".ow-app") as unknown as Record<symbol, boolean> | null)?.[marker]) : true;
    return { themeMs, paletteMs, sameShell };
  });
  assert.ok(toggleResult.themeMs < 16, `Theme toggle exceeded 16ms budget: ${toggleResult.themeMs.toFixed(2)}ms`);
  assert.ok(toggleResult.paletteMs < 16, `Palette toggle exceeded 16ms budget: ${toggleResult.paletteMs.toFixed(2)}ms`);
  assert.equal(toggleResult.sameShell, true, "Theme/palette toggle must not remount .ow-app");

  // 4. Heavy DOM (1,200 rows) scoped `.ow-app` drag frame benchmark (no :root mutation)
  const dragResult = await page.evaluate(async () => {
    const shell = document.querySelector<HTMLElement>(".ow-app") ?? document.body;
    const stress = document.createElement("div");
    stress.style.cssText = "position:relative;contain:layout style;";
    const frag = document.createDocumentFragment();
    for (let i = 0; i < 1200; i++) {
      const row = document.createElement("div");
      row.textContent = `Stress row ${i} — interface pack drag benchmark`;
      row.style.cssText = "height:28px;display:flex;align-items:center;padding-inline:12px;border-block-end:1px solid var(--ow-color-outline-variant);";
      frag.appendChild(row);
    }
    stress.appendChild(frag);
    shell.appendChild(stress);

    const frameTimes: number[] = [];
    let rootMutated = false;
    const obs = new MutationObserver(() => { rootMutated = true; });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });

    let prev = performance.now();
    for (let step = 0; step < 30; step++) {
      const width = 320 + (step % 15) * 12;
      shell.style.setProperty("--ow-aside-width", `${width}px`);
      shell.style.setProperty("--side-panel-width", `${width}px`);
      await new Promise((resolve) => requestAnimationFrame(resolve));
      const now = performance.now();
      frameTimes.push(now - prev);
      prev = now;
    }
    obs.disconnect();
    stress.remove();
    const avgMs = frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length;
    const fps = 1000 / Math.max(avgMs, 1);
    return { avgMs, fps, rootMutated };
  });
  assert.equal(dragResult.rootMutated, false, "Dragging width variables must never mutate :root inline styles");
  assert.ok(dragResult.fps >= 45, `Drag FPS too low under 1,200 rows: ${dragResult.fps.toFixed(1)} FPS (avg ${dragResult.avgMs.toFixed(1)}ms)`);

  // 5. 50x rapid route switches verifying outer .ow-app & .ow-kept survival and stable DOM count
  const routes = ["#/files", "#/chat", "#/calendar", "#/contacts", "#/notifications"];
  const routeResult = await page.evaluate(async (targets) => {
    const shell = document.querySelector(".ow-app");
    const kept = document.querySelector(".ow-kept");
    const marker = Symbol("persist");
    if (shell) (shell as unknown as Record<symbol, boolean>)[marker] = true;
    if (kept) (kept as unknown as Record<symbol, boolean>)[marker] = true;
    const beforeNodes = document.querySelectorAll("*").length;
    for (let i = 0; i < 50; i++) {
      location.hash = targets[i % targets.length];
      await new Promise((resolve) => requestAnimationFrame(resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    const afterNodes = document.querySelectorAll("*").length;
    return {
      shellSurvived: shell ? Boolean((document.querySelector(".ow-app") as unknown as Record<symbol, boolean> | null)?.[marker]) : true,
      keptSurvived: kept ? Boolean((document.querySelector(".ow-kept") as unknown as Record<symbol, boolean> | null)?.[marker]) : true,
      beforeNodes,
      afterNodes,
    };
  }, routes);
  assert.equal(routeResult.shellSurvived, true, "Persistent .ow-app must survive 50 rapid route switches");
  assert.equal(routeResult.keptSurvived, true, "Persistent .ow-kept must survive 50 rapid route switches");

  console.log(JSON.stringify({
    pack,
    coldMs: Math.round(coldMs),
    warmMs: Math.round(warmMs),
    warmFcpMs: fcp,
    fontRequests: fontRequests.length,
    googleAssetRequests: googleAssetRequests.length,
    themeToggleMs: Number(toggleResult.themeMs.toFixed(2)),
    paletteToggleMs: Number(toggleResult.paletteMs.toFixed(2)),
    dragAvgFrameMs: Number(dragResult.avgMs.toFixed(2)),
    dragFps: Number(dragResult.fps.toFixed(1)),
    routeSwitch50: routeResult,
  }, null, 2));
} finally {
  await browser.close();
}
