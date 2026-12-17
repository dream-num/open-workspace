import { API } from "./api.ts";
import type { JsonSchema } from "./capability.ts";
import { errorCodes, type ErrorCode } from "./errors.ts";

/*
 * Voice input (V1; docs/design/voice-input.md, decision 0025): the protocol on which a client streams what a person
 * says to the workspace and receives the text. One protocol for the page, the phones' form factor and the native
 * apps (VOI-041), carried by the same authentication as the HTTP API: the page's session cookie, or an app's OAuth
 * bearer token. Published and versioned with the other client protocols (decision 0013): within a version messages
 * and fields are only added, and a client ignores a message or a field it does not know.
 *
 * 1. The client asks for a session: `POST VOICE_SESSIONS_ROUTE` with a `VoiceSessionRequest`. Every check is made
 *    there: who is calling, the module and the use being on, the engines the organization allows, the policy, the
 *    budget, and at most `VOICE_LIMITS.sessions` sessions open for one person. The answer is a `VoiceSessionStart`,
 *    or a refusal in the standard error body whose `detail.voice` is one of `voiceRefusals`.
 * 2. With `engine: "server"`, the client opens `VOICE_ROUTE` as a WebSocket (it may offer `VOICE_PROTOCOL` as its
 *    subprotocol) and sends `start` with the ticket, once, within `VOICE_LIMITS.ticketSeconds`. The server answers
 *    `ready`; audio captured before that is kept by the client and sent then, so nothing said is lost.
 * 3. The client sends audio as binary messages: 16-bit little-endian PCM, mono, at `VOICE_AUDIO.sampleRate`, 20 to
 *    100 ms each and at most `VOICE_LIMITS.frameBytes`. The server sends `partial` (replaces the segment's earlier
 *    partial) and `final` messages. An engine that only answers at the end sends none until `stop`
 *    (`partials: false` in the start's answer).
 * 4. The client ends with `stop` and receives the last `final` and `done`, after which the server closes; or with
 *    `cancel`, after which nothing more is sent. The longest duration ends the session as `stop` does, with
 *    `limit: true` in `done`. A failure is an `error` message and a closed socket; a client does not reopen the
 *    socket in the middle of an utterance (VOI-051).
 * 5. With `engine: "device"` or `"vendor"`, the client recognizes on its own and the server receives no audio and
 *    no text; the client reports how the session ended with `POST voiceSessionEndRoute(session)`, which is what
 *    the audit holds.
 *
 * A client that cannot keep a WebSocket open sends a whole recording: `POST VOICE_TRANSCRIPTIONS_ROUTE`, with the
 * audio as the body (`audio/wav` or `audio/L16;rate=16000`) and the request's fields as query parameters, under the
 * same checks and limits.
 */

/** GET, upgraded to a WebSocket: the audio of one voice input session, and its text back. */
export const VOICE_ROUTE = `${API}/models/voice`;
/** POST: starts a session. */
export const VOICE_SESSIONS_ROUTE = `${API}/models/voice/sessions`;
/** POST: how a session a device recognized ended. */
export const voiceSessionEndRoute = (session: string) => `${VOICE_SESSIONS_ROUTE}/${encodeURIComponent(session)}/end`;
/** POST: a whole recording, answered with its text. */
export const VOICE_TRANSCRIPTIONS_ROUTE = `${API}/models/voice/transcriptions`;

/** The version of the messages below, as a number in `start` and as a WebSocket subprotocol a client may offer. */
export const VOICE_VERSION = 1;
/** Model use for private agent dictation from Chat and Meet. */
export const COPILOT_VOICE_USE = "copilot.voice";
export const VOICE_PROTOCOL = "open-workspace.voice.v1";

/** Default global push-to-talk shortcut for summoning the workspace secretary with voice. */
export const DEFAULT_VOICE_SHORTCUT = "AltRight";
/** Sentinel value disabling the keyboard push-to-talk shortcut. */
export const VOICE_SHORTCUT_OFF = "off";

