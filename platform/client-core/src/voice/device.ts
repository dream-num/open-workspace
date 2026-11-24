import { joinTranscript, type VoiceDeviceSession, type VoiceEngine, type VoiceServerMessage } from "@open-workspace/core/voice";

/*
 * Engines on the device (V4; docs/design/voice-input.md, section 5): the browser's Web Speech API as an adapter of
 * the voice input. It answers in the server's messages (`ready`, `partial`, `final`, `done`), so the session that
 * listens and the composer above it cannot tell which engine heard.
 *
 * Two recognizers hide behind the one API, and they are not the same promise to the person:
 * - `device`: `processLocally` set, with the language pack on this device. Neither audio nor text leaves it. This is
 *   the only one an end-to-end encrypted conversation may use.
 * - `vendor`: the same API without it, where the browser may send the audio to its maker's service. Offered only
 *   where the organization turned that switch on.
 * The server chooses between them at the session's start; this file never trades one for the other. A session
 * granted for the device that cannot run on the device fails, and says so.
 */

/** The parts of the Web Speech API used here. TypeScript's DOM library does not declare the recognizer. */
interface RecognitionResult { readonly isFinal: boolean; readonly length: number; readonly [index: number]: { readonly transcript: string } | undefined }
interface RecognitionEvent { readonly resultIndex: number; readonly results: { readonly length: number; readonly [index: number]: RecognitionResult } }
interface Recognition {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  /** Chrome 139 and Edge: recognize with the pack on this device and nothing else. */
  processLocally?: boolean;
  onstart: (() => void) | null;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type PackState = "unavailable" | "downloadable" | "downloading" | "available";
interface RecognitionConstructor {
  new (): Recognition;
  prototype: Recognition;
  available?(options: { langs: string[]; processLocally: boolean }): Promise<PackState>;
  install?(options: { langs: string[]; processLocally: boolean }): Promise<boolean>;
}

function constructorOf(): RecognitionConstructor | undefined {
  const scope = globalThis as { SpeechRecognition?: RecognitionConstructor; webkitSpeechRecognition?: RecognitionConstructor };
  return scope.SpeechRecognition ?? scope.webkitSpeechRecognition;
}
/** Whether this browser can be told to keep recognition on the device at all. */
const local = (Recognizer: RecognitionConstructor) => typeof Recognizer.available === "function" && "processLocally" in Recognizer.prototype;

export type DeviceRecognizer = Exclude<VoiceEngine, "server">;
export interface DeviceRecognizers {
  /** What this browser can offer the session's start besides the server's engine. */
  recognizers: DeviceRecognizer[];
  /** The language's pack is not on this device yet and can be fetched, or is on its way. */
  pack?: "downloadable" | "downloading";
}

/**
 * The recognizers this browser has for a language. The device counts only with its language pack installed: a pack
 * that could be fetched is not an engine yet, and fetching it is the person's choice (`installDeviceLanguage`).
 * Any browser with the API has the vendor's; whether it may be used is the organization's switch, not the page's.
 */
export async function deviceRecognizers(language: string): Promise<DeviceRecognizers> {
  const Recognizer = constructorOf();
  if (!Recognizer) return { recognizers: [] };
  if (!local(Recognizer)) return { recognizers: ["vendor"] };
  // A policy that blocks on-device recognition answers "unavailable"; a browser that throws has none either.
  const state = await Recognizer.available!({ langs: [language], processLocally: true }).catch((): PackState => "unavailable");
  if (state === "available") return { recognizers: ["device", "vendor"] };
  return { recognizers: ["vendor"], ...(state === "downloadable" || state === "downloading" ? { pack: state } : {}) };
}

/** Fetches a language's pack for recognition on this device, when the person asked for it. Answers whether it is there now. */
export async function installDeviceLanguage(language: string): Promise<boolean> {
  const Recognizer = constructorOf();
  if (!Recognizer || !local(Recognizer) || typeof Recognizer.install !== "function") return false;
  return Recognizer.install({ langs: [language], processLocally: true }).catch(() => false);
}

export interface DeviceRecognition {
  /** No more speech: what was heard is finished and `done` follows. `limit` says the longest duration ended it. */
  stop(limit?: boolean): void;
  /** Drops everything; nothing more is reported. */
  cancel(): void;
}

/** A recognizer that ends this soon after starting, without a word, is not listening. */
const TOO_SOON_MS = 1_000;
const MOST_EMPTY_RUNS = 3;
/** How long the recognizer may take to finish its last words after `stop`. */
const FINISH_MS = 5_000;

/**
 * Recognizes one session on this device and reports it as the server would. `failed` carries the recognizer's own
 * name for what went wrong (`not-allowed`, `service-not-allowed`, `language-not-supported`, `audio-capture`,
 * `network`, ...), never anything that was said.
 */
export function recognizeOnDevice(grant: VoiceDeviceSession, seconds: () => number, handlers: { message(message: VoiceServerMessage): void; failed(error: string): void }): DeviceRecognition {
  const Recognizer = constructorOf();
  let state: "listening" | "stopping" | "over" = "listening";
  let current: Recognition | undefined;
  let announced = false;
  let limit = false;
  // The recognizer may end on a long pause and is started again: its segments then continue after the earlier ones.
  let offset = 0;
  let emptyRuns = 0;
  let finishing: ReturnType<typeof setTimeout> | undefined;
  const finals: string[] = [];

  function fail(error: string) {
    if (state === "over") return;
    state = "over";
    clearTimeout(finishing);
    handlers.failed(error);
  }
  function finish() {
    if (state === "over") return;
    state = "over";
    clearTimeout(finishing);
    handlers.message({ type: "done", text: joinTranscript(finals, grant.language), seconds: Math.round(seconds() * 10) / 10, ...(limit ? { limit: true } : {}) });
  }
  function run() {
    if (!Recognizer) return fail("service-not-allowed");
    const recognizer = new Recognizer();
    // A session granted for the device runs on the device or not at all: never the vendor's service in its place.
    if (grant.engine === "device") {
      if (!local(Recognizer)) return fail("service-not-allowed");
      recognizer.processLocally = true;
    }
    current = recognizer;
    recognizer.lang = grant.language;
    recognizer.continuous = true;
    recognizer.interimResults = true;
    recognizer.maxAlternatives = 1;
    const startedAt = performance.now();
    let segments = 0;
    let error: string | undefined;
    recognizer.onstart = () => {
      if (state === "over" || recognizer !== current || announced) return;
      announced = true;
      handlers.message({ type: "ready", session: grant.session });
    };
    recognizer.onresult = (event) => {
      if (state === "over" || recognizer !== current) return;
      for (let index = event.resultIndex; index < event.results.length; index++) {
        const result = event.results[index];
        const text = result[0]?.transcript ?? "";
        const segment = offset + index;
        segments = Math.max(segments, index + 1);
        if (result.isFinal) finals[segment] = text;
        handlers.message({ type: result.isFinal ? "final" : "partial", segment, text });
      }
    };
    recognizer.onerror = (event) => { error = event.error; };
    recognizer.onend = () => {
      if (state === "over" || recognizer !== current) return;
      if (state === "stopping") return finish();
      // It ended by itself. A pause is not an end (VOI-004): listening goes on unless the recognizer cannot.
      if (error && error !== "no-speech") return fail(error);
      emptyRuns = segments || performance.now() - startedAt >= TOO_SOON_MS ? 0 : emptyRuns + 1;
      if (emptyRuns >= MOST_EMPTY_RUNS) return fail("aborted");
      offset += segments;
      run();
    };
    try { recognizer.start(); } catch { fail("aborted"); }
  }
  run();

  return {
    stop(reachedLimit = false) {
      if (state !== "listening") return;
      state = "stopping";
      limit = reachedLimit;
      finishing = setTimeout(finish, FINISH_MS);
      try { current?.stop(); } catch { finish(); }
    },
    cancel() {
      if (state === "over") return;
      state = "over";
      clearTimeout(finishing);
      try { current?.abort(); } catch { /* It was not running. */ }
    },
  };
}
