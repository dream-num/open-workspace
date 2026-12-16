import { Worker } from "node:worker_threads";

// Like Mail's attachment reader, isolate untrusted input and release the renderer's memory after each upload.
export async function brandPng(bytes: Buffer, width: number, height: number) {
  const svg = bytes.toString("utf8").trim();
  if (!/^(?:<\?xml[^>]*>\s*)?<svg[\s>]/.test(svg)) return;
  const worker = new Worker(new URL("./brand-svg-worker.ts", import.meta.url), {
    workerData: { svg, width, height },
    resourceLimits: { maxOldGenerationSizeMb: 64, stackSizeMb: 4 },
  });
  try {
    return await new Promise<Buffer | undefined>(resolve => {
      const timer = setTimeout(() => resolve(undefined), 10_000);
      worker.once("message", (png?: Uint8Array) => resolve(png && Buffer.from(png)));
      worker.once("error", () => resolve(undefined));
      worker.once("exit", () => { clearTimeout(timer); resolve(undefined); });
    });
  } finally {
    await worker.terminate();
  }
}