const SINGLE_MODIFIER_CODES = new Set([
  "AltRight", "AltLeft", "ShiftRight", "ShiftLeft", "ControlRight", "ControlLeft", "MetaRight", "MetaLeft",
]);
const SINGLE_FUNCTION_CODES = new Set([
  "Backquote", "Pause", "Insert", "ScrollLock",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
]);
const COMBO_MODIFIERS = ["Control", "Alt", "Shift", "Meta"] as const;
const COMBO_KEYS = new Set([
  "Space", "Period", "Comma", "Slash", "Semicolon", "Quote", "BracketLeft", "BracketRight", "Backslash", "Minus", "Equal", "Backquote",
  "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
]);
const isComboKey = (code: string) => /^Key[A-Z]$/.test(code) || /^Digit[0-9]$/.test(code) || COMBO_KEYS.has(code);

/**
 * Normalizes and validates a push-to-talk voice shortcut descriptor, or returns `undefined` when invalid.
 * Accepts `"off"`, a single modifier key code (`AltRight`, `ShiftRight`, etc.), a non-typing function key,
 * or 1–3 canonical modifiers plus a key code (`Alt+Space`, `Control+Period`). Rejects bare typing keys.
 */
export function normalizeVoiceShortcut(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 48) return undefined;
  if (trimmed === VOICE_SHORTCUT_OFF) return VOICE_SHORTCUT_OFF;
  if (!trimmed.includes("+")) {
    return SINGLE_MODIFIER_CODES.has(trimmed) || SINGLE_FUNCTION_CODES.has(trimmed) ? trimmed : undefined;
  }
  const parts = trimmed.split("+");
  if (parts.length < 2 || parts.length > 4) return undefined;
  const key = parts[parts.length - 1];
  if (!isComboKey(key)) return undefined;
  const mods = new Set<string>();
  for (const part of parts.slice(0, -1)) {
    if (!(COMBO_MODIFIERS as readonly string[]).includes(part) || mods.has(part)) return undefined;
    mods.add(part);
  }
  const ordered = COMBO_MODIFIERS.filter((mod) => mods.has(mod));
  return `${ordered.join("+")}+${key}`;
}

/** The audio a client sends: 16-bit PCM, little-endian, mono, 16 kHz, which is 32 KB a second. */
export const VOICE_AUDIO = { format: "pcm16", sampleRate: 16_000, channels: 1, bytesPerSecond: 32_000 } as const;

export const VOICE_LIMITS = {
  /** Longest duration a client may report at the end of a session, in seconds. */
  reportedSeconds: 3600,
  /** The most one binary message may hold. */
  frameBytes: 64 * 1024,
  /** How long a ticket can be redeemed. */
  ticketSeconds: 60,
  /** A session without audio for this long is closed. */
  idleSeconds: 10,
  /** How much audio the server holds while its engine gets ready. */
  startSeconds: 5,
  /** Sessions one person may have open at once (two tabs, VOI-052). */
  sessions: 2,
  /** Audio arriving faster than this many times real time is refused. */
  realTimeFactor: 2,
  /** How many hints a session takes, and how long each may be. */
  hints: 50,
  hintLength: 100,
} as const;

/** Where speech becomes text: at an engine the server calls, on the person's device, or at the device's vendor. */
export const voiceEngines = ["server", "device", "vendor"] as const;
export type VoiceEngine = (typeof voiceEngines)[number];

/** What finishing does: `send` sends the text, `review` leaves it in the composer. */
export const voiceEndings = ["send", "review"] as const;
export type VoiceEnding = (typeof voiceEndings)[number];

/** How a session ended, as the audit keeps it. */
export const voiceOutcomes = ["sent", "reviewed", "cancelled", "failed", "limit"] as const;
export type VoiceOutcome = (typeof voiceOutcomes)[number];

/**
 * Why voice input cannot run, finer than the error's code, so that a client shows each with its own message
 * (VOI-010): the organization or the module turned it off; no engine is configured; the policy on where data may go
 * leaves no engine; the budget is used up; the engine is busy or out of reach; too many sessions are open; the
 * conversation is encrypted and no engine on the device is allowed.
 */
export const voiceRefusals = ["off", "no_engine", "policy", "budget", "busy", "unavailable", "too_many", "device_only"] as const;
export type VoiceRefusal = (typeof voiceRefusals)[number];

