// File covers, drawn on the server. A cover is a picture of a file's first page: it is rendered by Univer's own
// render page in a headless browser (@univer-cli/univer-render-runtime) and captured with
// @univer-cli/unit-screenshot, the same pair univer-workspace uses for its screenshots. Univer's headless Node
// runtime has the document model but no canvas, so a real browser is what makes the picture match the editor.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createUnitScreenshot, isUnitScreenshotError, type UnitScreenshotInput } from "@univer-cli/unit-screenshot";
import { createUniverRenderRuntime, isUniverRenderError, resolveUniverRenderBrowser, type UniverPrintPdfInput } from "@univer-cli/univer-render-runtime";
// The Unit types the screenshot SDK draws are the cover units of platform/core/src/api.ts. PDF Units are not among them.
import type { CoverUnit, PrintableUnit } from "@open-workspace/core/api";
import { createPdfCoverRenderer, PdfContentError } from "./pdf.ts";
import { launch, type Browser } from "puppeteer-core";
import { captureSite, SiteCoverError } from "./site.ts";

type Runtime = Awaited<ReturnType<typeof createUniverRenderRuntime>>;
type Snapshot = Record<string, unknown>;

/** How long the browser stays up after the last cover, so a batch of covers shares one launch. */
const IDLE = 90_000;
/** A cover that takes longer than this is given up, so one stuck render cannot hold up the ones waiting behind it. */
const RENDER_TIMEOUT = 15_000;

const columnName = (index: number) => {
  let name = "";
  for (let rest = index; rest >= 0; rest = Math.floor(rest / 26) - 1) name = String.fromCharCode(65 + rest % 26) + name;
  return name;
};

interface Region { left: number; top: number; width: number; height: number }
/** One way to draw a cover: what to render, and which part of the picture to keep when not all of it. */
interface Plan { data: Snapshot; target: NonNullable<UnitScreenshotInput["target"]>; crop?: Region }

/** A sheet's logical capture frame: rendered at 1.5x HiDPI (~960x720) so cells stay razor sharp on Retina cards. */
const FRAME = { width: 640, height: 480 };
/** The base view is drawn with its table list and toolbar around the grid; the cover keeps a tighter 4:3 slice of
 *  the grid on the SDK's 1600 × 1000 stage so table columns and records remain legible on Drive cards. */
const BASE_GRID: Region = { left: 251, top: 82, width: 720, height: 540 };
/** A pageless document that is too long to draw whole is drawn as a page of this height instead. */
const LONG_PAGE = 1280;

interface Track { w?: number; h?: number; ah?: number; hd?: number }
/** How many rows or columns it takes to fill `length` pixels, from their saved sizes. */
function span(tracks: Record<number, Track> | undefined, size: (track: Track | undefined) => number, length: number, limit: number) {
  let filled = 0;
  let count = 0;
  while (count < limit && filled < length) {
    const track = tracks?.[count];
    if (!track?.hd) filled += size(track);
    count += 1;
  }
  return Math.max(1, count);
}

/**
 * What a cover shows: the top-left block of the first sheet, the first page of a document, the first slide,
 * everything on a board, the grid of a base. Plans are tried in order until one draws.
 */
/**
 * Computes a HiDPI render scale for slides so narrow or portrait decks (such as exported whiteboard PPTX files)
 * still render near 960px wide instead of upscaling into blurry thumbnails on Drive and Chat cards.
 */
function slideScale(data: Snapshot): number {
  const order = Array.isArray(data.slideOrder) ? data.slideOrder : [];
  const slides = (data.slides as Record<string, Record<string, unknown>> | undefined) ?? {};
  const first = typeof order[0] === "string" ? slides[order[0]] : undefined;
  const pageSize = (first?.pageSize ?? data.pageSize ?? data.defaultPageSize) as { width?: unknown; height?: unknown } | undefined;
  const width = typeof pageSize?.width === "number" && pageSize.width > 0 ? pageSize.width : 0;
  const height = typeof pageSize?.height === "number" && pageSize.height > 0 ? pageSize.height : 0;
  if (!width || !height) return 1;
  const needed = 960 / width;
  if (needed <= 1.05) return 1;
  const maxByPixels = Math.sqrt(8_000_000 / (width * height));
  return Math.max(1, Math.min(4, Number(Math.min(needed, maxByPixels).toFixed(2))));
}

