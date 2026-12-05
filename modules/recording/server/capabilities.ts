import { callRecordingStatusSchema, recordingQualities, recordingViewSchema, type RecordingQuality } from "@open-workspace/core/call-artifacts";
import { minutesActions, recordingActions, transcriptActions, type ArtifactAction } from "@open-workspace/core/call";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { artifactTypes, type ArtifactPermissions } from "@open-workspace/server-core/call-permissions";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Recordings } from "./service.ts";

const channels = ["http", "mcp", "cli", "automation"] as const;
const id = { type: "string", minLength: 1, maxLength: 256 };
const callId = { type: "string", minLength: 1, maxLength: 64, description: "The call's id, from rtc.call.get, rtc.call.list or a meeting's join." };
const recordingId = { type: "string", minLength: 1, maxLength: 64, description: "The recording's id, from recording.call.get, recording.recording.list or a recording event." };
const reads = { channels, requires: { scopes: ["read"] }, openWorld: false, kind: "query", effect: "none", idempotent: true, execution: "inline" } as const;
const writes = { channels, requires: { scopes: ["write"] }, openWorld: false, kind: "command", execution: "inline" } as const;
const input = (properties: Record<string, unknown>, required: string[]) => ({ type: "object" as const, required, additionalProperties: false, properties });

