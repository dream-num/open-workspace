import { CALL_RESOURCE } from "@open-workspace/core/call";
import { recordingStates, recordingTranscriptionStates } from "@open-workspace/core/call-artifacts";
import type { EventDefinition } from "@open-workspace/core/event";

/*
 * What recording tells (R5; requirements, section 10). Whether a call is being recorded is about the call, so its
 * participants hear of it whatever their right on the recording (RTC-037); what became of a recording is about the
 * recording, read with its own right. An event names what changed; its content is read with recording.recording.get.
 */
const recording = { type: "string", description: "The recording's id; read it with recording.recording.get." } as const;
const call = { type: "string", description: "The call it records; see it with rtc.call.get." } as const;
const revision = { type: "integer", description: "The recording's revision after the change." } as const;
const reason = { type: "string", description: "Why, in words." } as const;
const transcription = { type: "string", enum: [...recordingTranscriptionStates], description: "Whether the original automatic request was admitted and remains eligible for this finished recording. A full queue is reported as queue_full." } as const;
const event = (type: string, description: string, properties: Record<string, unknown>, required: string[], resource = "recording.recording"): EventDefinition =>
  ({ type, version: 1, description, resource, data: { type: "object", properties, required } });

const byAgent = {
  type: "object",
  description: "Present when an appointed agent performed this recording action (AGH-176).",
  properties: { id: { type: "string" }, name: { type: "string" }, of: { type: "string" }, ofName: { type: "string" }, delegation: { type: "string" } },
} as const;

export const recordingEvents: EventDefinition[] = [
  event("recording.call.changed", "Whether a call is being recorded changed: recording was asked for, started, stopped and is being finished, or failed. Everyone in the call is told.",
    { call, recording, state: { type: "string", enum: [...recordingStates] }, byAgent }, ["call", "recording", "state"], CALL_RESOURCE),
  event("recording.recording.ready", "A recording was finished and checked whole: every track it captured plays, with no segment lost.",
    { recording, call, state: { const: "ready" }, revision, reason, transcription }, ["recording", "call", "state", "revision"]),
  event("recording.recording.partial", "A recording was finished with some of it lost: what was kept plays, and its gaps are marked on the timeline.",
    { recording, call, state: { const: "partial" }, revision, reason, transcription }, ["recording", "call", "state", "revision"]),
  event("recording.recording.failed", "A recording ended with no valid media: nothing was captured, the recorder could not be reached, or nothing it wrote could be kept.",
    { recording, call, state: { const: "failed" }, revision, reason }, ["recording", "call", "state", "revision"]),
  event("recording.recording.shared", "Someone was given access to a recording.",
    { recording, call, user: { type: "string" }, role: { type: "string", enum: ["viewer", "editor", "manager"] } }, ["recording", "call", "user", "role"]),
  event("recording.recording.filed", "A finished recording was saved in Drive, as Google Meet saves one: in its meeting's organizer's Meet Recordings folder, owned by the organizer, and shared with the organizer's invited colleagues when it started within the meeting's scheduled time. Its access is the Drive file's from then on.",
    { recording, call, file: { type: "string", description: "The Drive file; read it with drive.file.list or open it in Drive." }, owner: { type: "string", description: "Whose Drive it is in: the organizer's, or the starter's when there is none." },
      scheduled: { type: "boolean", description: "Whether it started within the meeting's scheduled time." }, shared: { type: "integer", description: "How many people it was shared with when it was saved." }, revision },
    ["recording", "call", "file", "owner", "scheduled", "shared", "revision"]),
  event("recording.recording.deleted", "A recording was deleted by its owner, or because it passed the organization's retention.",
    { recording, call, reason: { type: "string", enum: ["deleted", "retention"] } }, ["recording", "call", "reason"]),
];
