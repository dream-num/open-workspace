import { readFile } from "node:fs/promises";
import type { FormCoverContent } from "@open-workspace/core/api";
import { coverHeight, coverWidth, headerHeight, paintCover } from "@open-workspace/forms-contracts/cover";
import { defaultPictureLimits, drawPicture, PictureRefused, type PictureOptions } from "./pictures.ts";

export const formCoverSchema = {
  type: "object", required: ["title", "accentColor", "backgroundColor", "questions"],
  properties: {
    title: { type: "string" }, accentColor: { type: "string" }, backgroundColor: { type: "string" },
    headerArtwork: { type: "string", pattern: "^[a-z0-9-]+$", maxLength: 128 },
    headerImageData: { type: "string", maxLength: 512 * 1024, pattern: "^data:image/(webp|png|jpeg);base64,[A-Za-z0-9+/]+=*$" },
    headerPosition: { type: "object", required: ["x", "y"], properties: {
      x: { type: "integer", minimum: 0, maximum: 100 }, y: { type: "integer", minimum: 0, maximum: 100 },
    } },
    questions: { type: "array", maxItems: 2, items: {
      type: "object", required: ["title", "type", "required"],
      properties: {
        title: { type: "string" }, type: { type: "string" }, required: { type: "boolean" },
        options: { type: "array", maxItems: 2, items: { type: "string" } }, scale: { type: "integer" },
      },
    } },
  },
};

async function headerBytes(form: FormCoverContent, limits: PictureOptions) {
  if (form.headerImageData) {
    const bytes = Buffer.from(form.headerImageData.split(",")[1], "base64");
    if (bytes.length > limits.maxBytes) return;
    // Isolate user content in the same bounded decoder as the image editor.
    try {
      const result = await drawPicture(bytes, { type: "image/png", width: 960 }, {
        ...limits, maxSide: Math.min(limits.maxSide, 1440), maxPixels: Math.min(limits.maxPixels, 1440 * 1440),
      });
      return result.bytes;
    } catch (error) {
      if (error instanceof PictureRefused) return;
      throw error;
    }
  }
  if (form.headerArtwork && /^[a-z0-9-]+$/.test(form.headerArtwork)) {
    const path = new URL(`../../modules/forms/client/headers/${form.headerArtwork}.webp`, import.meta.url);
    try {
      return await readFile(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

/** Draw only the saved form definition. This path never initializes the browser renderer. */
export async function drawFormCover(form: FormCoverContent, limits = defaultPictureLimits) {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const bytes = await headerBytes(form, limits);
  const image = bytes && await loadImage(bytes);
  const canvas = createCanvas(coverWidth * 3, coverHeight * 3);
  const ctx = canvas.getContext("2d");
  paintCover(ctx, form, canvas.width, Boolean(image));
  if (image) {
    const height = headerHeight * 3;
    const scale = Math.max(canvas.width / image.width, height / image.height);
    const w = canvas.width / scale, h = height / scale;
    const { x, y } = form.headerPosition ?? { x: 50, y: 50 };
    ctx.drawImage(image, (image.width - w) * x / 100, (image.height - h) * y / 100, w, h, 0, 0, canvas.width, height);
  }
  return canvas.encode("webp", 86);
}
