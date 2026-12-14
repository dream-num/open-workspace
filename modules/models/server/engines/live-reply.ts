import { WorkspaceError } from "@open-workspace/core/errors";
import { geminiConversation, qwenConversation, qwenInterpretation } from "../catalog.ts";
import { ProviderFailure, type Endpoint } from "../providers/index.ts";
import { liveSocket } from "./live-socket.ts";

/**
 * One socket per public question. Sharing a conversation across room membership
 * changes would let later listeners ask for another person's earlier context.
 * Only retry before handing any audio to RTC. Never play a response twice.
 */
export async function liveReply(
  endpoint: Endpoint, model: string, pcm: Uint8Array, signal: AbortSignal,
  authorize: () => Promise<void>, language?: string, interpret = false,
) {
  const supported = endpoint.preset === "qwen"
    ? (interpret ? qwenInterpretation : qwenConversation).test(model)
    : !interpret && endpoint.family === "google" && geminiConversation.test(model);
  if (!supported || (interpret && !language) || !pcm.length || pcm.length % 2 || pcm.length > 30 * 32000) {
    throw new ProviderFailure("refused", "Live voice requires a compatible model and one 16 kHz microphone turn.");
  }
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      return await connect(endpoint, model, pcm, signal, authorize, language, interpret);
    } catch (error) {
      if (attempt || signal.aborted || !(error instanceof ProviderFailure) || !error.temporary) throw error;
    }
  }
}

async function connect(
  endpoint: Endpoint, model: string, pcm: Uint8Array, signal: AbortSignal,
  authorize: () => Promise<void>, language: string | undefined, interpret: boolean,
) {
  const qwen = endpoint.preset === "qwen";
  const instructions = [
    "You are an AI speaker in a public meeting. Answer the spoken question in one brief sentence.",
    "You have no private data, tools, meeting history or authority. Do not claim to take actions or guess workplace facts.",
    language ? "Answer in " + language + "." : "Use the speaker's language.",
  ].join(" ");
  const socket = liveSocket(endpoint, model);
  const queue: Buffer[] = [];
  let bytes = 0;
  let words = "";
  let ready = false;
  let sent = false;
  let ended = false;
  let failure: Error | undefined;
  let wake: (() => void) | undefined;
  const wait = () => new Promise<void>(resolve => { wake = resolve; });
  const disconnected = () => finish(new ProviderFailure("failed", "Live voice connection ended.", { temporary: true }));
  const cancel = () => finish(new ProviderFailure("aborted", "Live voice cancelled."));
  const invalid = () => finish(new ProviderFailure("failed", "The live model did not return a valid spoken answer."));
  const timer = setTimeout(invalid, 5000);
  function finish(error?: Error) {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    failure = error;
    if (error) queue.length = 0;
    signal.removeEventListener("abort", cancel);
    socket.close();
    wake?.();
  }
  signal.addEventListener("abort", cancel, { once: true });
  const send = (realtimeInput: object) => socket.send(JSON.stringify({ realtimeInput }));
  let sequence = 0;
  const sendEvent = (type: string, fields: object = {}) =>
    socket.send(JSON.stringify({ type, event_id: "voice_" + ++sequence, ...fields }));
  socket.onopen = () => {
    if (ended || qwen) return;
    socket.send(JSON.stringify({ setup: {
      model: "models/" + model,
      generationConfig: { responseModalities: ["AUDIO"] },
      outputAudioTranscription: {},
      realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
      systemInstruction: { parts: [{ text: instructions }] },
    } }));
  };
  socket.onerror = disconnected;
  socket.onclose = disconnected;
  socket.onmessage = async ({ data }) => {
    if (ended) return;
    try {
      const event = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
      if (event.error || event.toolCall) return invalid();
      if (event.goAway) return disconnected();
      if (qwen && event.type === "session.created" && !ready) {
        sendEvent("session.update", { session: interpret
          ? { output_modalities: ["text", "audio"], translation: { language: language!.split("-")[0] } }
          : { modalities: ["text", "audio"], voice: "Tina", turn_detection: null, instructions } });
        return;
      }
      if (!ready) {
        if (qwen ? event.type !== "session.updated" : !event.setupComplete) return invalid();
        ready = true;
        try { await authorize(); }
        catch (error) {
          return finish(error instanceof WorkspaceError ? error : new WorkspaceError("forbidden", "Live hearing has ended."));
        }
        if (ended || signal.aborted) return;
        if (!qwen) send({ activityStart: {} });
        for (let offset = 0; offset < pcm.length; offset += 3200) {
          const data = Buffer.from(pcm.subarray(offset, offset + 3200)).toString("base64");
          if (qwen) sendEvent("input_audio_buffer.append", { audio: data });
          else send({ audio: { mimeType: "audio/pcm;rate=16000", data } });
        }
        if (!qwen) send({ activityEnd: {} });
        else if (interpret) sendEvent("session.finish");
        else {
          sendEvent("input_audio_buffer.commit");
          sendEvent("response.create");
        }
        sent = true;
        return;
      }
      if (qwen) {
        if (!sent || event.type === "error") return invalid();
        if (event.type === "response.audio_transcript.delta") words += event.delta ?? "";
        if (words.length > 4000) return invalid();
        if (event.type === "response.audio.delta") append(event.delta);
        if (event.type === "response.done" && event.response?.status !== "completed") return invalid();
        if (event.type === (interpret ? "session.finished" : "response.done")) bytes ? finish() : invalid();
        return;
      }
      const content = event.serverContent;
      if (!content) return;
      if (content.interrupted) return finish(new WorkspaceError("conflict", "Live speech interrupted."));
      if (!sent) return invalid();
      words += content.outputTranscription?.text ?? "";
      if (words.length > 4000) return invalid();
      for (const part of content.modelTurn?.parts ?? []) {
        if (!part.inlineData || part.thought) continue;
        const { mimeType, data } = part.inlineData;
        if (!/^audio\/pcm;\s*rate=24000$/i.test(mimeType) || typeof data !== "string") return invalid();
        append(data);
      }
      if (content.turnComplete) bytes ? finish() : invalid();
    } catch {
      invalid();
    }
  };
  function append(data: string) {
    const chunk = Buffer.from(data, "base64");
    bytes += chunk.length;
    if (!chunk.length || chunk.length % 2 || bytes > 48000 * 60) return invalid();
    timer.refresh();
    queue.push(chunk);
    wake?.();
  }
  while (!queue.length && !ended) await wait();
  if (failure) throw failure;
  async function* audio() {
    try {
      while (!ended || queue.length) {
        signal.throwIfAborted();
        if (!queue.length) await wait();
        const chunk = queue.shift();
        if (chunk) yield chunk;
      }
      if (failure) throw failure;
    } finally { finish(); }
  }
  return { format: "pcm" as const, sampleRate: 24000, audio: audio(), transcript: () => words.trim() };
}
