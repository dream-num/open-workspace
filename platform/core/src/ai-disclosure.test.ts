import assert from "node:assert/strict";
import { test } from "node:test";
import {
  IPTC_TRAINED_ALGORITHMIC_MEDIA,
  buildC2paJumbfBox,
  buildC2paManifestPayload,
  buildGb45438Payload,
  defaultDisclosurePolicy,
  effectiveDisclosurePolicy,
  embedHtmlAiDisclosure,
  embedJpegAiMetadata,
  embedMp3AiMetadata,
  embedMp4AiMetadata,
  embedPdfAiMetadata,
  embedPngAiMetadata,
  embedWavAiMetadata,
  embedWebmOrOggAiMetadata,
  embedWebpAiMetadata,
  formatChatPlatformDisclosure,
  formatMeetingAnnouncement,
  inspectCoreAiProvenance,
  inspectHtmlAiDisclosure,
  inspectJpegAiMetadata,
  inspectMp3AiMetadata,
  inspectMp4AiMetadata,
  inspectPdfAiMetadata,
  inspectPngAiMetadata,
  inspectWavAiMetadata,
  inspectWebmOrOggAiMetadata,
  inspectWebpAiMetadata,
  makePngChunk,
  parseC2paJumbfBox,
  resolveJurisdictionRegime,
  validateDisclosurePolicyUpdate,
} from "./ai-disclosure.ts";

const PNG_SIG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function minimalPng(): Uint8Array {
  const ihdr = new Uint8Array([0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0]);
  // Valid 1x1 transparent RGBA zlib stream
  const idat = new Uint8Array([0x78, 0x9c, 0x63, 0x60, 0x00, 0x02, 0x00, 0x00, 0x05, 0x00, 0x01]);
  const parts = [PNG_SIG, makePngChunk("IHDR", ihdr), makePngChunk("IDAT", idat), makePngChunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((sum, p) => sum + p.byteLength, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.byteLength; }
  return out;
}

function minimalJpeg(): Uint8Array {
  // SOI + APP0 (JFIF) + SOF0 (1x1) + SOS + EOI
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x00,
    0xff, 0xd9,
  ]);
}

