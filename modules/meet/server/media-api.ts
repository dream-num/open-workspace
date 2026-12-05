import { callOver } from "@open-workspace/core/call";
import type { RecordingView, Transcript } from "@open-workspace/core/call-artifacts";
import { meetMediaOverviewSchema, type MeetMediaOverview } from "@open-workspace/core/call-management";
import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { Calls } from "@open-workspace/server-core/calls";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { MeetRepository } from "./repository.ts";
import { MEETING_ORIGIN } from "./service.ts";

/*
 * Programmatic access to meeting media over HTTP, MCP, CLI and automation (BP27; S10 parity).
 *
 * - Governed by the organization setting `meet.mediaApiAccess` (default true, narrows: true).
 * - Strictly enforces participant/host access to the call/meeting AND per-artifact access by delegating
 *   recording and transcript reads/exports through the capability pipeline (`recording.*`, `transcription.*`).
 * - Every capability is marked `audited: true` so every programmatic media read is recorded in the audit log.
 */

export interface MeetMediaApiOptions {
  repository: MeetRepository;
  calls: Calls;
  capabilities(): Pick<CapabilityRegistry, "execute" | "definitions"> | undefined;
  mediaApiAllowed(workspace: string): Promise<boolean>;
}

const id = { type: "string", minLength: 1, maxLength: 128 } as const;
const read = {
  channels: ["http", "mcp", "cli", "automation"] as const,
  requires: { scopes: ["read"] as const },
  openWorld: false,
  kind: "query" as const,
  effect: "none" as const,
  idempotent: true,
  execution: "inline" as const,
  audited: true,
};