export interface VoiceSessionRequest {
  /** The use the composer's module declared: `copilot.voice`, `chat.voice`. */
  use: string;
  /** A language tag; without it the person's language for voice input, then their interface language. */
  language?: string;
  /** Names and terms likely to be said, for engines that take them. */
  hints?: string[];
  /** The conversation is end-to-end encrypted: the server must not hear it (VOI-032). */
  encrypted?: boolean;
  /** The recognizers this client has besides the server: `device` (on the device) and `vendor` (the device's vendor's service). */
  recognizers?: Exclude<VoiceEngine, "server">[];
  /** Tells the server which form the session takes, for the limits: a spoken message, or a recording to keep. */
  purpose?: "input" | "message";
}

interface VoiceSessionCommon {
  /** The session's id, in the audit and in the end a device reports. */
  session: string;
  /** The language the engine is asked for. */
  language: string;
  /** The longest the person may speak. */
  maxSeconds: number;
  /** "Send when I stop speaking": the silence that ends the session, in seconds, or 0 when it is off. */
  silenceSeconds: number;
  /** What finishing does by default for this person. */
  ending: VoiceEnding;
}
export interface VoiceServerSession extends VoiceSessionCommon {
  engine: "server";
  /** Redeemed once in the WebSocket's `start`, by the person it was made for. */
  ticket: string;
  /** When the ticket stops being accepted, in milliseconds since 1970. */
  expiresAt: number;
  /** Whether words arrive while the person speaks; without it the text comes after `stop`. */
  partials: boolean;
}
export interface VoiceDeviceSession extends VoiceSessionCommon { engine: "device" | "vendor" }
export type VoiceSessionStart = VoiceServerSession | VoiceDeviceSession;

/** What a client reports when a session its device recognized ends. Never the audio or the words. */
export interface VoiceSessionEnd { outcome: VoiceOutcome; seconds: number; error?: string }

/** Client to server, first: redeems the ticket and names the audio's format. */
export interface VoiceStart { type: "start"; ticket: string; format: typeof VOICE_AUDIO.format; sampleRate?: typeof VOICE_AUDIO.sampleRate; version: typeof VOICE_VERSION }
/** Client to server: the audio has ended; `ending` says what the person chose, for the audit. */
export interface VoiceStop { type: "stop"; ending?: VoiceEnding }
/** Client to server: drop everything. */
export interface VoiceCancel { type: "cancel" }
export type VoiceClientMessage = VoiceStart | VoiceStop | VoiceCancel;

export interface VoiceReady { type: "ready"; session: string }
/** The words of a segment so far; replaces the segment's earlier partial. */
export interface VoicePartial { type: "partial"; segment: number; text: string }
/** A segment's text, which no longer changes; `start` and `end` in milliseconds where the engine gives them. */
export interface VoiceFinal { type: "final"; segment: number; text: string; start?: number; end?: number }
/** The session's text, the finals joined by `joinTranscript`, and the seconds of audio heard. */
export interface VoiceDone { type: "done"; text: string; seconds: number; limit?: boolean }
export interface VoiceError { type: "error"; code: ErrorCode; message: string; voice?: VoiceRefusal }
export type VoiceServerMessage = VoiceReady | VoicePartial | VoiceFinal | VoiceDone | VoiceError;

/** What a person's voice input is now, for one use: whether it can run and why not, and the choices in effect. */
export interface VoiceState {
  use: string;
  state: "ready" | "unavailable";
  /** Why it cannot run, when it cannot. */
  refusal?: VoiceRefusal;
  reason?: string;
  /** The engine a session would use, when one can. */
  engine?: VoiceEngine;
  /** The engines the organization allows for it. */
  engines: VoiceEngine[];
  language?: string;
  ending: VoiceEnding;
  silenceSeconds: number;
  maxSeconds: number;
  /** The person's push-to-talk shortcut for quick voice summon (e.g. `AltRight`, `Alt+Space`, or `off`). */
  shortcut?: string;
  /** What the person may change for themselves. */
  may: { ending: boolean; silence: boolean };
  /**
   * Whether what is said in this use is tidied before it is sent (VOI-013): the organization turned tidying on for
   * the use and a model serves it. A composer then asks `models.voice.tidy` with the words said and nothing else, and
   * shows the person the result as a proposal. Never set for an end-to-end encrypted conversation, whose words stay
   * on the device.
   */
  tidy?: boolean;
}

