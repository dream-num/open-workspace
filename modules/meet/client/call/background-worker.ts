import { ImageSegmenter } from "@mediapipe/tasks-vision";
import loader from "@mediapipe/tasks-vision/vision_wasm_module_internal.js?url";
import binary from "@mediapipe/tasks-vision/vision_wasm_module_internal.wasm?url";
import model from "./selfie-landscape.tflite?url";

// Only binary data is kept in Cache Storage. The loader and worker are regular versioned modules.
async function asset(url: string, cache?: Cache) {
  const response = await fetch(url, { cache: "force-cache" });
  if (!response.ok || response.headers.get("content-type")?.includes("text/html")) throw Error("Missing camera assets");
  if (cache) await cache.put(url, response.clone()).catch(() => undefined);
  return response;
}

async function start() {
  let cache: Cache | undefined;
  try { cache = await self.caches.open("ows-meet-segmentation-v1"); }
  catch { /* Private browsing may deny persistent storage. HTTP caching still works. */ }
  const [savedRuntime, savedWeights] = await Promise.all(
    [binary, model].map(url => cache?.match(url).catch(() => undefined)),
  );
  const cached = savedRuntime && savedWeights;
  self.postMessage(cached ? "cached" : "fetching");
  const [runtime, weights] = await Promise.all([
    savedRuntime ?? asset(binary, cache),
    savedWeights ?? asset(model, cache),
  ]);
  if (!cached) self.postMessage("initializing");
  const wasmBinaryPath = URL.createObjectURL(new Blob([await runtime.arrayBuffer()], { type: "application/wasm" }));
  try {
    return await ImageSegmenter.createFromOptions({ wasmLoaderPath: loader, wasmBinaryPath }, {
      baseOptions: { modelAssetBuffer: new Uint8Array(await weights.arrayBuffer()), delegate: "CPU" },
      runningMode: "VIDEO", outputConfidenceMasks: true, outputCategoryMask: false,
    });
  } catch (error) {
    // Do not keep serving a corrupt download when the user retries.
    if (cache) await Promise.allSettled([cache.delete(binary), cache.delete(model)]);
    throw error;
  } finally { URL.revokeObjectURL(wasmBinaryPath); }
}

void start().then(segmenter => {
  self.onmessage = ({ data }: MessageEvent<ImageBitmap>) => {
    try {
      segmenter.segmentForVideo(data, performance.now(), result => {
        const mask = result.confidenceMasks?.[0];
        if (!mask) throw Error("Missing foreground mask");
        const values = mask.getAsFloat32Array();
        // A narrow feather around the person keeps weak detections in the background.
        const pixels = new Uint8ClampedArray(values.length * 4);
        for (let i = 0; i < values.length; i++) pixels[4 * i + 3] = (values[i] - 0.45) * 850;
        self.postMessage(new ImageData(pixels, mask.width, mask.height), { transfer: [pixels.buffer] });
      });
    } catch { self.postMessage("failed"); }
    finally { data.close(); }
  };
  self.postMessage("ready");
}).catch(() => self.postMessage("failed"));
