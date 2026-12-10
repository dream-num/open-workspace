import { arrowHead, keptRect, mosaicBlock, pixelate, type Annotation, type Shape, type Size } from "./model.ts";

/*
 * Painting an annotation (CHAT-164). The picture is drawn first and every shape after it in the order it was made,
 * so a mosaic also covers what was drawn under it before. A mosaic is painted into the pixels themselves: the file
 * that leaves holds the averaged blocks and nothing of what they replaced.
 */

type Context = CanvasRenderingContext2D;

export function paintShape(context: Context, shape: Shape, picture: Size) {
  context.save();
  context.lineCap = "round";
  context.lineJoin = "round";
  if (shape.kind === "mosaic") {
    const { x, y, width, height } = shape.rect;
    if (width > 0 && height > 0) {
      const pixels = context.getImageData(x, y, width, height);
      pixelate(pixels.data, width, height, mosaicBlock(picture));
      context.putImageData(pixels, x, y);
    }
  } else if (shape.kind === "text") {
    context.fillStyle = shape.color;
    context.font = `500 ${shape.size}px "Google Sans", Roboto, "Noto Sans SC", system-ui, sans-serif`;
    context.textBaseline = "top";
    shape.text.split("\n").forEach((line, index) => context.fillText(line, shape.at.x, shape.at.y + index * shape.size * 1.25));
  } else {
    context.strokeStyle = shape.color;
    context.fillStyle = shape.color;
    context.lineWidth = shape.width;
    if (shape.kind === "rectangle") {
      context.strokeRect(shape.rect.x, shape.rect.y, shape.rect.width, shape.rect.height);
    } else if (shape.kind === "arrow") {
      const [tip, left, right] = arrowHead(shape.from, shape.to, shape.width);
      // The line stops inside the head, so that a wide line does not blunt the tip.
      const neck = { x: (left.x + right.x) / 2, y: (left.y + right.y) / 2 };
      context.beginPath();
      context.moveTo(shape.from.x, shape.from.y);
      context.lineTo(neck.x, neck.y);
      context.stroke();
      context.beginPath();
      context.moveTo(tip.x, tip.y);
      context.lineTo(left.x, left.y);
      context.lineTo(right.x, right.y);
      context.closePath();
      context.fill();
    } else {
      const [first, ...rest] = shape.points;
      if (first) {
        context.beginPath();
        context.moveTo(first.x, first.y);
        for (const point of rest) context.lineTo(point.x, point.y);
        if (!rest.length) context.lineTo(first.x + 0.01, first.y);
        context.stroke();
      }
    }
  }
  context.restore();
}

export function paintAnnotation(context: Context, base: CanvasImageSource, picture: Size, annotation: Annotation) {
  context.clearRect(0, 0, picture.width, picture.height);
  context.drawImage(base, 0, 0, picture.width, picture.height);
  for (const shape of annotation.shapes) paintShape(context, shape, picture);
}

/** The finished picture as a PNG: everything painted at the picture's own size, then cut to the crop. */
export function exportPng(base: CanvasImageSource, picture: Size, annotation: Annotation): Promise<Blob> {
  const full = document.createElement("canvas");
  full.width = picture.width;
  full.height = picture.height;
  paintAnnotation(full.getContext("2d", { willReadFrequently: true })!, base, picture, annotation);
  const kept = keptRect(annotation, picture);
  const out = document.createElement("canvas");
  out.width = kept.width;
  out.height = kept.height;
  out.getContext("2d")!.drawImage(full, kept.x, kept.y, kept.width, kept.height, 0, 0, kept.width, kept.height);
  return new Promise((resolve, reject) => out.toBlob((blob) => blob ? resolve(blob) : reject(new Error("The picture could not be written.")), "image/png"));
}
