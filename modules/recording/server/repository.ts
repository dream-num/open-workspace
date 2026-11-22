import type { ArtifactAccess } from "@open-workspace/core/call";
import { token } from "@open-workspace/server-core/module";

/*
 * What the recording module keeps (R1; requirements, sections 4.1 and 7): each recording of a call with its state,
 * who started it, and who may reach it. A recording is an artifact authorized on its own (RTC-027): its owner and its
 * grants reach it, and nothing else does. The tracks, the timeline and the stored objects come with R5.
 */

/** Audio tracks apart, every source track apart, or one composed video (RTC-037). */
export const recordingModes = ["audio", "tracks", "composed"] as const;
export type RecordingMode = (typeof recordingModes)[number];
/** A recording's states (section 4.1): a finished upload is not yet something that plays. */
export const recordingStates = ["requested", "starting", "recording", "finalizing", "ready", "partial", "failed"] as const;
export type RecordingState = (typeof recordingStates)[number];
export const recordingActive = (state: RecordingState) => state === "requested" || state === "starting" || state === "recording";

export interface RecordingRecord {
  id: string;
  workspace: string;
  call: string;
  mode: RecordingMode;
  state: RecordingState;
  startedBy: string;
  access: ArtifactAccess;
  operationId?: string;
  requestedAt: number;
  startedAt?: number;
  stoppedAt?: number;
  /** Why it failed or stopped short, in words. */
  reason?: string;
  revision: number;
}

export interface RecordingRepository {
  recording(workspace: string, id: string): Promise<RecordingRecord | undefined>;
  recordingsOf(workspace: string, call: string): Promise<RecordingRecord[]>;
  putRecording(recording: RecordingRecord): Promise<void>;
  atomically<T>(change: (store: RecordingRepository) => Promise<T>): Promise<T>;
}

export const RECORDING_REPOSITORY = token<RecordingRepository>("recording.repository", "where recordings and who may reach them are kept");
