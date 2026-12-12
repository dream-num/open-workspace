import {
  joinTranscript, VOICE_AUDIO, VOICE_LIMITS, VOICE_PROTOCOL, VOICE_ROUTE, VOICE_SESSIONS_ROUTE, VOICE_VERSION, voiceSessionEndRoute,
  type VoiceEnding, type VoiceEngine, type VoiceOutcome, type VoiceServerMessage, type VoiceSessionEnd, type VoiceSessionRequest, type VoiceSessionStart,
} from "@open-workspace/core/voice";
import { openMicrophone, type AudioFrame, type Microphone } from "./capture.ts";
import { recognizeOnDevice, type DeviceRecognition } from "./device.ts";

export type VoicePhase = "starting" | "listening" | "transcribing";
/** `device`: the recognizer on this device could not run for the session it was granted. */
export type VoiceProblem = "permission" | "microphone" | "interrupted" | "connection" | "unavailable" | "device";
export interface ListeningEvents {
  phase(value: VoicePhase): void;
  meter(seconds: number, level: number): void;
  words(text: string): void;
  result(text: string, ending: VoiceEnding, language?: string, reachedLimit?: boolean): void;
  failed(problem: VoiceProblem, text: string, detail?: string): void;
  /** Which engine the session was given, once the server has said: the person may be told where they are heard. */
  engine?(value: VoiceEngine): void;
}
export interface ListeningSession { stop(ending?: VoiceEnding): void; cancel(): void }

/** What a recognizer on the device calls its failures, as the problems the voice input explains. */
const deviceProblems: Record<string, VoiceProblem> = {
  "not-allowed": "permission", "service-not-allowed": "device", "language-not-supported": "device",
  "audio-capture": "microphone", network: "connection", aborted: "interrupted",
};
/** A failure as the audit names it: one of the public error codes, never a recognizer's own words. */
const auditCodes: Record<VoiceProblem, string> = {
  permission: "forbidden", microphone: "unavailable", interrupted: "unavailable", connection: "unavailable", unavailable: "unavailable", device: "unsupported",
};
/** How long a recognizer on the device may take to start listening. */
const DEVICE_START_MS = 10_000;

/**
 * Owns exactly one capture and one engine: the server's socket, or the recognizer on this device. A lost connection
 * leaves the latest recognized words for review. With an engine on the device nothing heard and nothing recognized
 * leaves the page: the server is asked to start the session and told how it ended, and that is all (V4).
 */
