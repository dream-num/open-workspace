import type { RecordingQuality } from "./call-artifacts.ts";
import type { MediaExitTarget, MediaRtpParameters, MediaSrtpParameters } from "./media-service.ts";

/*
 * The recorder service's protocol (R5; docs/requirements-rtc-meet.md, RTC-037 to RTC-040, RTC-061, section 7.1): what
 * the workspace's recording module and a recorder say to each other. The project's own recorder is services/recorder,
 * which writes with FFmpeg; any service that speaks this protocol can take its place, which is configuration
 * (`recording.recorderUrl`). It is written here because both sides are packages of their own and neither imports the
 * other.
 *
 * - Only the workspace calls it. Every request is `POST <url>/rpc/<method>` with a JSON body, signed with the
 *   deployment's shared secret (`recording.recorderSecret`) as the media service's RPC is: HMAC-SHA-256 over
 *   `recorderRpcSigningText`, a timestamp accepted for `RECORDER_RPC.skewSeconds`, a nonce accepted once. Answers
 *   are signed over the request's nonce. The bytes of a finished object are read with a signed `GET`; they are
 *   believed only when their SHA-256 is the one the signed manifest names.
 * - A session is one recording. The recorder opens a receiving address for each track the workspace adds and answers
 *   it; the workspace checks it against its allowlist and asks the media service for an exit there (RTC-038). The
 *   recorder says it is ready once it listens with the track's RTP parameters, and only then is the exit resumed.
 * - Every time in a session is in milliseconds from the moment the recorder opened it, by the recorder's own clock,
 *   so that no two clocks are compared: the workspace keeps when it was told the session opened, in UTC (RTC-039).
 * - A track is written in segments of `segmentSeconds`, each a file that plays on its own; a segment whose input
 *   stopped is `interrupted`, one that does not play is `invalid` (RTC-040). Finalizing muxes each track's valid
 *   segments into one object and checks it, and may take long: `session.finalize` answers `running` until it is done,
 *   and the workspace's recording queue asks again. A request that makes something carries an `operationId`.
 */

export const RECORDER_RPC = {
  version: 1,
  skewSeconds: 60,
  secretBytes: 32,
  bodyBytes: 512 * 1024,
  headers: { timestamp: "x-workspace-recorder-timestamp", nonce: "x-workspace-recorder-nonce", signature: "x-workspace-recorder-signature" },
} as const;

export const recorderServiceRoutes = {
  ready: "health/ready",
  speech: "speech/prepare",
  rpc: (method: RecorderRpcMethod) => `rpc/${method}`,
  /** A finished object of a session, by the name the manifest gives it. Signed as the method `object.read`. */
  object: (recordingId: string, name: string) => `objects/${encodeURIComponent(recordingId)}/${encodeURIComponent(name)}`,
} as const;
/** What a signed `GET` of an object is signed as. */
export const RECORDER_OBJECT_METHOD = "object.read";
export const RECORDER_SPEECH_METHOD = "speech.prepare";
export const RECORDER_SPEECH_INPUT = "x-workspace-recorder-input";
/** Signed metadata for a streamed original. The response signs its window manifest with the same request nonce. */
export interface RecorderSpeechInput {
  workspace: string; recording: string; revision: number; track: string;
  size: number; sha256: string; durationMs: number;
}
export type RecorderSpeechWindows = NonNullable<RecorderTrackResult["speechWindows"]>;

/** The text both sides sign: the same shape as the media service's, with its own prefix so that neither is replayed to the other. */
export const recorderRpcSigningText = (part: { direction: "request" | "response"; method: string; timestamp: string; nonce: string; bodySha256: string }) =>
  ["open-workspace-recorder-rpc-v1", part.direction, part.method, part.timestamp, part.nonce, part.bodySha256].join("\n");

export const recorderRpcErrors = ["unauthenticated", "invalid_request", "not_found", "conflict", "capacity", "unavailable", "unsupported"] as const;
export type RecorderRpcErrorCode = (typeof recorderRpcErrors)[number];
export const recorderRpcStatus: Record<RecorderRpcErrorCode, number> = {
  unauthenticated: 401, invalid_request: 400, not_found: 404, conflict: 409, capacity: 503, unavailable: 503, unsupported: 422,
};
export interface RecorderRpcErrorBody { error: { code: RecorderRpcErrorCode; message: string } }

/** What a recorder writes, by the codec it receives: no transcoding where the codec allows it (section 7.1). */
export interface RecorderFormat { kind: "audio" | "video"; codec: string; mediaType: string }