function plans(kind: CoverUnit, data: Snapshot): Plan[] {
  if (kind === "sheet") {
    interface Sheet {
      name?: string; hidden?: number; rowCount?: number; columnCount?: number; defaultColumnWidth?: number; defaultRowHeight?: number;
      columnData?: Record<number, Track>; rowData?: Record<number, Track>;
      mergeData?: { startRow: number; startColumn: number; endColumn: number }[];
    }
    const sheets = (data.sheets ?? {}) as Record<string, Sheet>;
    const order = (data.sheetOrder ?? Object.keys(sheets)) as string[];
    const sheet = order.map((id) => sheets[id]).find((entry) => entry && !entry.hidden) ?? {};
    const columnWidth = (track?: Track) => track?.w ?? sheet.defaultColumnWidth ?? 88;
    const limit = Math.min(sheet.columnCount ?? 26, 26);
    let columns = span(sheet.columnData, columnWidth, FRAME.width, limit);
    // Keep a dashboard's merged title and the columns below it together when they fit the cover at 1x.
    const title = sheet.mergeData?.find(range => range.startRow === 0 && range.startColumn === 0);
    if (title && title.endColumn >= columns && title.endColumn < limit) {
      let width = 0;
      for (let col = 0; col <= title.endColumn; col++) {
        const track = sheet.columnData?.[col];
        if (!track?.hd) width += columnWidth(track);
      }
      if (width <= FRAME.width * 1.5) columns = title.endColumn + 1;
    }
    const rows = span(sheet.rowData, (track) => track?.ah ?? track?.h ?? sheet.defaultRowHeight ?? 24, FRAME.height, Math.min(sheet.rowCount ?? 100, 100));
    return [{ data, target: { kind: "sheet-range", range: `A1:${columnName(columns - 1)}${rows}`, scale: 1.5, ...(sheet.name ? { sheetName: sheet.name } : {}) } }];
  }
  if (kind === "doc") {
    const style = (data.documentStyle ?? {}) as { documentFlavor?: number; pageSize?: { width?: number } };
    // Paged docs render at 1.25x (~992px wide) so body typography stays sharp on Retina Drive and Chat cards;
    // pageless Smart Docs already lay out at 960px wide.
    if (style.documentFlavor !== 2) {
      return [{ data, target: { kind: "doc-pages", pages: [1], scale: 1.25 } }];
    }
    const page: Plan = { data, target: { kind: "doc-pages", pages: [1], scale: 1 } };
    const paged = { ...style, documentFlavor: 1, pageSize: { width: style.pageSize?.width ?? 960, height: LONG_PAGE } };
    return [page, { ...page, data: { ...data, documentStyle: paged } }];
  }
  if (kind === "slide") return [{ data, target: { kind: "slide-pages", pages: [1], scale: slideScale(data) } }];
  // Padding keeps the outermost shapes off the edge of the picture.
  if (kind === "board") return [{ data, target: { kind: "board-content", padding: 80 } }];
  return [{ data, target: { kind: "base-view", scale: 1 }, crop: BASE_GRID }];
}

/** A rendered cover image, and the part of it that is the cover when that is not the whole picture. */
export interface CoverImage { bytes: Uint8Array; width: number; height: number; contentType?: "image/png" | "image/webp"; crop?: Region }

/** Whether the browser and its page are still good after this error: the Unit could not be drawn as asked. */
const recoverable = (error: unknown) =>
  error instanceof PdfContentError
  || (isUnitScreenshotError(error) && error.code !== "SCREENSHOT_ABORTED")
  || (isUniverRenderError(error) && (error.code === "RENDER_FAILED" || error.code === "RENDER_TARGET_INVALID"));

/** Whether a failed cover is the file's own doing (nothing to draw, too large) and not worth asking for again. */
export const isContentError = (error: unknown) => error instanceof SiteCoverError || recoverable(error);