export function listen({ reviewOnly, ...request }: VoiceSessionRequest & { reviewOnly?: boolean }, events: ListeningEvents, input?: MediaStreamTrack): ListeningSession {
  const lifetime = new AbortController();
  let microphone: Microphone | undefined;
  let socket: WebSocket | undefined;
  let device: DeviceRecognition | undefined;
  /** The session is the device's: no frame is queued or sent, and its end is reported. */
  let local = false;
  let reported = false;
  let reachedLimit = false;
  let grant: VoiceSessionStart | undefined;
  let ready = false;
  let terminal = false;
  let stopping = false;
  let captureEnded = false;
  let stopSent = false;
  // A draft-only composer must also override saved defaults on silence and early completion.
  let ending: VoiceEnding | undefined = reviewOnly ? "review" : undefined;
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
    device?.cancel();
    removeEventListener("pagehide", leave);
    queue = [];
  }
  /** The page is going away in the middle of a session on the device: the server is still told that it ended. */
  function leave() {
    if (terminal) return;
    report("cancelled");
    close();
  }
  /** Tells the server how the device's session ended, for the audit: an outcome and a duration, never the words. */
  function report(outcome: VoiceOutcome, error?: string) {
    if (!local || !grant || reported) return;
    reported = true;
    const end: VoiceSessionEnd = { outcome, seconds: Math.min(VOICE_LIMITS.reportedSeconds, Math.round(seconds() * 10) / 10), ...(error ? { error } : {}) };
    // keepalive: the report still leaves when the page is closed in the middle of a sentence.
    void fetch(voiceSessionEndRoute(grant.session), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(end), keepalive: true }).catch(() => undefined);
  }
  function fail(problem: VoiceProblem, detail?: string) {
    if (terminal) return;
    report("failed", auditCodes[problem]);
    close();
    events.failed(problem, words(), detail);
  }
  function sendStop() {
    if (local) {
      if (!device || !captureEnded || stopSent) return;
      stopSent = true;
      // The recognizer finishes its last words in its own time, and answers `done` either way.
      clearTimeout(timer);
      device.stop(reachedLimit);
      return;
    }
    if (!ready || !captureEnded || stopSent || socket?.readyState !== WebSocket.OPEN) return;
    stopSent = true;
    socket.send(JSON.stringify({ type: "stop", ending: ending ?? grant?.ending }));
    clearTimeout(timer);
    timer = setTimeout(() => fail("connection"), 30_000);
  }
  function stop(how?: VoiceEnding) {
    if (terminal || stopping) return;
    ending = reviewOnly ? "review" : how ?? grant?.ending;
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
    if (local) {
      // The capture only measures here, for the timer, the meter and the silence rule: the samples go nowhere.
    } else if (ready && socket?.readyState === WebSocket.OPEN) {
      if (socket.bufferedAmount > VOICE_LIMITS.startSeconds * VOICE_AUDIO.bytesPerSecond) return fail("connection");
      socket.send(frame.pcm);
    } else {
      if (bytes > VOICE_LIMITS.startSeconds * VOICE_AUDIO.bytesPerSecond) return fail("connection");
      queue.push(frame.pcm);
    }
    events.meter(seconds(), frame.level);
    if (grant && seconds() >= grant.maxSeconds) { reachedLimit = true; stop("review"); return; }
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
      if (!local) for (const frame of queue) socket!.send(frame);
      queue = [];
      if (stopping) sendStop(); else events.phase("listening");
    } else if (message.type === "partial" || message.type === "final") {
      segments.set(message.segment, message.text);
      events.words(words());
    } else if (message.type === "done") {
      report(message.limit ? "limit" : (ending ?? grant?.ending) === "send" ? "sent" : "reviewed");
      close();
      events.result(message.text, message.limit ? "review" : ending ?? grant?.ending ?? "review", grant?.language, message.limit);
    }
  }
  async function start() {
    let openingMicrophone = true;
    try {
      microphone = await openMicrophone(lifetime.signal, audio, () => fail("interrupted"), input);
      if (terminal) { microphone.cancel(); return; }
      openingMicrophone = false;
      // Not tied to the session's lifetime: a start the server already answered must be heard, so that a session on
      // the device that was cancelled meanwhile is ended there too and does not count as one still listening.
      // A device recognizer may open its own default microphone. A supplied track must be the only source.
      const response = await fetch(VOICE_SESSIONS_ROUTE, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input ? { ...request, recognizers: [] } : request) });
      const answer = await response.json();
      if (terminal) {
        if (response.ok && (answer as VoiceSessionStart).engine !== "server") {
          grant = answer as VoiceSessionStart;
          local = true;
          report("cancelled");
        }
        return;
      }
      if (!response.ok) return fail("unavailable", answer.message);
      grant = answer as VoiceSessionStart;
      events.engine?.(grant.engine);
      if (grant.engine !== "server") {
        // What was captured while the server was asked stays here; from now on nothing is kept to send.
        local = true;
        queue = [];
        if (input) return fail("unavailable");
        addEventListener("pagehide", leave);
        if (stopping) {
          // Ended before the recognizer began: nothing was heard, and the session is closed as such.
          captureEnded = true;
          return receive({ type: "done", text: "", seconds: 0 });
        }
        timer = setTimeout(() => fail("device"), DEVICE_START_MS);
        device = recognizeOnDevice(grant, seconds, { message: receive, failed: (error) => fail(deviceProblems[error] ?? "unavailable") });
        return;
      }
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
    report("cancelled");
    close();
  } };
}
