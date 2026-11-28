import type { Transcript, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import { token } from "@open-workspace/server-core/module";

export interface TranscriptRecord extends Transcript {
  workspace: string;
  owner: string;
  call: string;
  task: string;
  /** Completed provider responses survive worker restarts and are never public task output. */
  processed: Record<string, TranscriptSegment[]>;
}
export interface TranscriptRepository {
  get(workspace: string, id: string): Promise<TranscriptRecord | undefined>;
  forSource(workspace: string, owner: string, recording: string, sourceRevision: number): Promise<TranscriptRecord | undefined>;
  add(record: TranscriptRecord): Promise<boolean>;
  put(record: TranscriptRecord, expectedRevision: number): Promise<boolean>;
  atomically<T>(work: (store: TranscriptRepository) => Promise<T>): Promise<T>;
}
export const TRANSCRIPTS = token<TranscriptRepository>("transcription.repository", "private transcript revisions and checkpointed microphone results");
