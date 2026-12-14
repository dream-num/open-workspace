import { translateSettings } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { processingStates, searchTranscript, transcriptSchema, type TranscriptPassageSearch } from "@open-workspace/core/call-artifacts";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { ARTIFACT_PERMISSIONS, MEETING_TRANSCRIPT_SOURCE, RECORDING_SPEECH_SOURCE } from "@open-workspace/server-core/call-permissions";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { CALL_AGENTS, CALL_MEETING_INFO, CALL_VOICE_SESSIONS } from "@open-workspace/server-core/call-agents";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { TASKS } from "@open-workspace/server-core/tasks";
import { WorkspaceError } from "@open-workspace/core/errors";
import { createTranscriptDriveFiling } from "./drive.ts";
import { transcriptKnowledge } from "./knowledge.ts";
import { matchingPassages } from "./passage-search.ts";
import { editPassage } from "./revisions.ts";
import { LIVE_USE, liveRecognition } from "./live.ts";
import { subtitles } from "./subtitles.ts";
import { TRANSCRIPTS } from "./repository.ts";
import { followId, followKind, meetingTranscripts, processKind, speechUse } from "./service.ts";
import featuresZhCN from "./features.zh-CN.ts";
import settingsZhCN from "./settings.zh-CN.ts";

const id = { type: "string", minLength: 1, maxLength: 256 } as const;
const revision = { type: "integer", minimum: 1 } as const;
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({ type: "object" as const, additionalProperties: false, properties, required });
const channels = ["http", "mcp", "cli", "automation"] as const;
const read = { module: "transcription", version: 1, channels, requires: { scopes: ["read"] }, kind: "query", effect: "none", execution: "inline", openWorld: false, idempotent: true } as const;

