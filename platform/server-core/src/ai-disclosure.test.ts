import assert from "node:assert/strict";
import { test } from "node:test";
import { deflateRawSync, deflateSync } from "node:zlib";
import { crc32, makePngChunk } from "@open-workspace/core/ai-disclosure";
import {
  decodePngRgba,
  embedAiProvenance,
  embedOoxmlAiMetadata,
  inspectAiProvenance,
  inspectOoxmlAiMetadata,
  stampVisibleLabelOnPng,
} from "./ai-disclosure.ts";

function createSolidPng(width: number, height: number, r: number, g: number, b: number): Uint8Array {
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  ihdr[0] = (width >>> 24) & 0xff; ihdr[1] = (width >>> 16) & 0xff; ihdr[2] = (width >>> 8) & 0xff; ihdr[3] = width & 0xff;
  ihdr[4] = (height >>> 24) & 0xff; ihdr[5] = (height >>> 16) & 0xff; ihdr[6] = (height >>> 8) & 0xff; ihdr[7] = height & 0xff;
  ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0;
    for (let x = 0; x < width; x++) {
      const idx = y * (stride + 1) + 1 + x * 4;
      raw[idx] = r; raw[idx + 1] = g; raw[idx + 2] = b; raw[idx + 3] = 255;
    }
  }
  const parts = [sig, makePngChunk("IHDR", ihdr), makePngChunk("IDAT", deflateSync(raw)), makePngChunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

function createMinimalZip(files: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder();
  const locals: Uint8Array[] = [];
  const cds: Uint8Array[] = [];
  let offset = 0;
  const u16 = (b: Uint8Array, o: number, v: number) => { b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; };
  const u32 = (b: Uint8Array, o: number, v: number) => { b[o] = v & 0xff; b[o + 1] = (v >>> 8) & 0xff; b[o + 2] = (v >>> 16) & 0xff; b[o + 3] = (v >>> 24) & 0xff; };

  for (const f of files) {
    const name = enc.encode(f.name);
    const comp = deflateRawSync(f.data);
    const crc = crc32(f.data);
    const lfh = new Uint8Array(30);
    u32(lfh, 0, 0x04034b50); u16(lfh, 4, 20); u16(lfh, 8, 8); u32(lfh, 14, crc);
    u32(lfh, 18, comp.byteLength); u32(lfh, 22, f.data.byteLength); u16(lfh, 26, name.byteLength);
    locals.push(lfh, name, comp);

    const cdh = new Uint8Array(46);
    u32(cdh, 0, 0x02014b50); u16(cdh, 4, 20); u16(cdh, 6, 20); u16(cdh, 10, 8); u32(cdh, 16, crc);
    u32(cdh, 20, comp.byteLength); u32(cdh, 24, f.data.byteLength); u16(cdh, 28, name.byteLength); u32(cdh, 42, offset);
    cds.push(cdh, name);
    offset += lfh.byteLength + name.byteLength + comp.byteLength;
  }
  const cdBytes = Buffer.concat(cds);
  const eocd = new Uint8Array(22);
  u32(eocd, 0, 0x06054b50); u16(eocd, 8, files.length); u16(eocd, 10, files.length);
  u32(eocd, 12, cdBytes.byteLength); u32(eocd, 16, offset);
  return Uint8Array.from(Buffer.concat([...locals, cdBytes, eocd]));
}

test("stampVisibleLabelOnPng composites visible corner badge pixels and preserves PNG dimensions & metadata", () => {
  const plain = createSolidPng(320, 180, 240, 244, 248);
  const stamped = embedAiProvenance(plain, {
    modelUse: "office.illustration",
    generatedAt: "2026-12-07T09:00:00.000Z",
    contentKind: "media",
    serviceProviderCode: "OW-TEST-001",
  }, {
    mediaType: "image/png",
    stampVisibleLabel: true,
    explicitLabel: "AI-generated",
  });

  const decoded = decodePngRgba(stamped);
  assert.ok(decoded, "stamped PNG must decode cleanly");
  assert.equal(decoded.width, 320);
  assert.equal(decoded.height, 180);

  // Verify top-left pixel remained original light color, while bottom-right badge region contains dark pill + white text pixels!
  const tlIdx = (5 * 320 + 5) * 4;
  assert.equal(decoded.rgba[tlIdx], 240);
  let darkPillPixels = 0;
  let brightGlyphPixels = 0;
  for (let y = 150; y < 176; y++) {
    for (let x = 220; x < 316; x++) {
      const idx = (y * 320 + x) * 4;
      const r = decoded.rgba[idx], g = decoded.rgba[idx + 1], b = decoded.rgba[idx + 2];
      if (r < 80 && g < 80 && b < 90) darkPillPixels++;
      if (r > 245 && g > 245 && b > 245) brightGlyphPixels++;
    }
  }
  assert.ok(darkPillPixels > 100, `expected dark pill background pixels, got ${darkPillPixels}`);
  assert.ok(brightGlyphPixels > 30, `expected white text glyph pixels, got ${brightGlyphPixels}`);

  // And verify C2PA + GB 45438 metadata survived alongside the visible pixel badge!
  const inspected = inspectAiProvenance(stamped, "image/png", "slide-chart.png");
  assert.equal(inspected.containsAiGenerated, true);
  assert.ok(inspected.standards.includes("c2pa"));
  assert.ok(inspected.standards.includes("gb45438"));
  assert.equal(inspected.modelUse, "office.illustration");
  assert.equal(inspected.serviceProviderCode, "OW-TEST-001");

  // Also test direct stampVisibleLabelOnPng with bottom-left placement
  const blStamped = stampVisibleLabelOnPng(plain, "AI-generated", { placement: "bottom-left" });
  const blDecoded = decodePngRgba(blStamped);
  assert.ok(blDecoded);
  let blDark = 0;
  for (let y = 150; y < 176; y++) {
    for (let x = 4; x < 100; x++) {
      const idx = (y * 320 + x) * 4;
      if (blDecoded.rgba[idx] < 80) blDark++;
    }
  }
  assert.ok(blDark > 100);
});

test("OOXML PPTX ZIP round-trips docProps/custom.xml and detects embedded ppt/media C2PA images", () => {
  const enc = new TextEncoder();
  const aiPng = embedAiProvenance(createSolidPng(160, 90, 220, 230, 240), {
    modelUse: "office.illustration",
    generatedAt: "2026-12-07T09:10:00.000Z",
    contentKind: "media",
  }, { mediaType: "image/png", stampVisibleLabel: true });

  const pptxWithEmbeddedAi = createMinimalZip([
    { name: "[Content_Types].xml", data: enc.encode(`<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>`) },
    { name: "_rels/.rels", data: enc.encode(`<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`) },
    { name: "ppt/media/image1.png", data: aiPng },
  ]);

  // Even before stamping document-level OOXML custom props, inspecting the PPTX finds the embedded AI PNG!
  const beforeDocStamp = inspectAiProvenance(pptxWithEmbeddedAi, "application/vnd.openxmlformats-officedocument.presentationml.presentation", "deck.pptx");
  assert.equal(beforeDocStamp.containsAiGenerated, true);
  assert.ok(beforeDocStamp.standards.includes("c2pa"));
  assert.ok(beforeDocStamp.standards.includes("gb45438"));
  assert.equal(beforeDocStamp.details.embeddedMediaCount, 1);

  // Now stamp OOXML document-level custom.xml metadata too and verify both coexist cleanly!
  const stampedPptx = embedOoxmlAiMetadata(pptxWithEmbeddedAi, {
    modelUse: "office.draft",
    generatedAt: "2026-12-07T09:15:00.000Z",
    contentKind: "text",
    serviceProviderCode: "OW-DECK-2026",
  });
  const afterDocStamp = inspectOoxmlAiMetadata(stampedPptx);
  assert.equal(afterDocStamp.containsAiGenerated, true);
  assert.ok(afterDocStamp.standards.includes("c2pa"));
  assert.ok(afterDocStamp.standards.includes("gb45438"));
  assert.equal(afterDocStamp.details.embeddedMediaCount, 1);
  assert.equal(afterDocStamp.serviceProviderCode, "OW-DECK-2026");
});

test("Round 1 regression: bounded decompression guards reject oversized payloads, huge PNG dimensions, and bomb ZIPs safely", () => {
  // 1. > 25 MB payload immediately returns emptyInspection()
  const oversized = new Uint8Array(25 * 1024 * 1024 + 16);
  const oversizedRes = inspectAiProvenance(oversized, "image/png", "huge.png");
  assert.equal(oversizedRes.containsAiGenerated, false);

  // 2. Malicious PNG claiming width=20000, height=20000 is rejected cleanly before inflation
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = new Uint8Array(13);
  new DataView(ihdr.buffer).setUint32(0, 20_000, false);
  new DataView(ihdr.buffer).setUint32(4, 20_000, false);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const evilPng = Uint8Array.from(Buffer.concat([sig, makePngChunk("IHDR", ihdr), makePngChunk("IDAT", deflateSync(new Uint8Array(16))), makePngChunk("IEND", new Uint8Array(0))]));
  assert.equal(decodePngRgba(evilPng), undefined);

  // 3. ZIP claiming > 4096 entries in EOCD is rejected immediately
  const fakeZip = createMinimalZip([{ name: "a.txt", data: new TextEncoder().encode("hi") }]);
  // Patch EOCD entry count at end - 12 to 5000
  const eocdOff = fakeZip.byteLength - 22;
  fakeZip[eocdOff + 10] = 5000 & 0xff;
  fakeZip[eocdOff + 11] = (5000 >>> 8) & 0xff;
  assert.equal(inspectOoxmlAiMetadata(fakeZip).containsAiGenerated, false);

  // 4. ZIP entry declaring > 16 MB uncompressed size is safely skipped without inflating
  const bombZip = createMinimalZip([{ name: "docProps/custom.xml", data: new TextEncoder().encode("<Properties/>") }]);
  // Patch uncompressed size in central directory header (offset of CD is read from EOCD)
  const cdOff = new DataView(bombZip.buffer).getUint32(bombZip.byteLength - 6, true);
  new DataView(bombZip.buffer).setUint32(cdOff + 24, 32 * 1024 * 1024, true);
  assert.equal(inspectOoxmlAiMetadata(bombZip).containsAiGenerated, false);

  // 5. HTML explicit-only stamping (implicitMetadata=false, stampVisibleLabel=true) & plain text passthrough
  const htmlBytes = new TextEncoder().encode("<html><head></head><body>Hi</body></html>");
  const bannerOnly = embedAiProvenance(htmlBytes, {
    modelUse: "sites.agent.write",
    generatedAt: "2026-12-07T09:15:00.000Z",
    contentKind: "published",
  }, {
    mediaType: "text/html",
    implicitMetadata: false,
    stampVisibleLabel: true,
    explicitLabel: "AI-generated",
  });
  const htmlStr = new TextDecoder().decode(bannerOnly);
  assert.match(htmlStr, /data-testid="published-ai-disclosure-banner"/);
  assert.equal(htmlStr.includes('name="aigc"'), false);

  const plainBytes = new TextEncoder().encode("plain text");
  const plainOut = embedAiProvenance(plainBytes, {
    modelUse: "office.draft",
    generatedAt: "2026-12-07T09:15:00.000Z",
    contentKind: "text",
  }, { mediaType: "text/plain" });
  assert.equal(plainOut, plainBytes);
});
