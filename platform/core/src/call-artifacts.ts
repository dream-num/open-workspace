import type { JsonSchema } from "./capability.ts";
import type { ResourceRef } from "./resource.ts";
import type { Transitions } from "./call.ts";

/** Durable artifact identities and source revisions (RTC-014, RTC-027). A reference grants no access. */
export const recordingStates = ["requested", "starting", "recording", "finalizing", "ready", "partial", "failed"] as const;
export type RecordingState = (typeof recordingStates)[number];
export const recordingTransitions: Transitions<RecordingState> = {
  requested: ["starting", "failed"], starting: ["recording", "failed"],
  recording: ["finalizing", "partial", "failed"], finalizing: ["ready", "partial", "failed"],
  ready: [], partial: [], failed: [],
};
export const processingStates = ["queued", "running", "ready", "partial", "failed", "cancelled"] as const;
export type ProcessingState = (typeof processingStates)[number];
export const processingTransitions: Transitions<ProcessingState> = {
  queued: ["running", "cancelled", "failed"], running: ["ready", "partial", "cancelled", "failed"],
  ready: [], partial: [], failed: [], cancelled: [],
};
export const recordingModes = ["audio", "tracks", "composed"] as const;
export interface Recording {
  id: string;
  callId: string;
  mode: (typeof recordingModes)[number];
  state: RecordingState;
  manifestRef?: ResourceRef;
  timeline: { startedAt: number; durationMs?: number; gaps: { startMs: number; endMs: number }[] };
  revision: number;
}
export interface TranscriptSegment {
  segmentId: string;
  startMs: number;
  endMs: number;
  /** The source endpoint or speaker label does not assert a person's identity. */
  speaker: { endpointId?: string; label?: string; confirmedUserId?: string };
  text: string;
  language: string;
}
export interface Transcript {
  id: string;
  recordingRef: ResourceRef;
  sourceRevision: number;
  state: ProcessingState;
  language: string;
  revision: number;
  segments: TranscriptSegment[];
}
/** A summary item cites the exact source revision and time span of the supporting speech. */
export interface SummaryItem {
  kind: "topic" | "decision" | "disagreement" | "action";
  text: string;
  assigneeId?: string;
  dueDate?: string;
  evidence: { transcriptRevision: number; segmentId: string; startMs: number; endMs: number }[];
}
export interface MeetingSummary {
  id: string;
  transcriptRef: ResourceRef;
  sourceRevision: number;
  state: ProcessingState;
  revision: number;
  structuredResult: SummaryItem[];
  documentRef?: ResourceRef;
}

const id = { type: "string", minLength: 1 };
const number = { type: "integer", minimum: 0 };
const text = { type: "string" };
function object(properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema {
  return { type: "object", properties, required };
}
const array = (items: JsonSchema) => ({ type: "array", items });
const resource = object({ workspace: id, type: id, id, source: object({ connection: id, id }) }, ["workspace", "type", "id"]);
const span = { startMs: number, endMs: number };
export const recordingSchema = object({
  id, callId: id, mode: { enum: recordingModes }, state: { enum: recordingStates }, manifestRef: resource,
  timeline: object({ startedAt: number, durationMs: number, gaps: array(object(span)) }, ["startedAt", "gaps"]), revision: number,
}, ["id", "callId", "mode", "state", "timeline", "revision"]);
export const transcriptSchema = object({
  id, recordingRef: resource, sourceRevision: number, state: { enum: processingStates }, language: id, revision: number,
  segments: array(object({ segmentId: id, ...span, speaker: object({ endpointId: id, label: id, confirmedUserId: id }, []), text, language: id })),
});
export const summarySchema = object({
  id, transcriptRef: resource, sourceRevision: number, state: { enum: processingStates }, revision: number, documentRef: resource,
  structuredResult: array(object({
    kind: { enum: ["topic", "decision", "disagreement", "action"] }, text, assigneeId: id, dueDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    evidence: { ...array(object({ transcriptRevision: number, segmentId: id, ...span })), minItems: 1 },
  }, ["kind", "text", "evidence"])),
}, ["id", "transcriptRef", "sourceRevision", "state", "revision", "structuredResult"]);
