import type { JsonSchema } from "./capability.ts";
import type { ResourceRef } from "./resource.ts";
import type { ArtifactRole, TrackSource, Transitions } from "./call.ts";
import { parkedItemSchema, type ParkedItem } from "./call-agenda.ts";
import { callOpenQuestionSchema, liveTranscriptSourceSchema, transcriptSources, type CallOpenQuestion, type LiveTranscriptSource } from "./call-agent.ts";

/** Durable artifact identities and source revisions (RTC-014, RTC-027). A reference grants no access. */
export const recordingTranscriptionStates = ["follows", "not_configured", "not_for_partial", "not_requested", "queue_full"] as const;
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
/** Video and shared-screen recording quality: standard 720p, high 1080p, or high-detail shared screen (BP27). */
export const recordingQualities = ["standard", "high", "screen_hd"] as const;
export type RecordingQuality = (typeof recordingQualities)[number];
export interface Recording {
  id: string;
  callId: string;
  mode: (typeof recordingModes)[number];
  quality?: RecordingQuality;
  state: RecordingState;
  manifestRef?: ResourceRef;
  timeline: { startedAt: number; durationMs?: number; gaps: { startMs: number; endMs: number }[] };
  revision: number;
}
export const transcriptMarks = ["overlap", "inaudible", "uncertainSpeaker"] as const;
/** Attached to the recognizer's original time span, even after a person corrects its words or speaker. */
export interface PassageEvidence {
  model: string;
  marks?: (typeof transcriptMarks)[number][];
  /** Original Whisper verbose segment fields. These describe tokens and silence, respectively, not speaker identity. */
  whisper?: { avg_logprob?: number; no_speech_prob?: number };
}
export interface TranscriptSegment {
  segmentId: string;
  /** The track inside the source recording, used to seek into the original audio. */
  sourceTrack: string;
  /** The stored recorder segment when this passage was recognized from one part of the track. */
  sourceSegment?: number;
  evidence?: PassageEvidence;
  startMs: number;
  endMs: number;
  /** The source endpoint or speaker label does not assert a person's identity. */
  speaker: { endpointId?: string; label?: string; confirmedUserId?: string };
  text: string;
  language: string;
}
export interface TranscriptPassageSearch {
  transcript: string;
  revision: number;
  query: string;
  cursor?: string;
  limit?: number;
}
export interface TranscriptMatches {
  revision: number;
  segments: TranscriptSegment[];
  nextCursor?: string;
}
export interface TranscriptDriveFile {
  file: string;
  folder?: string;
  name: string;
  at: number;
}
export interface Transcript {
  id: string;
  /** Where the transcript came from: a finished recording, or live room hearing while the hosting agent took notes (AGH-114). */
  source?: (typeof transcriptSources)[number];
  /** Present for transcripts derived from a recording; absent for live transcripts kept without a recording. */
  recordingRef?: ResourceRef;
  /** Present for live transcripts kept while a hosting agent took notes (AGH-114). */
  liveSource?: LiveTranscriptSource;
  sourceRevision: number;
  state: ProcessingState;
  language: string;
  revision: number;
  segments: TranscriptSegment[];
  /** The first completed recognizer result and the newest human revision, when ready. */
  originalRevision?: number;
  latestRevision?: number;
  edited?: { by: string; at: number };
  /** Separate transcript document filed in Drive (BP27). */
  driveFile?: TranscriptDriveFile;
  you?: { export: boolean; edit?: boolean };
}
/** A summary item cites the exact source revision and time span of the supporting speech. */
export interface SummaryItem {
  /** Stable occurrence among actions citing the same passages, including after proofreading. */
  actionSlot?: number;
  kind: "topic" | "decision" | "disagreement" | "action";
  text: string;
  assigneeId?: string;
  /** An editor explicitly left this action unassigned. */
  ownerCleared?: boolean;
  /** A literal name in the cited speech, resolved only when it identifies one current member. */
  suggestedOwner?: { name: string; segmentId: string; user?: string };
  dueDate?: string;
  dueCleared?: boolean;
  /** Present in the reader's view only while they may open the proposed to-do. */
  todo?: string;
  /** A deadline quoted from a cited passage. Only an editor can set the confirmed dueDate. */
  suggestedDue?: { phrase: string; segmentId: string; date?: string };
  /** True when stated aloud and confirmed during the meeting (AGH-146). */
  confirmedInMeeting?: boolean;
  /** True when the owner accepted this action item aloud in the meeting; still waits for confirmation (AGH-182). */
  acceptedInMeeting?: boolean;
  edited?: { by: string; at: number };
  evidence: { transcriptRevision: number; segmentId: string; startMs: number; endMs: number }[];
}
export interface MeetingSummary {
  modelAccessDenied?: true;
  id: string;
  transcriptRef: ResourceRef;
  sourceRevision: number;
  state: ProcessingState;
  revision: number;
  structuredResult: SummaryItem[];
  /** Off-topic points parked during the meeting, with who raised them (AGH-145, HAT-45). */
  parkedItems?: ParkedItem[];
  /** Public unanswered questions noted during the call (MA6; AGH-153, HAT-49). Never contains private questions (AGH-154). */
  openQuestions?: CallOpenQuestion[];
  documentRef?: ResourceRef;
  you?: { edit: boolean; export: boolean; createDocument?: boolean; proposeTodos?: boolean; shareEvidence?: boolean };
}

