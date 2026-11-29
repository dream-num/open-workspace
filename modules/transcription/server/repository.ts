import type { Transcript } from "@open-workspace/core/call-artifacts";
import type { RecordingClock } from "@open-workspace/server-core/call-permissions";
import { token } from "@open-workspace/server-core/module";

export interface TranscriptRecord extends Transcript {
  workspace: string;
  owner: string;
  call: string;
  task: string;
  clock?: RecordingClock;
  /** Completed provider responses survive worker restarts and are never public task output. */
  completedTracks: string[];
}
export interface TranscriptRepository {
  get(workspace: string, id: string): Promise<TranscriptRecord | undefined>;
  forSource(workspace: string, owner: string, recording: string, sourceRevision: number): Promise<TranscriptRecord | undefined>;
  add(record: TranscriptRecord): Promise<boolean>;
  put(record: TranscriptRecord, expectedRevision: number): Promise<boolean>;
  atomically<T>(work: (store: TranscriptRepository) => Promise<T>): Promise<T>;
}
export const TRANSCRIPTS = token<TranscriptRepository>("transcription.repository", "private transcript revisions and checkpointed microphone results");