export interface RecorderNode {
  protocol: number;
  nodeId: string;
  /** This process start. An earlier capture can be recovered stopped when its private recording directory is intact. */
  bootId: string;
  /** The program that writes, and its version: FFmpeg's build is in the license inventory (RTC-054). */
  engine: { name: string; version: string };
  formats: RecorderFormat[];
  /** How long one segment is, in seconds. */
  segmentSeconds: number;
  sessions: number;
  tracks: number;
  capacity: { sessions: number; tracks: number };
}

export const recorderModes = ["audio", "tracks"] as const;
export type RecorderMode = (typeof recorderModes)[number];

export const recorderTrackStates = ["allocated", "ready", "receiving", "stopped", "failed"] as const;
export interface RecorderTrack {
  trackId: string;
  kind: "audio" | "video";
  state: (typeof recorderTrackStates)[number];
  /** When its first packet came, from the session's start. */
  firstPacketMs?: number;
  /** How many segments it has, and how many of them were cut short. */
  segments: number;
  interrupted: number;
  reason?: string;
}
export interface RecorderSession {
  recordingId: string;
  state: "open" | "stopped" | "finalizing" | "finalized";
  tracks: RecorderTrack[];
  /** How long it has been open, by the recorder's clock: what every time in it is counted from. */
  elapsedMs: number;
}

/** A finished file of a session. `sha256` is what the workspace checks the bytes it reads against. */
export interface RecorderObject {
  name: string;
  mediaType: string;
  size: number;
  sha256: string;
  durationMs: number;
  /** Whether the recorder's own check (FFmpeg's probe) found it plays, with the codec and duration it says. */
  playable: boolean;
}
export const segmentStates = ["valid", "interrupted", "invalid"] as const;
export interface RecorderSegment {
  index: number;
  /** From the session's start. */
  startMs: number;
  endMs: number;
  state: (typeof segmentStates)[number];
  /** The segment's own file: absent when it holds nothing that plays. */
  object?: RecorderObject;
  reason?: string;
}
export interface RecorderTrackResult {
  trackId: string;
  kind: "audio" | "video";
  codec?: { mimeType: string; clockRate: number; channels?: number };
  firstPacketMs?: number;
  segments: RecorderSegment[];
  /** The track's valid segments muxed into one file, gaps kept as gaps. Absent when muxing failed, with why. */
  output?: RecorderObject;
  /** Lossless, overlapping speech inputs on the original joined microphone clock. */
  speechWindows?: { durationMs: number; entries: { startMs: number; object: RecorderObject }[] };
  muxError?: string;
}
export interface RecorderManifest {
  recordingId: string;
  /** From the session's start, when capture stopped. */
  stoppedMs: number;
  tracks: RecorderTrackResult[];
}
export type RecorderFinal = { state: "running"; progress?: number } | { state: "done"; manifest: RecorderManifest } | { state: "failed"; reason: string };

export interface RecorderRpc {
  "node.describe": { request: Record<string, never>; response: RecorderNode };
  /** Opens a session, or answers the one this recording has. */
  "session.open": { request: { operationId: string; recordingId: string; workspace: string; mode: RecorderMode; quality?: RecordingQuality }; response: RecorderSession };
  /** Opens a receiving address for a track and answers it; the workspace checks it before any exit is made there. */
  "track.add": { request: { operationId: string; recordingId: string; trackId: string; kind: "audio" | "video"; prepareSpeech?: boolean }; response: { target: MediaExitTarget } };
  /** Starts listening with what the exit sends; answers once it can receive, which is when the exit is resumed. */
  "track.start": { request: { recordingId: string; trackId: string; rtpParameters: MediaRtpParameters; srtp?: MediaSrtpParameters }; response: { ready: true } };
  /** Ends a track: its last segment is closed and kept. */
  "track.stop": { request: { recordingId: string; trackId: string; reason: string }; response: { stopped: boolean } };
  "session.get": { request: { recordingId: string }; response: RecorderSession };
  /** Stops capture for every track. Nothing is muxed yet. */
  "session.stop": { request: { recordingId: string }; response: RecorderSession };
  /** Muxes and checks; `running` until it is done. Asked again with the same operation, it answers the same work. */
  "session.finalize": { request: { operationId: string; recordingId: string }; response: RecorderFinal };
  /** Removes what the session wrote, once the workspace kept what it needs (RTC-042). */
  "session.discard": { request: { recordingId: string }; response: { discarded: boolean } };
}
export type RecorderRpcMethod = keyof RecorderRpc;
export const recorderRpcMethods = [
  "node.describe", "session.open", "track.add", "track.start", "track.stop", "session.get", "session.stop", "session.finalize", "session.discard",
] as const satisfies readonly RecorderRpcMethod[];
