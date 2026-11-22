import {
  joinTranscript, VOICE_AUDIO, VOICE_LIMITS, VOICE_PROTOCOL, VOICE_ROUTE, VOICE_SESSIONS_ROUTE, VOICE_VERSION,
  type VoiceEnding, type VoiceServerMessage, type VoiceSessionRequest, type VoiceSessionStart,
} from "@open-workspace/core/voice";
import { openMicrophone, type AudioFrame, type Microphone } from "./capture.ts";

export type VoicePhase = "starting" | "listening" | "transcribing";
export interface ListeningEvents {
  phase(value: VoicePhase): void;
  meter(seconds: number, level: number): void;
  words(text: string): void;
  result(text: string, ending: VoiceEnding, language?: string, reachedLimit?: boolean): void;
  failed(problem: "permission" | "microphone" | "interrupted" | "connection" | "unavailable", text: string, detail?: string): void;
}
export interface ListeningSession { stop(ending?: VoiceEnding): void; cancel(): void }

/** Owns exactly one capture and socket. A lost connection leaves the latest recognized words for review. */
export function listen(request: VoiceSessionRequest, events: ListeningEvents): ListeningSession {
  const lifetime = new AbortController();
  let microphone: Microphone | undefined;
  let socket: WebSocket | undefined;
  let grant: VoiceSessionStart | undefined;
  let ready = false;
  let terminal = false;
  let stopping = false;
  let captureEnded = false;
  let stopSent = false;
  let ending: VoiceEnding | undefined;
  let bytes = 0;
  let lastVoice = 0;
  let voiced = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queue: ArrayBuffer[] = [];
  const segments = new Map<number, string>();
  const words = () => joinTranscript([...segments.entries()].sort(([a], [b]) => a - b).map(([, text]) => text), grant?.language);
  const seconds = () => bytes / VOICE_AUDIO.bytesPerSecond;

  function close() {
    terminal = true;
    clearTimeout(timer);
    lifetime.abort();
    microphone?.cancel();
    socket?.close();
    queue = [];
  }
  function fail(problem: Parameters<ListeningEvents["failed"]>[0], detail?: string) {
    if (terminal) return;
    close();
    events.failed(problem, words(), detail);
  }
  function sendStop() {
    if (!ready || !captureEnded || stopSent || socket?.readyState !== WebSocket.OPEN) return;
    stopSent = true;
    socket.send(JSON.stringify({ type: "stop", ending: ending ?? grant?.ending }));
    clearTimeout(timer);
    timer = setTimeout(() => fail("connection"), 30_000);
  }
  function stop(how?: VoiceEnding) {
    if (terminal || stopping) return;
    ending = how ?? grant?.ending;
    stopping = true;
    events.phase("transcribing");
    if (!microphone) {
      close();
      events.result("", "review");
      return;
    }
    void microphone.finish().then(() => { captureEnded = true; if (!terminal) sendStop(); });
  }
  function audio(frame: AudioFrame) {
    if (terminal) return;
    const duration = seconds();
    if (grant && duration >= grant.maxSeconds) return;
    bytes += frame.pcm.byteLength;
    if (ready && socket?.readyState === WebSocket.OPEN) {
      if (socket.bufferedAmount > VOICE_LIMITS.startSeconds * VOICE_AUDIO.bytesPerSecond) return fail("connection");
      socket.send(frame.pcm);
    } else {
      if (bytes > VOICE_LIMITS.startSeconds * VOICE_AUDIO.bytesPerSecond) return fail("connection");
      queue.push(frame.pcm);
    }
    events.meter(seconds(), frame.level);
    if (grant && seconds() >= grant.maxSeconds) { stop("review"); return; }
    if (frame.level > 0.018) { voiced = true; lastVoice = seconds(); }
    if (voiced && grant?.silenceSeconds && seconds() - lastVoice >= grant.silenceSeconds) stop(grant.ending);
  }

  function receive(message: VoiceServerMessage) {
    if (terminal) return;
    if (message.type === "error") { fail("unavailable", message.message); return; }
    if (message.type === "ready") {
      if (!grant || message.session !== grant.session || ready) return fail("connection");
      ready = true;
      clearTimeout(timer);
      for (const frame of queue) socket!.send(frame);
      queue = [];
      if (stopping) sendStop(); else events.phase("listening");
    } else if (message.type === "partial" || message.type === "final") {
      segments.set(message.segment, message.text);
      events.words(words());
    } else if (message.type === "done") {
      close();
      events.result(message.text, message.limit ? "review" : ending ?? grant?.ending ?? "review", grant?.language, message.limit);
    }
  }
  async function start() {
    let openingMicrophone = true;
    try {
      microphone = await openMicrophone(lifetime.signal, audio, () => fail("interrupted"));
      if (terminal) { microphone.cancel(); return; }
      openingMicrophone = false;
      const response = await fetch(VOICE_SESSIONS_ROUTE, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request), signal: lifetime.signal,
      });
      const answer = await response.json();
      if (terminal) return;
      if (!response.ok) return fail("unavailable", answer.message);
      grant = answer as VoiceSessionStart;
      // V1 only advertises the server recognizer. Later device adapters can advertise their own support.
      if (grant.engine !== "server") return fail("unavailable");
      const url = new URL(VOICE_ROUTE, location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const connection = new WebSocket(url, VOICE_PROTOCOL);
      socket = connection;
      const ticket = grant.ticket;
      connection.onopen = () => { if (!terminal) connection.send(JSON.stringify({ type: "start", ticket, format: VOICE_AUDIO.format, sampleRate: VOICE_AUDIO.sampleRate, version: VOICE_VERSION })); };
      connection.onmessage = event => { try { receive(JSON.parse(String(event.data))); } catch { fail("connection"); } };
      connection.onerror = connection.onclose = () => fail("connection");
      timer = setTimeout(() => fail("connection"), VOICE_LIMITS.startSeconds * 1000);
    } catch (error) {
      if (terminal) return;
      fail(openingMicrophone ? error instanceof DOMException && error.name === "NotAllowedError" ? "permission" : "microphone" : "connection");
    }
  }
  events.phase("starting");
  void start();
  return { stop, cancel() {
    if (terminal) return;
    if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "cancel" }));
    close();
  } };
}