export function createCoverRenderer(options: { pageRoot: string; license?: string }) {
  const pageRoot = resolve(options.pageRoot);
  const pdf = createPdfCoverRenderer(getBrowser);
  let runtime: Promise<Runtime> | undefined;
  let browser: Browser | undefined;
  let idle: NodeJS.Timeout | undefined;
  // One cover at a time: the render page holds one Unit, and a queue keeps the browser's memory flat.
  let queue: Promise<unknown> = Promise.resolve();

  async function stop() {
    clearTimeout(idle);
    const current = runtime;
    runtime = undefined;
    const previous = browser;
    browser = undefined;
    await pdf.close().catch(() => {});
    await previous?.close().catch(() => {});
    await current?.then((instance) => instance.close()).catch(() => {});
  }

  async function getBrowser(): Promise<Browser> {
    if (runtime) await stop();
    if (!browser) {
      const resolved = await resolveUniverRenderBrowser();
      if (resolved.status !== "found") throw new Error("Chromium is unavailable.");
      browser = await launch({ executablePath: resolved.executablePath, headless: true, timeout: RENDER_TIMEOUT,
        args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
    }
    return browser;
  }

  async function getRuntime() {
    if (browser) await stop();
    runtime ??= createUniverRenderRuntime({ renderPageRoot: pageRoot, ...(options.license ? { license: options.license } : {}) });
    return runtime;
  }

  async function render(kind: CoverUnit | "site", data: Snapshot): Promise<CoverImage> {
    if (kind === "site") return captureSite(await getBrowser(), data, RENDER_TIMEOUT);
    const screenshot = createUnitScreenshot({ runtime: await getRuntime(), limits: { maxPages: 1, maxPixels: 12_000_000 } });
    let failure: unknown;
    for (const plan of plans(kind, data)) {
      try {
        // The snapshot arrives as JSON from the browser; the render page is what checks it.
        const result = await screenshot.capture({
          unitType: kind, unitData: plan.data, target: plan.target, signal: AbortSignal.timeout(RENDER_TIMEOUT),
        } as unknown as UnitScreenshotInput);
        const [image] = result.images;
        if (!image) throw new Error("The renderer returned no image.");
        const crop = plan.crop && {
          ...plan.crop,
          width: Math.min(plan.crop.width, image.width - plan.crop.left), height: Math.min(plan.crop.height, image.height - plan.crop.top),
        };
        return { bytes: image.bytes, width: image.width, height: image.height, ...(crop && crop.width > 0 && crop.height > 0 ? { crop } : {}) };
      } catch (error) {
        failure = error;
        // Only a picture that cannot be framed this way is worth another plan; a lost browser is not.
        if (!recoverable(error)) throw error;
      }
    }
    throw failure;
  }

  function enqueue<T>(work: () => Promise<T>) {
    const next = queue.then(async () => {
      clearTimeout(idle);
      try {
        return await work();
      } catch (error) {
        if (!isContentError(error)) await stop();
        throw error;
      } finally {
        idle = setTimeout(() => { queue = queue.then(stop, stop); }, IDLE);
        idle.unref();
      }
    });
    queue = next.catch(() => {});
    return next;
  }

  return {
    /** Whether covers can be drawn here: the render page has to be built and a Chromium browser installed. */
    async status(): Promise<{ ready: boolean; reason?: "page" | "browser" }> {
      if (!existsSync(resolve(pageRoot, "index.html"))) return { ready: false, reason: "page" };
      const browser = await resolveUniverRenderBrowser().catch(() => undefined);
      return browser?.status === "found" ? { ready: true } : { ready: false, reason: "browser" };
    },
    render(kind: CoverUnit | "site", data: Snapshot) {
      return enqueue(() => render(kind, data));
    },
    renderPdf(bytes: Uint8Array, format: "png" | "webp" = "png") {
      return enqueue(() => pdf.render(bytes, format));
    },
    printPdf(kind: PrintableUnit, data: Snapshot) {
      return enqueue(async () => {
        const instance = await getRuntime();
        const { bytes, pageCount } = await instance.printPdf({
          unitType: kind, unitData: data, signal: AbortSignal.timeout(60_000),
        } as unknown as UniverPrintPdfInput);
        if (pageCount < 1 || pageCount > 1000 || bytes.byteLength > 50 * 1024 * 1024) {
          throw new PdfContentError("The document exceeds the PDF print limits.");
        }
        return bytes;
      });
    },
    close: stop,
  };
}
