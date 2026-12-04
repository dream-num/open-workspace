import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import {
  buildIllustrationPrompt, decodeImageInput, fitDocImageSize, fitSlideImageBox,
  MAX_IMAGE_BYTES, safeImageFilename, sanitizeAlt, validateImageBytes,
} from "./illustration.ts";

function makePng(width: number, height: number): Uint8Array {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0);
    body.copy(framed, 4);
    framed.writeUInt32BE(crc32(body), body.length + 4);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x42)]);
  return Uint8Array.from(Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]));
}

function makeMinimalJpeg(width: number, height: number): Uint8Array {
  // SOI + APP0 (empty) + SOF0 (length 11, precision 8, height, width, 1 component) + EOI.
  const buf = Buffer.alloc(2 + 4 + 13 + 2);
  let i = 0;
  buf[i++] = 0xff; buf[i++] = 0xd8;
  buf[i++] = 0xff; buf[i++] = 0xe0; buf.writeUInt16BE(2, i); i += 2;
  buf[i++] = 0xff; buf[i++] = 0xc0; buf.writeUInt16BE(11, i); i += 2;
  buf[i++] = 8;
  buf.writeUInt16BE(height, i); i += 2;
  buf.writeUInt16BE(width, i); i += 2;
  buf[i++] = 1; buf[i++] = 1; buf[i++] = 0x11; buf[i++] = 0;
  buf[i++] = 0xff; buf[i++] = 0xd9;
  return Uint8Array.from(buf);
}

function makeMinimalWebpVp8x(width: number, height: number): Uint8Array {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "latin1");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "latin1");
  buf.write("VP8X", 12, "latin1");
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff; buf[25] = (w >> 8) & 0xff; buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff; buf[28] = (h >> 8) & 0xff; buf[29] = (h >> 16) & 0xff;
  return Uint8Array.from(buf);
}

describe("illustration helpers", () => {
  it("validates PNG, JPEG and WebP magic bytes and parses dimensions", () => {
    const png = validateImageBytes(makePng(32, 20), "image/png");
    assert.deepEqual([png.mediaType, png.width, png.height], ["image/png", 32, 20]);

    const jpeg = validateImageBytes(makeMinimalJpeg(640, 480), "image/jpeg");
    assert.deepEqual([jpeg.mediaType, jpeg.width, jpeg.height], ["image/jpeg", 640, 480]);

    const webp = validateImageBytes(makeMinimalWebpVp8x(800, 600), "image/webp");
    assert.deepEqual([webp.mediaType, webp.width, webp.height], ["image/webp", 800, 600]);
  });

  it("rejects SVG, mismatched MIME types, URLs, corrupt bytes and oversized payloads", () => {
    const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
    assert.throws(() => validateImageBytes(svg, "image/svg+xml"), /Unsupported image format/);
    assert.throws(() => validateImageBytes(svg, "image/png"), /not a valid PNG, JPEG or WebP/);
    assert.throws(() => validateImageBytes(makePng(16, 16), "image/jpeg"), /does not match declared mediaType/);

    assert.throws(() => decodeImageInput("https://example.com/pic.png", "image/png"), /External URLs/);
    assert.throws(() => decodeImageInput("data:image/png;base64,AAAA", "image/png"), /External URLs/);
    assert.throws(() => decodeImageInput("not!valid!base64", "image/png"), /valid base64/);

    const huge = new Uint8Array(MAX_IMAGE_BYTES + 1);
    assert.throws(() => validateImageBytes(huge, "image/png"), /at most 10 MB/);
  });

  it("sanitizes alt text and produces safe ASCII filenames", () => {
    assert.equal(sanitizeAlt("  East Bridge <script>alert(1)</script>\n\tat sunrise  "), "East Bridge scriptalert(1)/script at sunrise");
    assert.equal(sanitizeAlt("   ", "Fallback"), "Fallback");
    assert.equal(safeImageFilename("East Bridge / ../../etc/passwd!", "image/png", "slide"), "slide-east-bridge-etc-passwd.png");
    assert.equal(safeImageFilename("   ", "image/jpeg", "doc"), "doc.jpg");
  });

  it("composes prompts with optional style and slide/document context", () => {
    const full = buildIllustrationPrompt({
      kind: "slide",
      prompt: "A blue suspension bridge at dawn",
      style: "flat vector illustration",
      context: "East Bridge reopening schedule and key milestones",
    });
    assert.match(full, /^A blue suspension bridge at dawn/);
    assert.match(full, /Style: flat vector illustration\./);
    assert.match(full, /Context from the slide: East Bridge reopening/);
    assert.throws(() => buildIllustrationPrompt({ kind: "doc", prompt: "   " }), /Describe the picture/);
  });

  it("fits slide images cleanly inside the slide canvas without overflowing", () => {
    const page = { width: 960, height: 540 };
    const landscape = fitSlideImageBox(page, { width: 1536, height: 1024 });
    assert.ok(landscape.left >= 0 && landscape.top >= 0);
    assert.ok(landscape.left + landscape.width <= page.width);
    assert.ok(landscape.top + landscape.height <= page.height);
    assert.ok(Math.abs(landscape.width / landscape.height - 1.5) < 0.05);

    // When text occupies the left half, image shifts cleanly to the right side inside bounds.
    const withText = fitSlideImageBox(page, { width: 1024, height: 1024 }, undefined, [
      { left: 40, top: 40, width: 880, height: 80 },
      { left: 40, top: 140, width: 400, height: 320 },
    ]);
    assert.ok(withText.left > page.width * 0.4);
    assert.ok(withText.left + withText.width <= page.width);
    assert.ok(withText.top + withText.height <= page.height);

    // Caller-supplied coordinates outside canvas are clamped inside.
    const clamped = fitSlideImageBox(page, { width: 1024, height: 1024 }, { left: 900, top: 500, width: 400, height: 400 });
    assert.ok(clamped.left + clamped.width <= page.width);
    assert.ok(clamped.top + clamped.height <= page.height);
  });

  it("fits document images proportionally within the page width", () => {
    const wide = fitDocImageSize({ width: 1536, height: 1024 });
    assert.deepEqual(wide, { width: 480, height: 320 });

    const tall = fitDocImageSize({ width: 1024, height: 1536 });
    assert.deepEqual(tall, { width: 240, height: 360 });

    const custom = fitDocImageSize({ width: 1000, height: 500 }, { width: 300 });
    assert.deepEqual(custom, { width: 300, height: 150 });
  });
});