export const transcription: ServerModule = {
  manifest: { id: "transcription", version: "0.1.0", platform: PLATFORM_API,
    requires: [CAPABILITIES, ARTIFACT_PERMISSIONS, RECORDING_SPEECH_SOURCE, TRANSCRIPTS, EVENTS, MODELS, TASKS], optional: [{ ...CALL_AGENTS, lookup: "on-use" }, AUTHORIZATION, PASSAGE_SOURCES, REGION_POLICY, MEMBERSHIPS, CALL_VOICE_SESSIONS, DOCUMENTS, CONFIGURATION, { ...CALL_MEETING_INFO, lookup: "on-use" }], provides: [MEETING_TRANSCRIPT_SOURCE],
    configuration: translateSettings([{
      key: "transcription.fileInDrive", version: 1, type: "boolean", default: false, effect: "live", scopes: ["organization"],
      label: "Automatically file transcripts in Drive",
      description: "Save an organizer's finished automatic meeting transcript as a document in their Drive › Meet Recordings folder.",
    }], { "zh-CN": settingsZhCN }),
    models: [{ id: speechUse, kind: "transcription", label: "Meeting transcription", description: "Recognize speech on recorded microphones and return its timestamps.",
      priority: "batch", sends: ["recordings"] },
    { id: LIVE_USE, kind: "transcription", label: "Live captions", description: "Recognize what each person says on their microphone in a call, as they say it.", priority: "interactive", sends: ["recordings"] }],
    aiFeatures: translateFeatures([{ id: "transcription.meetings", name: "Transcribe meeting recordings", description: "Sends recorded microphone audio to the chosen speech model on request or automatically when the organization enables transcription after recording.",
      uses: [speechUse], runs: "itself" },
    { id: LIVE_USE, name: "Live captions in calls", description: "Sends microphone audio to the chosen speech recognition model for live captions, spoken interpretation or an authorized meeting agent. Caption translation and spoken interpretation use separate models.",
      uses: [LIVE_USE], runs: "asked", proposed: true }], { "zh-CN": featuresZhCN }),
    events: [...["changed", "ready"].map(state => ({
      type: "transcription.transcript." + state, version: 1, resource: "transcription.transcript",
      description: state === "ready" ? "All microphone tracks have been processed. Read the transcript with current permission." : "A private recording transcript was queued or a microphone track was checkpointed.",
      data: object({ transcript: id, state: { enum: processingStates }, revision }),
    })), { type: "transcription.transcript.corrected", version: 1, resource: "transcription.transcript", description: "A person or their authorized program corrected a passage. Read its revision with current permission.", data: object({ transcript: id, revision }) },
    { type: "transcription.transcript.filed", version: 1, resource: "transcription.transcript", description: "A finished meeting transcript was filed as a document in Drive.", data: object({ transcript: id, file: id, revision }) }],
    resourceRoles: [
      { resourceKind: "transcription.transcript", label: "Recording transcript", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
    ] },
  start(server, services) {
    const tasks = services.get(TASKS), models = services.get(MODELS), registry = services.get(CAPABILITIES);
    models.registerSetupCheck?.(LIVE_USE, async (context) => {
      if (!await server.isOn(context.workspace)) return { state: "not_enabled", reason: "Transcription is turned off for this organization." };
      return services.find(CALL_AGENTS)?.hearingAvailable?.(context)
        ?? { state: "not_configured", reason: "Live captions need the calls module." };
    });
    const permissions = services.get(ARTIFACT_PERMISSIONS);
    const source = services.get(RECORDING_SPEECH_SOURCE), events = services.get(EVENTS);
    const service = meetingTranscripts(services.get(TRANSCRIPTS), source, permissions, models, tasks, events, services.find(REGION_POLICY));
    services.find(PASSAGE_SOURCES)?.register("transcription.transcript", transcriptKnowledge(registry, services.get(TRANSCRIPTS), service,
      workspace => server.isOn(workspace, { fresh: true }), services.find(MEMBERSHIPS), services.find(AUTHORIZATION)));
    const configuration = services.find(CONFIGURATION);
    const driveFiling = createTranscriptDriveFiling({
      documents: services.find(DOCUMENTS),
      authorization: services.find(AUTHORIZATION),
      memberships: services.find(MEMBERSHIPS),
      meetingInfo: () => services.find(CALL_MEETING_INFO),
    });
    async function fileTranscriptInDrive(context: ExecutionContext, input: { transcript: string; expectedRevision?: number; shareWithInvitees?: boolean }) {
      await permissions.artifact(context, { workspace: context.workspace, type: "transcription.transcript", id: input.transcript }, "transcript.export");
      const loaded = await service.read(context, input.transcript);
      if (loaded.transcript.state !== "ready") throw new WorkspaceError("conflict", "Wait for the transcript to finish before filing it in Drive.");
      if (input.expectedRevision !== undefined && loaded.transcript.revision !== input.expectedRevision) {
        throw new WorkspaceError("conflict", "Reopen the finished transcript before filing it in Drive.");
      }
      const filed = await driveFiling.fileTranscript(context, loaded.transcript, loaded.call, { shareWithInvitees: input.shareWithInvitees });
      await service.recordDriveFile(context, input.transcript, filed.driveFile);
      return {
        transcript: input.transcript,
        file: filed.driveFile.file,
        ...(filed.driveFile.folder ? { folder: filed.driveFile.folder } : {}),
        name: filed.driveFile.name,
        link: filed.link,
        shared: filed.shared,
      };
    }
    // Live captions and kept live transcripts in calls (MA2): what a call's voice session hears.
    services.find(CALL_VOICE_SESSIONS)?.hearing(liveRecognition(models, (error, message) => server.app.log.error(error, message), Date.now, { append: service.appendLive }));
    const finalizeFor = (event: { workspace: string; type: string; time: string; data: unknown }) => {
      const data = event.data as { call?: string; on?: boolean; notes?: boolean; delegation?: string };
      if (!data?.call) return;
      // Live delivery and durable redelivery must close the same interval.
      const endedAt = Date.parse(event.time);
      if (event.type === "rtc.call.ended") return service.finalizeLive(event.workspace, data.call, endedAt);
      if (event.type === "meet.agent.stopped") return service.finalizeLive(event.workspace, data.call, endedAt, data.delegation);
      if (event.type === "meet.listening.changed" && (!data.on || !data.notes)) return service.finalizeLive(event.workspace, data.call, endedAt);
    };
    const unlistenLive = events.listen((event) => {
      if (event.type !== "rtc.call.ended" && event.type !== "meet.agent.stopped" && event.type !== "meet.listening.changed") return;
      void finalizeFor(event)?.catch((error) => server.app.log.error(error, "Finalizing a call's live transcript failed"));
    });
    events.subscribe({ name: "transcription.finalizeLiveTranscript", types: ["rtc.call.ended", "meet.agent.stopped", "meet.listening.changed"],
      async handle(event) { await finalizeFor(event); } });
    services.provide(MEETING_TRANSCRIPT_SOURCE, { read: service.read, automatic: service.automatic });
    tasks.defineQueue({ name: "transcription", concurrency: 2, timeoutMs: 10 * 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 50, organizationShare: 1,
      breaker: { failures: 5, cooldownMs: 60_000 } });
    tasks.define({ kind: processKind, queue: "transcription", waitForService: true, description: "Transcribe the authorized recording one microphone at a time.",
      run: ({ transcript, automatic }: { transcript: string; automatic?: boolean }, run) => service.process(transcript, run, automatic) });
    const automatic = source.automatic;
    if (automatic) {
      const waiting = "The recording to finish.";
      const completed = "The organizer's transcript to finish.";
      const continuation = "transcription.organizer.follow";
      const continuationId = (workspace: string, transcript: string) => `transcript-follow:${encodeURIComponent(workspace)}:${transcript}`;
      tasks.define({ kind: continuation, queue: "transcription", description: "Hand the finished automatic transcript to the organizer's selected services.",
        async run({ transcript }: { transcript: string }, { context }) {
          const loaded = await service.read(context, transcript).catch(() => undefined);
          if (loaded?.transcript.state === "ready" && services.find(DOCUMENTS)) {
            const orgFile = await configuration?.value<boolean>("transcription.fileInDrive", placesOf(context.workspace));
            const info = await services.find(CALL_MEETING_INFO)?.forCall(context.workspace, loaded.call).catch(() => undefined);
            if (orgFile || info?.autoCapture?.transcript) {
              await fileTranscriptInDrive(context, { transcript }).catch((error) => server.app.log.warn(error, "Automatic transcript Drive filing failed"));
            }
          }
          await service.notifyOrganizer(context, transcript);
        } });
      events.subscribe({ name: "transcription.finishedOrganizerTranscript", types: ["workspace.task.completed", "workspace.task.failed", "workspace.task.cancelled"],
        wants: async event => (event.data as { kind?: string }).kind === processKind && !!event.subject && !!await tasks.get(continuationId(event.workspace, event.subject)),
        async handle(event) { if (event.subject) await tasks.wake(continuationId(event.workspace, event.subject), completed); } });
      tasks.define({ kind: followKind, queue: "transcription", description: "Request the finished recording transcript as its original organizer.",
        async run({ recording }: { recording: string }, { context, signal }) {
          if (await automatic.revision(context, recording) === undefined) return;
          const result = await registry.execute("transcription.transcript.create", { recording }, context, signal) as { transcript: string };
          // A simultaneous manual request can own the speech job. Retain the original organizer's grant for follow-up work.
          const id = continuationId(context.workspace, result.transcript);
          await tasks.enqueue(continuation, result, context, { id, idempotencyKey: id, waitingFor: completed });
          const state = (await tasks.get(result.transcript))?.state;
          if (state === "done" || state === "failed" || state === "cancelled") await tasks.wake(id, completed);
          return result;
        } });
      automatic.onStart(async (context, recording) => {
        await tasks.enqueue(followKind, { recording }, context, { id: followId(context.workspace, recording), waitingFor: waiting });
      });
      const complete = automatic.waitsForFiling ? ["filed"] : ["ready", "partial"];
      events.subscribe({ name: "transcription.finishedRecording", types: [...complete, "failed", "deleted"].map(state => "recording.recording." + state),
        wants: async event => !!event.subject && !!await tasks.get(followId(event.workspace, event.subject)),
        async handle(event) {
          if (event.subject) await tasks.wake(followId(event.workspace, event.subject), waiting);
        } });
    }
    const create: Capability<{ recording: string }> = {
      definition: { module: "transcription", version: 1, channels, id: "transcription.transcript.create", kind: "command", effect: "write", execution: "inline", openWorld: true, idempotent: true,
        requires: { scopes: ["write"] }, acts: [{ act: "transcribe", resource: "recording.recording", target: "recording", reaches: ["outside"] }],
        description: "Request a private timestamped transcript of a finished recording you can derive from. Its verified microphone tracks go to the organization's configured speech model. Repeating a request for the same recording revision returns the existing transcript.",
        input: object({ recording: id }), output: object({ transcript: id }) },
      retainResult: false,
      availability: context => models.available(speechUse, context, "durable-task"),
      run: ({ recording }, context) => service.create(context, recording),
    };
    const get: Capability<{ transcript: string; revision?: number }> = {
      definition: { ...read, id: "transcription.transcript.get", acts: [{ act: "read", resource: "transcription.transcript", target: "transcript" }],
        description: "Read a private transcript, its state, original timestamps, microphone endpoint, recognized language and any passage marks or scores reported by the speech model. Supply a completed revision to reopen the original or a correction. Access to both this transcript and the source recording is required.",
        input: object({ transcript: id, revision }, ["transcript"]), output: transcriptSchema },
      async run({ transcript, revision }, context) {
        const result = await service.get(context, transcript, revision);
        if (result.state !== "ready") return result;
        const allowed = await registry.check("transcription.transcript.export", { transcript, expectedRevision: result.revision }, context);
        const segment = result.segments[0];
        const writable = segment && result.revision === result.latestRevision && await registry.check("transcription.transcript.edit", { transcript, expectedRevision: result.revision, segmentId: segment.segmentId, text: "Check permission" }, context);
        return { ...result, you: { export: !allowed.refusal && result.revision === result.latestRevision, edit: Boolean(writable && !writable.refusal) } };
      },
    };
    const search: Capability<TranscriptPassageSearch> = {
      definition: { ...read, ...searchTranscript, acts: [{ act: "read", resource: "transcription.transcript", target: "transcript" }],
        description: "Find passages in one finished transcript revision in timeline order. Search words in the recognized language. Matching passages preserve their words, segment IDs and microphone time anchors. Each page requires current access to this transcript and the recording." },
      retainResult: false,
      async run(input, context, signal) {
        const source = await service.get(context, input.transcript, input.revision);
        return matchingPassages(source, input, async () => {
          await permissions.artifact(context, { workspace: context.workspace, type: "transcription.transcript", id: source.id }, "transcript.read");
          if (source.recordingRef) await permissions.artifact(context, source.recordingRef, "recording.read");
        }, signal);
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
    const edit: Capability<{ transcript: string; expectedRevision: number; segmentId: string; text?: string; confirmedUserId?: string | null }> = {
      definition: { ...read, id: "transcription.transcript.edit", kind: "command", effect: "write", requires: { scopes: ["write"] }, idempotent: false,
        acts: [{ act: "edit", resource: "transcription.transcript", target: "transcript" }],
        description: "Correct the words or confirmed speaker on one passage of a finished transcript. Omit a field to keep it or pass null to clear the speaker. Use the latest revision. The original words, time anchors and source microphone remain available.",
        input: object({ transcript: id, expectedRevision: revision, segmentId: id, text: { type: "string", minLength: 1 }, confirmedUserId: { anyOf: [id, { type: "null" }] } }, ["transcript", "expectedRevision", "segmentId"]),
        output: object({ transcript: id, revision }) },
      check: async ({ transcript }, ctx) => { await permissions.artifact(ctx, { workspace: ctx.workspace, type: "transcription.transcript", id: transcript }, "transcript.edit"); return []; },
      retainResult: false,
      run: ({ transcript, expectedRevision, segmentId, ...change }, ctx) => editPassage(services.get(TRANSCRIPTS), permissions, services.get(EVENTS), services.find(MEMBERSHIPS), ctx, transcript, expectedRevision, segmentId, change),
    };
    const find: Capability<{ recording?: string; sourceRevision?: number; call?: string }> = {
      definition: { ...read, id: "transcription.transcript.find",
        acts: [{ act: "read", resource: "recording.recording", target: "recording", when: "recording" }, { act: "read", resource: "rtc.call", target: "call", when: "call" }],
        description: "Find the id of your transcript for one revision of a recording you can still read, or for a call whose live transcript was kept while the hosting agent took notes. Name a recording with its source revision, or a call. An empty object means none exists for you.",
        // Said without a top-level `anyOf`, which MCP clients do not take as a tool's input; `service.find` requires recording+sourceRevision or call.
        input: object({ recording: id, sourceRevision: revision, call: id }, []),
        output: object({ transcript: id }, []) },
      run: (input, context) => service.find(context, input),
    };
    const fileInDrive: Capability<{ transcript: string; expectedRevision?: number; shareWithInvitees?: boolean }> = {
      definition: { ...read, id: "transcription.transcript.file", kind: "command", effect: "write", requires: { scopes: ["write"] }, idempotent: true,
        acts: [{ act: "export", resource: "transcription.transcript", target: "transcript" }, { act: "create", resource: "drive.file" }],
        description: "File a finished meeting transcript as a Drive document in the owner's Meet Recordings folder, optionally sharing viewer access with invited organization members. Repeating updates or returns the existing Drive file.",
        input: object({ transcript: id, expectedRevision: revision, shareWithInvitees: { type: "boolean", description: "Share viewer access with active organization invitees of the meeting." } }, ["transcript"]),
        output: object({
          transcript: id, file: id, folder: id, name: { type: "string" }, link: { type: "string" },
          shared: { type: "array", items: object({ user: id, role: { enum: ["viewer", "editor"] } }) },
        }, ["transcript", "file", "name", "link", "shared"]) },
      retainResult: false,
      availability: () => services.find(DOCUMENTS) ? { state: "ready" } : { state: "not_configured", reason: "Filing transcripts in Drive requires the Drive module." },
      run: (input, context) => fileTranscriptInDrive(context, input),
    };
    return { capabilities: [create, get, find, exportText, edit, search, fileInDrive], status: () => ({ timestamps: true }), async close() { unlistenLive(); } };
  },
};