const id = { type: "string", minLength: 1 };
const number = { type: "integer", minimum: 0 };
const text = { type: "string" };
function object(properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema {
  return { type: "object", properties, required };
}
/** The native document is made from this checked source; no meeting text travels in a queued command. */
export const minutesDocumentCommand = {
  id: "office.minutes.create",
  input: { type: "object", properties: { summary: { ...id, maxLength: 256 }, expectedRevision: { type: "integer", minimum: 1 } }, required: ["summary", "expectedRevision"], additionalProperties: false },
  output: object({ file: id }),
} as const;
export type MinutesDocumentRequest = { summary: string; expectedRevision: number };

/** The source and revision are the complete input. The server derives every recipient and title. */
export const proposeMinutesTodos = {
  id: "minutes.summary.propose",
  input: minutesDocumentCommand.input,
  output: object({ summary: id, revision: { type: "integer" }, actions: { type: "integer", minimum: 0 } }),
} as const;

/** A one-time request for the organizer's notes from an existing, announced recording. */
export const recordingNotesCommand = {
  id: "minutes.recording.request",
  input: { type: "object", properties: { call: { ...id, maxLength: 256 }, recording: { ...id, maxLength: 256 } }, required: ["call", "recording"], additionalProperties: false },
  output: object({ task: id }),
} as const;
export interface RecordingNotesRequest { call: string; recording: string }

const array = (items: JsonSchema) => ({ type: "array", items });
const resource = object({ workspace: id, type: id, id, source: object({ connection: id, id }) }, ["workspace", "type", "id"]);
const span = { startMs: number, endMs: number };
export const recordingSchema = object({
  id, callId: id, mode: { enum: recordingModes }, quality: { enum: recordingQualities }, state: { enum: recordingStates }, manifestRef: resource,
  timeline: object({ startedAt: number, durationMs: number, gaps: array(object(span)) }, ["startedAt", "gaps"]), revision: number,
}, ["id", "callId", "mode", "state", "timeline", "revision"]);
const passageEvidence = object({
  model: id, marks: array({ enum: transcriptMarks }),
  whisper: object({ avg_logprob: { type: "number" }, no_speech_prob: { type: "number", minimum: 0, maximum: 1 } }, []),
}, ["model"]);
const transcriptSegments = array(object({ evidence: passageEvidence, segmentId: id, sourceTrack: id, sourceSegment: number, ...span, speaker: object({ endpointId: id, label: id, confirmedUserId: id }, []), text, language: id }, ["segmentId", "sourceTrack", "startMs", "endMs", "speaker", "text", "language"]));
export const searchTranscript = {
  id: "transcription.transcript.search",
  input: { type: "object", properties: {
    transcript: { ...id, maxLength: 256 }, revision: { type: "integer", minimum: 1 },
    query: { type: "string", minLength: 1, maxLength: 500 }, cursor: { type: "string", minLength: 1, maxLength: 1024 }, limit: { type: "integer", minimum: 1, maximum: 50 },
  }, required: ["transcript", "revision", "query"], additionalProperties: false },
  output: object({ revision: number, segments: transcriptSegments, nextCursor: id }, ["revision", "segments"]),
} as const;
export const transcriptDriveFileSchema = object({
  file: id, folder: id, name: text, at: number,
}, ["file", "name", "at"]);
export const transcriptSchema: JsonSchema = {
  ...object({
    id, source: { enum: [...transcriptSources] }, recordingRef: resource, liveSource: liveTranscriptSourceSchema,
    sourceRevision: number, state: { enum: processingStates }, language: id, revision: number,
    segments: transcriptSegments,
    originalRevision: number, latestRevision: number, edited: object({ by: id, at: number }),
    driveFile: transcriptDriveFileSchema,
    you: object({ export: { type: "boolean" }, edit: { type: "boolean" } }, ["export"]),
  }, ["id", "sourceRevision", "state", "language", "revision", "segments"]),
  anyOf: [{ required: ["recordingRef"] }, { required: ["liveSource"] }],
};
export const summarySchema = object({
  modelAccessDenied: { const: true },
  id, transcriptRef: resource, sourceRevision: number, state: { enum: processingStates }, revision: number, documentRef: resource, you: object({ edit: { type: "boolean" }, export: { type: "boolean" }, createDocument: { type: "boolean" }, proposeTodos: { type: "boolean" }, shareEvidence: { type: "boolean" } }, ["edit", "export"]),
  structuredResult: array(object({
    kind: { enum: ["topic", "decision", "disagreement", "action"] }, text, assigneeId: id, dueDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
    suggestedOwner: object({ name: id, segmentId: id, user: id }, ["name", "segmentId"]), ownerCleared: { type: "boolean" }, dueCleared: { type: "boolean" }, todo: id,
    actionSlot: { type: "integer", minimum: 0 },
    suggestedDue: object({ phrase: { type: "string", minLength: 1, maxLength: 160 }, segmentId: id, date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" } }, ["phrase", "segmentId"]),
    confirmedInMeeting: { type: "boolean" },
    acceptedInMeeting: { type: "boolean" },
    edited: object({ by: id, at: number }),
    evidence: { ...array(object({ transcriptRevision: number, segmentId: id, ...span })), minItems: 1 },
  }, ["kind", "text", "evidence"])),
  parkedItems: array(parkedItemSchema),
  openQuestions: array(callOpenQuestionSchema),
}, ["id", "transcriptRef", "sourceRevision", "state", "revision", "structuredResult"]);

/*
 * A recording in detail (R5; RTC-037 to RTC-042): its separate tracks on one timeline, the marks that explain it, the
 * objects it delivered and the state of its finalizing. Every time is in milliseconds from `timeline.startedAt`, the
 * moment capture began by the workspace's clock in UTC, so that offsets survive resampling, joining and silence
 * removal (RTC-039). Time that was not recorded is a gap and never counted as time of the meeting (RTC-042).
 */

/** What a recording mark says happened: the timeline's own events, kept with the track and epoch they concern. */
export const recordingMarkKinds = ["started", "joined", "left", "muted", "unmuted", "epoch", "interrupted", "stopped"] as const;
export interface RecordingMark {
  atMs: number;
  kind: (typeof recordingMarkKinds)[number];
  /** The recording's track it concerns. */
  track?: string;
  /** The call's media epoch at that moment: an `epoch` mark is where the call's media was placed again (RTC-020). */
  epoch?: number;
  detail?: string;
}
export interface RecordingSegmentView { index: number; startMs: number; endMs: number; state: "valid" | "interrupted" | "invalid"; reason?: string; object?: string }
/**
 * One source on the timeline. Its origin is a device of an account, and says nothing of who spoke (RTC-016, RTC-039).
 * `sourceTrack` is the original track's id in the call; a track published again after its media was placed again is
 * a track of its own, at its own epoch.
 */
export interface RecordingTrack {
  id: string;
  sourceTrack: string;
  source: TrackSource;
  kind: "audio" | "video";
  participant: string;
  user: { id: string; name: string };
  endpoint: string;
  mediaEpoch: number;
  /** When its first packet came, and when it ended, from the recording's start. */
  offsetMs?: number;
  endMs?: number;
  state: "pending" | "receiving" | "ended" | "failed";
  codec?: { mimeType: string; clockRate: number; channels?: number };
  segments: RecordingSegmentView[];
  /** Spans of the recording without valid media of this track. */
  gaps: { startMs: number; endMs: number }[];
  /** Its delivered object, by name, once finalized. */
  object?: string;
  reason?: string;
}
/** A delivered file of a recording. It is read only through the workspace, which asks for the right every time (RTC-041). */
export interface RecordingObject { name: string; track?: string; mediaType: string; size: number; sha256: string; durationMs: number }
export interface RecordingView extends Recording {
  workspace: string;
  origin: { type: string; id: string };
  title?: string;
  startedBy: { id: string; name: string };
  /** Present when an appointed agent started this recording (AGH-171, AGH-176). */
  startedByAgent?: { id: string; name: string; delegation?: string };
  requestedAt: number;
  endedAt?: number;
  /** Why it stopped, or why it is partial or failed, in words. */
  reason?: string;
  /** How the call's media was protected: in transit, never end to end, which a server recorder could not read (RTC-035). */
  encryption: "transport";
  tracks: RecordingTrack[];
  marks: RecordingMark[];
  objects: RecordingObject[];
  /** The task that finalizes it, while it does or once it did. */
  task?: string;
  /** Whether automatic transcription was admitted for this recording and remains eligible when capture ends (RTC-040, RTC-048). */
  transcription?: (typeof recordingTranscriptionStates)[number];
  /**
   * Where it is in Drive, once filed there (R5): as Google Meet does, in its organizer's "Meet Recordings" folder,
   * owned by the organizer, and shared as viewers with the people invited from the organizer's organization when it
   * started within the meeting's scheduled time (`scheduled`). Its access is then the Drive file's. Absent without Drive.
   */
  drive?: { file: string; owner: string; scheduled: boolean };
  /** What the caller may do with it. */
  you: { role?: ArtifactRole | "owner"; read: boolean; export: boolean; share: boolean; delete: boolean };
}
/** Whether a call is being recorded, as everyone in it sees it, without any right on the recording (RTC-037). */
export interface CallRecordingStatus {
  call: string;
  recording?: { id: string; state: RecordingState; mode: (typeof recordingModes)[number]; quality?: RecordingQuality; startedAt?: number; startedBy: { id: string; name: string }; startedByAgent?: { id: string; name: string; delegation?: string } };
  /** What the caller may do now, and why not. */
  start: { allowed: boolean; reason?: string };
  stop: { allowed: boolean; reason?: string };
  encryption: "transport";
}

const span2 = object({ startMs: number, endMs: number });
const trackSchema = object({
  id, sourceTrack: id, source: { enum: ["microphone", "camera", "screen", "screen-audio"] }, kind: { enum: ["audio", "video"] }, participant: id,
  user: object({ id, name: text }), endpoint: id, mediaEpoch: number, offsetMs: number, endMs: number,
  state: { enum: ["pending", "receiving", "ended", "failed"] }, codec: object({ mimeType: id, clockRate: number, channels: number }, ["mimeType", "clockRate"]),
  segments: array(object({ index: number, startMs: number, endMs: number, state: { enum: ["valid", "interrupted", "invalid"] }, reason: text, object: id }, ["index", "startMs", "endMs", "state"])),
  gaps: array(span2), object: id, reason: text,
}, ["id", "sourceTrack", "source", "kind", "participant", "user", "endpoint", "mediaEpoch", "state", "segments", "gaps"]);
const startedByAgentSchema = object({ id, name: text, delegation: id }, ["id", "name"]);
export const recordingViewSchema = object({
  ...((recordingSchema as { properties: Record<string, JsonSchema> }).properties),
  workspace: id, origin: object({ type: id, id }), title: text, startedBy: object({ id, name: text }), startedByAgent: startedByAgentSchema, requestedAt: number, endedAt: number, reason: text,
  encryption: { const: "transport" }, tracks: array(trackSchema),
  marks: array(object({ atMs: number, kind: { enum: recordingMarkKinds }, track: id, epoch: number, detail: text }, ["atMs", "kind"])),
  objects: array(object({ name: id, track: id, mediaType: id, size: number, sha256: id, durationMs: number }, ["name", "mediaType", "size", "sha256", "durationMs"])),
  task: id, transcription: { enum: [...recordingTranscriptionStates] },
  drive: object({ file: id, owner: id, scheduled: { type: "boolean" } }, ["file", "owner", "scheduled"]),
  you: object({ role: { enum: ["viewer", "editor", "manager", "owner"] }, read: { type: "boolean" }, export: { type: "boolean" }, share: { type: "boolean" }, delete: { type: "boolean" } }, ["read", "export", "share", "delete"]),
}, ["id", "callId", "mode", "state", "timeline", "revision", "workspace", "origin", "startedBy", "requestedAt", "encryption", "tracks", "marks", "objects", "you"]);
const permission = object({ allowed: { type: "boolean" }, reason: text }, ["allowed"]);
export const callRecordingStatusSchema = object({
  call: id, recording: object({ id, state: { enum: recordingStates }, mode: { enum: recordingModes }, quality: { enum: recordingQualities }, startedAt: number, startedBy: object({ id, name: text }), startedByAgent: startedByAgentSchema }, ["id", "state", "mode", "startedBy"]),
  start: permission, stop: permission, encryption: { const: "transport" },
}, ["call", "start", "stop", "encryption"]);
