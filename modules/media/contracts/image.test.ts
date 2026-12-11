import assert from "node:assert/strict";
import { test } from "node:test";
import {
  animated, changedDocument, checkedTransform, fits, identity, IMAGE_VERSION, imageDocument, isInline, largest, limit, outputSize, partDocument, resetDocument, shrunk, sniffed,
  turned, turnedSize, upgraded, wholeFrame,
} from "./image.ts";

const wide = { width: 1600, height: 1000 };
const near = (actual: number, expected: number, within = 0.01) => assert.ok(Math.abs(actual - expected) <= within, `${actual} is not ${expected}`);

test("the whole picture fits unturned, and no longer once it is rotated", () => {
  assert.equal(fits(wide, wholeFrame(wide), 0), true);
  assert.equal(fits(wide, wholeFrame(wide), 5), false);
  assert.equal(fits(wide, { cx: 800, cy: 500, width: 1601, height: 1000 }, 0), false);
});

test("a frame is made smaller around its centre until it fits at an angle", () => {
  const square = { width: 1000, height: 1000 };
  const frame = shrunk(square, wholeFrame(square), 45);
  // A square turned by 45 degrees inside a square keeps 1/sqrt(2) of its side.
  near(frame.width, 1000 / Math.SQRT2);
  near(frame.height, 1000 / Math.SQRT2);
  assert.equal(fits(square, frame, 45), true);
  assert.deepEqual(shrunk(square, wholeFrame(square), 0), wholeFrame(square));
});

test("a drag stops where the frame would leave the picture", () => {
  const from = { cx: 800, cy: 500, width: 400, height: 400 };
  const stopped = limit(wide, from, { ...from, cx: 1700 }, 0);
  near(stopped.cx, 1400);
  assert.equal(stopped.width, 400);
});

test("the largest frame of a proportion fills the picture's shorter side", () => {
  const square = largest(wide, 0, 1);
  near(square.width, 1000);
  near(square.height, 1000);
  const sixteenNine = largest(wide, 0, 16 / 9);
  near(sixteenNine.width, 1600);
  near(sixteenNine.height, 900);
  const corner = largest(wide, 0, 1, { cx: 100, cy: 100 });
  near(corner.width, 200);
});

test("a quarter turn counterclockwise turns the result as a whole", () => {
  const start = { turns: 0 as const, angle: 10, frame: { cx: 1200, cy: 300, width: 300, height: 200 } };
  const once = turned(wide, start);
  assert.deepEqual(turnedSize(wide, once.turns), { width: 1000, height: 1600 });
  // The top right of the picture becomes its top left.
  assert.deepEqual(once.frame, { cx: 300, cy: 400, width: 200, height: 300 });
  assert.equal(fits(turnedSize(wide, once.turns), once.frame, once.angle), true);
  let back = once;
  for (let more = 0; more < 3; more++) back = turned(wide, back);
  assert.deepEqual(back, start);
  assert.deepEqual(outputSize(once), { width: 200, height: 300 });
});

test("a transform is kept only when it names a frame on the picture", () => {
  assert.deepEqual(checkedTransform(wide, identity(wide)), { transform: identity(wide) });
  assert.ok("reason" in checkedTransform(wide, { turns: 4, angle: 0, frame: wholeFrame(wide) }));
  assert.ok("reason" in checkedTransform(wide, { turns: 0, angle: 91, frame: wholeFrame(wide) }));
  assert.ok("reason" in checkedTransform(wide, { turns: 1, angle: 0, frame: wholeFrame(wide) }));
  assert.ok("reason" in checkedTransform(wide, { turns: 0, angle: 0, frame: { cx: 0, cy: 0, width: Number.NaN, height: 1 } }));
  assert.ok("reason" in checkedTransform(wide, undefined));
});

test("a saved content is an image file only in its own shape, and a broken frame falls back to the whole picture", () => {
  const source = { type: "image/png", data: "AAAA", ...wide };
  assert.equal(imageDocument(undefined), undefined);
  assert.equal(imageDocument({ version: 3, source }), undefined);
  assert.equal(imageDocument({ version: 1, source: { ...source, type: "image/gif" } }), undefined);
  assert.deepEqual(imageDocument({ version: 1, source, transform: { turns: 0, angle: 0, frame: { cx: 0, cy: 0, width: 9999, height: 1 } } })?.transform, identity(wide));
  const kept = { turns: 2 as const, angle: -3, frame: { cx: 800, cy: 500, width: 100, height: 100 } };
  assert.deepEqual(imageDocument({ version: 1, source, transform: kept })?.transform, kept);
});

const hash = "a".repeat(64);

test("version 1 keeps its source inside and is read for good; version 2 names a part of the file", () => {
  const inline = imageDocument({ version: 1, source: { type: "image/png", data: "AAAA", width: 1600.4, height: 1000 } })!;
  assert.deepEqual(inline, { version: 1, source: { type: "image/png", data: "AAAA", ...wide }, transform: identity(wide) });
  assert.equal(isInline(inline), true);
  // Each version is read only in its own shape: no part in version 1, no bytes in version 2.
  assert.equal(imageDocument({ version: 1, source: { type: "image/png", part: hash, ...wide } }), undefined);
  assert.equal(imageDocument({ version: 1, source: { type: "image/png", data: "", ...wide } }), undefined);
  const named = imageDocument({ version: 2, source: { type: "image/jpeg", part: hash, data: "AAAA", ...wide } })!;
  assert.deepEqual(named, { version: 2, source: { type: "image/jpeg", part: hash, ...wide }, transform: identity(wide) });
  assert.equal(isInline(named), false);
  assert.equal(imageDocument({ version: 2, source: { type: "image/png", data: "AAAA", ...wide } }), undefined);
  // A part's name is one path segment of its address: no slash, no leading dot.
  assert.equal(imageDocument({ version: 2, source: { type: "image/png", part: "../content", ...wide } }), undefined);
  assert.equal(imageDocument({ version: 2, source: { type: "image/png", part: ".hidden", ...wide } }), undefined);
  assert.equal(imageDocument({ version: 2, source: { type: "image/gif", part: hash, ...wide } }), undefined);
  const kept = { turns: 1 as const, angle: 4, frame: { cx: 500, cy: 800, width: 300, height: 300 } };
  assert.deepEqual(imageDocument({ version: 2, source: { type: "image/png", part: hash, ...wide }, transform: kept })?.transform, kept);
});

