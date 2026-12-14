import { backgroundBudget } from "./background-budget";

export const colors = {
  sky: ["#b1f0ef", "#699cc8", "#203d7a"],
  sunrise: ["#ffdb9e", "#f09380", "#963760"],
  forest: ["#d0e3ba", "#609881", "#153e42"],
  violet: ["#f3dcfd", "#b3a0e7", "#504888"],
};
export const places = {
  home: ["lounge", "sofa", "books", "vintage"],
  business: ["room", "desk", "office", "atrium"],
  scenery: ["lake", "coast", "mist", "dawn"],
} as const;
export type Photo = (typeof places)[keyof typeof places][number];
export type Background = Photo | "off" | "soft" | "blur" | "custom" | keyof typeof colors;
type Preparation = "fetching" | "cached" | "initializing";
type Status = "idle" | "loading" | Preparation | "ready" | "reduced" | "failed";
interface State { mode: Background; image?: HTMLImageElement; fill?: HTMLImageElement; status: Status }
export type Backgrounds = ReturnType<typeof createBackgrounds>;

// Personal images live only for this room. Never persist a data URL in workspace preferences.
export async function readBackground(file: File) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 10 * 1024 * 1024) throw Error("Unsupported image");
  const bitmap = await createImageBitmap(file);
  const canvas = document.createElement("canvas");
  try {
    const scale = Math.min(1, 1920 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    canvas.getContext("2d", { alpha: false })!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  } finally { bitmap.close(); }
  const image = document.createElement("img");
  image.src = canvas.toDataURL("image/jpeg", 0.9);
  await image.decode();
  return image;
}

export function createBackgrounds() {
  let state: State = { mode: "off", status: "idle" };
  const listeners = new Set<() => void>();
  function update(next: State) {
    state = next;
    for (const notify of listeners) notify();
  }
  return {
    state: () => state,
    subscribe(notify: () => void) { listeners.add(notify); return () => { listeners.delete(notify); }; },
    select(mode: Background, picture?: HTMLImageElement) {
      const image = mode === "custom" ? picture ?? state.image : state.image;
      const fill = mode === "custom" ? image : picture ?? (mode === state.mode ? state.fill : undefined);
      if (mode === "custom" && !fill) return;
      update({ mode, image, fill, status: mode === "off" ? "idle" : state.status });
    },
    process(track: MediaStreamTrack) {
      if (state.mode === "off") return;
      const status = (status: Status) => { if (state.status !== status) update({ ...state, status }); };
      status("loading");
      try { return composite(track, () => state, status); }
      catch (error) { status("failed"); throw error; }
    },
  };
}