export function recordingCapabilities(recordings: Recordings, permissions: ArtifactPermissions, availability: (context: ExecutionContext) => Promise<Availability>): Capability[] {
  const check: Capability = {
    definition: {
      ...reads, id: "recording.permission.check", module: "recording", version: 1,
      acts: [{ act: "read", resource: "authorization.grant" }],
      description: "Check whether you may start or stop recording a call, or do a specified action on its recording, transcript or minutes. Use the resource's stable id.",
      input: input({ type: { enum: ["rtc.call", ...artifactTypes] }, id, action: { enum: [...recordingActions, ...transcriptActions, ...minutesActions] } }, ["type", "id", "action"]),
      output: { type: "object", required: ["allowed"], properties: { allowed: { const: true } } },
    },
    async run(input, context) {
      const action = input.action as ArtifactAction;
      if (input.type === "rtc.call" && (action === "recording.start" || action === "recording.stop")) {
        await permissions.record(context, String(input.id), action);
      } else {
        await permissions.artifact(context, { workspace: context.workspace, type: String(input.type), id: String(input.id) }, action);
      }
      return { allowed: true };
    },
  };
  const status: Capability<{ call: string }> = {
    definition: {
      ...reads, id: "recording.call.get", module: "recording", version: 1,
      acts: [{ act: "read", resource: "rtc.call", target: "call" }],
      description: "Whether a call you are in is being recorded: the recording's state, mode and who started it, whether you may start or stop recording and why not, and how the call's media is protected (in transit, not end to end). Everyone in the call may ask; it gives no right on the recording itself.",
      input: input({ call: callId }, ["call"]), output: callRecordingStatusSchema,
    },
    run: ({ call }, context) => recordings.status(context, call),
  };
  const start: Capability<{ call: string; mode?: "audio" | "tracks"; quality?: RecordingQuality; oncePerCall?: boolean }> = {
    definition: {
      ...writes, id: "recording.recording.start", module: "recording", version: 1, effect: "write", idempotent: true,
      acts: [{ act: "record", resource: "rtc.call", target: "call", reaches: ["people", "outside"] }],
      description: "Starts recording a call you host, where your organization allows recording and a recorder is configured. `audio` (the default) records each person's microphone and shared-screen audio as separate tracks on one timeline; `tracks` also records each camera and screen as its own video track. `quality` selects standard (720p), high (1080p) or screen_hd (high-detail shared screen). Starting a call that is being recorded answers that recording. Everyone in the call sees that it is recorded. Without Drive the recording is yours, and nobody else may read it until you share it. With Drive, once finished it is saved as Google Meet saves one: in the meeting organizer's Meet Recordings folder in Drive, owned by the organizer, and shared as viewers with the invited members of the organizer's organization when it started within the meeting's scheduled time; you keep access to it as its starter.",
      input: input({ call: callId, mode: { enum: ["audio", "tracks"], description: "What is recorded; a composed video is not offered yet." }, quality: { enum: [...recordingQualities], description: "Shared-screen and video recording quality: standard (720p), high (1080p), or screen_hd (high-detail shared screen)." }, oncePerCall: { type: "boolean", description: "Only start if the call has never been recorded, even if the previous recording was stopped or deleted." } }, ["call"]),
      output: callRecordingStatusSchema,
    },
    availability,
    run: (input, context) => recordings.start(context, input),
  };
  const stop: Capability<{ call: string }> = {
    definition: {
      ...writes, id: "recording.recording.stop", module: "recording", version: 1, effect: "write", idempotent: true,
      acts: [{ act: "record", resource: "rtc.call", target: "call", reaches: ["people", "outside"] }],
      description: "Stops recording a call you host. The recording is then finished in the recording queue: its tracks are joined and checked, and it becomes ready, partial (some of it lost, with its gaps marked) or failed. Follow it with recording.recording.get or the recording events.",
      input: input({ call: callId }, ["call"]), output: callRecordingStatusSchema,
    },
    run: ({ call }, context) => recordings.stop(context, call),
  };
  const get: Capability<{ recording: string }> = {
    definition: {
      ...reads, id: "recording.recording.get", module: "recording", version: 1,
      acts: [{ act: "read", resource: "recording.recording", target: "recording" }],
      description: "Answers a recording you may read: its state, where it is in Drive once saved there (drive), its separate tracks with whose device each came from, its timeline with joins, leaves, mutes, interruptions and the gaps that were not recorded, the files it delivered, and what you may do with it. Who a track came from says which device sent it, not who spoke.",
      input: input({ recording: recordingId }, ["recording"]), output: recordingViewSchema,
    },
    run: ({ recording }, context) => recordings.get(context, recording),
  };
  const list: Capability<{ call?: string; origin?: { type: string; id: string }; limit?: number }> = {
    definition: {
      ...reads, id: "recording.recording.list", module: "recording", version: 1,
      acts: [{ act: "read", resource: "recording.recording" }],
      description: "Lists the recordings you may read of one call, or of every call held from one origin, such as a meeting (origin type meet.meeting and the meeting's id), newest first.",
      input: { type: "object", additionalProperties: false, minProperties: 1, properties: {
        call: callId, origin: input({ type: id, id }, ["type", "id"]), limit: { type: "integer", minimum: 1, maximum: 200, description: "How many, 50 when left out." },
      } },
      output: { type: "object", required: ["recordings"], properties: { recordings: { type: "array", items: recordingViewSchema } } },
    },
    run: (query, context) => recordings.list(context, query),
  };
  const exportCapability: Capability<{ recording: string; object?: string }> = {
    definition: {
      ...reads, id: "recording.recording.export", module: "recording", version: 1, audited: true,
      acts: [{ act: "export", resource: "recording.recording", target: "recording" }],
      description: "Exports a recording you may export (an editor's or its owner's right, apart from reading it): answers each delivered file with its media type, size, SHA-256 and the workspace address it is downloaded from. Every download through that address asks for your right again, so a share taken back stops it at once.",
      input: input({ recording: recordingId, object: { type: "string", minLength: 1, maxLength: 200, description: "One file by its name; all when left out." } }, ["recording"]),
      output: { type: "object", required: ["recording", "objects"], properties: { recording: id, objects: { type: "array", items: {
        type: "object", required: ["name", "mediaType", "size", "sha256", "durationMs", "url"],
        properties: { name: id, track: id, mediaType: id, size: { type: "integer" }, sha256: id, durationMs: { type: "integer" }, url: { type: "string" } },
      } } } },
    },
    run: ({ recording, object }, context) => recordings.export(context, recording, object),
  };
  const share: Capability<{ recording: string; user: string; role: "viewer" | "editor" | "manager" }> = {
    definition: {
      ...writes, id: "recording.recording.share", module: "recording", version: 1, effect: "write", idempotent: true,
      acts: [{ act: "share", resource: "recording.recording", target: "recording", reaches: ["people"] }],
      description: "Shares a recording you manage with a member of your organization: viewer reads and plays it, editor also exports it and makes what is derived from it, manager also shares it. Sharing wider needs the right to share the meeting or conversation it was recorded in too. A recording saved in Drive is shared as its Drive file, by Drive's rules: whoever may share the file may share it, and its settings say whether viewers may download it.",
      input: input({ recording: recordingId, user: { ...id, description: "The member's user id." }, role: { enum: ["viewer", "editor", "manager"] } }, ["recording", "user", "role"]),
      output: recordingViewSchema,
    },
    run: ({ recording, user, role }, context) => recordings.share(context, recording, user, role),
  };
  const remove: Capability<{ recording: string }> = {
    definition: {
      ...writes, id: "recording.recording.delete", module: "recording", version: 1, effect: "destructive", idempotent: false,
      acts: [{ act: "delete", resource: "recording.recording", target: "recording" }],
      description: "Deletes a recording you own (in Drive, the owner of its Drive file), with every file it delivered. It cannot be undone. A recording still being recorded or finished is stopped and finished first.",
      input: input({ recording: recordingId }, ["recording"]), output: { type: "object", required: ["deleted"], properties: { deleted: { const: true } } },
    },
    run: ({ recording }, context) => recordings.delete(context, recording),
  };
  return [check, status, start, stop, get, list, exportCapability, share, remove];
}
