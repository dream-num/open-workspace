import assert from "node:assert/strict";
import { test } from "node:test";
import {
  detectAudioMediaType, extensionForAudio, fallbackSlideScript, joinAudio, MAX_SPOKEN_AUDIO_BYTES, narrationBatches, parsedSlideNarrations,
  slideNarrationMessages, splitDocumentSections, splitIntoChunks,
} from "./spoken.ts";
import type { SlideView } from "../tools/slides.ts";

function sampleWav(samples: number, options: { audioFormat?: number; channels?: number; sampleRate?: number; bitsPerSample?: number } = {}): Uint8Array {
  const audioFormat = options.audioFormat ?? 1;
  const channels = options.channels ?? 1;
  const sampleRate = options.sampleRate ?? 8000;
  const bitsPerSample = options.bitsPerSample ?? 16;
  const blockAlign = Math.max(1, channels * Math.ceil(bitsPerSample / 8));
  const dataBytes = samples * blockAlign;
  const buf = new Uint8Array(44 + dataBytes);
  const view = new DataView(buf.buffer);
  buf.set([0x52, 0x49, 0x46, 0x46], 0);
  view.setUint32(4, 36 + dataBytes, true);
  buf.set([0x57, 0x41, 0x56, 0x45], 8);
  buf.set([0x66, 0x6d, 0x74, 0x20], 12);
  view.setUint32(16, 16, true);
  view.setUint16(20, audioFormat, true);
  view.setUint16(22, channels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  buf.set([0x64, 0x61, 0x74, 0x61], 36);
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < dataBytes; i++) buf[44 + i] = i & 0xff;
  return buf;
}

test("splitDocumentSections splits headings into ordered sections and preserves leading text", () => {
  const sections = splitDocumentSections("# Intro\nWelcome everyone.\n## Progress\nMilestones done.\n## Next Steps\nLaunch Monday.");
  assert.equal(sections.length, 3);
  assert.deepEqual(sections.map((s) => s.heading), ["Intro", "Progress", "Next Steps"]);
  assert.deepEqual(sections.map((s) => s.index), [1, 2, 3]);
  assert.equal(sections[0].text, "Intro\nWelcome everyone.");
  assert.equal(sections[2].text, "Next Steps\nLaunch Monday.");

  const withPreamble = splitDocumentSections("Opening paragraph.\n# Details\nBody.");
  assert.equal(withPreamble.length, 2);
  assert.equal(withPreamble[0].heading, "");
  assert.equal(withPreamble[0].text, "Opening paragraph.");
  assert.equal(withPreamble[1].heading, "Details");

  assert.deepEqual(splitDocumentSections("   \n\n  "), []);
});

test("splitIntoChunks keeps chunks bounded and splits on sentence or paragraph boundaries", () => {
  const long = `${"First sentence here. ".repeat(15)}\n${"Second sentence here. ".repeat(15)}`;
  const chunks = splitIntoChunks(long, 220);
  assert.ok(chunks.length >= 3);
  for (const chunk of chunks) {
    assert.ok(chunk.length > 0 && chunk.length <= 220, `chunk length ${chunk.length}`);
  }
});

test("joinAudio merges compatible PCM WAV clips under one valid RIFF/WAVE header", () => {
  const a = sampleWav(100);
  const b = sampleWav(150);
  const c = sampleWav(50);
  // Even if the provider reports audio/mpeg, RIFF/WAVE bytes are detected as audio/wav.
  const merged = joinAudio([
    { bytes: a, mediaType: "audio/mpeg" },
    { bytes: b, mediaType: "audio/wav" },
    { bytes: c, mediaType: "audio/wav" },
  ]);
  assert.equal(merged.mediaType, "audio/wav");
  assert.equal(extensionForAudio(merged.mediaType), "wav");
  const expectedData = (100 + 150 + 50) * 2;
  assert.equal(merged.bytes.byteLength, 44 + expectedData);
  const view = new DataView(merged.bytes.buffer, merged.bytes.byteOffset, merged.bytes.byteLength);
  assert.equal(view.getUint32(4, true), 36 + expectedData);
  assert.equal(view.getUint32(40, true), expectedData);
});

