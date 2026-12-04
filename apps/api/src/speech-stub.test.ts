import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { OPUS_SILENCE } from "@open-workspace/core/call-voice-service";
import { writeOggOpus } from "@open-workspace/core/ogg-opus";

/*
 * The speech stand-in of tests/support/speech-stub.mjs, as the tests of hearing read it (MA2): an Ogg Opus upload is
 * recorded with its form and its seconds, the way a live utterance of a call is sent, whatever bytes its packets hold.
 */

let stub: { port: number; url: string; close(): Promise<void> };
before(async () => {
  const { startSpeechStub } = await import(new URL("../../../tests/support/speech-stub.mjs", import.meta.url).href);
  stub = await startSpeechStub();
});
after(() => stub?.close());

async function upload(bytes: Uint8Array, name: string) {
  const form = new FormData();
  form.set("model", "whisper-1");
  form.set("file", new Blob([bytes], { type: name.endsWith(".ogg") ? "audio/ogg" : "audio/wav" }), name);
  const answer = await fetch(`${stub.url}/audio/transcriptions`, { method: "POST", body: form, headers: { authorization: "Bearer stub-speech-key-for-tests" } });
  assert.equal(answer.status, 200);
  const requests = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { seconds: number; format: string }[];
  return requests.at(-1)!;
}

test("an Ogg Opus upload is recorded as ogg with its seconds, also where a packet's bytes read OggS", async () => {
  const { bytes } = writeOggOpus(Array.from({ length: 75 }, () => new Uint8Array(OPUS_SILENCE)));
  const plain = await upload(bytes, "utterance.ogg");
  assert.deepEqual([plain.format, plain.seconds], ["ogg", 1.5]);
  // The last packet carries the bytes of a page's capture pattern: the length comes from the last page, not from them.
  const tricky = writeOggOpus([...Array.from({ length: 49 }, () => new Uint8Array(OPUS_SILENCE)), new Uint8Array([0xf8, ...Buffer.from("OggS\0\0\xff\xff\xff\xff\xff\xff\xff\xff", "latin1")])]).bytes;
  const recorded = await upload(tricky, "utterance.ogg");
  assert.equal(recorded.format, "ogg");
  assert.equal(recorded.seconds, 1);
  // A WAV is what it was.
  const wav = Buffer.alloc(44 + 32_000);
  wav.write("RIFF", 0, "latin1"); wav.write("WAVE", 8, "latin1"); wav.writeUInt32LE(32_000, 28);
  assert.deepEqual(await upload(wav, "speech.wav").then(({ format, seconds }) => ({ format, seconds })), { format: "wav", seconds: 1 });
});
