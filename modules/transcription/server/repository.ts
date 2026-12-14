import type { Transcript } from "@open-workspace/core/call-artifacts";
import type { RecordingClock } from "@open-workspace/server-core/call-permissions";
import { token } from "@open-workspace/server-core/module";

export interface TranscriptRecord extends Transcript {
  workspace: string;
  owner: string;
  call: string;
  task: string;
  clock?: RecordingClock;
  /** Completed live sections. Words stay in the transcript and its existing edit journal. */
  sections?: LiveSection[];
  /** Completed provider responses survive worker restarts and are never public task output. */
  completedTracks: string[];
}
export interface LiveSection {
  first: number;
  last: number;
  count: number;
  endedAt: number;
  language: string;
}
/** Only the changed words and personal attribution need a historical copy. */
export interface PreviousPassage {
  segmentId: string;
  text: string;
  confirmedUserId?: string;
  edited?: Transcript["edited"];
}
export interface TranscriptStore {
  listForIndex(workspace: string, after: string, limit: number): Promise<string[]>;
  ownedIds(workspace: string, owner: string): Promise<string[]>;
  get(workspace: string, id: string): Promise<TranscriptRecord | undefined>;
  forSource(workspace: string, owner: string, recording: string, sourceRevision: number): Promise<TranscriptRecord | undefined>;
  /** The kept live transcript of a call for one appointment, or nothing (MA2; AGH-114). */
  forLive(workspace: string, call: string, delegation: string): Promise<TranscriptRecord | undefined>;
  /** All kept live transcripts of a call, newest revision first, for lookup and finalization when the call ends. */
  forCall(workspace: string, call: string): Promise<TranscriptRecord[]>;
  add(record: TranscriptRecord): Promise<boolean>;
  put(record: TranscriptRecord, expectedRevision: number): Promise<boolean>;
  remember(workspace: string, id: string, revision: number, previous: PreviousPassage): Promise<void>;
  changesAfter(workspace: string, id: string, revision: number, latest: number): Promise<{ revision: number; previous: PreviousPassage }[]>;
  atomically<T>(work: (store: TranscriptStore) => Promise<T>): Promise<T>;
}
export interface TranscriptRepository extends TranscriptStore {
  editAtomically<T>(work: (store: TranscriptStore) => Promise<T>): Promise<T>;
}
export const TRANSCRIPTS = token<TranscriptRepository>("transcription.repository", "private transcript revisions and checkpointed microphone results");
