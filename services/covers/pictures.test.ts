import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { PICTURE_ORDER, PICTURE_SOURCE_SIZE, type PictureOrder } from "@open-workspace/media-contracts/pictures";
import { HEIC_DECODER, heicDecoderFrom } from "./heic.ts";
import { defaultPictureLimits, drawPicture, pictureLimitsFrom, PictureRefused, type PictureOptions } from "./pictures.ts";
import { serveCovers } from "./server.ts";

const COLORS = { red: [255, 0, 0, 255], green: [0, 255, 0, 255], blue: [0, 0, 255, 255], yellow: [255, 255, 0, 255] };
/** A picture whose four quarters have a color each: red and green above, blue and yellow below. */
function quarters(width: number, height: number) {
  const canvas = createCanvas(width, height), context = canvas.getContext("2d");
  for (const [at, name] of Object.keys(COLORS).entries()) {
    context.fillStyle = `rgb(${COLORS[name as keyof typeof COLORS].slice(0, 3).join(",")})`;
    context.fillRect(at % 2 * width / 2, Math.floor(at / 2) * height / 2, width / 2, height / 2);
  }
  return canvas;
}
const le16 = (value: number) => [value & 255, (value >> 8) & 255], le32 = (value: number) => [...le16(value), ...le16(value >>> 16)];

interface Tiff {
  width: number; height: number; data: Uint8Array; orientation?: number; compression?: number; pages?: number; strips?: number;
  /** How the samples are to be read, and the differences between them: RGB, and none. */
  photometric?: number; predictor?: number;
  /** The rows lie in one tile of this size in place of a strip. */
  tile?: { width: number; height: number };
}
/** A TIFF of 8-bit RGB rows in one strip or one tile, written by hand so that its header can lie. */
function tiff({ width, height, data, orientation = 1, compression = 1, pages = 1, strips = 1, photometric = 2, predictor = 1, tile }: Tiff) {
  const parts: Uint8Array[] = [Buffer.from("II*\0"), Buffer.from(le32(8))];
  const tags = tile ? 12 : 11, directory = 2 + tags * 12 + 4, bits = 8 + directory * pages, strip = bits + 6;
  const entry = (tag: number, type: number, count: number, value: number) => [...le16(tag), ...le16(type), ...le32(count), ...le32(value)];
  for (let page = 0; page < pages; page++) {
    parts.push(Buffer.from([...le16(tags), ...entry(256, 4, 1, width), ...entry(257, 4, 1, height), ...entry(258, 3, 3, bits), ...entry(259, 3, 1, compression),
      ...entry(262, 3, 1, photometric), ...(tile ? [] : entry(273, 4, strips, strip)), ...entry(274, 3, 1, orientation), ...entry(277, 3, 1, 3),
      ...(tile ? entry(317, 3, 1, predictor) : [...entry(278, 4, 1, height), ...entry(279, 4, 1, data.length), ...entry(317, 3, 1, predictor)]),
      ...(tile ? [...entry(322, 4, 1, tile.width), ...entry(323, 4, 1, tile.height), ...entry(324, 4, 1, strip), ...entry(325, 4, 1, data.length)] : []), ...le32(page + 1 < pages ? 8 + directory * (page + 1) : 0)]));
  }
  parts.push(Buffer.from([...le16(8), ...le16(8), ...le16(8)]), data);
  return Buffer.concat(parts);
}
const rgb = (width: number, height: number) => Buffer.from(quarters(width, height).getContext("2d").getImageData(0, 0, width, height).data.filter((_, at) => at % 4 !== 3));

/** The colors in the middle of the four quarters of a drawn picture, by name, and its size. */
async function seen(bytes: Uint8Array) {
  const image = await loadImage(Buffer.from(bytes)), canvas = createCanvas(image.width, image.height), context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  const name = (x: number, y: number) => {
    const [red, green, blue] = context.getImageData(Math.floor(image.width * x), Math.floor(image.height * y), 1, 1).data;
    return Object.entries(COLORS).find(([, color]) => Math.abs(color[0] - red) + Math.abs(color[1] - green) + Math.abs(color[2] - blue) < 24)?.[0];
  };
  return { size: [image.width, image.height], colors: [name(0.25, 0.25), name(0.75, 0.25), name(0.25, 0.75), name(0.75, 0.75)] };
}
const upright = ["red", "green", "blue", "yellow"];
const limits = (change: Partial<PictureOptions> = {}) => ({ ...defaultPictureLimits, ...change });
const refusedAs = (reason: string) => (error: unknown) => error instanceof PictureRefused && error.reason === reason;