function minimalWebp(): Uint8Array {
  // Minimal RIFF WEBP with VP8L header (width=4, height=4)
  const vp8l = new Uint8Array([0x2f, 0x03, 0xc0, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const out = new Uint8Array(12 + 8 + vp8l.byteLength);
  out.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  const size = 4 + 8 + vp8l.byteLength;
  out[4] = size & 0xff; out[5] = (size >>> 8) & 0xff; out[6] = (size >>> 16) & 0xff; out[7] = (size >>> 24) & 0xff;
  out.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  out.set([0x56, 0x50, 0x38, 0x4c], 12); // VP8L
  out[16] = vp8l.byteLength;
  out.set(vp8l, 20);
  return out;
}

function minimalWav(): Uint8Array {
  const out = new Uint8Array(44);
  const enc = new TextEncoder();
  out.set(enc.encode("RIFF"), 0);
  out[4] = 36;
  out.set(enc.encode("WAVEfmt "), 8);
  out[16] = 16; out[20] = 1; out[22] = 1;
  out.set(enc.encode("data"), 36);
  return out;
}

function minimalMp4(): Uint8Array {
  // 20-byte ftyp box ("isom")
  const out = new Uint8Array(20);
  out[3] = 20;
  out.set(new TextEncoder().encode("ftypisom\x00\x00\x02\x00isom"), 4);
  return out;
}

function minimalPdf(): Uint8Array {
  const pdf = [
    "%PDF-1.4",
    "1 0 obj",
    "<< /Type /Catalog /Pages 2 0 R >>",
    "endobj",
    "2 0 obj",
    "<< /Type /Pages /Kids [] /Count 0 >>",
    "endobj",
    "xref",
    "0 3",
    "0000000000 65535 f ",
    "0000000009 00000 n ",
    "0000000058 00000 n ",
    "trailer",
    "<< /Size 3 /Root 1 0 R >>",
    "startxref",
    "110",
    "%%EOF",
    "",
  ].join("\n");
  return new TextEncoder().encode(pdf);
}

const sampleInput = {
  modelUse: "office.illustration",
  generatedAt: "2026-12-07T08:00:00.000Z",
  humanEdited: false,
  contentKind: "media" as const,
  serviceProviderCode: "CN-ICP-2026-0001",
};

test("jurisdiction resolver maps CN, EU/EEA, JP, US, CA, and OTHER accurately", () => {
  assert.equal(resolveJurisdictionRegime("cn-east"), "CN");
  assert.equal(resolveJurisdictionRegime("cn"), "CN");
  assert.equal(resolveJurisdictionRegime("primary", "Shanghai, China"), "CN");
  assert.equal(resolveJurisdictionRegime("cn-hk", "Hong Kong"), "OTHER");
  assert.equal(resolveJurisdictionRegime("eu-central"), "EU");
  assert.equal(resolveJurisdictionRegime("de-frankfurt"), "EU");
  assert.equal(resolveJurisdictionRegime("primary", "Dublin, Ireland"), "EU");
  assert.equal(resolveJurisdictionRegime("jp-tokyo"), "JP");
  assert.equal(resolveJurisdictionRegime("ap-northeast-1"), "JP");
  assert.equal(resolveJurisdictionRegime("us-east"), "US");
  assert.equal(resolveJurisdictionRegime("ca-central"), "CA");
  assert.equal(resolveJurisdictionRegime("local-primary"), "OTHER");
});

test("jurisdiction policy enforces mandatory locks in CN and EU while allowing style changes in JP", () => {
  const base = defaultDisclosurePolicy("ws-1");
  const cnPolicy = effectiveDisclosurePolicy({ ...base, explicitEnabled: false, implicitEnabled: false, interactionEnabled: false }, "cn-east");
  assert.equal(cnPolicy.jurisdiction.regime, "CN");
  assert.equal(cnPolicy.explicitEnabled, true);
  assert.equal(cnPolicy.implicitEnabled, true);
  assert.equal(cnPolicy.interactionEnabled, true);
  assert.equal(cnPolicy.locks.explicitLocked, true);
  assert.equal(cnPolicy.locks.serviceProviderCodeRequired, true);

  const cnRefusal = validateDisclosurePolicyUpdate({ explicitEnabled: false }, "cn-east");
  assert.equal(cnRefusal.ok, false);
  if (!cnRefusal.ok) {
    assert.equal(cnRefusal.code, "forbidden");
    assert.match(cnRefusal.reason, /GB 45438-2025/);
  }
  const cnImplicitRefusal = validateDisclosurePolicyUpdate({ implicitEnabled: false }, "cn-east");
  assert.equal(cnImplicitRefusal.ok, false);

  const euRefusal = validateDisclosurePolicyUpdate({ interactionEnabled: false }, "eu-central");
  assert.equal(euRefusal.ok, false);
  if (!euRefusal.ok) assert.match(euRefusal.reason, /EU AI Act/);
  const euImplicitRefusal = validateDisclosurePolicyUpdate({ implicitEnabled: false }, "eu-central");
  assert.equal(euImplicitRefusal.ok, false);

  const jpStyleChange = validateDisclosurePolicyUpdate(
    { styles: { media: { style: "caption", label: "AI Assisted", placement: "bottom-left" } } },
    "jp-tokyo",
  );
  assert.deepEqual(jpStyleChange, { ok: true });
  const jpToggle = validateDisclosurePolicyUpdate({ explicitEnabled: false }, "jp-tokyo");
  assert.deepEqual(jpToggle, { ok: true });
});

test("privacy invariant: C2PA and GB 45438 payloads never carry userId or personal names", () => {
  const inputWithExtra = {
    ...sampleInput,
    userId: "user-secret-123",
    userName: "Ada Lovelace",
    email: "ada@example.com",
  } as typeof sampleInput;
  const gb = buildGb45438Payload(inputWithExtra);
  const manifest = buildC2paManifestPayload(inputWithExtra);
  const serialized = JSON.stringify({ gb, manifest });
  assert.ok(!serialized.includes("user-secret-123"));
  assert.ok(!serialized.includes("Ada Lovelace"));
  assert.ok(!serialized.includes("ada@example.com"));
  assert.equal(gb.Label, "1");
  assert.equal(gb.ReservedCode1, "office.illustration");
  assert.equal(manifest.claim_generator, "Open Workspace");
  assert.equal(manifest.assertions[1].data["iptcExt:DigitalSourceType"], IPTC_TRAINED_ALGORITHMIC_MEDIA);
});

test("C2PA JUMBF superbox round-trips cleanly", () => {
  const box = buildC2paJumbfBox(sampleInput);
  const parsed = parseC2paJumbfBox(box);
  assert.equal(parsed.validC2pa, true);
  assert.equal(parsed.manifest?.claim_generator, "Open Workspace");
});

test("PNG, JPEG, WebP, WAV, MP3, MP4, OGG/WebM, PDF, and HTML round-trip C2PA + GB 45438 metadata", () => {
  // PNG
  const pngOut = embedPngAiMetadata(minimalPng(), sampleInput);
  const pngInspect = inspectPngAiMetadata(pngOut);
  assert.equal(pngInspect.containsAiGenerated, true);
  assert.ok(pngInspect.standards.includes("c2pa"));
  assert.ok(pngInspect.standards.includes("gb45438"));
  assert.ok(pngInspect.standards.includes("iptc_xmp"));
  assert.equal(pngInspect.modelUse, "office.illustration");
  assert.equal(pngInspect.serviceProviderCode, "CN-ICP-2026-0001");
  assert.equal(inspectCoreAiProvenance(minimalPng()).containsAiGenerated, false);

  // JPEG
  const jpegOut = embedJpegAiMetadata(minimalJpeg(), sampleInput);
  const jpegInspect = inspectJpegAiMetadata(jpegOut);
  assert.equal(jpegInspect.containsAiGenerated, true);
  assert.ok(jpegInspect.standards.includes("c2pa"));
  assert.ok(jpegInspect.standards.includes("gb45438"));
  assert.equal(jpegInspect.modelUse, "office.illustration");

  // WebP
  const webpOut = embedWebpAiMetadata(minimalWebp(), sampleInput);
  const webpInspect = inspectWebpAiMetadata(webpOut);
  assert.equal(webpInspect.containsAiGenerated, true);
  assert.ok(webpInspect.standards.includes("c2pa"));
  assert.ok(webpInspect.standards.includes("gb45438"));

  // WAV
  const wavOut = embedWavAiMetadata(minimalWav(), { ...sampleInput, contentKind: "audio", modelUse: "office.speech" });
  const wavInspect = inspectWavAiMetadata(wavOut);
  assert.equal(wavInspect.containsAiGenerated, true);
  assert.ok(wavInspect.standards.includes("c2pa"));
  assert.ok(wavInspect.standards.includes("gb45438"));
  assert.equal(wavInspect.modelUse, "office.speech");

  // MP3
  const mp3Raw = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const mp3Out = embedMp3AiMetadata(mp3Raw, { ...sampleInput, contentKind: "audio", modelUse: "office.speech" });
  const mp3Inspect = inspectMp3AiMetadata(mp3Out);
  assert.equal(mp3Inspect.containsAiGenerated, true);
  assert.ok(mp3Inspect.standards.includes("c2pa"));
  assert.ok(mp3Inspect.standards.includes("gb45438"));

  // MP4
  const mp4Out = embedMp4AiMetadata(minimalMp4(), sampleInput);
  const mp4Inspect = inspectMp4AiMetadata(mp4Out);
  assert.equal(mp4Inspect.containsAiGenerated, true);
  assert.ok(mp4Inspect.standards.includes("c2pa"));
  assert.ok(mp4Inspect.standards.includes("gb45438"));

  // OGG / WebM
  const oggRaw = new TextEncoder().encode("OggS\x00\x02dummy");
  const oggOut = embedWebmOrOggAiMetadata(oggRaw, { ...sampleInput, contentKind: "audio" });
  const oggInspect = inspectWebmOrOggAiMetadata(oggOut);
  assert.equal(oggInspect.containsAiGenerated, true);
  assert.ok(oggInspect.standards.includes("c2pa"));
  assert.ok(oggInspect.standards.includes("gb45438"));

  // PDF
  const pdfOut = embedPdfAiMetadata(minimalPdf(), { ...sampleInput, humanEdited: true });
  const pdfInspect = inspectPdfAiMetadata(pdfOut);
  assert.equal(pdfInspect.containsAiGenerated, true);
  assert.ok(pdfInspect.standards.includes("c2pa"));
  assert.ok(pdfInspect.standards.includes("gb45438"));
  assert.equal(pdfInspect.humanEdited, true);

  // HTML
  const htmlIn = "<!doctype html><html><head><title>Demo</title></head><body><h1>Hello</h1></body></html>";
  const htmlOut = embedHtmlAiDisclosure(htmlIn, { ...sampleInput, contentKind: "published", explicitBanner: true });
  assert.match(htmlOut, /data-open-workspace-ai-banner="true"/);
  const htmlInspect = inspectHtmlAiDisclosure(htmlOut);
  assert.equal(htmlInspect.containsAiGenerated, true);
  assert.ok(htmlInspect.standards.includes("c2pa"));
  assert.ok(htmlInspect.standards.includes("gb45438"));
});

test("meeting announcement and chat platform disclosure formatters produce EN and zh-CN disclosures", () => {
  assert.match(formatMeetingAnnouncement("Mochi", "en-US"), /Mochi.*AI assistant/);
  assert.match(formatMeetingAnnouncement("Mochi", "zh-CN"), /AI 助手.*Mochi/);
  assert.equal(formatChatPlatformDisclosure("Summary ready", { agentName: "Mochi", locale: "en-US" }), "[AI · Mochi] Summary ready");
  assert.equal(formatChatPlatformDisclosure("总结已完成", { agentName: "小助手", locale: "zh-CN" }), "[AI 秘书 · 小助手] 总结已完成");
  // Idempotent when already badged
  assert.equal(formatChatPlatformDisclosure("[AI] Already badged", { locale: "en-US" }), "[AI] Already badged");
});
