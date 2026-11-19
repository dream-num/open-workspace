import express from "express";
import { COVER_CROP, coverUnits, routes, type CoverUnit, type ModuleStatus } from "../../../shared/api.ts";
import type { ServerModule } from "../../core/module.ts";
import { createCoverRenderer, isContentError } from "./renderer.ts";

/**
 * File covers: a picture of a file's first page, drawn from its saved content by Univer's render page
 * (pnpm build:render) in a headless browser. The page asks for one after a file was edited and left, and for
 * files whose cover is missing or older than their content.
 */
export const covers: ServerModule = {
  name: "covers",
  start({ app, config }) {
    const renderer = createCoverRenderer({ pageRoot: config.renderPage, license: config.browserLicense });

    app.post(routes.cover(":unit"), express.json({ limit: "64mb" }), async (request, response) => {
      const unit = request.params.unit as CoverUnit;
      if (!coverUnits.includes(unit)) return void response.status(404).json({ message: `No covers for ${unit} files.` });
      try {
        const image = await renderer.render(unit, request.body);
        // The part of the picture that is the cover, when the renderer could only draw more than that.
        if (image.crop) response.setHeader(COVER_CROP, [image.crop.left, image.crop.top, image.crop.width, image.crop.height].join(","));
        response.type("image/png").send(Buffer.from(image.bytes));
      } catch (error) {
        // 422: this content cannot be drawn, so asking again is pointless. 503: the renderer had trouble (it
        // timed out or lost its browser) and the next request starts a fresh one.
        response.status(isContentError(error) ? 422 : 503).json({ message: error instanceof Error ? error.message : String(error) });
      }
    });

    return {
      status: (): Promise<ModuleStatus["covers"]> => renderer.status(),
      async notes() {
        const { ready, reason } = await renderer.status();
        if (ready) return [];
        return [reason === "page" ? "File covers are off: run `pnpm build:render` once to build the render page."
          : "File covers are off: no Chrome, Chromium or Edge was found. Set UNIVER_RENDER_BROWSER to a browser executable."];
      },
      close: () => renderer.close(),
    };
  },
};
