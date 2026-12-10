// File covers, drawn on the server. A cover is a picture of a file's first page: it is rendered by Univer's own
// render page in a headless browser (@univer-cli/univer-render-runtime) and captured with
// @univer-cli/unit-screenshot, the same pair univer-workspace uses for its screenshots. Univer's headless Node
// runtime has the document model but no canvas, so a real browser is what makes the picture match the editor.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { createUnitScreenshot, isUnitScreenshotError, type UnitScreenshotInput } from "@univer-cli/unit-screenshot";
import { createUniverRenderRuntime, isUniverRenderError, resolveUniverRenderBrowser } from "@univer-cli/univer-render-runtime";
// The Unit types the screenshot SDK draws are the cover units of platform/core/src/api.ts. PDF Units are not among them.
import type { CoverUnit } from "@open-workspace/core/api";
import { createPdfCoverRenderer, PdfContentError } from "./pdf.ts";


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

/** A sheet's cover is about this much of it at full size: what the stored cover holds without scaling. */
const FRAME = { width: 640, height: 480 };
/** The base view is drawn with its table list and toolbar around the grid; the cover keeps the grid. These are
 *  their sizes on the SDK's render page, which lays the view out on a 1600 × 1000 stage. */
const BASE_GRID: Region = { left: 251, top: 82, width: 960, height: 720 };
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
function plans(kind: CoverUnit, data: Snapshot): Plan[] {
  if (kind === "sheet") {
    interface Sheet {
      name?: string; hidden?: number; rowCount?: number; columnCount?: number; defaultColumnWidth?: number; defaultRowHeight?: number;
      columnData?: Record<number, Track>; rowData?: Record<number, Track>;
    }
    const sheets = (data.sheets ?? {}) as Record<string, Sheet>;
    const order = (data.sheetOrder ?? Object.keys(sheets)) as string[];
    const sheet = order.map((id) => sheets[id]).find((entry) => entry && !entry.hidden) ?? {};
    const columns = span(sheet.columnData, (track) => track?.w ?? sheet.defaultColumnWidth ?? 88, FRAME.width, Math.min(sheet.columnCount ?? 26, 26));
    const rows = span(sheet.rowData, (track) => track?.ah ?? track?.h ?? sheet.defaultRowHeight ?? 24, FRAME.height, Math.min(sheet.rowCount ?? 100, 100));
    return [{ data, target: { kind: "sheet-range", range: `A1:${columnName(columns - 1)}${rows}`, scale: 1, ...(sheet.name ? { sheetName: sheet.name } : {}) } }];
  }
  if (kind === "doc") {
    const page: Plan = { data, target: { kind: "doc-pages", pages: [1], scale: 1 } };
    const style = (data.documentStyle ?? {}) as { documentFlavor?: number; pageSize?: { width?: number } };
    // A pageless document is one page as tall as its text, and the renderer stops at 8192 px. A longer one is
    // drawn again with page breaks, which makes its first page the cover.
    if (style.documentFlavor !== 2) return [page];
    const paged = { ...style, documentFlavor: 1, pageSize: { width: style.pageSize?.width ?? 960, height: LONG_PAGE } };
    return [page, { ...page, data: { ...data, documentStyle: paged } }];
  }
  if (kind === "slide") return [{ data, target: { kind: "slide-pages", pages: [1], scale: 1 } }];
  // Padding keeps the outermost shapes off the edge of the picture.
  if (kind === "board") return [{ data, target: { kind: "board-content", padding: 80 } }];
  return [{ data, target: { kind: "base-view", scale: 1 }, crop: BASE_GRID }];
}

/** A PNG, and the part of it that is the cover when that is not the whole picture. */
export interface CoverImage { bytes: Uint8Array; width: number; height: number; crop?: Region }

/** Whether the browser and its page are still good after this error: the Unit could not be drawn as asked. */
const recoverable = (error: unknown) =>
  error instanceof PdfContentError
  || (isUnitScreenshotError(error) && error.code !== "SCREENSHOT_ABORTED")
  || (isUniverRenderError(error) && (error.code === "RENDER_FAILED" || error.code === "RENDER_TARGET_INVALID"));

/** Whether a failed cover is the file's own doing (nothing to draw, too large) and not worth asking for again. */
export const isContentError = recoverable;

export function createCoverRenderer(options: { pageRoot: string; license?: string }) {
  const pageRoot = resolve(options.pageRoot);
  const pdf = createPdfCoverRenderer();
  let runtime: Promise<Runtime> | undefined;
  let idle: NodeJS.Timeout | undefined;
  // One cover at a time: the render page holds one Unit, and a queue keeps the browser's memory flat.
  let queue: Promise<unknown> = Promise.resolve();

  async function stop() {
    clearTimeout(idle);
    const current = runtime;
    runtime = undefined;
    await Promise.all([
      current?.then((instance) => instance.close()).catch(() => {}),
      pdf.close().catch(() => {}),
    ]);
  }

  async function render(kind: CoverUnit, data: Snapshot): Promise<CoverImage> {
    clearTimeout(idle);
    runtime ??= createUniverRenderRuntime({ renderPageRoot: pageRoot, ...(options.license ? { license: options.license } : {}) });
    try {
      const screenshot = createUnitScreenshot({ runtime: await runtime, limits: { maxPages: 1, maxPixels: 12_000_000 } });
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
    } catch (error) {
      // A page that could not draw one Unit is still good for the next. Anything else, such as a browser that
      // went away or a render that timed out, starts the next cover with a fresh browser.
      if (!recoverable(error)) await stop();
      throw error;
    } finally {
      clearTimeout(idle);
      // The browser closes in its turn, like a cover: a request that arrives while it is closing must not start
      // the next browser on top of it.
      idle = setTimeout(() => { queue = queue.then(stop, stop); }, IDLE);
      idle.unref();
    }
  }

  return {
    /** Whether covers can be drawn here: the render page has to be built and a Chromium browser installed. */
    async status(): Promise<{ ready: boolean; reason?: "page" | "browser" }> {
      if (!existsSync(resolve(pageRoot, "index.html"))) return { ready: false, reason: "page" };
      const browser = await resolveUniverRenderBrowser().catch(() => undefined);
      return browser?.status === "found" ? { ready: true } : { ready: false, reason: "browser" };
    },
    render(kind: CoverUnit, data: Snapshot) {
      const next = queue.then(() => render(kind, data));
      queue = next.catch(() => {});
      return next;
    },
    renderPdf(bytes: Uint8Array): Promise<CoverImage> {
      const next = queue.then(() => pdf.render(bytes));
      queue = next.catch(() => {});
      return next;
    },
    close: stop,
  };
}