/** The capabilities of tidying and of reading aloud, which the composers call by these ids. */
export const VOICE_TIDY = "models.voice.tidy";
export const SPEECH_STATE = "models.speech.get";

/** The longest transcript tidied at once, in characters: more than ten minutes of fast speech. */
export const TIDY_MAX_CHARACTERS = 8000;

/** What `models.voice.tidy` answers: the transcript as proposed, the words as they were said, and whether they differ. */
export interface VoiceTidied {
  /** What to put in the composer: the tidied transcript, or the words as said where nothing was changed. */
  text: string;
  /** The words as they were said, which the person can go back to. */
  spoken: string;
  changed: boolean;
  /** Why the words stayed as said although a model was asked, in words; left out otherwise. */
  kept?: string;
}

/**
 * What reads text aloud for a person in one use of the kind speech (VOI-022): a speech model the organization
 * configured, called by the server; or the device's own voice, which the client speaks with where the organization
 * allows engines on the device. `vendor` is a voice of the browser's or phone's maker, which sends the text to that
 * company, and is given only where the organization turned the maker's service on. The engines are the voice
 * input's: one decision of the organization covers what a device hears and what it says.
 */
export interface SpeechState {
  use: string;
  state: "ready" | "unavailable";
  /** Why nothing can read aloud, when nothing can. */
  reason?: string;
  /** What would read aloud now. With `device` or `vendor` the client speaks and the server receives no text. */
  engine?: VoiceEngine;
  /** The engines the organization allows. */
  engines: VoiceEngine[];
  /** The most characters read at once. */
  maxCharacters: number;
}


/** Chinese, Japanese and Korean use no separator between words. English terms in mixed speech still do. */
export const unspaced = (language?: string) => /^(zh|ja|ko|yue|wuu)(-|$)/i.test(language ?? "");
const endsUnspaced = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}、。！？，：；「」『』]$/u;
const startsUnspaced = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}、。！？，：；「」『』]/u;

function transcriptGap(left: string, right: string, language?: string): string {
  if (!left || !right || /\s$/.test(left) || /^\s/.test(right)) return "";
  if (endsUnspaced.test(left) || startsUnspaced.test(right) || /^[.,;:!?)\]}]/.test(right) || /[(\[{]$/.test(left)) return "";
  if (unspaced(language) && !(/[\p{Script=Latin}0-9]$/u.test(left) && /^[\p{Script=Latin}0-9]/u.test(right))) return "";
  return " ";
}

/** Joins finalized transcript segments while preserving the engine's punctuation. */
export function joinTranscript(pieces: readonly string[], language?: string): string {
  let text = "";
  for (const piece of pieces) {
    const next = piece.trim();
    if (next) text += transcriptGap(text, next, language) + next;
  }
  return text;
}

/** Inserts the transcript at the original cursor while preserving the surrounding text. */
export function insertTranscript(before: string, after: string, spoken: string, language?: string): { text: string; cursor: number } {
  const said = spoken.trim();
  if (!said) return { text: before + after, cursor: before.length };
  const head = before + transcriptGap(before, said, language) + said;
  return { text: head + transcriptGap(head, after, language) + after, cursor: head.length };
}

/**
 * The part of a text read aloud at once: all of it, or its start up to the limit, ended where a sentence ends when one
 * does in the last fifth, so that a voice does not stop in the middle of a word.
 */
export function speechExcerpt(text: string, maxCharacters: number): { text: string; complete: boolean } {
  const whole = text.trim();
  if (whole.length <= maxCharacters) return { text: whole, complete: true };
  const head = whole.slice(0, maxCharacters);
  const ends = [...head.matchAll(/[.!?\u3002\uff01\uff1f\n]/g)].map((found) => found.index + 1).filter((at) => at >= maxCharacters * 0.8);
  const words = head.lastIndexOf(" ");
  const at = ends.at(-1) ?? (words >= maxCharacters * 0.8 ? words : maxCharacters);
  return { text: head.slice(0, at).trim(), complete: false };
}

const ticketSchema = { type: "string", minLength: 1, maxLength: 200 } as const;

/**
 * Reads a text message a client sent: the message, or what is wrong with it in words. Written out rather than run
 * through a validator, because every client and the server read it the same way and this package depends on nothing.
 */
export function readVoiceClientMessage(text: string): { message: VoiceClientMessage } | { problem: string } {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return { problem: "A text message is a JSON object." }; }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { problem: "A text message is a JSON object." };
  const { type, ticket, format, sampleRate, version, ending } = value as Record<string, unknown>;
  if (type === "cancel") return { message: { type } };
  if (type === "stop") {
    if (ending !== undefined && ending !== "send" && ending !== "review") return { problem: "`ending` is send or review." };
    return { message: { type, ...(ending ? { ending } : {}) } };
  }
  if (type !== "start") return { problem: "`type` is start, stop or cancel." };
  if (typeof ticket !== "string" || !ticket || ticket.length > 2 * ticketSchema.maxLength || Array.from(ticket).length > ticketSchema.maxLength) return { problem: "`ticket` is the ticket the session's start gave." };
  if (format !== VOICE_AUDIO.format) return { problem: `\`format\` is ${VOICE_AUDIO.format}: 16-bit PCM, mono, at ${VOICE_AUDIO.sampleRate} Hz.` };
  if (sampleRate !== undefined && sampleRate !== VOICE_AUDIO.sampleRate) return { problem: `Audio is sent at ${VOICE_AUDIO.sampleRate} Hz.` };
  if (version !== VOICE_VERSION) return { problem: `This server speaks version ${VOICE_VERSION} of the voice protocol.` };
  return { message: { type, ticket, format: VOICE_AUDIO.format, sampleRate: VOICE_AUDIO.sampleRate, version: VOICE_VERSION } };
}

