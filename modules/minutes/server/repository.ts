import type { MeetingSummary } from "@open-workspace/core/call-artifacts";
import { token } from "@open-workspace/server-core/module";

export interface MeetingSummaryRecord extends MeetingSummary {
  /** Private checkpoint of the source passages covered by a live draft. */
  livePrefix?: { count: number; digest: string };
  /** Earlier labels for actions sharing passages, retained when a revision temporarily leaves one out. */
  actionHistory?: { evidence: string; title: string; slot: number }[];
  workspace: string;
  owner: string;
  call: string;
  task: string;
}
export interface MeetingSummaryStore {
  get(workspace: string, id: string): Promise<MeetingSummaryRecord | undefined>;
  listForIndex(workspace: string, after: string | undefined, limit: number, transcript?: string, call?: string): Promise<string[]>;
  forSource(workspace: string, owner: string, transcript: string, sourceRevision: number): Promise<MeetingSummaryRecord | undefined>;
  previousSource(workspace: string, owner: string, transcript: string, sourceRevision: number): Promise<MeetingSummaryRecord | undefined>;
  add(record: MeetingSummaryRecord): Promise<boolean>;
  put(record: MeetingSummaryRecord, expectedRevision: number): Promise<boolean>;
  atomically<T>(work: (store: MeetingSummaryStore) => Promise<T>): Promise<T>;
}
export interface MeetingSummaryRepository extends MeetingSummaryStore {
  /** Fence the original sources and their authorization through the edit commit. */
  editAtomically<T>(work: (store: MeetingSummaryStore) => Promise<T>): Promise<T>;
}
export const MEETING_SUMMARIES = token<MeetingSummaryRepository>("minutes.repository", "private meeting summaries citing exact transcript revisions");
