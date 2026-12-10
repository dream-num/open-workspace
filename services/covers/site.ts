import type { Browser } from "puppeteer-core";
import type { CoverImage } from "./renderer.ts";

export class SiteCoverError extends Error {}

const origin = "https://site-cover.invalid";
const homeUrl = origin + "/index.html";
const policy = "sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline' https://site-cover.invalid; img-src data: https://site-cover.invalid; font-src data: https://site-cover.invalid; form-action 'none'; base-uri 'none'; frame-src 'none'";

export async function captureSite(browser: Browser, snapshot: Record<string, unknown>, timeout: number): Promise<CoverImage> {
  // The service route validates the wire format. Only archived bytes can satisfy a request.
  const files = new Map((snapshot.files as { path: string; type: string; content: string }[]).map(file => [file.path, file]));
  if (!files.has("index.html")) throw new SiteCoverError("The Site has no home page.");
  const context = await browser.createBrowserContext();
  const deadline = setTimeout(() => { void context.close().catch(() => {}); }, timeout);
  try {
    const page = await context.newPage();
    const width = 640, height = 480;
    await page.setViewport({ width, height, deviceScaleFactor: 1.5 });
    await page.setJavaScriptEnabled(false);
    await page.setRequestInterception(true);
    let opened = false;
    page.on("request", request => {
      const respond = async () => {
        const url = new URL(request.url());
        if (url.origin !== origin || request.method() !== "GET") return request.abort();
        const file = files.get(decodeURIComponent(url.pathname.slice(1)));
        if (!file) return request.abort();
        const kind = request.resourceType();
        if (kind === "document" && !opened && url.href === homeUrl && request.frame() === page.mainFrame()) {
          opened = true;
          return request.respond({ contentType: "text/html; charset=utf-8", headers: { "Content-Security-Policy": policy }, body: Buffer.from(file.content, "base64") });
        }
        if ((kind === "stylesheet" && file.type === "text/css") || (kind === "image" && file.type.startsWith("image/")) || (kind === "font" && file.type.startsWith("font/"))) {
          return request.respond({ contentType: file.type, headers: { "Access-Control-Allow-Origin": "*" }, body: Buffer.from(file.content, "base64") });
        }
        return request.abort();
      };
      void respond().catch(() => { if (!request.isInterceptResolutionHandled()) void request.abort().catch(() => {}); });
    });
    await page.goto(homeUrl, { waitUntil: "load", timeout });
    const bytes = await page.screenshot({ type: "webp", quality: 88 });
    return { bytes, width: 960, height: 720, contentType: "image/webp" };
  } finally {
    clearTimeout(deadline);
    await context.close().catch(() => {});
  }
}
