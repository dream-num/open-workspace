// First-page PDF cover renderer (DS2): renders page 1 of a PDF onto a canvas inside the resolved headless browser
// (`chrome-headless-shell`, Chromium, Chrome or Edge) using pdfjs-dist, offline with full CMap and standard font
// support. Works identically in `chrome-headless-shell`, which lacks Chrome's built-in PDF viewer extension.
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, extname, resolve, sep } from "node:path";
import type { AddressInfo } from "node:net";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { resolveUniverRenderBrowser } from "@univer-cli/univer-render-runtime";

const IDLE = 90_000;
const RENDER_TIMEOUT = 15_000;
const TARGET_WIDTH = 960;
const MAX_HEIGHT = 1440;

const require = createRequire(import.meta.url);
const pdfjsRoot = dirname(require.resolve("pdfjs-dist/package.json"));

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".bcmap": "application/octet-stream",
  ".pfb": "application/octet-stream",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".wasm": "application/wasm",
  ".icc": "application/octet-stream",
};

const HARNESS_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:#fff;}</style></head>
<body>
<canvas id="c"></canvas>
<script type="module">
import * as pdfjsLib from "/build/pdf.min.mjs";
pdfjsLib.GlobalWorkerOptions.workerSrc = "/build/pdf.worker.min.mjs";

window.renderPdfPage = async (base64, targetWidth, maxHeight, mimeType, quality) => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  const task = pdfjsLib.getDocument({
    data: bytes,
    cMapUrl: "/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "/standard_fonts/",
    wasmUrl: "/wasm/",
    isEvalSupported: false,
    useSystemFonts: true,
  });
  const doc = await task.promise;
  try {
    if (!doc.numPages) throw new Error("EMPTY_PDF");
    const page = await doc.getPage(1);
    const base = page.getViewport({ scale: 1 });
    if (!base.width || !base.height) throw new Error("EMPTY_PAGE");
    const scale = Math.min(2, targetWidth / base.width);
    const viewport = page.getViewport({ scale });
    const width = Math.max(1, Math.round(viewport.width));
    const height = Math.max(1, Math.min(maxHeight, Math.round(viewport.height)));
    const canvas = document.getElementById("c");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, width, height);
    await page.render({ canvasContext: context, viewport }).promise;
    const dataUrl = mimeType === "image/webp" ? canvas.toDataURL("image/webp", quality) : canvas.toDataURL("image/png");
    page.cleanup();
    return { width, height, dataUrl };
  } finally {
    await doc?.destroy?.();
    await task?.destroy?.();
  }
};
window.__pdfHarnessReady = true;
</script>
</body>
</html>`;

export class PdfContentError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PdfContentError";
  }
}

function startStaticServer(): Promise<{ server: Server; origin: string }> {
  return new Promise((resolveServer, rejectServer) => {
    const server = createServer(async (req, res) => {
      try {
        const pathname = decodeURIComponent((req.url ?? "/").split("?")[0]);
        if (pathname === "/" || pathname === "/index.html") {
          res.writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'self' blob:; img-src 'self' data: blob:; connect-src 'self';",
          });
          res.end(HARNESS_HTML);
          return;
        }
        const safe = resolve(pdfjsRoot, pathname.replace(/^\/+/, ""));
        if (!safe.startsWith(pdfjsRoot + sep)) {
          res.writeHead(403).end();
          return;
        }
        const allowed = ["build", "cmaps", "standard_fonts", "wasm", "iccs"].some((dir) => safe.startsWith(resolve(pdfjsRoot, dir) + sep));
        if (!allowed) {
          res.writeHead(404).end();
          return;
        }
        const body = await readFile(safe);
        res.writeHead(200, { "content-type": MIME[extname(safe).toLowerCase()] ?? "application/octet-stream", "cache-control": "public, max-age=3600" });
        res.end(body);
      } catch {
        res.writeHead(404).end();
      }
    });
    server.once("error", rejectServer);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolveServer({ server, origin: `http://127.0.0.1:${address.port}` });
    });
  });
}

