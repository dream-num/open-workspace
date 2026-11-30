/** A mono 16 kHz PCM voice note as the Chat recorder posts it. */
export function wav(seconds: number): Buffer {
  const samples = Buffer.alloc(Math.round(seconds * 16_000) * 2);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "ascii"); head.writeUInt32LE(36 + samples.length, 4); head.write("WAVE", 8, "ascii"); head.write("fmt ", 12, "ascii");
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(16_000, 24); head.writeUInt32LE(32_000, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36, "ascii"); head.writeUInt32LE(samples.length, 40);
  return Buffer.concat([head, samples]);
}