test("upgrading moves only where the bytes are: the type, the size and the frame stay", () => {
  const transform = { turns: 3 as const, angle: -12, frame: { cx: 500, cy: 700, width: 200, height: 120 } };
  const inline = imageDocument({ version: 1, source: { type: "image/webp", data: "AAAA", ...wide }, transform })!;
  assert.ok(isInline(inline));
  const named = upgraded(inline, hash);
  assert.deepEqual(named, { version: 2, source: { type: "image/webp", part: hash, ...wide }, transform });
  assert.deepEqual(imageDocument(JSON.parse(JSON.stringify(named))), named);
  assert.equal(JSON.stringify(named).includes("AAAA"), false);
  assert.equal(IMAGE_VERSION, named.version);
  assert.deepEqual(partDocument("image/png", wide, hash), { version: 2, source: { type: "image/png", part: hash, ...wide }, transform: identity(wide) });
});

const bytes = (...parts: (string | number[])[]) => Uint8Array.from(parts.flatMap((part) => typeof part === "string" ? [...part].map((letter) => letter.charCodeAt(0)) : part));
const chunk = (name: string, length = 0) => bytes([0, 0, 0, length], name, Array(length).fill(0), [0, 0, 0, 0]);
const png = (...chunks: Uint8Array[]) => bytes([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], ...chunks.map((part) => [...part]));

test("bytes are told apart by how they begin", () => {
  assert.equal(sniffed(png(chunk("IHDR", 13))), "image/png");
  assert.equal(sniffed(bytes([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffed(bytes("RIFF", [0, 0, 0, 0], "WEBP")), "image/webp");
  assert.equal(sniffed(bytes([0, 0, 0, 28], "ftypavif")), "image/avif");
  assert.equal(sniffed(bytes("GIF89a")), "image/gif");
  assert.equal(sniffed(bytes("<?xml version=\"1.0\"?>\n<svg xmlns=\"http://www.w3.org/2000/svg\"/>")), "image/svg+xml");
  assert.equal(sniffed(bytes("II*", [0])), "image/tiff");
  assert.equal(sniffed(bytes("MM", [0], "*")), "image/tiff");
  assert.equal(sniffed(bytes([0, 0, 0, 24], "ftypheic", [0, 0, 0, 0], "mif1heic")), "image/heic");
  assert.equal(sniffed(bytes([0, 0, 0, 24], "ftypmif1", [0, 0, 0, 0], "mif1avif")), "image/avif");
  assert.equal(sniffed(bytes([0, 0, 0, 24], "ftypisom", [0, 0, 0, 0], "isommp42")), undefined);
  assert.equal(sniffed(bytes("plain text")), undefined);
});

test("a moving picture is recognized before it is opened for editing", () => {
  assert.equal(animated(png(chunk("IHDR", 13), chunk("IDAT", 4))), false);
  assert.equal(animated(png(chunk("IHDR", 13), chunk("acTL", 8), chunk("IDAT", 4))), true);
  assert.equal(animated(bytes("RIFF", [0, 0, 0, 0], "WEBP", "VP8X", [10, 0, 0, 0], [0x02])), true);
  assert.equal(animated(bytes("RIFF", [0, 0, 0, 0], "WEBP", "VP8X", [10, 0, 0, 0], [0x10])), false);
  assert.equal(animated(bytes([0, 0, 0, 28], "ftypavis")), true);
  assert.equal(animated(bytes([0xff, 0xd8, 0xff, 0xe0])), false);
});

test("a picture a model made takes the place of the source, and the one that arrived is named for good", () => {
  const [arrived, first, second] = ["a", "b", "c"].map((letter) => letter.repeat(64));
  const file = { ...partDocument("image/jpeg", wide, arrived), transform: turned(wide, identity(wide)) };
  const once = changedDocument(file, { type: "image/png", part: first, width: 1000, height: 1600 });
  assert.deepEqual(once, { ...partDocument("image/png", { width: 1000, height: 1600 }, first), original: file.source });
  const twice = changedDocument(once, { type: "image/png", part: second, width: 100, height: 160 });
  assert.deepEqual([twice.source.part, twice.original], [second, file.source]);
  assert.deepEqual(imageDocument(JSON.parse(JSON.stringify(twice))), twice);
  // A broken word of the original loses that word alone: the file still opens.
  assert.deepEqual(imageDocument({ ...twice, original: { ...file.source, part: "../x" } }), partDocument("image/png", { width: 100, height: 160 }, second));
  assert.deepEqual(resetDocument(twice), partDocument("image/jpeg", wide, arrived));
  assert.deepEqual(resetDocument(file), partDocument("image/jpeg", wide, arrived));
});