export function createPdfCoverRenderer() {
  let session: Promise<{ server: Server; browser: Browser; page: Page }> | undefined;
  let idle: NodeJS.Timeout | undefined;
  let active = 0;

  async function stop() {
    clearTimeout(idle);
    idle = undefined;
    const current = session;
    session = undefined;
    if (!current) return;
    await current.then(async ({ server, browser }) => {
      await browser.close().catch(() => {});
      server.closeAllConnections?.();
      await new Promise<void>((done) => server.close(() => done()));
    }).catch(() => {});
  }

  async function ensureSession() {
    const resolved = await resolveUniverRenderBrowser();
    if (resolved.status !== "found") throw new Error("No Chromium browser found for PDF cover rendering.");
    const { server, origin } = await startStaticServer();
    try {
      const browser = await puppeteer.launch({
        executablePath: resolved.executablePath,
        headless: true,
        args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
      });
      try {
        const page = await browser.newPage();
        await page.setViewport({ width: TARGET_WIDTH, height: MAX_HEIGHT, deviceScaleFactor: 1 });
        // Block any non-loopback network requests so untrusted PDFs cannot phone home.
        await page.setRequestInterception(true);
        page.on("request", (request) => {
          const url = request.url();
          let sameOrigin = false;
          try { sameOrigin = new URL(url).origin === origin; } catch { sameOrigin = false; }
          if (sameOrigin || url.startsWith("data:") || url.startsWith("blob:")) {
            void request.continue();
          } else {
            void request.abort();
          }
        });
        await page.goto(`${origin}/index.html`, { waitUntil: "domcontentloaded", timeout: RENDER_TIMEOUT });
        await page.waitForFunction(() => (window as unknown as { __pdfHarnessReady?: boolean }).__pdfHarnessReady === true, { timeout: RENDER_TIMEOUT });
        return { server, browser, page };
      } catch (error) {
        await browser.close().catch(() => {});
        throw error;
      }
    } catch (error) {
      await new Promise<void>((done) => server.close(() => done()));
      throw error;
    }
  }

  async function render(bytes: Uint8Array, format: "png" | "webp" = "png"): Promise<{ bytes: Uint8Array; width: number; height: number; contentType: "image/png" | "image/webp" }> {
    if (!bytes.byteLength) throw new PdfContentError("The PDF is empty.");
    active++;
    clearTimeout(idle);
    session ??= ensureSession();
    try {
      const { page } = await session;
      const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      const mimeType: "image/png" | "image/webp" = format === "webp" ? "image/webp" : "image/png";
      let renderTimer: NodeJS.Timeout | undefined;
      const timer = new Promise<never>((_, reject) => {
        renderTimer = setTimeout(() => reject(new Error("PDF cover render timed out.")), RENDER_TIMEOUT);
        renderTimer.unref();
      });
      const rendered = await Promise.race([
        page.evaluate(async (payload, width, height, mime, quality) => {
          const fn = (window as unknown as { renderPdfPage: (b: string, w: number, h: number, m: string, q: number) => Promise<{ width: number; height: number; dataUrl: string }> }).renderPdfPage;
          return fn(payload, width, height, mime, quality);
        }, base64, TARGET_WIDTH, MAX_HEIGHT, mimeType, 0.86),
        timer,
      ]).finally(() => clearTimeout(renderTimer));
      const actualMime: "image/png" | "image/webp" = rendered?.dataUrl?.startsWith("data:image/webp;base64,") ? "image/webp" : "image/png";
      const prefix = `data:${actualMime};base64,`;
      if (!rendered?.dataUrl?.startsWith(prefix)) throw new PdfContentError("The PDF produced no image.");
      return { bytes: Buffer.from(rendered.dataUrl.slice(prefix.length), "base64"), width: rendered.width, height: rendered.height, contentType: actualMime };
    } catch (error) {
      if (error instanceof PdfContentError) throw error;
      const message = error instanceof Error ? error.message : String(error);
      if (/InvalidPDFException|PasswordException|MissingPDFException|FormatError|EMPTY_PDF|EMPTY_PAGE/i.test(message)) {
        throw new PdfContentError(message, { cause: error });
      }
      await stop();
      throw error;
    } finally {
      active--;
      clearTimeout(idle);
      if (active === 0) {
        idle = setTimeout(() => { if (active === 0) void stop(); }, IDLE);
        idle.unref();
      }
    }
  }

  return { render, close: stop };
}