function started(context: TestContext, pictures?: PictureOptions) {
  const service = serveCovers({ pageRoot: "/nonexistent/workspace-render-page", pictures });
  context.after(() => service.close());
  const draw = (payload: Buffer, order: PictureOrder | string) => service.inject({
    method: "POST", url: "/picture/draw", payload, headers: { "content-type": "application/octet-stream", [PICTURE_ORDER]: typeof order === "string" ? order : JSON.stringify(order) },
  });
  return { service, draw };
}

test("draws a result as the content states it, with the covers' renderer missing", async (context) => {
  const { service, draw } = started(context);
  const ready = (await service.inject("/picture/ready")).json() as { ready: boolean; sources: string[] };
  assert.equal(ready.ready, true);
  assert.ok(ready.sources.includes("image/tiff") && !ready.sources.includes("image/heic"));
  const png = await quarters(80, 40).encode("png");
  const whole = await draw(png, { type: "image/png" });
  assert.equal(whole.statusCode, 200, whole.body.slice(0, 200));
  assert.equal(whole.headers["content-type"], "image/png");
  assert.equal(whole.headers[PICTURE_SOURCE_SIZE], "80,40");
  assert.deepEqual(await seen(whole.rawPayload), { size: [80, 40], colors: upright });
  // One turn counterclockwise: what was on the right is on top.
  const turned = await draw(png, { type: "image/jpeg", source: { width: 80, height: 40 }, transform: { turns: 1, angle: 0, frame: { cx: 20, cy: 40, width: 40, height: 80 } } });
  assert.deepEqual([...turned.rawPayload.subarray(0, 2)], [0xff, 0xd8]);
  assert.deepEqual(await seen(turned.rawPayload), { size: [40, 80], colors: ["green", "yellow", "red", "blue"] });
  const small = await draw(png, { type: "image/webp", width: 20 });
  assert.deepEqual(await seen(small.rawPayload), { size: [20, 10], colors: upright });
});

test("an order it does not know is refused before anything is drawn", async (context) => {
  const { draw } = started(context);
  const png = await quarters(8, 8).encode("png");
  for (const order of ["", "not json", '{"type":"image/gif"}', '{"type":"image/png","width":0}', '{"type":"image/png","transform":{"turns":5}}']) {
    assert.equal((await draw(png, order)).statusCode, 400, order);
  }
});

test("a TIFF is read, plain and deflated, upright, when it has one page", async () => {
  const data = rgb(40, 20);
  for (const compression of [1, 8]) {
    const drawn = await drawPicture(tiff({ width: 40, height: 20, data: compression === 8 ? deflateSync(data) : data, compression }), { type: "image/png" }, limits());
    assert.deepEqual([drawn.width, drawn.height], [40, 20]);
    assert.deepEqual(await seen(drawn.bytes), { size: [40, 20], colors: upright });
  }
  // Written on its side: the picture's top is at the right of what is stored.
  const side = await drawPicture(tiff({ width: 40, height: 20, data, orientation: 6 }), { type: "image/png" }, limits());
  assert.deepEqual(await seen(side.bytes), { size: [20, 40], colors: ["blue", "red", "yellow", "green"] });
  await assert.rejects(drawPicture(tiff({ width: 40, height: 20, data, pages: 2 }), { type: "image/png" }, limits()), refusedAs("pages"));
});

test("the orientations a browser and the decoder disagree on come out as in the browser", async () => {
  const exif = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0, 0, 0, 0, 0]);
  const png = await quarters(80, 40).encode("png"), at = 33, length = Buffer.alloc(4);
  length.writeUInt32BE(exif.length);
  const body = Buffer.concat([Buffer.from("eXIf"), exif]), check = Buffer.alloc(4);
  check.writeUInt32BE(crc32(body));
  const turned = await drawPicture(Buffer.concat([png.subarray(0, at), length, body, check, png.subarray(at)]), { type: "image/png" }, limits());
  assert.deepEqual(await seen(turned.bytes), { size: [40, 80], colors: ["blue", "red", "yellow", "green"] });
});

