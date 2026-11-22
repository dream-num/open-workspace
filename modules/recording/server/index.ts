import { createHmac, randomUUID } from "node:crypto";
import { artifactAllows, artifactRoles, mayRecord, type ArtifactAction, type ArtifactRole } from "@open-workspace/core/call";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { ConfigScope } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CALLS, type Calls } from "@open-workspace/server-core/calls";
import { CONFIGURATION, placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { EVENTS, type Events } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { RECORDING_REPOSITORY, recordingActive, recordingModes, recordingStates, type RecordingMode, type RecordingRecord, type RecordingRepository } from "./repository.ts";

/*
 * Recordings of calls (R1; requirements, sections 5 and 7, RTC-027, RTC-037, RTC-059). This step settles who may do
 * what to a recording, each act on its own: starting and stopping are a host's acts in the call where the organization
 * lets anyone record; reading, exporting and sharing follow the recording's owner and grants, and no role of the call
 * or the organization reaches it by itself. The recorder that receives the tracks is an optional service reached by
 * URL (services/recorder, R5); until one is set, starting says it is not configured, and calls go on.
 *
 * The recorder's protocol as this step uses it: `POST <url>/v1/recordings` with the recording, the call and the mode,
 * and `POST <url>/v1/recordings/<id>/stop`, signed like the media service's RPC; each answers `{ state }`. R5 settles
 * the rest: the exit from the media service, the segments, the manifest and the playback.
 */

const organization = { scopes: ["organization"] as ConfigScope[], version: 1, effect: "live" as const };
const deployment = { scopes: [] as ConfigScope[], version: 1, effect: "live" as const };
const settings: ServerConfigDefinition[] = [
  { ...deployment, key: "recording.url", type: "url", label: "Recorder address",
    description: "The private address of the recorder service (services/recorder). Unset, recording says it is not configured, and calls work as before." },
  { ...deployment, key: "recording.secret", type: "secret", label: "Recorder secret", description: "The secret the workspace and the recorder sign their requests to each other with." },
  { ...organization, key: "recording.allowed", type: "boolean", default: true, narrows: true, label: "Let people record",
    description: "Whether the hosts of a call may record it. Google Workspace lets people record their meetings by default where its edition records; turned off here, nobody does." },
];

const recordingEvent = (type: string, description: string, extra: Record<string, unknown> = {}): EventDefinition => ({
  type, version: 1, description, resource: "rtc.call",
  data: { type: "object", required: ["call", "recording"], properties: { call: { type: "string" }, recording: { type: "string" }, state: { type: "string" }, ...extra } },
});
const events: EventDefinition[] = [
  recordingEvent("recording.recording.started", "A call is being recorded: everyone in it, and whoever joins later, is shown so."),
  recordingEvent("recording.recording.stopped", "Recording a call stopped; the recording is being finished."),
  recordingEvent("recording.recording.ready", "A recording was finished and checked, and plays."),
  recordingEvent("recording.recording.failed", "A recording could not be made or finished; why is in its reason.", { reason: { type: "string" } }),
];

export interface RecordingView {
  id: string; call: string; mode: RecordingMode; state: RecordingRecord["state"]; startedBy: string; requestedAt: number; startedAt?: number; stoppedAt?: number; reason?: string;
  /** What the caller may do with it, decided on the server (RTC-027). */
  allowed: { read: boolean; export: boolean; share: boolean; transcribe: boolean };
}

const sign = (secret: string, timestamp: string, body: string) => createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");

export function createRecordings(options: { repository: RecordingRepository; calls: Calls; configuration: ConfigurationService; events?: Events; now?: () => number }) {
  const { repository, calls, configuration } = options;
  const now = options.now ?? Date.now;
  const recorder = async () => {
    const url = await configuration.value<string>("recording.url");
    const secret = await configuration.secret("recording.secret");
    return url && secret ? { url: url.replace(/\/$/, ""), secret } : undefined;
  };
  async function tell(path: string, body: Record<string, unknown>): Promise<{ state?: string }> {
    const where = await recorder();
    if (!where) throw new WorkspaceError("not_configured", "No recorder is set up for this workspace.");
    const text = JSON.stringify(body);
    const timestamp = String(now());
    try {
      const response = await fetch(`${where.url}${path}`, {
        method: "POST", body: text, signal: AbortSignal.timeout(5_000),
        headers: { "content-type": "application/json", "x-recorder-timestamp": timestamp, "x-recorder-signature": sign(where.secret, timestamp, text) },
      });
      if (!response.ok) throw new Error(`it answered ${response.status}`);
      return await response.json() as { state?: string };
    } catch (error) {
      throw new WorkspaceError("unavailable", `The recorder does not answer: ${error instanceof Error ? error.message : String(error)}.`);
    }
  }
  const view = (recording: RecordingRecord, user: string): RecordingView => ({
    id: recording.id, call: recording.call, mode: recording.mode, state: recording.state, startedBy: recording.startedBy, requestedAt: recording.requestedAt,
    ...(recording.startedAt ? { startedAt: recording.startedAt } : {}), ...(recording.stoppedAt ? { stoppedAt: recording.stoppedAt } : {}), ...(recording.reason ? { reason: recording.reason } : {}),
    allowed: {
      read: artifactAllows(recording.access, user, "recording.read"), export: artifactAllows(recording.access, user, "recording.export"),
      share: artifactAllows(recording.access, user, "recording.share"), transcribe: artifactAllows(recording.access, user, "transcript.create"),
    },
  });
  const publish = (context: ExecutionContext, type: string, recording: RecordingRecord, extra: Record<string, unknown> = {}) =>
    options.events?.publish(context, type, { call: recording.call, recording: recording.id, state: recording.state, ...extra }, { subject: recording.call });

  /** Who the caller is in the call, and whether the organization lets its hosts record: refused otherwise (RTC-027, RAT-12). */
  async function mayStartOrStop(context: ExecutionContext, call: string) {
    const participant = await calls.participant(context, call);
    if (!participant || participant.admission !== "admitted") throw new WorkspaceError("not_found", "There is no such call, or you are not in it.");
    const allowed = await configuration.value<boolean>("recording.allowed", placesOf(context.workspace)) ?? true;
    if (!mayRecord(participant.role, allowed)) {
      throw new WorkspaceError("forbidden", allowed ? "Only the call's hosts start and stop recording." : "Your organization does not let people record calls.");
    }
    return participant;
  }
  /** A recording the caller may know of: one of a call they are in, or one shared with them. */
  async function known(context: ExecutionContext, id: string) {
    const recording = await repository.recording(context.workspace, id);
    const reaches = recording && (recording.access.owner === context.actor.id || recording.access.grants.some((grant) => grant.user === context.actor.id) || await calls.participant(context, recording.call));
    if (!recording || !reaches) throw new WorkspaceError("not_found", "There is no such recording, or it was not shared with you.");
    return recording;
  }
  function allow(context: ExecutionContext, recording: RecordingRecord, action: ArtifactAction, what: string) {
    if (!artifactAllows(recording.access, context.actor.id, action)) throw new WorkspaceError("forbidden", `Taking part in the call does not let you ${what} its recording; its owner shares it.`);
  }

  return {
    recorder,
    async start(context: ExecutionContext, call: string, mode: RecordingMode): Promise<RecordingView> {
      await mayStartOrStop(context, call);
      const operationId = context.idempotencyKey;
      const started = await repository.atomically(async (store) => {
        const existing = await store.recordingsOf(context.workspace, call);
        // Started twice, it is one recording (RAT-19): the one under way is the answer.
        const running = existing.find((entry) => recordingActive(entry.state) || (operationId && entry.operationId === operationId));
        if (running) return { recording: running, made: false };
        const recording: RecordingRecord = {
          id: randomUUID(), workspace: context.workspace, call, mode, state: "requested", startedBy: context.actor.id,
          // The one who starts it owns it; anyone else reaches it once it is shared with them (RTC-027).
          access: { owner: context.actor.id, grants: [] },
          ...(operationId ? { operationId } : {}), requestedAt: now(), revision: 1,
        };
        await store.putRecording(recording);
        return { recording, made: true };
      });
      if (!started.made) return view(started.recording, context.actor.id);
      let recording = started.recording;
      try {
        await tell("/v1/recordings", { recording: recording.id, call, workspace: context.workspace, mode });
        recording = { ...recording, state: "recording", startedAt: now(), revision: recording.revision + 1 };
      } catch (error) {
        recording = { ...recording, state: "failed", reason: error instanceof Error ? error.message : String(error), revision: recording.revision + 1 };
      }
      const done = recording;
      await repository.atomically(async (store) => {
        await store.putRecording(done);
        await publish(context, done.state === "failed" ? "recording.recording.failed" : "recording.recording.started", done, done.reason ? { reason: done.reason } : {});
      });
      return view(done, context.actor.id);
    },
    async stop(context: ExecutionContext, id: string): Promise<RecordingView> {
      const recording = await known(context, id);
      await mayStartOrStop(context, recording.call);
      if (!recordingActive(recording.state)) return view(recording, context.actor.id);
      let answer: { state?: string } = {};
      try { answer = await tell(`/v1/recordings/${recording.id}/stop`, { recording: recording.id, call: recording.call }); } catch { /* finished below as partial */ }
      // A stop leads to finalizing; only a recorder that checked what it holds says ready (RTC-040).
      const state = answer.state === "ready" ? "ready" : answer.state === "finalizing" ? "finalizing" : "partial";
      const next: RecordingRecord = { ...recording, state, stoppedAt: now(), ...(state === "partial" ? { reason: "The recorder did not confirm the end of the recording." } : {}), revision: recording.revision + 1 };
      await repository.atomically(async (store) => {
        await store.putRecording(next);
        await publish(context, "recording.recording.stopped", next);
        if (state === "ready") await publish(context, "recording.recording.ready", next);
      });
      return view(next, context.actor.id);
    },
    async get(context: ExecutionContext, id: string) { return view(await known(context, id), context.actor.id); },
    async list(context: ExecutionContext, call: string) {
      if (!await calls.participant(context, call)) throw new WorkspaceError("not_found", "There is no such call, or you are not in it.");
      return (await repository.recordingsOf(context.workspace, call)).map((recording) => view(recording, context.actor.id));
    },
    async export(context: ExecutionContext, id: string) {
      const recording = await known(context, id);
      allow(context, recording, "recording.export", "export or download");
      if (recording.state !== "ready" && recording.state !== "partial") throw new WorkspaceError("precondition_failed", `This recording is ${recording.state}: it can be exported once it is ready.`);
      throw new WorkspaceError("unsupported", "Exporting recordings comes with the recorder's package (R5).");
    },
    async share(context: ExecutionContext, id: string, user: string, role: ArtifactRole) {
      return repository.atomically(async (store) => {
        const recording = await store.recording(context.workspace, id);
        if (!recording) throw new WorkspaceError("not_found", "There is no such recording, or it was not shared with you.");
        allow(context, recording, "recording.share", "share");
        const grants = [...recording.access.grants.filter((grant) => grant.user !== user), { user, role, grantedBy: context.actor.id, grantedAt: now() }];
        const next = { ...recording, access: { ...recording.access, grants }, revision: recording.revision + 1 };
        await store.putRecording(next);
        return view(next, context.actor.id);
      });
    },
  };
}

const recordingSchema = {
  type: "object", required: ["id", "call", "mode", "state", "startedBy", "requestedAt", "allowed"],
  properties: {
    id: { type: "string" }, call: { type: "string" }, mode: { enum: [...recordingModes] }, state: { enum: [...recordingStates] }, startedBy: { type: "string" },
    requestedAt: { type: "integer" }, startedAt: { type: "integer" }, stoppedAt: { type: "integer" }, reason: { type: "string" },
    allowed: { type: "object", description: "What you may do with it.", properties: { read: { type: "boolean" }, export: { type: "boolean" }, share: { type: "boolean" }, transcribe: { type: "boolean" } } },
  },
} as const;
const one = (key: string, schema: unknown) => ({ type: "object", required: [key], properties: { [key]: schema } });
const base = { channels: ["http", "mcp", "cli", "automation"], openWorld: false, execution: "inline" } as const;
const id = { type: "string", description: "The recording's id, from recording.recording.list or a recording event." };

export const recording: ServerModule = {
  manifest: {
    id: "recording", version: "0.1.0", platform: PLATFORM_API, requires: [RECORDING_REPOSITORY, CALLS, CONFIGURATION], optional: [EVENTS],
    configuration: settings, events,
  },
  start(_context, services) {
    const recordings = createRecordings({ repository: services.get(RECORDING_REPOSITORY), calls: services.get(CALLS), configuration: services.get(CONFIGURATION), events: services.find(EVENTS) });
    const configured = async () => await recordings.recorder() ? { state: "ready" as const }
      : { state: "not_configured" as const, reason: "No recorder is set up, so calls cannot be recorded. An administrator starts services/recorder and sets WORKSPACE_RECORDING_URL and WORKSPACE_RECORDING_SECRET." };
    const capabilities: Capability[] = [{
      definition: {
        ...base, id: "recording.recording.start", version: 1, module: "recording", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
        description: "Starts recording a call you host, where your organization lets people record; everyone in the call is shown it is being recorded. Started twice, it is one recording. The recording belongs to whoever started it; nobody else, not the other hosts nor an administrator, reaches it unless it is shared.",
        input: { type: "object", required: ["call"], additionalProperties: false, properties: { call: { type: "string", description: "The call's id." }, mode: { enum: [...recordingModes], description: "audio: each person's audio apart (the default); tracks: every source track; composed: one video." } } },
        output: one("recording", recordingSchema),
      },
      availability: configured,
      run: async (input: { call: string; mode?: RecordingMode }, context: ExecutionContext) => ({ recording: await recordings.start(context, input.call, input.mode ?? "audio") }),
    } as Capability, {
      definition: {
        ...base, id: "recording.recording.stop", version: 1, module: "recording", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
        description: "Stops recording a call you host. The recording is then finished and checked before it plays; until then its state says so.",
        input: { type: "object", required: ["recording"], additionalProperties: false, properties: { recording: id } }, output: one("recording", recordingSchema),
      },
      availability: configured,
      run: async (input: { recording: string }, context: ExecutionContext) => ({ recording: await recordings.stop(context, input.recording) }),
    } as Capability, {
      definition: {
        ...base, id: "recording.recording.get", version: 1, module: "recording", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        description: "Answers a recording of a call you are in, or one shared with you: its state, who started it, and what you may do with it. Knowing of it is not reading it: that takes its owner's grant.",
        input: { type: "object", required: ["recording"], additionalProperties: false, properties: { recording: id } }, output: one("recording", recordingSchema),
      },
      run: async (input: { recording: string }, context: ExecutionContext) => ({ recording: await recordings.get(context, input.recording) }),
    } as Capability, {
      definition: {
        ...base, id: "recording.recording.list", version: 1, module: "recording", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        description: "Lists the recordings of a call you are in, oldest first, with each one's state, so that everyone in it sees whether it is being recorded.",
        input: { type: "object", required: ["call"], additionalProperties: false, properties: { call: { type: "string" } } }, output: one("recordings", { type: "array", items: recordingSchema }),
      },
      run: async (input: { call: string }, context: ExecutionContext) => ({ recordings: await recordings.list(context, input.call) }),
    } as Capability, {
      definition: {
        ...base, id: "recording.recording.export", version: 1, module: "recording", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        description: "Exports a recording as a file to download, for whoever its owner let export it. Reading a recording does not include downloading it.",
        input: { type: "object", required: ["recording"], additionalProperties: false, properties: { recording: id } },
        output: { type: "object", properties: { url: { type: "string" } } },
      },
      run: async (input: { recording: string }, context: ExecutionContext) => recordings.export(context, input.recording),
    } as Capability, {
      definition: {
        ...base, id: "recording.recording.share", version: 1, module: "recording", kind: "command", effect: "write", idempotent: true, requires: { scopes: ["write"] },
        description: "Shares a recording with a member, as its owner: a viewer plays it, an editor also exports it and has it transcribed, a manager also shares it.",
        input: { type: "object", required: ["recording", "user", "role"], additionalProperties: false, properties: { recording: id, user: { type: "string" }, role: { enum: [...artifactRoles] } } },
        output: one("recording", recordingSchema),
      },
      run: async (input: { recording: string; user: string; role: ArtifactRole }, context: ExecutionContext) => ({ recording: await recordings.share(context, input.recording, input.user, input.role) }),
    } as Capability];
    return { status: () => ({ ready: true }), capabilities };
  },
};
