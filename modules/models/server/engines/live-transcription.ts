import { ProviderFailure, type Endpoint } from "../providers/index.ts";
import { liveSocket } from "./live-socket.ts";
import type { SpeechEvent, SpeechRequest, SpeechStream } from "./index.ts";

/**
 * One manual activity per stream. RTC already decides where the speaker paused.
 * Never share a transcript or a provider session between microphones. Only the
 * final verbatim text can start an agent turn, even if a partial contained a name.
 */
export async function liveTranscription(endpoint: Endpoint, request: SpeechRequest, protocol: "gemini" | "scribe"): Promise<SpeechStream> {
  request.signal.throwIfAborted();
  const socket = liveSocket(endpoint, request.model);
  let ready = false, ended = false, closed = false;
  let committed = "";
  let pending: SpeechEvent | undefined;
  let failure: ProviderFailure | undefined;
  let wake: (() => void) | undefined;
  const wait = () => new Promise<void>(resolve => { wake = resolve; });
  function finish(error?: ProviderFailure) {
    if (closed) return;
    closed = true;
    failure = error;
    if (error) pending = undefined;
    request.signal.removeEventListener("abort", cancel);
    socket.close();
    wake?.();
  }
  const cancel = () => finish(new ProviderFailure("aborted", "Live recognition stopped."));
  const failed = () => finish(new ProviderFailure("failed", "Live recognition ended before completing the turn.", { temporary: true }));
  request.signal.addEventListener("abort", cancel, { once: true });
  socket.onerror = failed;
  socket.onclose = failed;
  socket.onopen = () => {
    if (closed || protocol === "scribe") return;
    socket.send(JSON.stringify({
      setup: {
        model: "models/" + request.model,
        generationConfig: { responseModalities: ["TEXT"] },
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        inputAudioTranscription: { mode: "VERBATIM", languageCodes: request.language ? [request.language] : [] },
      },
    }));
  };
  socket.onmessage = ({ data }) => {
    if (closed) return;
    try {
      const event = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
      if (event.error || event.goAway) return failed();
      if (protocol === "scribe") {
        if (!ready) {
          if (event.message_type !== "session_started") return failed();
          ready = true;
          wake?.();
        } else if (event.message_type === "partial_transcript" && typeof event.text === "string") {
          pending = { type: "partial", segment: 0, text: event.text };
          wake?.();
        } else if (event.message_type === "committed_transcript" && ended && typeof event.text === "string") {
          pending = event.text.trim() ? { type: "final", segment: 0, text: event.text } : undefined;
          finish();
        } else {
          failed();
        }
        return;
      }
      if (!ready) {
        if (!event.setupComplete) return failed();
        ready = true;
        socket.send(JSON.stringify({ realtimeInput: { activityStart: {} } }));
        wake?.();
        return;
      }
      const content = event.serverContent;
      if (!content) return;
      if (content.interrupted) return failed();
      const final = content.inputTranscription?.text ?? "";
      const interim = content.interimInputTranscription?.text ?? "";
      if (typeof final !== "string" || typeof interim !== "string") return failed();
      committed += final;
      if (content.turnComplete || content.generationComplete) {
        if (!ended) return failed();
        pending = committed.trim() ? { type: "final", segment: 0, text: committed } : undefined;
        finish();
      } else if (final || interim) {
        pending = { type: "partial", segment: 0, text: committed + interim };
        wake?.();
      }
    } catch {
      failed();
    }
  };
  // The caller can still try its next admitted model here. No audio has been consumed.
  const timer = request.setupTimeoutMs === undefined ? undefined : setTimeout(failed, request.setupTimeoutMs);
  try { await wait(); } finally { clearTimeout(timer); }
  if (failure) throw failure;
  async function* events(): AsyncGenerator<SpeechEvent> {
    try {
      while (!closed || pending) {
        if (!pending) { await wait(); continue; }
        const event = pending;
        pending = undefined;
        yield event;
      }
      if (failure) throw failure;
    } finally {
      finish();
    }
  }
  // Scribe commits on the last real audio chunk. Hold one chunk so that
  // finishing the turn neither repeats speech nor appends synthetic silence.
  let tail: string | undefined;
  function sendChunk(audio: string, commit: boolean) {
    socket.send(JSON.stringify({ message_type: "input_audio_chunk", audio_base_64: audio, sample_rate: 16000, commit }));
  }
  return {
    write(pcm) {
      if (ended || closed || !pcm.byteLength) return;
      const data = Buffer.from(pcm).toString("base64");
      if (protocol === "scribe") {
        if (tail) sendChunk(tail, false);
        tail = data;
        return;
      }
      const audio = { data, mimeType: "audio/pcm;rate=16000" };
      socket.send(JSON.stringify({ realtimeInput: { audio } }));
    },
    end() {
      if (ended || closed) return;
      ended = true;
      if (protocol === "scribe") {
        if (tail) sendChunk(tail, true);
        else finish();
        tail = undefined;
        return;
      }
      socket.send(JSON.stringify({ realtimeInput: { activityEnd: {} } }));
    },
    events: events(),
  };
}
