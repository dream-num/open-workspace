import { readFile } from "node:fs/promises";
import { parentPort, workerData } from "node:worker_threads";
import { initWasm, Resvg } from "@resvg/resvg-wasm";

// Only static vector artwork reaches the renderer. Never resolve a URL or return the uploaded XML.
const { svg, width, height } = workerData as { svg: string; width: number; height: number };
const shapes = new Set(["svg", "g", "path", "circle", "ellipse", "rect", "line", "polyline", "polygon",
  "defs", "linearGradient", "radialGradient", "stop", "clipPath", "title", "desc"]);
async function render() {
  if (/<!|\bon[a-z]+\s*=|\bhref\s*=|\burl\(\s*(?!#)|@import/i.test(svg)) return;
  for (const match of svg.matchAll(/<([^!?/\s>]+)/g)) {
    if (!shapes.has(match[1])) return;
  }
  await initWasm(await readFile(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"))));
  const source = new Resvg(svg);
  const scale = Math.min(width / source.width, height / source.height);
  source.free();
  if (!Number.isFinite(scale) || scale <= 0) return;
  const target = new Resvg(svg, { fitTo: { mode: "zoom", value: scale } });
  const image = target.render();
  if (!image.pixels.some((value, index) => index % 4 === 3 && value)) return;
  return image.asPng();
}

parentPort!.postMessage(await render().catch(() => undefined));
