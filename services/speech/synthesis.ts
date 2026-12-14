import { fork, type ChildProcess } from "node:child_process";
import { access } from "node:fs/promises";
import { join } from "node:path";
import sherpa from "sherpa-onnx-node";

export const voiceModel = "sherpa-melo-tts";
export type Synthesize = (text: string, signal: AbortSignal, language?: string) => AsyncIterable<Uint8Array>;

// Melo's number grammar is Mandarin. Preserve digits in English and give silent operators
// a reading between numbers. Do not change the caption or interpret the expression.
const digits = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const operators: Record<string, [string, string]> = {
  "+": ["plus", "\u52a0"], "\u2212": ["minus", "\u51cf"], "\u00d7": ["times", "\u4e58"],
  "\u00f7": ["divided by", "\u9664\u4ee5"], "=": ["equals", "\u7b49\u4e8e"],
};
export function pronounce(text: string, language?: string) {
  const chinese = language ? /^zh\b/i.test(language) : /\p{Script=Han}/u.test(text);
  const spoken = text.replace(/(\d)\s*([+\u2212\u00d7\u00f7=])\s*(?=\d)/gu,
    (_, digit: string, sign: string) => digit + " " + operators[sign][chinese ? 1 : 0] + " ");
  if (chinese) return spoken;
  return spoken.replace(/\d+(?:\.\d+)?/g, number => Array.from(number, char =>
    char === "." ? "point" : digits[Number(char)]).join(" "));
}

/** Native diagnostics can contain unknown words. Keep them off the service's output streams. */
export async function voiceWorker(directory: string) {
  if (!process.send) throw new Error("The voice requires its service connection.");
  const model = join(directory, "model.onnx");
  const tokens = join(directory, "tokens.txt");
  const lexicon = join(directory, "lexicon.txt");
  const ruleFsts = join(directory, "number.fst");
  await Promise.all([model, tokens, lexicon, ruleFsts].map(file => access(file)));
  const engine = await sherpa.OfflineTts.createAsync({
    model: { vits: { model, tokens, lexicon }, numThreads: 4, provider: "cpu" },
    ruleFsts, maxNumSentences: 1,
  });
  process.once("disconnect", () => process.exit(0));
  process.on("message", async (text: string) => {
    try {
      const { samples, sampleRate } = await engine.generateAsync({ text, sid: 0, speed: 1 });
      if (sampleRate !== 44100 || !samples.length) throw new Error("Invalid speech.");
      const pcm = Buffer.alloc(samples.length * 2);
      for (let i = 0; i < samples.length; i++) {
        pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i] * 32768))), i * 2);
      }
      process.send?.(pcm);
    } catch { process.send?.(false); }
  });
  process.send(true);
}

/** The HTTP service admits one speaker. Wait for one sentence before sending the next. */
function receive(child: ChildProcess, signal: AbortSignal) {
  return new Promise<unknown>((resolve, reject) => {
    const fail = () => { clear(); reject(new Error("The local voice stopped.")); };
    const received = (value: unknown) => { clear(); resolve(value); };
    function clear() {
      signal.removeEventListener("abort", fail);
      child.off("exit", fail).off("message", received).off("error", fail);
    }
    signal.throwIfAborted();
    if (!child.connected) return fail();
    signal.addEventListener("abort", fail, { once: true });
    child.once("exit", fail).once("message", received).once("error", fail);
  });
}

export async function localVoice(entry: URL, directory: string, shutdown: AbortSignal): Promise<Synthesize> {
  async function start() {
    shutdown.throwIfAborted();
    const child = fork(entry, ["--voice", directory], {
      execArgv: [], serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"], env: {},
    });
    const stop = () => child.kill("SIGKILL");
    shutdown.addEventListener("abort", stop, { once: true });
    child.once("exit", () => shutdown.removeEventListener("abort", stop));
    try {
      if (await receive(child, AbortSignal.timeout(30_000)) !== true) throw new Error("Cannot load the voice.");
      return child;
    } catch (error) { stop(); throw error; }
  }
  let child = await start();
  const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
  return async function* (text, signal, language) {
    signal.throwIfAborted();
    if (!child.connected || child.killed) child = await start();
    let first = true;
    for (const { segment } of sentences.segment(pronounce(text, language))) {
      // Bound the native call even on a paragraph without punctuation.
      const characters = Array.from(segment.trim());
      while (characters.length) {
        signal.throwIfAborted();
        let end = Math.min(120, characters.length);
        if (end < characters.length) {
          const space = characters.lastIndexOf(" ", end);
          if (space > 0) end = space;
        }
        const part = characters.splice(0, end).join("").trim();
        if (!part) continue;
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
        const reply = receive(child, deadline);
        if (child.connected) child.send(part);
        // A late response after interruption must never reach the next speaker.
        const pcm = await reply.catch(error => { child.kill("SIGKILL"); throw error; });
        if (!Buffer.isBuffer(pcm) || !pcm.length) throw new Error("The voice returned no speech.");
        // Remove only the initial quiet lead-in. Keep one 20 ms frame before speech
        // and retain the pauses between sentences.
        let offset = 0;
        if (first) {
          while (offset < pcm.length && Math.abs(pcm.readInt16LE(offset)) < 32) offset += 2;
          offset = Math.max(0, offset - 882 * 2);
          first = false;
        }
        yield pcm.subarray(offset);
      }
    }
  };
}
