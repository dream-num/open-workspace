import fastify from "fastify";
import { COVER_CROP, coverServiceRoutes, coverUnits } from "@open-workspace/core/api";
import { createCoverRenderer, isContentError } from "./renderer.ts";

export function serveCovers(options: { pageRoot: string; license?: string }) {
  const renderer = createCoverRenderer(options);
  const app = fastify({ bodyLimit: 64 * 1024 * 1024 });
  app.addContentTypeParser(["application/pdf", "application/octet-stream"], { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });
  let pending = 0;
  app.get("/" + coverServiceRoutes.ready, async (_request, reply) => {
    const state = await renderer.status();
    return reply.code(state.ready ? 200 : 503).send(state);
  });
  for (const unit of coverUnits) {
    app.post<{ Body: Record<string, unknown> }>("/" + coverServiceRoutes.render(unit), {
      schema: { body: { type: "object", additionalProperties: true } },
    }, async (request, reply) => {
      if (pending >= 2) return reply.code(429).header("retry-after", "1").send({ message: "The cover renderer is busy." });
      pending++;
      try {
        const image = await renderer.render(unit, request.body);
        if (image.crop) {
          const { left, top, width, height } = image.crop;
          reply.header(COVER_CROP, [left, top, width, height].join(","));
        }
        return reply.type("image/png").header("cache-control", "no-store").send(Buffer.from(image.bytes));
      } catch (error) {
        return reply.code(isContentError(error) ? 422 : 503).send({ message: "The cover could not be drawn." });
      } finally { pending--; }
    });
  }
  app.post<{ Body: Buffer }>("/" + coverServiceRoutes.renderPdf, async (request, reply) => {
    if (!Buffer.isBuffer(request.body) || !request.body.byteLength) {
      return reply.code(422).send({ message: "Expected PDF bytes." });
    }
    if (pending >= 2) return reply.code(429).header("retry-after", "1").send({ message: "The cover renderer is busy." });
    pending++;
    const accept = String(request.headers.accept ?? "").toLowerCase();
    const format = accept.includes("image/webp") ? "webp" : "png";
    try {
      const image = await renderer.renderPdf(request.body, format);
      return reply.type(image.contentType ?? "image/png").header("cache-control", "no-store").send(Buffer.from(image.bytes));
    } catch (error) {
      return reply.code(isContentError(error) ? 422 : 503).send({ message: "The PDF cover could not be drawn." });
    } finally { pending--; }
  });
  app.addHook("onClose", () => renderer.close());
  return app;
}