test("joinAudio strips repeated ID3v2 headers when concatenating MP3 clips", () => {
  const id3 = Uint8Array.from([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04, 1, 2, 3, 4]);
  const frameA = Uint8Array.from([0xff, 0xfb, 0x90, 0x00, 10, 20]);
  const frameB = Uint8Array.from([0xff, 0xfb, 0x90, 0x00, 30, 40]);
  const clip1 = new Uint8Array(id3.length + frameA.length);
  clip1.set(id3, 0); clip1.set(frameA, id3.length);
  const clip2 = new Uint8Array(id3.length + frameB.length);
  clip2.set(id3, 0); clip2.set(frameB, id3.length);

  assert.equal(detectAudioMediaType(clip1, "audio/mpeg"), "audio/mpeg");
  const joined = joinAudio([
    { bytes: clip1, mediaType: "audio/mpeg" },
    { bytes: clip2, mediaType: "audio/mpeg" },
  ]);
  assert.equal(joined.mediaType, "audio/mpeg");
  assert.equal(joined.bytes.byteLength, clip1.length + frameB.length);
});

test("slide narration prompts isolate slide content and parsedSlideNarrations falls back cleanly", () => {
  const slide: SlideView = {
    id: "s-2", number: 2,
    elements: [
      { id: "e1", type: "placeholder", role: "title", text: "Budget Summary", left: 0, top: 0, width: 100, height: 30 },
      { id: "e2", type: "placeholder", role: "body", text: "Revenue grew 12%\nCosts held flat", left: 0, top: 40, width: 100, height: 60 },
    ],
  };
  const messages = slideNarrationMessages({ deckName: "Q3 Review", slides: [slide] }, "abcd1234");
  assert.equal(messages.length, 2);
  assert.match(String(messages[1].content), /<slides-abcd1234>/);
  assert.match(String(messages[1].content), /Budget Summary/);

  const parsed = parsedSlideNarrations({ scripts: [{ slideId: "s-2", script: "Revenue grew 12 percent while costs held flat." }] }, [slide]);
  assert.equal(parsed.get("s-2"), "Revenue grew 12 percent while costs held flat.");

  const invented = parsedSlideNarrations({ scripts: [{ slideId: slide.id, script: "Sales doubled to 24%." }] }, [slide]);
  assert.equal(invented.get(slide.id), fallbackSlideScript(slide));
  const copies = [0, 1, 2].map(index => ({
    ...slide, id: String(index), elements: [{ ...slide.elements[0], text: "Slide " + index }, { ...slide.elements[1], text: "Sales rose. ".repeat(20) + "Sales rose." }],
  }));
  assert.deepEqual(narrationBatches("Report", [...copies, slide])[0].map(group => group.length), [3, 1]);
  const repeated = parsedSlideNarrations({ scripts: [{ slideId: "0", script: "The team hired new staff." }] }, copies);
  assert.equal(repeated.get("0"), "Sales rose.");

  const fallback = parsedSlideNarrations({ scripts: [] }, [slide]);
  assert.equal(fallback.get("s-2"), fallbackSlideScript(slide));
  assert.equal(fallback.get("s-2"), "Budget Summary. Revenue grew 12%. Costs held flat.");
});

test("joinAudio rejects malformed, non-PCM, or incompatible WAV headers cleanly", () => {
  const cases = [
    sampleWav(10, { audioFormat: 3 }), // IEEE float (non-PCM)
    sampleWav(10, { channels: 0 }),
    sampleWav(10, { channels: 9 }),
    sampleWav(10, { sampleRate: 0 }),
    sampleWav(10, { bitsPerSample: 0 }),
    sampleWav(10, { bitsPerSample: 12 }),
  ];
  for (const bad of cases) {
    assert.throws(() => joinAudio([{ bytes: bad, mediaType: "audio/wav" }]), /invalid or unsupported WAV/);
  }
  // Incompatible sample rates across sections refuse instead of concatenating raw headers.
  assert.throws(
    () => joinAudio([
      { bytes: sampleWav(10, { sampleRate: 8000 }), mediaType: "audio/wav" },
      { bytes: sampleWav(10, { sampleRate: 16000 }), mediaType: "audio/wav" },
    ]),
    /incompatible WAV/,
  );
});

test("joinAudio enforces MAX_SPOKEN_AUDIO_BYTES on single-clip and multi-clip inputs before allocation", () => {
  const oversizedMp3 = new Uint8Array(MAX_SPOKEN_AUDIO_BYTES + 1);
  assert.throws(() => joinAudio([{ bytes: oversizedMp3, mediaType: "audio/mpeg" }]), /exceeds the 25 MB limit/);

  // Two valid WAV clips whose combined data chunk exceeds MAX_SPOKEN_AUDIO_BYTES.
  const halfSamples = Math.floor(MAX_SPOKEN_AUDIO_BYTES / 4) + 100;
  const bigWavA = sampleWav(halfSamples);
  const bigWavB = sampleWav(halfSamples);
  assert.throws(
    () => joinAudio([
      { bytes: bigWavA, mediaType: "audio/wav" },
      { bytes: bigWavB, mediaType: "audio/wav" },
    ]),
    /exceeds the 25 MB limit/,
  );
});
