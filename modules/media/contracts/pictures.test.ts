import assert from "node:assert/strict";
import { test } from "node:test";
import { drawnSize } from "./draw.ts";
import { animated, pictureHeader } from "./pictures.ts";

const bytes = (...parts: (string | number[] | Uint8Array)[]) => new Uint8Array(Buffer.concat(parts.map((part) => typeof part === "string" ? Buffer.from(part, "latin1") : Buffer.from(part))));
const be16 = (value: number) => [value >> 8, value & 255], le16 = (value: number) => [value & 255, value >> 8];
const be32 = (value: number) => [...be16(value >>> 16), ...be16(value & 0xffff)], le32 = (value: number) => [...le16(value & 0xffff), ...le16(value >>> 16)];
/** A TIFF structure with one tag: the orientation, as a camera writes it into EXIF. */
const orientation = (value: number, little = false) => little
  ? bytes("II", le16(42), le32(8), le16(1), le16(274), le16(3), le32(1), le16(value), le16(0), le32(0))
  : bytes("MM", be16(42), be32(8), be16(1), be16(274), be16(3), be32(1), be16(value), be16(0), be32(0));
const segment = (marker: number, ...body: Parameters<typeof bytes>) => { const data = bytes(...body); return bytes([0xff, marker], be16(data.length + 2), data); };
const jpeg = (...segments: Uint8Array[]) => bytes([0xff, 0xd8], ...segments, segment(0xc2, [8], be16(1000), be16(1600), [3]), [0xff, 0xda, 0, 2]);
const box = (name: string, ...body: Parameters<typeof bytes>) => { const data = bytes(...body); return bytes(be32(data.length + 8), name, data); };
const chunk = (name: string, data: Uint8Array) => bytes(be32(data.length), name, data, [0, 0, 0, 0]);
const png = (...chunks: Uint8Array[]) => bytes([0x89], "PNG\r\n", [0x1a, 0x0a], chunk("IHDR", bytes(be32(1600), be32(1000), [8, 6, 0, 0, 0])), ...chunks, chunk("IDAT", bytes()));
const size = (given: Uint8Array) => pictureHeader(given)?.size;
const wide = { width: 1600, height: 1000 }, tall = { width: 1000, height: 1600 };

test("a JPEG's size is read past its other segments, upright by the orientation its camera wrote", () => {
  assert.deepEqual(pictureHeader(jpeg()), { type: "image/jpeg", size: wide, orientation: 1 });
  // A thumbnail inside EXIF has a frame of its own, which is part of its segment and not the picture's.
  assert.deepEqual(size(jpeg(segment(0xe0, "JFIF\0"), segment(0xe1, "Exif\0\0", orientation(1), [0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1]))), wide);
  for (const value of [2, 3, 4]) assert.deepEqual(pictureHeader(jpeg(segment(0xe1, "Exif\0\0", orientation(value)))), { type: "image/jpeg", size: wide, orientation: value });
  for (const value of [5, 6, 7, 8]) assert.deepEqual(size(jpeg(segment(0xe1, "Exif\0\0", orientation(value, true)))), tall);
  // Broken orientations are upright, as decoders have it, and other uses of the same segment are not EXIF.
  for (const value of [0, 9]) assert.deepEqual(size(jpeg(segment(0xe1, "Exif\0\0", orientation(value)))), wide);
  assert.deepEqual(size(jpeg(segment(0xe1, "http://ns.adobe.com/xap/1.0/\0"))), wide);
  // A huffman table is in the range of the frames and is none of them.
  assert.deepEqual(size(jpeg(segment(0xc4, be16(1), be16(2), be16(3), be16(4)))), wide);
});