test("what is no picture, moves or is coded with HEVC is refused with its reason", async (context) => {
  const { draw } = started(context);
  const reason = async (bytes: Buffer | string) => { const answer = await draw(Buffer.from(bytes as string, "latin1"), { type: "image/png" }); return [answer.statusCode, answer.json().reason]; };
  assert.deepEqual(await reason("plain text"), [422, "type"]);
  assert.deepEqual(await reason('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><script>1</script></svg>'), [422, "type"]);
  assert.deepEqual(await reason("GIF89a\x01\0\x01\0"), [422, "type"]);
  assert.deepEqual(await reason("\0\0\0\x18ftypheic\0\0\0\0mif1heic"), [422, "heic"]);
  const png = await quarters(8, 8).encode("png");
  assert.deepEqual(await reason(png.subarray(0, 40).toString("latin1")), [422, "decode"]);
});

test("a header that promises too much is refused before it is decoded, and so is a strip that inflates too far", async () => {
  const png = await quarters(80, 40).encode("png");
  const lying = Buffer.from(png);
  lying.writeUInt32BE(1_000_000, 16);
  lying.writeUInt32BE(1_000_000, 20);
  lying.writeUInt32BE(crc32(lying.subarray(12, 29)), 29);
  const began = Date.now();
  await assert.rejects(drawPicture(lying, { type: "image/png" }, limits()), refusedAs("large"));
  assert.ok(Date.now() - began < 10_000);
  await assert.rejects(drawPicture(png, { type: "image/png" }, limits({ maxPixels: 3199 })), refusedAs("large"));
  await assert.rejects(drawPicture(png, { type: "image/png" }, limits({ maxSide: 79 })), refusedAs("large"));
  // The frame is as large as the source is said to be, so the source's word is held to the limits as well.
  await assert.rejects(drawPicture(png, { type: "image/png", source: { width: 100_000, height: 100_000 } }, limits()), refusedAs("large"));
  await assert.rejects(drawPicture(tiff({ width: 60_000, height: 60_000, data: Buffer.alloc(3) }), { type: "image/png" }, limits()), refusedAs("large"));
  const bomb = tiff({ width: 40, height: 20, compression: 8, data: deflateSync(Buffer.alloc(64 * 1024 * 1024)) });
  await assert.rejects(drawPicture(bomb, { type: "image/png" }, limits()), refusedAs("decode"));
});

test("a picture that takes too long or too much memory is ended, and the next one is drawn", async () => {
  const png = await quarters(80, 40).encode("png");
  await assert.rejects(drawPicture(png, { type: "image/png" }, limits({ timeoutMs: 1 })), refusedAs("time"));
  if (process.platform !== "win32") {
    const large = await createCanvas(9000, 9000).encode("png");
    await assert.rejects(drawPicture(large, { type: "image/png" }, limits({ maxMemoryBytes: 64 * 1024 * 1024 })), (error: unknown) => error instanceof PictureRefused && ["memory", "decode"].includes(error.reason));
  }
  const left = new AbortController();
  const given = drawPicture(png, { type: "image/png" }, limits(), left.signal);
  left.abort(new Error("gone"));
  await assert.rejects(given, /gone/);
  assert.equal((await drawPicture(png, { type: "image/png" }, limits())).width, 80);
});

test("more pictures than may wait are told when to come back", async (context) => {
  const { draw } = started(context, limits({ concurrency: 1, waiting: 1 }));
  const png = await quarters(80, 40).encode("png");
  const answers = await Promise.all([1, 2, 3, 4].map(() => draw(png, { type: "image/png" })));
  assert.deepEqual(answers.map(({ statusCode }) => statusCode).sort(), [200, 200, 429, 429]);
  assert.equal(answers.find(({ statusCode }) => statusCode === 429)?.headers["retry-after"], "2");
  // The places are given back.
  assert.equal((await draw(png, { type: "image/png" })).statusCode, 200);
});