function composite(input: MediaStreamTrack, choice: () => State, status: (next: Status) => void) {
  const video = document.createElement("video");
  video.muted = video.playsInline = true;
  const budget = backgroundBudget(navigator.hardwareConcurrency);
  const output = document.createElement("canvas");
  const context = output.getContext("2d", { alpha: false })!;
  const mask = document.createElement("canvas");
  const alpha = mask.getContext("2d")!;
  const foreground = document.createElement("canvas");
  const person = foreground.getContext("2d")!;
  const backdrop = document.createElement("canvas");
  const behind = backdrop.getContext("2d")!;
  const sample = new OffscreenCanvas(256, 144);
  const small = sample.getContext("2d")!;
  const { width = 1280, height = 720 } = input.getSettings();
  function resize() {
    const scale = Math.min(1, budget.current().width / Math.max(width, height));
    output.width = foreground.width = Math.max(2, Math.round(width * scale / 2) * 2);
    output.height = foreground.height = Math.max(2, Math.round(height * scale / 2) * 2);
    context.fillStyle = "#202124";
    context.fillRect(0, 0, output.width, output.height);
  }
  resize();
  const [track] = output.captureStream(30).getVideoTracks();
  let worker: Worker | undefined;
  let callback = 0, finished = false, ready = false, pending = false;
  let sent = -Infinity, maskAt = -Infinity, nextFrame = 0, nextMask = 0, stale = 0;
  function deadline(previous: number, now: number, rate: number) {
    const interval = 1000 / rate;
    return (now - previous > interval ? now : previous) + interval;
  }
  let timeout: ReturnType<typeof setTimeout>;
  function finish() {
    finished = true;
    clearTimeout(timeout);
    worker?.terminate();
    video.cancelVideoFrameCallback?.(callback);
    video.pause();
    video.srcObject = null;
  }
  function fail() {
    if (finished) return;
    finish();
    context.fillStyle = "#202124";
    context.fillRect(0, 0, output.width, output.height);
    status("failed");
  }
  let painted: State | undefined;
  function draw() {
    const selected = choice();
    const { mode, fill } = selected;
    const w = output.width, h = output.height;
    // Mask the person on a private canvas before touching the published canvas.
    person.globalCompositeOperation = "copy";
    person.drawImage(video, 0, 0, w, h);
    person.globalCompositeOperation = "destination-in";
    person.drawImage(mask, 0, 0, w, h);
    if (fill || mode in colors) {
      // Scale and crop a still only on selection or tier change. Reuse the same surface for blur.
      if (painted !== selected || backdrop.width !== w || backdrop.height !== h) {
        backdrop.width = w;
        backdrop.height = h;
        if (fill) {
          const scale = Math.max(w / fill.naturalWidth, h / fill.naturalHeight);
          const x = fill.naturalWidth * scale, y = fill.naturalHeight * scale;
          behind.drawImage(fill, (w - x) / 2, (h - y) / 2, x, y);
        } else {
          const gradient = behind.createLinearGradient(0, h, w, 0);
          colors[mode as keyof typeof colors].forEach((color, i) => gradient.addColorStop(i / 2, color));
          behind.fillStyle = gradient;
          behind.fillRect(0, 0, w, h);
        }
        painted = selected;
      }
      context.drawImage(backdrop, 0, 0);
    } else {
      painted = undefined;
      // Downsample before blurring. Smooth upscaling also works on browsers without CanvasFilter.
      const size = mode === "soft" ? 96 : 40;
      const height = Math.max(2, Math.round(size * h / w));
      if (backdrop.width !== size || backdrop.height !== height) {
        backdrop.width = size;
        backdrop.height = height;
      }
      behind.filter = mode === "soft" ? "blur(1px)" : "blur(1.5px)";
      behind.drawImage(video, -4, -4, backdrop.width + 8, backdrop.height + 8);
      context.drawImage(backdrop, 0, 0, w, h);
    }
    context.drawImage(foreground, 0, 0);
  }
  function frame() {
    if (finished) return;
    const now = performance.now();
    const rate = budget.current();
    try {
      // Carry fractional frame time across callbacks. Reset after a stall instead of catching up.
      if (ready && !pending && now >= nextMask - 2) {
        nextMask = deadline(nextMask, now, rate.masks);
        small.drawImage(video, 0, 0, sample.width, sample.height);
        const bitmap = sample.transferToImageBitmap();
        pending = true;
        sent = now;
        clearTimeout(timeout);
        timeout = setTimeout(fail, 5000);
        worker!.postMessage(bitmap, [bitmap]);
      }
      if (now >= nextFrame - 2) {
        if (now - maskAt <= 350) {
          draw();
          status(rate.frames < 30 ? "reduced" : "ready");
        } else context.fillRect(0, 0, output.width, output.height);
        nextFrame = deadline(nextFrame, now, rate.frames);
      }
      callback = video.requestVideoFrameCallback(frame);
    } catch { fail(); }
  }
  try {
    worker = new Worker(new URL("./background-worker.ts", import.meta.url), { type: "module" });
    timeout = setTimeout(fail, 30_000);
    worker.onerror = fail;
    worker.onmessage = ({ data }: MessageEvent<Preparation | "ready" | "failed" | ImageData>) => {
      if (finished) return;
      // Progress must not cancel the watchdog. Keep the notice up until the first protected frame.
      if (typeof data === "string") {
        if (data === "failed") return fail();
        if (data === "ready") ready = true;
        else status(data);
        return;
      }
      clearTimeout(timeout);
      pending = false;
      maskAt = sent;
      try {
        const latency = performance.now() - sent;
        if (budget.observe(latency)) resize();
        // Shader warm-up can make the first result late. Discard it without revealing the raw frame.
        if (latency > 350) {
          if (++stale >= 3) fail();
          return;
        }
        stale = 0;
        if (mask.width !== data.width || mask.height !== data.height) {
          mask.width = data.width;
          mask.height = data.height;
        }
        alpha.putImageData(data, 0, 0);
      } catch { fail(); }
    };
    video.srcObject = new MediaStream([input]);
    void video.play().catch(fail);
    callback = video.requestVideoFrameCallback(frame);
  } catch { fail(); }
  return { track, stop() { finish(); track.stop(); } };
}
