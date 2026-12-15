import { readFile } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import { agentArtworkPath, agentShapes, faceStates, type AgentFace, type AgentShape, type FaceState } from "@open-workspace/core/agent-face";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ServerContext } from "@open-workspace/server-core/module";
import type { BlobStorage } from "@open-workspace/server-core/storage";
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

async function renderPng(face: AgentFace, state: FaceState) {
  const Resvg = await (renderer ??= loadRenderer().catch(error => { renderer = undefined; throw error; }));
  const source = new Resvg(stillSvg(face, { label: face.shape, state, size: 96 }));
  try {
    const image = source.render();
    try { return Buffer.from(image.asPng()); } finally { image.free(); }
  } finally { source.free(); }
}

// The artwork version and appearance identify a public drawing, independently of who chose it.
const version = agentArtworkPath.split("/").at(-1);
const imageKey = (face: AgentFace, state: FaceState) =>
  `${version}-${face.shape}-${face.color.slice(1).toLowerCase()}-${face.eyes.slice(1).toLowerCase()}-${state}.png`;

async function publish(files: BlobStorage, key: string, png: Buffer) {
  const upload = await files.begin(key);
  try {
    await upload.write([png], { final: true });
    await upload.commit({ size: png.length });
  } catch (error) {
    await upload.abort().catch(() => undefined);
    // Another server may have published this same immutable picture first.
    if (error instanceof WorkspaceError && error.code === "conflict" && await files.stat(key)) return;
    throw error;
  }
}

interface Picture {
  png: Buffer;
  saved: boolean;
  saving?: Promise<void>;
}

export function createFaceImages(files?: BlobStorage, draw = renderPng) {
  const cache = new Map<string, Picture>();
  const loading = new Map<string, Promise<Picture>>();

  function cached(face: AgentFace, state: FaceState) {
    const key = imageKey(face, state);
    const picture = cache.get(key);
    if (picture) {
      cache.delete(key);
      cache.set(key, picture);
    }
    return picture;
  }

  async function read(key: string, face: AgentFace, state: FaceState): Promise<Picture> {
    if (files && state === "idle") {
      try {
        return { png: await buffer(await files.read(key)), saved: true };
      } catch (error) {
        if (!(error instanceof WorkspaceError && error.code === "not_found")) throw error;
      }
    }
    return { png: await draw(face, state), saved: false };
  }

  function load(face: AgentFace, state: FaceState) {
    const key = imageKey(face, state);
    const pending = loading.get(key);
    if (pending) return pending;
    const work = read(key, face, state).then(picture => {
      if (cache.size >= FACE_CACHE_MAX) cache.delete(cache.keys().next().value!);
      cache.set(key, picture);
      return picture;
    }).finally(() => loading.delete(key));
    loading.set(key, work);
    return work;
  }

  // Only a saved profile can add an object. Public requests and unsaved previews cannot grow the store.
  async function prepare(face: AgentFace) {
    if (!files) return;
    const picture = cached(face, "idle") ?? await load(face, "idle");
    if (picture.saved) return;
    if (picture.saving) return picture.saving;
    picture.saving = publish(files, imageKey(face, "idle"), picture.png);
    try {
      await picture.saving;
      picture.saved = true;
    } finally {
      picture.saving = undefined;
    }
  }

  return { cached, load, prepare };
}

/** A finite drawing vocabulary at one size. Cache misses are bounded per-IP, globally and by concurrency (S3-H4). */
export function registerFaceImages(app: ServerContext["app"], images: ReturnType<typeof createFaceImages>, trustedProxies: readonly string[] = []) {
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
    const face = { shape, color: "#" + color, eyes: "#" + eyes };
    let picture = images.cached(face, state);
    if (!picture) {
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
        picture = await images.load(face, state);
      } finally {
        inFlight -= 1;
      }
    }
    return reply.header("Cache-Control", "public, max-age=31536000, immutable").header("X-Content-Type-Options", "nosniff").type("image/png").send(picture.png);
  });
}