test("a deployment sets the limits, and a wrong one is named", () => {
  assert.deepEqual(pictureLimitsFrom({}), defaultPictureLimits);
  assert.equal(pictureLimitsFrom({ WORKSPACE_PICTURES_MAX_MEGAPIXELS: "25" }).maxPixels, 25_000_000);
  assert.equal(pictureLimitsFrom({ WORKSPACE_PICTURES_TIMEOUT_SECONDS: "30" }).timeoutMs, 30_000);
  assert.throws(() => pictureLimitsFrom({ WORKSPACE_PICTURES_CONCURRENCY: "none" }), /WORKSPACE_PICTURES_CONCURRENCY/);
});

/** The container of a HEIC picture: its size as it is coded and the quarter turns it states, with nothing a decoder could read. */
function heic(width: number, height: number, turns = 0, brand = "heic") {
  const be32 = (value: number) => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
  const box = (name: string, ...body: number[]) => [...be32(body.length + 8), ...Buffer.from(name), ...body];
  return Buffer.from([...box("ftyp", ...Buffer.from(brand), 0, 0, 0, 0, ...Buffer.from("mif1heic")), ...box("meta", 0, 0, 0, 0,
    ...box("pitm", 0, 0, 0, 0, 0, 1),
    ...box("iprp", ...box("ipco", ...box("ispe", 0, 0, 0, 0, ...be32(width), ...be32(height)), ...box("irot", turns)), ...box("ipma", 0, 0, 0, 0, ...be32(1), 0, 1, 2, 1, 2)))]);
}
/**
 * A program that stands in for the one an operator installs: `body` runs with `args`, what it was called with. No test
 * uses a real HEIC decoder, and nothing here contains one.
 */
