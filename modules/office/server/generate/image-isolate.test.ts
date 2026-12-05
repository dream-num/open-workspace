import assert from "node:assert/strict";
import { test } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { buildIsolatePrompt, inspectPngTransparency, validateIsolatedOutput } from "./image-isolate.ts";

function makePng(width: number, height: number, colorType: 2 | 6, transparentBorder = false): Uint8Array {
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
  header[9] = colorType;
  const bpp = colorType === 6 ? 4 : 3;
  const rows: Buffer[] = [];
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * bpp);
    for (let x = 0; x < width; x++) {
      const off = 1 + x * bpp;
      const border = x === 0 || y === 0;
      row[off] = 11;
      row[off + 1] = 87;
      row[off + 2] = 208;
      if (colorType === 6) row[off + 3] = transparentBorder && border ? 0 : 255;
    }
    rows.push(row);
  }
  return Uint8Array.from(Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]));
}

test("inspectPngTransparency distinguishes opaque RGB PNG from transparent RGBA PNG", () => {
  const rgb = makePng(8, 8, 2);
  const rgbaOpaque = makePng(8, 8, 6, false);
  const rgbaTransparent = makePng(8, 8, 6, true);

  assert.deepEqual(inspectPngTransparency(rgb), { isPng: true, colorType: 2, hasAlphaChannel: false, hasTransparentPixels: false });
  assert.deepEqual(inspectPngTransparency(rgbaOpaque), { isPng: true, colorType: 6, hasAlphaChannel: true, hasTransparentPixels: false });
  assert.deepEqual(inspectPngTransparency(rgbaTransparent), { isPng: true, colorType: 6, hasAlphaChannel: true, hasTransparentPixels: true });

  const validated = validateIsolatedOutput(rgbaTransparent, "image/png");
  assert.equal(validated.hasTransparency, true);
  assert.equal(validated.width, 8);
  assert.equal(validated.height, 8);
  assert.match(buildIsolatePrompt("blue bottle"), /blue bottle/);
});