export function createMeetMediaApi(options: MeetMediaApiOptions) {
  const { repository, calls } = options;

  async function requireMediaApi(context: ExecutionContext) {
    if (!await options.mediaApiAllowed(context.workspace)) {
      throw new WorkspaceError("not_enabled", "Programmatic access to meeting media is turned off for your organization (meet.mediaApiAccess).");
    }
  }

  /** Resolves a call ID from either `call` or `meeting` (id or code), checking caller visibility. */
  async function resolveCall(context: ExecutionContext, input: { call?: string; meeting?: string }) {
    let callId = input.call?.trim();
    let meetingRecord = input.meeting ? await repository.meeting(context.workspace, input.meeting.trim()) : undefined;
    if (!meetingRecord && input.meeting) {
      const byCode = await repository.meetingByCode(input.meeting.trim().toLowerCase());
      if (byCode && byCode.workspace === context.workspace) meetingRecord = byCode;
    }
    if (!callId && meetingRecord) {
      const running = await calls.running(context.workspace, { type: MEETING_ORIGIN, id: meetingRecord.id });
      if (running) callId = running.id;
      else {
        const [latest] = await calls.history(context.workspace, { type: MEETING_ORIGIN, id: meetingRecord.id }, 1);
        callId = latest?.id;
      }
    }
    if (!callId) throw new WorkspaceError("not_found", "No call was found for this meeting, or you do not have access to it.");
    const call = await calls.get(context, callId);
    const participant = call && await calls.participant(context, call.id);
    if (!call || !participant || (participant.admission !== "admitted" && !(callOver(call.state) && participant.joinedAt !== undefined))) {
      throw new WorkspaceError("not_found", "This call is unavailable to you.");
    }
    if (!meetingRecord && call.origin.type === MEETING_ORIGIN) {
      meetingRecord = await repository.meeting(context.workspace, call.origin.id);
    }
    return { call, meeting: meetingRecord };
  }

  const hasCapability = (capabilityId: string) =>
    Boolean(options.capabilities()?.definitions().some((def) => def.id === capabilityId));

  async function safeExecute<T>(capabilityId: string, input: Record<string, unknown>, context: ExecutionContext, signal?: AbortSignal): Promise<T | undefined> {
    const registry = options.capabilities();
    if (!registry || !hasCapability(capabilityId)) return undefined;
    try {
      return await registry.execute(capabilityId, input, context, signal) as T;
    } catch (error) {
      if (isWorkspaceError(error) && ["forbidden", "not_found", "not_enabled", "not_configured"].includes(error.code)) return undefined;
      throw error;
    }
  }

  const mediaGet: Capability<{ call?: string; meeting?: string }> = {
    definition: {
      ...read,
      id: "meet.media.get",
      module: "meet",
      version: 1,
      acts: [{ act: "read", resource: "rtc.call", target: "call", when: "call" }, { act: "read", resource: "meet.meeting", target: "meeting", when: "meeting" }],
      description: "Read a programmatic overview of a meeting call's participants, recordings and transcripts that you are authorized to access. Audited and governed by meet.mediaApiAccess.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          call: { ...id, description: "The call id, from rtc.call.list or meet.session.join." },
          meeting: { ...id, description: "A meeting id or code (uses the running or latest call)." },
        },
      },
      output: meetMediaOverviewSchema,
    },
    async run(input, context, signal): Promise<MeetMediaOverview> {
      await requireMediaApi(context);
      const { call, meeting } = await resolveCall(context, input);
      const roster = await calls.participants?.(context, call.id) ?? [];
      const recList = await safeExecute<{ recordings: RecordingView[] }>("recording.recording.list", { call: call.id, limit: 50 }, context, signal);
      const recordings = (recList?.recordings ?? []).map((rec) => ({
        id: rec.id,
        state: rec.state,
        mode: rec.mode,
        ...(rec.quality ? { quality: rec.quality } : {}),
        ...(rec.timeline.startedAt !== undefined ? { startedAt: rec.timeline.startedAt } : {}),
        ...(rec.timeline.durationMs !== undefined ? { durationMs: rec.timeline.durationMs } : {}),
        ...(rec.drive?.file ? { driveFile: rec.drive.file } : {}),
        canExport: rec.you.export,
      }));

      const transcripts: MeetMediaOverview["transcripts"] = [];
      const seenTranscripts = new Set<string>();
      const liveFound = await safeExecute<{ transcript?: string }>("transcription.transcript.find", { call: call.id }, context, signal);
      if (liveFound?.transcript) seenTranscripts.add(liveFound.transcript);
      for (const rec of recList?.recordings ?? []) {
        const found = await safeExecute<{ transcript?: string }>("transcription.transcript.find", { recording: rec.id, sourceRevision: rec.revision }, context, signal);
        if (found?.transcript) seenTranscripts.add(found.transcript);
      }
      for (const transcriptId of seenTranscripts) {
        const loaded = await safeExecute<Transcript>("transcription.transcript.get", { transcript: transcriptId }, context, signal);
        if (!loaded) continue;
        transcripts.push({
          id: loaded.id,
          source: loaded.source ?? (loaded.liveSource ? "live" : "recording"),
          state: loaded.state,
          revision: loaded.revision,
          language: loaded.language,
          ...(loaded.driveFile ? { driveFile: { file: loaded.driveFile.file, name: loaded.driveFile.name } } : {}),
          canExport: Boolean(loaded.you?.export),
        });
      }

      return {
        call: {
          id: call.id,
          state: call.state,
          mode: call.mode,
          ...(call.startedAt !== undefined ? { startedAt: call.startedAt } : {}),
          ...(call.endedAt !== undefined ? { endedAt: call.endedAt } : {}),
          ...(call.maxDurationMinutes !== undefined ? { maxDurationMinutes: call.maxDurationMinutes } : {}),
        },
        ...(meeting ? { meeting: { id: meeting.id, code: meeting.code, ...(meeting.title ? { title: meeting.title } : {}) } } : {}),
        encryption: "transport",
        participants: roster.map((p) => ({ id: p.id, userId: p.user.id, name: p.user.name, role: p.role, admission: p.admission })),
        recordings,
        transcripts,
      };
    },
  };

  const recordingGet: Capability<{ call?: string; meeting?: string; recording?: string; includeObjects?: boolean }> = {
    definition: {
      ...read,
      id: "meet.media.recording.get",
      module: "meet",
      version: 1,
      acts: [{ act: "read", resource: "recording.recording", target: "recording", when: "recording" }, { act: "read", resource: "rtc.call", target: "call", when: "call" }],
      description: "Programmatically fetch a meeting recording's metadata, quality, tracks, timeline and (when includeObjects is true and caller has export access) authorized download URLs. Audited and governed by meet.mediaApiAccess.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          call: id,
          meeting: id,
          recording: id,
          includeObjects: { type: "boolean", description: "Include authorized download URLs for delivered audio/video objects (requires export permission)." },
        },
      },
      output: {
        type: "object",
        required: ["recording"],
        properties: {
          recording: { type: "object" },
          objects: { type: "array", items: { type: "object" } },
        },
      },
    },
    async run(input, context, signal) {
      await requireMediaApi(context);
      const registry = options.capabilities();
      if (!registry || !hasCapability("recording.recording.get")) {
        throw new WorkspaceError("not_configured", "The recording module is not installed.");
      }
      let recordingId = input.recording?.trim();
      if (!recordingId) {
        const { call } = await resolveCall(context, input);
        const list = await registry.execute("recording.recording.list", { call: call.id, limit: 10 }, context, signal) as { recordings: RecordingView[] };
        recordingId = list.recordings[0]?.id;
        if (!recordingId) throw new WorkspaceError("not_found", "No readable recording exists for this call.");
      }
      const recording = await registry.execute("recording.recording.get", { recording: recordingId }, context, signal) as RecordingView;
      if (!input.includeObjects) return { recording };
      const exported = await registry.execute("recording.recording.export", { recording: recordingId }, context, signal) as { objects: unknown[] };
      return { recording, objects: exported.objects };
    },
  };

  const transcriptGet: Capability<{ call?: string; meeting?: string; recording?: string; transcript?: string; revision?: number; format?: "segments" | "webvtt" }> = {
    definition: {
      ...read,
      id: "meet.media.transcript.get",
      module: "meet",
      version: 1,
      acts: [{ act: "read", resource: "transcription.transcript", target: "transcript", when: "transcript" }, { act: "read", resource: "rtc.call", target: "call", when: "call" }],
      description: "Programmatically fetch a meeting's live or recorded transcript (as timestamped segments or WebVTT subtitles) with Drive filing metadata, enforcing transcript read/export permissions. Audited and governed by meet.mediaApiAccess.",
      input: {
        type: "object",
        additionalProperties: false,
        properties: {
          call: id,
          meeting: id,
          recording: id,
          transcript: id,
          revision: { type: "integer", minimum: 1 },
          format: { enum: ["segments", "webvtt"], description: "segments (default) returns structured segments; webvtt also includes WebVTT subtitle text (requires export permission)." },
        },
      },
      output: {
        type: "object",
        required: ["transcript"],
        properties: {
          transcript: { type: "object" },
          webvtt: { type: "string" },
        },
      },
    },
    async run(input, context, signal) {
      await requireMediaApi(context);
      const registry = options.capabilities();
      if (!registry || !hasCapability("transcription.transcript.get")) {
        throw new WorkspaceError("not_configured", "The transcription module is not installed.");
      }
      let transcriptId = input.transcript?.trim();
      if (!transcriptId && input.recording) {
        const rec = await safeExecute<RecordingView>("recording.recording.get", { recording: input.recording.trim() }, context, signal);
        if (!rec) throw new WorkspaceError("not_found", "No readable recording was found.");
        const found = await safeExecute<{ transcript?: string }>("transcription.transcript.find", { recording: rec.id, sourceRevision: rec.revision }, context, signal);
        transcriptId = found?.transcript;
      }
      if (!transcriptId) {
        const { call } = await resolveCall(context, input);
        const live = await safeExecute<{ transcript?: string }>("transcription.transcript.find", { call: call.id }, context, signal);
        transcriptId = live?.transcript;
        if (!transcriptId) {
          const recList = await safeExecute<{ recordings: RecordingView[] }>("recording.recording.list", { call: call.id, limit: 10 }, context, signal);
          for (const rec of recList?.recordings ?? []) {
            const found = await safeExecute<{ transcript?: string }>("transcription.transcript.find", { recording: rec.id, sourceRevision: rec.revision }, context, signal);
            if (found?.transcript) { transcriptId = found.transcript; break; }
          }
        }
      }
      if (!transcriptId) throw new WorkspaceError("not_found", "No readable transcript exists for this meeting.");
      const transcript = await registry.execute("transcription.transcript.get", {
        transcript: transcriptId,
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
      }, context, signal) as Transcript;
      if (input.format === "webvtt") {
        const exported = await registry.execute("transcription.transcript.export", {
          transcript: transcript.id,
          expectedRevision: transcript.revision,
        }, context, signal) as { webvtt: string };
        return { transcript, webvtt: exported.webvtt };
      }
      return { transcript };
    },
  };

  return { capabilities: [mediaGet, recordingGet, transcriptGet] as unknown as Capability[] };
}
