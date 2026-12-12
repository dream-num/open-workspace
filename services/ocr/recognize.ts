import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { Tier } from "./models.ts";

const execute = promisify(execFile);

// A top-down, uncompressed BMP lets the Rust decoder read the rendered page without an image conversion dependency.
function bitmap({ width, height, data }: { width: number; height: number; data: Uint8Array }) {
  const file = Buffer.alloc(54 + data.length);
  file.write("BM");
  file.writeUInt32LE(file.length, 2);
  file.writeUInt32LE(54, 10);
  file.writeUInt32LE(40, 14);
  file.writeInt32LE(width, 18);
  file.writeInt32LE(-height, 22);
  file.writeUInt16LE(1, 26);
  file.writeUInt16LE(32, 28);
  for (let i = 0; i < data.length; i += 4) {
    file[54 + i] = data[i + 2];
    file[55 + i] = data[i + 1];
    file[56 + i] = data[i];
    file[57 + i] = 255;
  }
  return file;
}

export function recognizer(binary: string, models: string) {
  return async (tier: Tier, bytes: Buffer, format: string, pages: number[], count: number, signal: AbortSignal) => {
    const directory = await mkdtemp(join(tmpdir(), "workspace-ocr-"));
    async function read(page: number, extension: string, image: Buffer) {
      signal.throwIfAborted();
      const path = join(directory, "source." + extension);
      await writeFile(path, image, { mode: 0o600 });
      const { stdout } = await execute(binary, [path, "--models", models, "--tier", tier, "--no-cls", "--json", "--threads", "2"],
        { signal, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      const [result] = JSON.parse(stdout);
      const text = result.lines.map((line: { text: string }) => line.text).join("\n");
      return { page, text };
    }
    try {
      if (format !== "pdf") return [await read(1, format, bytes)];
      const { PDFiumLibrary } = await import("@hyzyla/pdfium");
      const library = await PDFiumLibrary.init();
      try {
        const document = await library.loadDocument(bytes);
        try {
          if (document.getPageCount() !== count) throw new Error("Page count mismatch.");
          const results = [];
          for (const number of pages) {
            signal.throwIfAborted();
            const page = document.getPage(number - 1);
            try {
              const { originalWidth, originalHeight } = page.getOriginalSize();
              const scale = Math.min(2, 2048 / Math.max(originalWidth, originalHeight));
              if (!(originalWidth > 0 && originalHeight > 0 && scale > 0)) throw new Error("Invalid page size.");
              const rendered = await page.render({ scale, colorSpace: "RGBA" });
              results.push(await read(number, "bmp", bitmap(rendered)));
            } finally { page.close(); }
          }
          return results;
        } finally { document.destroy(); }
      } finally { library.destroy(); }
    } finally { await rm(directory, { recursive: true, force: true }); }
  };
}