test("the size of every other kind is read from its header", () => {
  assert.deepEqual(size(png()), wide);
  assert.deepEqual(size(png(chunk("eXIf", orientation(6)))), tall);
  assert.deepEqual(size(bytes("RIFF", [0, 0, 0, 0], "WEBPVP8X", le32(10), [0, 0, 0, 0], [0x3f, 0x06, 0], [0xe7, 0x03, 0])), wide);
  assert.deepEqual(size(bytes("RIFF", [0, 0, 0, 0], "WEBPVP8 ", le32(10), [0, 0, 0, 0x9d, 0x01, 0x2a], le16(1600), le16(1000))), wide);
  assert.deepEqual(size(bytes("RIFF", [0, 0, 0, 0], "WEBPVP8L", le32(10), [0x2f], le32(1599 | (999 << 14)), [0, 0, 0, 0, 0])), wide);
  assert.deepEqual(size(bytes("BM", new Uint8Array(12), le32(40), le32(1600), le32(-1000 >>> 0))), wide);
  assert.deepEqual(size(bytes("GIF89a", le16(1600), le16(1000))), wide);
  const tiff = (value: number) => bytes("II", le16(42), le32(8), le16(3), le16(256), le16(4), le32(1), le32(1600), le16(257), le16(3), le32(1), le16(1000), le16(0), le16(274), le16(3), le32(1), le16(value), le16(0), le32(0));
  assert.deepEqual(size(tiff(1)), wide);
  assert.deepEqual(size(tiff(8)), tall);
  const avif = (turn: number) => bytes(box("ftyp", "avif", be32(0), "avifmif1"), box("meta", be32(0), box("pitm", be32(0), be16(1)), box("iprp",
    box("ipco", box("ispe", be32(0), be32(1600), be32(1000)), box("irot", [turn])), box("ipma", be32(0), be32(1), be16(1), [2, 0x81, 0x82]))));
  assert.deepEqual(size(avif(0)), wide);
  assert.deepEqual(size(avif(1)), tall);
  // A HEIC has the same container. Its EXIF may state the same turn once more, which is not a second one.
  const heic = (turn: number, brand = "heic") => bytes(box("ftyp", brand, be32(0), "mif1heic"), box("meta", be32(0), box("pitm", be32(0), be16(1)), box("iprp",
    box("ipco", box("ispe", be32(0), be32(1600), be32(1000)), box("irot", [turn])), box("ipma", be32(0), be32(1), be16(1), [2, 0x81, 0x82]))));
  assert.deepEqual(size(heic(0)), wide);
  assert.deepEqual(size(heic(3)), tall);
  assert.equal(animated(heic(0)), false);
  assert.equal(animated(heic(0, "hevc")), true);
});

test("a broken or hostile header states no size, and never fails", () => {
  for (const whole of [jpeg(segment(0xe1, "Exif\0\0", orientation(6))), png(chunk("eXIf", orientation(6))), bytes("II", le16(42), le32(0xfffffff0))]) {
    for (let length = 0; length < Math.min(whole.length, 60); length++) assert.doesNotThrow(() => pictureHeader(whole.subarray(0, length)));
  }
  assert.equal(pictureHeader(bytes("II", le16(42), le32(0xfffffff0))), undefined);
  assert.equal(pictureHeader(bytes("not a picture")), undefined);
  assert.equal(pictureHeader(bytes(box("ftyp", "avif", be32(0)), box("meta", be32(0), box("iprp", box("ipco"), box("ipma", be32(0), be32(0xffffffff)))))), undefined);
  // What it promises is told as it is: whoever decodes compares it with what may be held.
  assert.deepEqual(size(bytes([0x89], "PNG\r\n", [0x1a, 0x0a], chunk("IHDR", bytes(be32(1_000_000), be32(1_000_000), [8, 6, 0, 0, 0])))), { width: 1_000_000, height: 1_000_000 });
});

test("a result is drawn at its own size, or no wider than asked in the same proportion", () => {
  const transform = { turns: 0, angle: 0, frame: { cx: 800, cy: 500, width: 1600.4, height: 999.6 } } as const;
  assert.deepEqual(drawnSize(transform), wide);
  assert.deepEqual(drawnSize(transform, 416), { width: 416, height: 260 });
  assert.deepEqual(drawnSize(transform, 4000), wide);
});
