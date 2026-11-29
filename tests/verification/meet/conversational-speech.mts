import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { whisper } from "../../../services/speech/recognizer.ts";
import { serveSpeech } from "../../../services/speech/server.ts";

const revision = "737e9800ae31be9932ba8464c80366559bd28424";
const groups = {
  en: [318, 77, 708, 544, 1018, 1225, 655, 52, 355, 45, 1086, 514],
  mixed: [299, 799, 380, 1312, 249, 1134, 441, 616, 1056, 1185, 972, 494],
  zh: [422, 927, 975, 7, 998, 941, 1043, 496, 319, 858, 1080, 206],
};
type Group = keyof typeof groups;

function tokens(value: string, group: Group) {
  const text = value.normalize("NFKC").toLowerCase().replaceAll("[unk]", "");
  if (group === "zh") return text.match(/[\p{L}\p{N}]/gu) ?? [];
  if (group === "en") return text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu) ?? [];
  return text.match(/\p{Script=Han}|[\p{Script=Latin}\p{N}]+(?:['’][\p{Script=Latin}\p{N}]+)*|\p{L}/gu) ?? [];
}

function edits(reference: string[], actual: string[]) {
  let previous = Array.from({ length: actual.length + 1 }, (_, index) => index);
  for (const expected of reference) {
    const row = [previous[0] + 1];
    for (let i = 0; i < actual.length; i++) {
      row.push(Math.min(row[i] + 1, previous[i + 1] + 1, previous[i] + Number(actual[i] !== expected)));
    }
    previous = row;
  }
  return previous[actual.length];
}

assert.equal(edits(tokens("one two three", "en"), tokens("one too three", "en")), 1);
assert.equal(edits([], ["one"]), 1);
assert.equal(edits(tokens("\u4eca\u5929 open [UNK]", "mixed"), tokens("\u4eca open", "mixed")), 1);
const pages = new Map<number, { id: string; language: string; transcription: string; duration: number; audio: { type: string; src: string }[] }[]>();
async function publicFile(url: URL) {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (response.ok) return response;
    if (attempt === 3 || (response.status !== 429 && response.status < 500)) {
      throw new Error("Public ASCEND fixture returned HTTP " + response.status + " at " + url.pathname);
    }
    const after = Number(response.headers.get("retry-after"));
    await response.body?.cancel();
    await delay(Math.max(2 ** attempt, Number.isFinite(after) ? after : 0) * 1000);
  }
}

async function publicRow(index: number) {
  const offset = Math.floor(index / 100) * 100;
  if (!pages.has(offset)) {
    const url = new URL("https://datasets-server.huggingface.co/rows");
    url.search = new URLSearchParams({ dataset: "CAiRE/ASCEND", config: "main", split: "test", offset: String(offset), length: "100" }).toString();
    const page = await (await publicFile(url)).json();
    pages.set(offset, page.rows.map((item: { row: unknown }) => item.row));
  }
  return pages.get(offset)![index - offset];
}

const directory = process.env.WORKSPACE_SPEECH_MODEL_DIRECTORY;
assert.ok(directory, "Set WORKSPACE_SPEECH_MODEL_DIRECTORY to the installed multilingual Whisper tiny model");
const key = randomBytes(32).toString("hex");
const model = "sherpa-whisper-tiny";
const service = serveSpeech(key, await whisper(directory, process.env.WORKSPACE_FFMPEG ?? "ffmpeg", "tiny"), model);
service.listen(0, "127.0.0.1");
await once(service, "listening");
const address = service.address();
assert.ok(address && typeof address === "object");
const manifest = createHash("sha256");
const rows = [];
try {
  for (const group of Object.keys(groups) as Group[]) {
    let errors = 0, units = 0, seconds = 0, empty = 0;
    const detected: Record<string, number> = {};
    for (const index of groups[group]) {
      const row = await publicRow(index);
      assert.equal(row.id, String(index).padStart(5, "0"));
      assert.equal(row.language, group);
      const src = new URL(row.audio.find(audio => audio.type === "audio/wav")!.src);
      assert.equal(src.origin, "https://datasets-server.huggingface.co");
      assert.equal(src.pathname, "/cached-assets/CAiRE/ASCEND/--/" + revision + "/--/main/test/" + index + "/audio/audio.wav");
      const download = await publicFile(src);
      const audio = await download.arrayBuffer();
      const hash = createHash("sha256").update(new Uint8Array(audio)).digest("hex");
      for (const field of [row.id, group, hash, row.transcription]) manifest.update(field).update("\0");

      const form = new FormData();
      form.set("file", new File([audio], row.id + ".wav", { type: "audio/wav" }));
      form.set("model", model);
      form.set("response_format", "verbose_json");
      const result = await fetch("http://127.0.0.1:" + address.port + "/v1/audio/transcriptions", {
        method: "POST", headers: { authorization: "Bearer " + key }, body: form, signal: AbortSignal.timeout(60_000),
      });
      assert.equal(result.status, 200);
      const output = await result.json();
      const reference = tokens(row.transcription, group), actual = tokens(output.text, group);
      units += reference.length;
      errors += edits(reference, actual);
      seconds += row.duration;
      if (!actual.length) empty++;
      detected[output.language] = (detected[output.language] ?? 0) + 1;
    }
    rows.push({ group, clips: groups[group].length, seconds: Number(seconds.toFixed(2)), units, errors, empty, detected });
  }
  assert.equal(manifest.digest("hex"), "e0c6f2145125449619ac6738ba7c69567d4bbbbc439c7bcf33ef2dfd0c87787e");
  console.log(JSON.stringify(rows, null, 2));
} finally {
  await new Promise<void>(resolve => service.close(() => resolve()));
}
