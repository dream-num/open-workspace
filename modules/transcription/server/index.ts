import type { ExecutionContext } from "@open-workspace/core/context";
import { processingStates, transcriptSchema } from "@open-workspace/core/call-artifacts";
import { ARTIFACT_PERMISSIONS, MEETING_TRANSCRIPT_SOURCE, RECORDING_SPEECH_SOURCE } from "@open-workspace/server-core/call-permissions";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { EVENTS } from "@open-workspace/server-core/events";
import { MODELS } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { TASKS } from "@open-workspace/server-core/tasks";
import { WorkspaceError } from "@open-workspace/core/errors";
import { subtitles } from "./subtitles.ts";
import { TRANSCRIPTS } from "./repository.ts";
import { meetingTranscripts, processKind, speechUse } from "./service.ts";

const id = { type: "string", minLength: 1, maxLength: 256 } as const;
const revision = { type: "integer", minimum: 1 } as const;
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object" as const, additionalProperties: false, properties, required });
const channels = ["http", "mcp", "cli", "automation"] as const;
const read = { module: "transcription", version: 1, channels, requires: { scopes: ["read"] }, kind: "query", effect: "none", execution: "inline", openWorld: false, idempotent: true } as const;

export const transcription: ServerModule = {
  manifest: { id: "transcription", version: "0.1.0", platform: PLATFORM_API,
    requires: [CAPABILITIES, ARTIFACT_PERMISSIONS, RECORDING_SPEECH_SOURCE, TRANSCRIPTS, EVENTS, MODELS, TASKS], optional: [REGION_POLICY], provides: [MEETING_TRANSCRIPT_SOURCE],
    models: [{ id: speechUse, kind: "transcription", label: "Meeting transcription", description: "Recognize speech on recorded microphones and return its timestamps.",
      priority: "batch", sends: ["recordings"] }],
    aiFeatures: [{ id: "transcription.meetings", name: "Transcribe meeting recordings", description: "Sends recorded microphone audio to the organization's chosen speech model when someone requests a transcript.",
      uses: [speechUse], runs: "asked" }],
    events: ["changed", "ready"].map(state => ({
      type: "transcription.transcript." + state, version: 1, resource: "transcription.transcript",
      description: state === "ready" ? "All microphone tracks have been processed. Read the transcript with current permission." : "A private recording transcript was queued or a microphone track was checkpointed.",
      data: object({ transcript: id, state: { enum: processingStates }, revision }),
    })) },
  start(_server, services) {
    const tasks = services.get(TASKS), models = services.get(MODELS), registry = services.get(CAPABILITIES);
    const permissions = services.get(ARTIFACT_PERMISSIONS);
    const service = meetingTranscripts(services.get(TRANSCRIPTS), services.get(RECORDING_SPEECH_SOURCE), permissions, models, tasks, services.get(EVENTS), services.find(REGION_POLICY));
    services.provide(MEETING_TRANSCRIPT_SOURCE, { read: service.read });
    tasks.defineQueue({ name: "transcription", concurrency: 2, timeoutMs: 10 * 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 50, organizationShare: 1,
      breaker: { failures: 5, cooldownMs: 60_000 } });
    tasks.define({ kind: processKind, queue: "transcription", description: "Transcribe the authorized recording one microphone at a time.",
      run: ({ transcript }: { transcript: string }, run) => service.process(transcript, run) });
    const create: Capability<{ recording: string }> = {
      definition: { module: "transcription", version: 1, channels, id: "transcription.transcript.create", kind: "command", effect: "write", execution: "inline", openWorld: true, idempotent: true,
        requires: { scopes: ["write"] }, acts: [{ act: "transcribe", resource: "recording.recording", target: "recording", reaches: ["outside"] }],
        description: "Request a private timestamped transcript of a finished recording you can derive from. Its verified microphone tracks go to the organization's configured speech model. Repeating a request for the same recording revision returns the existing transcript.",
        input: object({ recording: id }), output: object({ transcript: id }) },
      retainResult: false,
      availability: context => models.available(speechUse, context),
      run: ({ recording }, context) => service.create(context, recording),
    };
    const get: Capability<{ transcript: string }> = {
      definition: { ...read, id: "transcription.transcript.get", acts: [{ act: "read", resource: "transcription.transcript", target: "transcript" }],
        description: "Read a private transcript, its state, original timestamps, microphone endpoint and recognized language. Access to both this transcript and the source recording is required.",
        input: object({ transcript: id }), output: transcriptSchema },
      async run({ transcript }, context) {
        const result = await service.get(context, transcript);
        if (result.state !== "ready") return result;
        const allowed = await registry.check("transcription.transcript.export", { transcript, expectedRevision: result.revision }, context);
        return { ...result, you: { export: !allowed.refusal } };
      },
    };
    const authorizeExport = (context: ExecutionContext, transcript: string) =>
      permissions.artifact(context, { workspace: context.workspace, type: "transcription.transcript", id: transcript }, "transcript.export");
    const exportText: Capability<{ transcript: string; expectedRevision: number }> = {
      definition: { ...read, id: "transcription.transcript.export", acts: [{ act: "export", resource: "transcription.transcript", target: "transcript" }],
        description: "Download a finished transcript revision as WebVTT subtitles. Requires export on the transcript and current access to the originating recording. Cues use the original recording timeline and microphone labels.",
        input: object({ transcript: id, expectedRevision: revision }), output: object({ revision, webvtt: { type: "string" } }) },
      retainResult: false,
      check: async ({ transcript }, context) => { await authorizeExport(context, transcript); return []; },
      async run({ transcript, expectedRevision }, context) {
        await authorizeExport(context, transcript);
        const result = await service.get(context, transcript);
        if (result.state !== "ready" || result.revision !== expectedRevision) throw new WorkspaceError("conflict", "Reopen the finished transcript before downloading its subtitles.");
        return { revision: result.revision, webvtt: subtitles(result.segments) };
      },
    };
    const find: Capability<{ recording: string; sourceRevision: number }> = {
      definition: { ...read, id: "transcription.transcript.find", acts: [{ act: "read", resource: "recording.recording", target: "recording" }],
        description: "Find the id of your transcript for one revision of a recording you can still read. An empty object means you have not requested this revision.",
        input: object({ recording: id, sourceRevision: revision }), output: object({ transcript: id }, []) },
      run: ({ recording, sourceRevision }, context) => service.find(context, recording, sourceRevision),
    };
    return { capabilities: [create, get, find, exportText], status: () => ({ timestamps: true }) };
  },
};