async function reader(context: TestContext, body: string, name = "heic-reader") {
  const directory = await mkdtemp(join(tmpdir(), "heic-reader-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const program = join(directory, name);
  await writeFile(program, `#!${process.execPath}\nconst fs = require("node:fs"), args = process.argv.slice(2);\n${body}\n`);
  await chmod(program, 0o755);
  return { directory, heic: heicDecoderFrom({ [HEIC_DECODER]: program })! };
}
/** A PNG that states an orientation beside its pixels. */
function stating(png: Buffer, orientation: number) {
  const exif = Buffer.from([0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0]);
  const body = Buffer.concat([Buffer.from("eXIf"), exif]), length = Buffer.alloc(4), check = Buffer.alloc(4);
  length.writeUInt32BE(exif.length);
  check.writeUInt32BE(crc32(body));
  return Buffer.concat([png.subarray(0, 33), length, body, check, png.subarray(33)]);
}
const ownDirectories = async () => (await readdir(tmpdir())).filter((name) => name.startsWith("workspace-picture-")).length;

test("a HEIC is read by the program the operator named, which is called one way and told nothing", async (context) => {
  const { directory, heic: named } = await reader(context, `
    fs.writeFileSync(__dirname + "/called.json", JSON.stringify({ args, env: Object.keys(process.env), cwd: process.cwd(), files: fs.readdirSync("."), input: fs.readFileSync(args[0]).toString("base64") }));
    fs.copyFileSync(__dirname + "/answer.png", args[1]);`);
  await writeFile(join(directory, "answer.png"), await quarters(80, 40).encode("png"));
  const { service, draw } = started(context, limits({ heic: named }));
  assert.ok((await service.inject("/picture/ready")).json().sources.includes("image/heic"));
  const before = await ownDirectories(), picture = heic(80, 40);
  const drawn = await draw(picture, { type: "image/png" });
  assert.equal(drawn.statusCode, 200, drawn.body.slice(0, 200));
  assert.equal(drawn.headers[PICTURE_SOURCE_SIZE], "80,40");
  assert.deepEqual(await seen(drawn.rawPayload), { size: [80, 40], colors: upright });
  const called = JSON.parse(await readFile(join(directory, "called.json"), "utf8"));
  assert.equal(called.args.length, 2);
  // macOS adds a name of its own to every process's environment.
  assert.deepEqual(called.env.filter((name: string) => !name.startsWith("__CF")), []);
  assert.deepEqual(called.files, ["picture.heic"]);
  assert.equal(called.input, picture.toString("base64"));
  assert.equal(await ownDirectories(), before);
});

test("a HEIC taken on its side is turned once, whether its reader turns it or leaves that to whoever shows it", async (context) => {
  // Stored 80 by 40 and shown 40 by 80, its top at the right of what is stored.
  const shown = { size: [40, 80], colors: ["blue", "red", "yellow", "green"] }, picture = heic(80, 40, 3);
  const coded = await quarters(80, 40).encode("png");
  const turned = (await drawPicture(stating(coded, 6), { type: "image/png" }, limits())).bytes;
  const copies = 'fs.copyFileSync(__dirname + "/answer.png", args.at(-1));';
  const libheif = await reader(context, copies);
  await writeFile(join(libheif.directory, "answer.png"), stating(turned, 6));
  assert.deepEqual(await seen((await drawPicture(picture, { type: "image/png" }, limits({ heic: libheif.heic }))).bytes), shown);
  // As sips does on macOS, with its own arguments.
  const sips = await reader(context, `if (args.slice(0, 3).join(" ") !== "-s format png" || args[4] !== "--out") process.exit(1);\n${copies}`, "sips");
  await writeFile(join(sips.directory, "answer.png"), stating(coded, 6));
  assert.deepEqual(await seen((await drawPicture(picture, { type: "image/png" }, limits({ heic: sips.heic }))).bytes), shown);
});

/** The color at a point of a drawn picture, with how opaque it is. */
async function at(bytes: Uint8Array, ...points: [number, number][]) {
  const image = await loadImage(Buffer.from(bytes)), canvas = createCanvas(image.width, image.height), context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  return points.map(([x, y]) => [...context.getImageData(x, y, 1, 1).data]);
}
function plain(width: number, height: number, color: string) {
  const canvas = createCanvas(width, height), context = canvas.getContext("2d");
  context.fillStyle = color;
  context.fillRect(0, 0, width, height);
  return canvas.encode("png");
}

test("a result is laid whole on a canvas for a model, with nothing of what its frame leaves out", async () => {
  const picture = await quarters(80, 40).encode("png"), empty = [0, 0, 0, 0];
  // The right half alone, 40 by 40, on a wide canvas: centred, and the red and blue beside it are not there.
  const { bytes } = await drawPicture(picture, {
    type: "image/png", transform: { turns: 0, angle: 0, frame: { cx: 60, cy: 20, width: 40, height: 40 } }, canvas: { width: 300, height: 200 },
  }, limits());
  assert.deepEqual(await at(bytes, [40, 20], [150, 20], [150, 180], [260, 180]), [empty, COLORS.green, COLORS.yellow, empty]);
  const tilted = await drawPicture(picture, {
    type: "image/png", transform: { turns: 0, angle: 45, frame: { cx: 40, cy: 20, width: 10, height: 10 } }, canvas: { width: 300, height: 100 },
  }, limits());
  assert.deepEqual(await at(tilted.bytes, [98, 50], [202, 50]), [empty, empty]);
  await assert.rejects(drawPicture(picture, { type: "image/png", canvas: { width: 20_000, height: 10 } }, limits()), refusedAs("large"));
});

test("pictures are laid over a result, fading into it except where it ends, and the rest keeps its pixels", async () => {
  const picture = await quarters(80, 40).encode("png"), white = await plain(60, 60, "#fff"), black = await plain(8, 8, "#000");
  const body = Buffer.concat([picture, white, black]);
  const { bytes } = await drawPicture(body, {
    type: "image/png", over: [
      // A third of the white picture over the top left, up to the edges there.
      { bytes: white.length, from: { x: 20, y: 20, width: 20, height: 20 }, to: { x: 0, y: 0, width: 20, height: 20 }, replaces: true, soft: 4 },
      { bytes: black.length, to: { x: 70, y: 30, width: 10, height: 10 } },
    ],
  }, limits());
  const [corner, middle, edge, beside, over, rest] = await at(bytes, [0, 0], [10, 10], [19, 10], [21, 10], [75, 35], [65, 35]);
  assert.deepEqual([corner, middle, beside, over, rest], [[255, 255, 255, 255], [255, 255, 255, 255], COLORS.red, [0, 0, 0, 255], COLORS.yellow]);
  assert.ok(edge[1] > 0 && edge[1] < 120 && edge[3] === 255, `the edge fades: ${edge}`);
  // What became see-through is see-through, down to the edge it fades at.
  const clear = await createCanvas(10, 10).encode("png");
  const cleared = await drawPicture(Buffer.concat([picture, clear]), { type: "image/png", over: [{ bytes: clear.length, to: { x: 10, y: 10, width: 10, height: 10 }, replaces: true, soft: 2 }] }, limits());
  assert.deepEqual(await at(cleared.bytes, [15, 15], [9, 15], [21, 15]), [[0, 0, 0, 0], COLORS.red, COLORS.red]);
  // A layer that is no picture, or a larger one than the limits, is refused like a source.
  const broken = Buffer.concat([picture, Buffer.from("not a picture")]);
  await assert.rejects(drawPicture(broken, { type: "image/png", over: [{ bytes: 13, to: { x: 0, y: 0, width: 9, height: 9 } }] }, limits()), PictureRefused);
  await assert.rejects(drawPicture(Buffer.concat([picture, white]), { type: "image/png", over: [{ bytes: white.length, to: { x: 0, y: 0, width: 9, height: 9 } }] }, limits({ maxPixels: 3400 })), refusedAs("large"));
});

test("an order whose layers hold more bytes than the body is refused", async (context) => {
  const { draw } = started(context, limits());
  const picture = await quarters(80, 40).encode("png");
  for (const over of [[{ bytes: picture.length, to: { x: 0, y: 0, width: 5, height: 5 } }], [], [{ bytes: 5 }], [{ bytes: 5, to: { x: 0, y: 0, width: 0, height: 5 } }]]) {
    assert.equal((await draw(picture, { type: "image/png", over } as PictureOrder)).statusCode, 400, JSON.stringify(over));
  }
});

test("a HEIC larger than the limits, broken or moving is refused before its reader is started", async (context) => {
  const { directory, heic: named } = await reader(context, 'fs.writeFileSync(__dirname + "/called", "");');
  const draw = (bytes: Buffer, change: Partial<PictureOptions> = {}) => drawPicture(bytes, { type: "image/png" }, limits({ heic: named, ...change }));
  await assert.rejects(draw(heic(60_000, 60_000)), refusedAs("large"));
  await assert.rejects(draw(heic(80, 40), { maxPixels: 3199 }), refusedAs("large"));
  await assert.rejects(draw(heic(80, 40).subarray(0, 60)), refusedAs("decode"));
  await assert.rejects(draw(heic(80, 40, 0, "hevc")), refusedAs("animated"));
  assert.equal((await readdir(directory)).includes("called"), false);
});

/** Rows as PackBits: each byte on its own, then the last two as one run, so that both forms are there. */
const packed = (data: Buffer) => Buffer.concat([...Array.from({ length: Math.ceil((data.length - 2) / 100) }, (_, at) => {
  const piece = data.subarray(at * 100, Math.min(data.length - 2, at * 100 + 100));
  return Buffer.concat([Buffer.from([piece.length - 1]), piece]);
}), Buffer.from([255, data[data.length - 1]])]);

test("a TIFF in tiles is drawn as one in strips is, plain, deflated and in PackBits", async () => {
  const size = { width: 40, height: 20 }, tile = { width: 48, height: 32 }, rows = rgb(48, 32), whole = rgb(40, 20);
  // The picture's rows in the top left of the tile, which reaches beyond it.
  for (let y = 0; y < 20; y++) rows.set(whole.subarray(y * 120, y * 120 + 120), y * 144);
  for (const [compression, data] of [[1, rows], [8, deflateSync(rows)], [32773, packed(rows)]] as const) {
    const drawn = await drawPicture(tiff({ ...size, tile, compression, data }), { type: "image/png" }, limits());
    assert.deepEqual([drawn.width, drawn.height, await seen(drawn.bytes)], [40, 20, { size: [40, 20], colors: upright }], String(compression));
  }
  assert.deepEqual((await seen((await drawPicture(tiff({ ...size, compression: 32773, data: packed(whole) }), { type: "image/png" }, limits())).bytes)).colors, upright);
});

test("a TIFF in a form the library does not read, or with rows missing, is refused and never drawn empty", async () => {
  const data = rgb(40, 20), size = { width: 40, height: 20 };
  const refused = (change: Partial<Tiff>) => assert.rejects(drawPicture(tiff({ ...size, data, ...change }), { type: "image/png" }, limits()), refusedAs("decode"), JSON.stringify({ ...change, data: change.data?.length }));
  // Zstandard, JPEG 2000 and no compression anyone named; CIELab, the colors of a mask, and more colors than samples.
  for (const compression of [50000, 34712, 12345]) await refused({ compression });
  for (const photometric of [8, 4, 5]) await refused({ photometric });
  // Differences of floating numbers.
  await refused({ compression: 8, data: deflateSync(data), predictor: 3 });
  for (const tile of [undefined, { width: 48, height: 32 }]) {
    await refused({ tile, data: data.subarray(0, 300) });
    await refused({ tile, compression: 8, data: deflateSync(data.subarray(0, 300)) });
    await refused({ tile, compression: 32773, data: packed(data.subarray(0, 300)) });
  }
  // A strip that is said to lie beyond the end of the file.
  await refused({ data: Buffer.alloc(0) });
});

test("a HEIC reader that fails, hangs, floods or answers no picture ends with the picture's refusal, and the next is drawn", async (context) => {
  context.mock.method(console, "warn", () => undefined);
  const before = await ownDirectories(), picture = heic(80, 40);
  const refused = async (body: string, reason: string, change: Partial<PictureOptions> = {}) => {
    const { directory, heic: named } = await reader(context, body);
    await assert.rejects(drawPicture(picture, { type: "image/png" }, limits({ heic: named, ...change })), refusedAs(reason), body);
    return directory;
  };
  await refused("process.exit(1);", "decode");
  await refused("", "decode");
  await refused('fs.writeFileSync(args[1], "not a picture");', "decode");
  await refused('fs.writeFileSync(args[1], "GIF89a");', "decode");
  // Neither a link to a file of the machine nor a directory is taken for the answer.
  await refused('fs.copyFileSync(args[0], __dirname + "/elsewhere"); fs.symlinkSync(__dirname + "/elsewhere", args[1]);', "decode");
  await refused("fs.mkdirSync(args[1]);", "decode");
  // A PNG whose header promises more than its HEIC's did is held to the limits like any other.
  const lying = Buffer.from(await quarters(80, 40).encode("png"));
  lying.writeUInt32BE(1_000_000, 16);
  lying.writeUInt32BE(crc32(lying.subarray(12, 29)), 29);
  await refused(`fs.writeFileSync(args[1], Buffer.from("${lying.toString("base64")}", "base64"));`, "large");
  // Standard output goes nowhere, and a file is watched as it grows.
  await refused('const out = fs.openSync(args[1], "w"), much = Buffer.alloc(1 << 20); for (;;) { fs.writeSync(out, much); fs.writeSync(1, much); }', "decode");
  await refused('fs.writeFileSync(args[1], Buffer.alloc(4096, 1));', "decode", { maxBytes: 2048 });
  await refused("const held = []; setInterval(() => held.push(Buffer.alloc(32 << 20, 1)), 10);", "memory", { maxMemoryBytes: 256 * 1024 * 1024 });
  // What it started goes with it.
  const beats = 'setInterval(() => fs.writeFileSync(__dirname + "/beat", String(Date.now())), 20);';
  const directory = await refused(`require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(beats)}.replace("__dirname", JSON.stringify(__dirname)).replace("fs.", 'require("node:fs").')], { stdio: "ignore" }); setInterval(() => {}, 1000);`, "time", { timeoutMs: 3000 });
  const last = await readFile(join(directory, "beat"), "utf8");
  await wait(300);
  assert.equal(await readFile(join(directory, "beat"), "utf8"), last);
  assert.equal(await ownDirectories(), before);
  const png = await quarters(80, 40).encode("png");
  assert.equal((await drawPicture(png, { type: "image/png" }, limits())).width, 80);
});

test("the HEIC reader is one program's absolute path, checked as the service starts", async (context) => {
  assert.equal(heicDecoderFrom({}), undefined);
  assert.equal(heicDecoderFrom({ [HEIC_DECODER]: " " }), undefined);
  const { directory, heic: named } = await reader(context, "");
  await mkdir(join(directory, "folder"));
  await writeFile(join(directory, "plain"), "");
  for (const wrong of ["heif-dec", "/nonexistent/heif-dec", `${named.program} --quality 90`, join(directory, "folder"), join(directory, "plain")]) {
    assert.throws(() => heicDecoderFrom({ [HEIC_DECODER]: wrong }), /WORKSPACE_PICTURES_HEIC_DECODER/, wrong);
  }
});
