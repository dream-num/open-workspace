import { readFile } from "node:fs/promises";
import { agentArtworkPath, agentShapes, faceStates, type AgentShape, type FaceState } from "@open-workspace/core/agent-face";
import type { ServerContext } from "@open-workspace/server-core/module";
import { BoundedRateLimiter, clientIpAddress, parseTrustedProxies } from "@open-workspace/server-core/transport";
import { stillSvg } from "./face.ts";

async function loadRenderer() {
  const { initWasm, Resvg } = await import("@resvg/resvg-wasm");
  await initWasm(await readFile(new URL(import.meta.resolve("@resvg/resvg-wasm/index_bg.wasm"))));
  return Resvg;
}

let renderer: ReturnType<typeof loadRenderer> | undefined;

const FACE_CACHE_MAX = 512;
const FACE_MISS_LIMIT_IP = 20;
const FACE_MISS_LIMIT_GLOBAL = 120;
const FACE_MAX_IN_FLIGHT = 4;

/** A finite drawing vocabulary at one size. Cache misses are bounded per-IP, globally and by concurrency (S3-H4). */
export function registerFaceImages(app: ServerContext["app"], trustedProxies: readonly string[] = []) {
  const cache = new Map<string, Buffer>();
  const trustedProxy = parseTrustedProxies(trustedProxies);
  const missLimiter = new BoundedRateLimiter({ windowMs: 60_000, maxBuckets: 10_000 });
  let inFlight = 0;
  const color = { type: "string", pattern: "^[a-f0-9]{6}$" };
  app.get<{ Params: { shape: AgentShape; color: string; eyes: string; state: FaceState } }>(agentArtworkPath + "/:shape/:color/:eyes/:state.png", {
    schema: { summary: "A static image of an agent face design", tags: ["copilot"], params: {
      type: "object", required: ["shape", "color", "eyes", "state"], properties: {
        shape: { enum: [...agentShapes] }, color, eyes: color, state: { enum: [...faceStates] },
      },
    } },
  }, async (request, reply) => {
    const { shape, color, eyes, state } = request.params;
    const key = [shape, color, eyes, state].join("/");
    let png = cache.get(key);
    if (png) {
      // Refresh LRU recency so active palette faces are never evicted by cold miss traffic.
      cache.delete(key);
      cache.set(key, png);
    } else {
      const ip = clientIpAddress(request.raw, trustedProxy);
      const checked = missLimiter.checkMany([
        { key: `face-miss:ip:${ip}`, limit: FACE_MISS_LIMIT_IP },
        { key: "face-miss:global", limit: FACE_MISS_LIMIT_GLOBAL },
      ]);
      if (!checked.allowed) {
        return reply
          .code(429)
          .header("Cache-Control", "no-store")
          .header("Retry-After", String(checked.retryAfterSeconds))
          .send({ code: "rate_limited", message: "Too many uncached face renders requested. Try again later." });
      }
      if (inFlight >= FACE_MAX_IN_FLIGHT) {
        return reply
          .code(503)
          .header("Cache-Control", "no-store")
          .header("Retry-After", "1")
          .send({ code: "unavailable", message: "Face renderer is busy. Try again shortly." });
      }
      inFlight += 1;
      try {
        const Resvg = await (renderer ??= loadRenderer().catch(error => { renderer = undefined; throw error; }));
        const svg = stillSvg({ shape, color: "#" + color, eyes: "#" + eyes }, { label: shape, state, size: 96 });
        const source = new Resvg(svg);
        try {
          const image = source.render();
          try { png = Buffer.from(image.asPng()); } finally { image.free(); }
        } finally { source.free(); }
      } finally {
        inFlight -= 1;
      }
      if (cache.size >= FACE_CACHE_MAX) cache.delete(cache.keys().next().value!);
      cache.set(key, png);
    }
    return reply.header("Cache-Control", "public, max-age=31536000, immutable").header("X-Content-Type-Options", "nosniff").type("image/png").send(png);
  });
}
