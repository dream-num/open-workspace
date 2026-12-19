import fastify from "fastify";
import { COVER_CROP, coverServiceRoutes, coverUnits, printableUnits, type FormCoverContent } from "@open-workspace/core/api";
import { drawFormCover, formCoverSchema } from "./form.ts";
import { servePictures, type PictureOptions } from "./pictures.ts";
import { createCoverRenderer, isContentError } from "./renderer.ts";

/** Parses an HTTP Accept header to decide whether WebP is preferred over PNG (respecting q=0). */
function prefersWebp(acceptHeader: string | undefined): boolean {
  if (!acceptHeader) return false;
  let webpQ = -1;
  let pngQ = -1;
  for (const part of acceptHeader.toLowerCase().split(",")) {
    const [rawType, ...params] = part.trim().split(";");
    const type = rawType?.trim();
    if (type !== "image/webp" && type !== "image/png") continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.trim().split("=");
      if (k?.trim() === "q") {
        const parsed = Number(v);
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
      }
    }
    if (type === "image/webp") webpQ = Math.max(webpQ, q);
    if (type === "image/png") pngQ = Math.max(pngQ, q);
  }
  return webpQ > 0 && webpQ >= (pngQ >= 0 ? pngQ : 0);
}

export function serveCovers(options: { pageRoot: string; license?: string; pictures?: PictureOptions }) {
  const renderer = createCoverRenderer(options);
  const app = fastify({ bodyLimit: 64 * 1024 * 1024 });
  app.addContentTypeParser(["application/pdf", "application/octet-stream"], { parseAs: "buffer" }, (_request, body, done) => {
    done(null, body);
  });
  let pending = 0;
  app.get("/health/live", async () => ({ live: true }));
  app.get("/" + coverServiceRoutes.ready, async (_request, reply) => {
    const state = await renderer.status();
    return reply.code(state.ready ? 200 : 503).send(state);
  });
  for (const unit of [...coverUnits, "site"] as const) {
    app.post<{ Body: Record<string, unknown> }>("/" + coverServiceRoutes.render(unit), {
      schema: { body: unit === "site" ? {
        type: "object", required: ["files"], properties: { files: { type: "array", minItems: 1, maxItems: 512, items: {
          type: "object", required: ["path", "type", "content"], properties: {
            path: { type: "string", maxLength: 512 }, type: { type: "string", maxLength: 128 }, content: { type: "string" },
          },
        } } },
      } : { type: "object", additionalProperties: true } },
    }, async (request, reply) => {
      if (pending >= 2) return reply.code(429).header("retry-after", "1").send({ message: "The cover renderer is busy." });
      pending++;
      try {
        const image = await renderer.render(unit, request.body);
        if (image.crop) {
          const { left, top, width, height } = image.crop;
          reply.header(COVER_CROP, [left, top, width, height].join(","));
        }
        return reply.type(image.contentType ?? "image/png").header("cache-control", "no-store").send(Buffer.from(image.bytes));
      } catch (error) {
        return reply.code(isContentError(error) ? 422 : 503).send({ message: "The cover could not be drawn." });
      } finally { pending--; }
    });
  }
  app.post<{ Body: FormCoverContent }>("/" + coverServiceRoutes.render("form"), {
    bodyLimit: (512 + 64) * 1024, schema: { body: formCoverSchema },
  }, async (request, reply) => {
    if (pending >= 2) return reply.code(429).header("retry-after", "1").send({ message: "The cover renderer is busy." });
    pending++;
    try {
      const image = await drawFormCover(request.body, options.pictures);
      return reply.type("image/webp").header("cache-control", "no-store").send(image);
    } finally { pending--; }
  });
  app.post<{ Body: Buffer }>("/" + coverServiceRoutes.renderPdf, async (request, reply) => {
    if (!Buffer.isBuffer(request.body) || !request.body.byteLength) {
      return reply.code(422).send({ message: "Expected PDF bytes." });
    }
    if (pending >= 2) return reply.code(429).header("retry-after", "1").send({ message: "The cover renderer is busy." });
    pending++;
    const format = prefersWebp(typeof request.headers.accept === "string" ? request.headers.accept : undefined) ? "webp" : "png";
    try {
      const image = await renderer.renderPdf(request.body, format);
      return reply.type(image.contentType ?? "image/png").header("cache-control", "no-store").send(Buffer.from(image.bytes));
    } catch (error) {
      return reply.code(isContentError(error) ? 422 : 503).send({ message: "The PDF cover could not be drawn." });
    } finally { pending--; }
  });
  for (const unit of printableUnits) {
    app.post<{ Body: Record<string, unknown> }>("/" + coverServiceRoutes.printPdf(unit), {
      schema: { body: { type: "object", required: ["id"], properties: { id: { type: "string", minLength: 1 } } } },
    }, async (request, reply) => {
      if (pending >= 2) return reply.code(429).header("retry-after", "1").send({ message: "The renderer is busy." });
      pending++;
      try {
        const bytes = await renderer.printPdf(unit, request.body);
        return reply.type("application/pdf").header("cache-control", "no-store").send(Buffer.from(bytes));
      } catch (error) {
        return reply.code(isContentError(error) ? 422 : 503).send({ message: "The document could not be printed." });
      } finally { pending--; }
    });
  }
  servePictures(app, options.pictures);
  app.addHook("onClose", () => renderer.close());
  return app;
}
