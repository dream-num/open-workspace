/** A one-second mono 16-bit PCM microphone fixture, looped by Chrome on the native capture thread. */
export function microphoneWav() {
  const rate = 48000, dataBytes = rate * 2;
  const file = Buffer.alloc(44 + dataBytes);
  file.write("RIFF", 0); file.writeUInt32LE(file.length - 8, 4); file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16); file.writeUInt16LE(1, 20); file.writeUInt16LE(1, 22); file.writeUInt32LE(rate, 24);
  file.writeUInt32LE(dataBytes, 28); file.writeUInt16LE(2, 32); file.writeUInt16LE(16, 34); file.write("data", 36); file.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < rate; i++) {
    const phase = 2 * Math.PI * i / rate;
    file.writeInt16LE(Math.round(5000 * (Math.sin(440 * phase) + Math.sin(990 * phase))), 44 + i * 2);
  }
  return file;
}