const language = { type: "string", minLength: 2, maxLength: 35, pattern: "^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$" } as const;

/** The body of `POST VOICE_SESSIONS_ROUTE`, as JSON Schema. */
export const voiceSessionRequestSchema: JsonSchema & { type: "object" } = {
  type: "object", required: ["use"], additionalProperties: false,
  properties: {
    use: { type: "string", minLength: 3, maxLength: 80, description: "The use the composer's module declared, such as copilot.voice." },
    language: { ...language, description: "A language tag; without it the person's language for voice input, then their interface language." },
    hints: { type: "array", maxItems: VOICE_LIMITS.hints, items: { type: "string", minLength: 1, maxLength: VOICE_LIMITS.hintLength }, description: "Names and terms likely to be said." },
    encrypted: { type: "boolean", description: "The conversation is end-to-end encrypted: only an engine on the device may listen." },
    recognizers: { type: "array", uniqueItems: true, items: { enum: ["device", "vendor"] }, description: "The recognizers this client has besides the server." },
    purpose: { enum: ["input", "message"], description: "A spoken message (the default) or a recording to keep, for the longest duration." },
  },
};

const common = {
  session: { type: "string" }, language: { type: "string" }, maxSeconds: { type: "integer" },
  silenceSeconds: { type: "number", description: "The silence that ends the session, or 0 when ending on a pause is off." },
  ending: { enum: [...voiceEndings] },
} as const;

/** The answer to a session's start, as JSON Schema: one object, whose ticket, expiry and `partials` come with the server's engine. */
export const voiceSessionStartSchema: JsonSchema = {
  type: "object", required: ["engine", "session", "language", "maxSeconds", "silenceSeconds", "ending"],
  properties: {
    engine: { enum: [...voiceEngines], description: "server: open the WebSocket with the ticket. device, vendor: recognize on the device and report the end." },
    ticket: { ...ticketSchema, description: "With the server's engine: redeemed once in the WebSocket's start message." },
    expiresAt: { type: "number", description: "When the ticket stops being accepted, in milliseconds since 1970." },
    partials: { type: "boolean", description: "Whether words arrive while the person speaks; without it the text comes after stop." },
    ...common,
  },
  oneOf: [
    { type: "object", properties: { engine: { enum: ["server"] }, ticket: ticketSchema, expiresAt: { type: "number" }, partials: { type: "boolean" } }, required: ["engine", "ticket", "expiresAt", "partials"] },
    { type: "object", properties: { engine: { enum: ["device", "vendor"] } }, required: ["engine"] },
  ],
};

