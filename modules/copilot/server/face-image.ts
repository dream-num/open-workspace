import { readFile } from "node:fs/promises";
import { agentArtworkPath, agentShapes, faceStates, type AgentShape, type FaceState } from "@open-workspace/core/agent-face";
import type { ServerContext } from "@open-workspace/server-core/module";
import { stillSvg } from "./face.ts";

async function loadRenderer() {
  const { initWasm, Resvg } = await import("@resvg/resvg-wasm");
  await initWasm(await readFile(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"))));
  return Resvg;
}

let renderer: ReturnType<typeof loadRenderer> | undefined;

/** A finite drawing vocabulary at one size. No profile or workspace lookup is needed to fetch an image. */
export function registerFaceImages(app: ServerContext["app"]) {
  const cache = new Map<string, Buffer>();
  const color = { type: "string", pattern: "^[a-f0-9]{6}$" };
  app.get<{ Params: { shape: AgentShape; color: string; eyes: string; state: FaceState } }>(agentArtworkPath + "/:shape/:color/:eyes/:state.png", {
    schema: { summary: "A static image of an agent face design", tags: ["copilot"], params: {
      type: "object", required: ["shape", "color", "eyes", "state"], properties: {
        shape: { enum: [...agentShapes] }, color, eyes: color, state: { enum: [...faceStates] },
      },
    } },
  }, async ({ params }, reply) => {
    const { shape, color, eyes, state } = params;
    const key = [shape, color, eyes, state].join("/");
    let png = cache.get(key);
    if (!png) {
      const Resvg = await (renderer ??= loadRenderer().catch(error => { renderer = undefined; throw error; }));
      const svg = stillSvg({ shape, color: "#" + color, eyes: "#" + eyes }, { label: shape, state, size: 96 });
      const source = new Resvg(svg);
      try {
        const image = source.render();
        try { png = Buffer.from(image.asPng()); } finally { image.free(); }
      } finally { source.free(); }
      if (cache.size >= 128) cache.delete(cache.keys().next().value!);
      cache.set(key, png);
    }
    return reply.header("Cache-Control", "public, max-age=31536000, immutable").header("X-Content-Type-Options", "nosniff").type("image/png").send(png);
  });
}
