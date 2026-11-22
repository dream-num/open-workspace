import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { coverUnits, createCoverRenderer, isContentError, type CoverUnit } from "./renderer.ts";

/*
 * The covers service: the headless Chromium that draws file covers, apart from the workspace (decision 0016). The
 * workspace server reaches it by its address and hands it a file's saved content; it answers a PNG of the first page.
 *
 *   GET  /health          whether covers can be drawn here: { ready, reason } with reason "page" or "browser"
 *   POST /covers/:unit    the snapshot as JSON; answers image/png, with X-Cover-Crop when only part of it is the cover
 *
 * One cover is drawn at a time, as the render page holds one document; past `maxWaiting` covers waiting, a request is
 * refused with 503 and Retry-After rather than slowing everyone. The workspace's Univer license for the page comes in
 * the Univer-License header: it is the license every browser of the workspace receives with its page. A deployment
 * that sets a token has every request but /health show it as a bearer token.
 */

export interface CoversServiceOptions {
  /** The built render page: the workspace's `pnpm build:render`, its dist-render folder. */
  renderPage: string;
  /** The bearer token requests must show, when the deployment sets one. */
  token?: string;
  /** How many covers may wait their turn before more are refused. */
  maxWaiting?: number;
  /** The largest snapshot taken, in bytes. */
  maxBytes?: number;
}

/** The header that gives the part of the picture that is the cover, as the workspace's page reads it. */
export const COVER_CROP = "X-Cover-Crop";
/** How long a refused request is told to wait before it asks again, in seconds. */
const RETRY_AFTER = 5;

function send(response: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
  response.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

async function body(request: IncomingMessage, limit: number) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > limit) return undefined;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const same = (given: string, expected: string) => {
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left, right);
};

export function createCoversService(options: CoversServiceOptions) {
  const maxWaiting = options.maxWaiting ?? 32;
  const maxBytes = options.maxBytes ?? 64 * 1024 * 1024;
  // One renderer, and so one browser, for each license the workspace hands over: in practice one.
  const renderers = new Map<string, ReturnType<typeof createCoverRenderer>>();
  const rendererFor = (license: string) => {
    let renderer = renderers.get(license);
    if (!renderer) renderers.set(license, renderer = createCoverRenderer({ pageRoot: options.renderPage, ...(license ? { license } : {}) }));
    return renderer;
  };
  let waiting = 0;

  async function handle(request: IncomingMessage, response: ServerResponse) {
    const url = new URL(request.url ?? "/", "http://covers");
    if (request.method === "GET" && url.pathname === "/health") return send(response, 200, await rendererFor("").status());
    if (options.token && !same(request.headers.authorization ?? "", `Bearer ${options.token}`)) {
      return send(response, 401, { message: "Show the covers service's token as a bearer token." });
    }
    const match = /^\/covers\/([a-z]+)$/.exec(url.pathname);
    if (request.method !== "POST" || !match) return send(response, 404, { message: "The covers service answers GET /health and POST /covers/:unit." });
    const unit = match[1] as CoverUnit;
    if (!coverUnits.includes(unit)) return send(response, 422, { message: `A cover is drawn of ${coverUnits.join(", ")}.` });
    if (waiting >= maxWaiting) return send(response, 503, { message: "The covers service is busy. Ask again in a few seconds." }, { "Retry-After": String(RETRY_AFTER) });
    const text = await body(request, maxBytes);
    if (text === undefined) return send(response, 413, { message: `The content is larger than ${Math.round(maxBytes / 1048576)} MB, the most a cover is drawn of.` });
    let content: Record<string, unknown>;
    try {
      content = JSON.parse(text) as Record<string, unknown>;
      if (!content || typeof content !== "object" || Array.isArray(content)) throw new Error();
    } catch {
      return send(response, 422, { message: "The content is a Univer snapshot, as JSON." });
    }
    const license = typeof request.headers["univer-license"] === "string" ? request.headers["univer-license"] : "";
    waiting += 1;
    try {
      const image = await rendererFor(license).render(unit, content);
      const headers: Record<string, string> = { "Content-Type": "image/png" };
      if (image.crop) headers[COVER_CROP] = [image.crop.left, image.crop.top, image.crop.width, image.crop.height].join(",");
      response.writeHead(200, headers).end(Buffer.from(image.bytes));
    } catch (error) {
      // 422: this content cannot be drawn, so asking again is pointless. 503: the renderer had trouble (it timed out or
      // lost its browser) and the next request starts a fresh one.
      const message = error instanceof Error ? error.message : String(error);
      if (isContentError(error)) send(response, 422, { message });
      else send(response, 503, { message }, { "Retry-After": String(RETRY_AFTER) });
    } finally {
      waiting -= 1;
    }
  }

  const server: Server = createServer((request, response) => {
    handle(request, response).catch((error: unknown) => {
      if (!response.headersSent) send(response, 500, { message: error instanceof Error ? error.message : String(error) });
      else response.destroy();
    });
  });
  return {
    server,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Promise.all([...renderers.values()].map((renderer) => renderer.close()));
    },
  };
}
