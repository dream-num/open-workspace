import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { createCanvas, loadImage } from "@napi-rs/canvas";
import { PICTURE_ORDER, PICTURE_SOURCE_SIZE, type PictureOrder } from "@open-workspace/media-contracts/pictures";
import { defaultPictureLimits, drawPicture, pictureLimitsFrom, PictureRefused, type PictureLimits } from "./pictures.ts";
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

interface Tiff { width: number; height: number; data: Uint8Array; orientation?: number; compression?: number; pages?: number; strips?: number }
/** A TIFF of 8-bit RGB rows in one strip, written by hand so that its header can lie. */
function tiff({ width, height, data, orientation = 1, compression = 1, pages = 1, strips = 1 }: Tiff) {
  const parts: Uint8Array[] = [Buffer.from("II*\0"), Buffer.from(le32(8))];
  const tags = 10, directory = 2 + tags * 12 + 4, bits = 8 + directory * pages, strip = bits + 6;
  const entry = (tag: number, type: number, count: number, value: number) => [...le16(tag), ...le16(type), ...le32(count), ...le32(value)];
  for (let page = 0; page < pages; page++) {
    parts.push(Buffer.from([...le16(tags), ...entry(256, 4, 1, width), ...entry(257, 4, 1, height), ...entry(258, 3, 3, bits), ...entry(259, 3, 1, compression),
      ...entry(262, 3, 1, 2), ...entry(273, 4, strips, strip), ...entry(274, 3, 1, orientation), ...entry(277, 3, 1, 3), ...entry(278, 4, 1, height),
      ...entry(279, 4, 1, data.length), ...le32(page + 1 < pages ? 8 + directory * (page + 1) : 0)]));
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
const limits = (change: Partial<PictureLimits> = {}) => ({ ...defaultPictureLimits, ...change });
const refusedAs = (reason: string) => (error: unknown) => error instanceof PictureRefused && error.reason === reason;

function started(context: TestContext, pictures?: PictureLimits) {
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
