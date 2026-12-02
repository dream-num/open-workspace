import type { TrackSource } from "@open-workspace/core/call";
import type { MediaExitTarget, MediaRtpParameters, MediaSrtpParameters } from "@open-workspace/core/media-service";
import { token } from "./module.ts";

/*
 * A call's tracks, as a recorder may receive them (R5; docs/requirements-rtc-meet.md, RTC-035, RTC-038, RTC-039). The
 * RTC module provides it, because it alone holds the media service's connection and the handles of the call's media;
 * the recording module uses it, and names nothing but the workspace's own ids. Neither imports the other.
 *
 * - `tracks` answers what is published in the call now, at its current media epoch, with who publishes it and whether
 *   it is paused: what a recording's timeline is made from. It is not broadcast on the business bus (section 10).
 * - `open` makes an exit of one track to a target the caller took from its recorder and checked against the
 *   deployment's allowlist; the media service checks it again. Nothing a person or a program sends names a target.
 * - An exit belongs to a recorder session (`recorder`), is paused until `resume`, and is leased as a device is: it
 *   goes on only while `renew` names its session, and ends with its producer and its room.
 */

export interface CallTrack {
  /** The track's id in the call: the producer's, as the call's devices know it. */
  id: string;
  participant: string;
  user: { id: string; name: string };
  endpoint: string;
  source: TrackSource;
  kind: "audio" | "video";
  paused: boolean;
  mediaEpoch: number;
}

export interface CallTracks {
  /** Over, or not found for this organization. */
  over: boolean;
  /** The call's media epoch, and whether its room is placed there. */
  mediaEpoch: number;
  ready: boolean;
  /** How the call's media is protected. `end-to-end` would mean no server can read it, and none records it (RTC-035). */
  encryption: "transport" | "end-to-end";
  tracks: CallTrack[];
}

export interface OpenExit {
  /** The recorder session the exit belongs to and is renewed by. */
  recorder: string;
  /** The track to send, by its id in the call. */
  track: string;
  mediaEpoch: number;
  operationId: string;
  target: MediaExitTarget;
  srtp?: MediaSrtpParameters;
}

export interface CallExits {
  /** The call's tracks now. `undefined` when the call has no media service configured. */
  tracks(workspace: string, call: string): Promise<CallTracks | undefined>;
  /** Makes a paused exit of a track, or answers the one this operation made. `not_found` when the track is gone. */
  open(workspace: string, call: string, exit: OpenExit): Promise<{ exit: string; kind: "audio" | "video"; rtpParameters: MediaRtpParameters; sendSrtp?: MediaSrtpParameters }>;
  resume(workspace: string, call: string, recorder: string, mediaEpoch: number, exit: string): Promise<void>;
  close(workspace: string, call: string, recorder: string, mediaEpoch: number, exit: string): Promise<void>;
  /** Keeps a recorder session's exits going for `seconds`. Answers `false` when the call's room is not at that epoch. */
  renew(workspace: string, call: string, recorder: string, mediaEpoch: number, seconds: number): Promise<boolean>;
  /** Told when a call's media may have changed, so that a recording follows at once rather than at its next look. */
  watch(listener: (workspace: string, call: string) => void): () => void;
  /** The addresses the media service may send to, as it says itself; `undefined` when it makes no exits. */
  exitAddresses(): Promise<string[] | undefined>;
}

export const CALL_EXITS = token<CallExits>("rtc.exits", "a call's tracks, and exits of them to a recorder");
