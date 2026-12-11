import { execFile, spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import {
  MAX_PIXELS, MAX_SIDE, PICTURE_ORDER, PICTURE_SOURCE_SIZE, pictureRoutes,
  type PictureOrder, type PictureRefusal, type PictureServiceRefusal, type PictureServiceStatus,
} from "@open-workspace/media-contracts/pictures";

/*
 * The picture renderer (decision 0100): an image file's result drawn from its source's bytes, with the canvas the
 * form covers use, which is the one Chrome draws with. It needs no browser and no render page, so it answers while
 * the covers' renderer is not ready.
 *
 * What people upload is not trusted. Each picture is decoded in a process of its own (picture-draw.ts) with nothing in
 * its environment; its header is asked how large it is before any pixel is decoded; and the process is ended when it
 * takes too long or too much memory. A picture that ends its process is refused, and the next one is drawn by another.
 */

export interface PictureLimits {
  /** The most bytes of one source. Default 100 MiB, above the 50 MB a part of a file has by default. */
  maxBytes: number;
  /** The longest side and the most pixels of a picture. By default what the editor's canvas holds (16384, and 16384 by 8192). */
  maxSide: number;
  maxPixels: number;
  /** How long one picture may take. Default 120 s, the time of ImageMagick's published secure policy. */
  timeoutMs: number;
  /** The most memory one picture's process may hold. Default 2 GiB: the largest picture is 0.5 GB of pixels, and up to three are held at once. */
  maxMemoryBytes: number;
  /** How many pictures are drawn at once, and how many more may wait before the service says it is busy. */
  concurrency: number;
  waiting: number;
}
export const defaultPictureLimits: PictureLimits = {
  maxBytes: 100 * 1024 * 1024, maxSide: MAX_SIDE, maxPixels: MAX_PIXELS, timeoutMs: 120_000, maxMemoryBytes: 2 * 1024 * 1024 * 1024, concurrency: 2, waiting: 8,
};

/** The limits a deployment sets, over the defaults. A value that is not a whole number above zero stops the service with its name. */
export function pictureLimitsFrom(env: NodeJS.ProcessEnv): PictureLimits {
  const whole = (name: string, scale: number, otherwise: number) => {
    const text = env[name]?.trim();
    if (!text) return otherwise;
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} is a whole number, 1 or more.`);
    return value * scale;
  };
  const base = defaultPictureLimits;
  return {
    maxBytes: whole("WORKSPACE_PICTURES_MAX_MEGABYTES", 1024 * 1024, base.maxBytes),
    maxSide: whole("WORKSPACE_PICTURES_MAX_SIDE", 1, base.maxSide),
    maxPixels: whole("WORKSPACE_PICTURES_MAX_MEGAPIXELS", 1_000_000, base.maxPixels),
    timeoutMs: whole("WORKSPACE_PICTURES_TIMEOUT_SECONDS", 1000, base.timeoutMs),
    maxMemoryBytes: whole("WORKSPACE_PICTURES_MAX_MEMORY_MEGABYTES", 1024 * 1024, base.maxMemoryBytes),
    concurrency: whole("WORKSPACE_PICTURES_CONCURRENCY", 1, base.concurrency),
    waiting: base.waiting,
  };
}

const REFUSALS: PictureRefusal[] = ["type", "heic", "animated", "pages", "large", "decode", "time", "memory"];
export class PictureRefused extends Error {
  readonly reason: PictureRefusal;
  constructor(reason: PictureRefusal) { super(reason); this.reason = reason; }
}

/** The memory a process holds, where the system says: Linux in /proc, macOS through ps. */
async function residentBytes(pid: number): Promise<number | undefined> {
  if (process.platform === "linux") {
    const pages = Number((await readFile(`/proc/${pid}/statm`, "utf8").catch(() => "")).split(" ")[1]);
    return pages > 0 ? pages * 4096 : undefined;
  }
  if (process.platform !== "darwin") return undefined;
  return new Promise((resolve) => execFile("ps", ["-o", "rss=", "-p", String(pid)], (error, out) => resolve(error ? undefined : Number(out.trim()) * 1024 || undefined)));
}

/** Draws one picture in a process of its own. Refused with the reason, ended when a limit is passed or `signal` aborts. */
export function drawPicture(bytes: Uint8Array, order: PictureOrder, limits: PictureLimits, signal?: AbortSignal) {
  return new Promise<{ bytes: Buffer; width: number; height: number }>((resolve, reject) => {
    const job = JSON.stringify({ order, maxSide: limits.maxSide, maxPixels: limits.maxPixels });
    const child = spawn(process.execPath, [
      "--experimental-strip-types", "--no-warnings", `--max-old-space-size=${Math.ceil(limits.maxMemoryBytes / 1048576)}`,
      join(import.meta.dirname, "picture-draw.ts"), job,
    ], { env: {}, stdio: ["pipe", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let ended: PictureRefusal | undefined;
    const end = (reason?: PictureRefusal) => { ended ??= reason; child.kill("SIGKILL"); };
    const deadline = setTimeout(() => end("time"), limits.timeoutMs);
    const watch = setInterval(() => void residentBytes(child.pid!).then((held) => { if (held !== undefined && held > limits.maxMemoryBytes) end("memory"); }), 200);
    const abort = () => end();
    signal?.addEventListener("abort", abort, { once: true });
    const settle = () => {
      clearTimeout(deadline);
      clearInterval(watch);
      signal?.removeEventListener("abort", abort);
    };
    child.once("error", (error) => { settle(); reject(error); });
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.once("close", (code) => {
      settle();
      if (signal?.aborted) return reject(signal.reason);
      const out = Buffer.concat(chunks);
      if (code === 0 && !ended && out.length > 8) return resolve({ bytes: out.subarray(8), width: out.readUInt32BE(0), height: out.readUInt32BE(4) });
      const said = REFUSALS.find((reason) => reason === out.toString("latin1"));
      // A decoder that broke on a file breaks on it again, so the file is refused rather than tried once more.
      reject(new PictureRefused(ended ?? said ?? "decode"));
    });
    // A process that ended before it read everything is told by its close, not by the pipe.
    child.stdin.once("error", () => undefined);
    child.stdin.end(bytes);
    if (signal?.aborted) abort();
  });
}

const side = { type: "number", minimum: 1 }, centre = { type: "number" };
const size = { type: "object", required: ["width", "height"], additionalProperties: false, properties: { width: side, height: side } };
const orderSchema = {
  type: "object", required: ["type"], additionalProperties: false,
  properties: {
    type: { enum: ["image/png", "image/jpeg", "image/webp"] }, source: size, width: { type: "integer", minimum: 1 },
    transform: {
      type: "object", required: ["turns", "angle", "frame"], additionalProperties: false,
      properties: {
        turns: { enum: [0, 1, 2, 3] }, angle: { type: "number", minimum: -90, maximum: 90 },
        frame: { type: "object", required: ["cx", "cy", "width", "height"], additionalProperties: false, properties: { cx: centre, cy: centre, width: side, height: side } },
      },
    },
  },
};

/** What the renderer decodes. HEIC is not among them: no permissive library reads HEVC (decision 0100). */
export const DECODED = ["image/png", "image/jpeg", "image/webp", "image/bmp", "image/avif", "image/tiff"];

/** The renderer's two addresses, on the covers service. */
export function servePictures(app: FastifyInstance, limits: PictureLimits = defaultPictureLimits) {
  let drawing = 0;
  const line: (() => void)[] = [];
  app.get("/" + pictureRoutes.ready, async (): Promise<PictureServiceStatus> => ({ ready: true, sources: DECODED }));
  app.post<{ Body: Buffer }>("/" + pictureRoutes.draw, { bodyLimit: limits.maxBytes }, async (request, reply) => {
    let order: PictureOrder;
    try { order = JSON.parse(String(request.headers[PICTURE_ORDER] ?? "")) as PictureOrder; } catch { return reply.code(400).send({ message: `${PICTURE_ORDER} is the order as JSON.` }); }
    const valid = request.compileValidationSchema(orderSchema);
    if (!valid(order)) return reply.code(400).send({ message: "The order is not one this renderer takes." });
    if (!Buffer.isBuffer(request.body) || !request.body.length) return reply.code(400).send({ message: "Send the picture's bytes as application/octet-stream." });
    // Whoever asked has gone, as a cancelled task has: the picture is not drawn for nobody.
    const gone = new AbortController();
    reply.raw.once("close", () => { if (!reply.raw.writableFinished) gone.abort(new Error("The caller has gone.")); });
    if (drawing < limits.concurrency) drawing++;
    else {
      if (line.length >= limits.waiting) return reply.code(429).header("retry-after", "2").send({ message: "The picture renderer is busy." });
      // Whoever finishes hands its place over, so nobody who arrives in between takes it.
      await new Promise<void>((go) => line.push(go));
    }
    try {
      const drawn = await drawPicture(request.body, order, limits, gone.signal);
      return reply.type(order.type).header("cache-control", "no-store").header(PICTURE_SOURCE_SIZE, `${drawn.width},${drawn.height}`).send(drawn.bytes);
    } catch (error) {
      if (error instanceof PictureRefused) return reply.code(422).send({ reason: error.reason } satisfies PictureServiceRefusal);
      return reply.code(503).send({ message: "The picture could not be drawn." });
    } finally {
      const next = line.shift();
      if (next) next(); else drawing--;
    }
  });
}