/** The body of `POST voiceSessionEndRoute(session)`, as JSON Schema. */
export const voiceSessionEndSchema: JsonSchema & { type: "object" } = {
  type: "object", required: ["outcome", "seconds"], additionalProperties: false,
  properties: {
    outcome: { enum: [...voiceOutcomes] }, seconds: { type: "number", minimum: 0, maximum: VOICE_LIMITS.reportedSeconds },
    error: { type: "string", maxLength: 80, description: "The kind of failure, as the recognizer names it; never what was said." },
  },
};

/** The text messages a client sends, as JSON Schema. Audio is binary. */
export const voiceClientMessageSchema: JsonSchema = {
  oneOf: [
    {
      type: "object", required: ["type", "ticket", "format", "version"],
      properties: { type: { const: "start" }, ticket: ticketSchema, format: { const: VOICE_AUDIO.format }, sampleRate: { const: VOICE_AUDIO.sampleRate }, version: { const: VOICE_VERSION } },
    },
    { type: "object", required: ["type"], properties: { type: { const: "stop" }, ending: { enum: [...voiceEndings] } } },
    { type: "object", required: ["type"], properties: { type: { const: "cancel" } } },
  ],
};

/** The messages the server sends, as JSON Schema. A client accepts fields and messages beyond these. */
export const voiceServerMessageSchema: JsonSchema = {
  oneOf: [
    { type: "object", required: ["type", "session"], properties: { type: { const: "ready" }, session: { type: "string" } } },
    { type: "object", required: ["type", "segment", "text"], properties: { type: { const: "partial" }, segment: { type: "integer" }, text: { type: "string" } } },
    {
      type: "object", required: ["type", "segment", "text"],
      properties: { type: { const: "final" }, segment: { type: "integer" }, text: { type: "string" }, start: { type: "number" }, end: { type: "number" } },
    },
    { type: "object", required: ["type", "text", "seconds"], properties: { type: { const: "done" }, text: { type: "string" }, seconds: { type: "number" }, limit: { type: "boolean" } } },
    {
      type: "object", required: ["type", "code", "message"],
      properties: { type: { const: "error" }, code: { enum: [...errorCodes] }, message: { type: "string" }, voice: { enum: [...voiceRefusals] } },
    },
  ],
};

/** A person's voice input for one use, as JSON Schema: the output of the capability `models.voice.get`. */
export const voiceStateSchema: JsonSchema = {
  type: "object", required: ["use", "state", "engines", "ending", "silenceSeconds", "maxSeconds", "may"],
  properties: {
    use: { type: "string" }, state: { enum: ["ready", "unavailable"] }, refusal: { enum: [...voiceRefusals] }, reason: { type: "string" },
    engine: { enum: [...voiceEngines] }, engines: { type: "array", items: { enum: [...voiceEngines] } }, language: { type: "string" },
    ending: { enum: [...voiceEndings] }, silenceSeconds: { type: "number" }, maxSeconds: { type: "integer" },
    shortcut: { type: "string", maxLength: 48, description: "Push-to-talk keyboard shortcut descriptor (e.g. AltRight, Alt+Space, or off)." },
    may: { type: "object", required: ["ending", "silence"], properties: { ending: { type: "boolean" }, silence: { type: "boolean" } } },
    tidy: { type: "boolean", description: "Whether what is said in this use is tidied before it is sent, as a proposal the person may undo." },
  },
};

/** What tidying a transcript answers, as JSON Schema: the output of the capability `models.voice.tidy`. */
export const voiceTidiedSchema: JsonSchema = {
  type: "object", required: ["text", "spoken", "changed"],
  properties: {
    text: { type: "string", description: "The transcript as proposed: tidied, or as said where nothing was changed." },
    spoken: { type: "string", description: "The words as they were said." }, changed: { type: "boolean" },
    kept: { type: "string", description: "Why the words stayed as said although a model was asked." },
  },
};

/** What reads aloud for a person in one use, as JSON Schema: the output of the capability `models.speech.get`. */
export const speechStateSchema: JsonSchema = {
  type: "object", required: ["use", "state", "engines", "maxCharacters"],
  properties: {
    use: { type: "string" }, state: { enum: ["ready", "unavailable"] }, reason: { type: "string" },
    engine: { enum: [...voiceEngines], description: "server: a speech model the workspace calls; device: a voice on the caller's device; vendor: a voice of the device maker's service." },
    engines: { type: "array", items: { enum: [...voiceEngines] } }, maxCharacters: { type: "integer" },
  },
};
