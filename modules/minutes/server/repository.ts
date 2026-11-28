import type { MeetingSummary } from "@open-workspace/core/call-artifacts";
import { token } from "@open-workspace/server-core/module";

export interface MeetingSummaryRecord extends MeetingSummary {
  workspace: string;
  owner: string;
  call: string;
  task: string;
}
export interface MeetingSummaryStore {
  get(workspace: string, id: string): Promise<MeetingSummaryRecord | undefined>;
  forSource(workspace: string, owner: string, transcript: string, sourceRevision: number): Promise<MeetingSummaryRecord | undefined>;
  add(record: MeetingSummaryRecord): Promise<boolean>;
  put(record: MeetingSummaryRecord, expectedRevision: number): Promise<boolean>;
  atomically<T>(work: (store: MeetingSummaryStore) => Promise<T>): Promise<T>;
}
export interface MeetingSummaryRepository extends MeetingSummaryStore {
  /** Fence the original sources and their authorization through the edit commit. */
  editAtomically<T>(work: (store: MeetingSummaryStore) => Promise<T>): Promise<T>;
}
export const MEETING_SUMMARIES = token<MeetingSummaryRepository>("minutes.repository", "private meeting summaries citing exact transcript revisions");
