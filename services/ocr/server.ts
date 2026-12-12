import { createServer } from "node:http";
import type { Tier } from "./models.ts";
import type { recognizer } from "./recognize.ts";

const formats = new Map([["image/png", "png"], ["image/jpeg", "jpg"], ["image/bmp", "bmp"], ["application/pdf", "pdf"]]);

export function serveOcr(installed: readonly Tier[], recognize: ReturnType<typeof recognizer>) {
  let busy = false;
  return createServer(async (request, response) => {
    const reply = (status: number, body: object = {}) => {
      response.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }).end(JSON.stringify(body));
    };
    const tier = installed.find(name => request.url === "/ocr/" + name);
    if (request.headers.origin || request.headers["x-workspace-ocr"] !== "1") return reply(403);
    if (!tier) return reply(404);
    if (request.method === "GET") return reply(200, { tier });
    if (request.method !== "POST") return reply(405);
    const format = formats.get(request.headers["content-type"] ?? "");
    if (!format) return reply(415);
    const pages = String(request.headers["x-ocr-pages"]).split(",").map(Number);
    const count = Number(request.headers["x-ocr-page-count"]);
    if (!Number.isSafeInteger(count) || count < 1 || (format !== "pdf" && count !== 1) ||
      pages.some((page, i) => !Number.isSafeInteger(page) || page < 1 || page > count || page <= pages[i - 1])) return reply(400);
    const size = Number(request.headers["content-length"]);
    if (!Number.isSafeInteger(size) || size < 1 || size > 128 * 1024 * 1024) return reply(413);
    // The workspace worker owns the durable queue. Keep a single CPU job in this service.
    if (busy) return reply(429);
    busy = true;
    const controller = new AbortController();
    response.on("close", () => controller.abort());
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(29_000)]);
    const interrupt = () => { if (!request.complete) request.destroy(); };
    signal.addEventListener("abort", interrupt, { once: true });
    try {
      const parts: Buffer[] = [];
      for await (const part of request) parts.push(part);
      signal.throwIfAborted();
      const result = await recognize(tier, Buffer.concat(parts), format, pages, count, signal);
      reply(200, { tier, pages: result });
    } catch {
      // Diagnostics from the engine can contain paths or fragments of private text.
      if (!response.destroyed) reply(503);
    } finally {
      signal.removeEventListener("abort", interrupt);
      busy = false;
    }
  });
}
