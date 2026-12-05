import { interrupted } from "./continuity.ts";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { setImmediate as yieldToMedia } from "node:timers/promises";
import { atLeast, type Role } from "@open-workspace/core/access";
import { hosts, mayRecord } from "@open-workspace/core/call";
import type { CallRecordingStatus, RecordingMark, RecordingObject, RecordingQuality, RecordingState, RecordingTrack, RecordingView } from "@open-workspace/core/call-artifacts";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError, isWorkspaceError } from "@open-workspace/core/errors";
import { exitAddressAllowed, loopbackAddress, type MediaRtpParameters, type MediaSrtpParameters } from "@open-workspace/core/media-service";
import { RECORDER_RPC, type RecorderManifest, type RecorderObject, type RecorderTrackResult } from "@open-workspace/core/recorder-service";
import { fileRef } from "@open-workspace/core/files";
import type { ResourceRef } from "@open-workspace/core/resource";
import { appointmentMark } from "@open-workspace/server-core/agent-delegations";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CallExits } from "@open-workspace/server-core/call-exits";
import type { ArtifactPermissions, RecordingSpeechSource } from "@open-workspace/server-core/call-permissions";
import type { Calls, OriginEvents, OriginSchedule } from "@open-workspace/server-core/calls";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { Documents } from "@open-workspace/server-core/documents";
import type { Events } from "@open-workspace/server-core/events";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { Notifications } from "@open-workspace/server-core/notifications";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import { RetryLater, type Tasks } from "@open-workspace/server-core/tasks";
import { driveFiling, stableId } from "./drive.ts";
import { discardAbandonedWindows } from "./historical-speech.ts";
import { RecorderError, recorderClient, type RecorderClient } from "./recorder-client.ts";
import { inProgress, type DriveFiling, type RecordingCursor, type RecordingRecord, type RecordingRepository, type StoredObject, type TrackRecord } from "./repository.ts";
import type { RecordingResidency } from "./residency.ts";
import { transcriptionAfter } from "./settings.ts";

/*
 * Recordings (R5; docs/requirements-rtc-meet.md, RTC-027, RTC-035, RTC-037 to RTC-042, RTC-048, RTC-062).
 *
 * - Starting is a host's act where the organization allows recording, checked and audited by ARTIFACT_PERMISSIONS
 *   (RTC-037). It is refused with `not_configured` where no recorder or no media service is set, and with
 *   `unsupported` where the call's media is end-to-end encrypted, which a server recorder cannot read (RTC-035). A
 *   call has one recording in progress: starting again answers it (RAT-19).
 * - Capture is live media and is not queued (RTC-062): this process follows each recording in progress, on every
 *   change of its call's media and on a sweep. For each track the mode wants it asks the recorder for an address,
 *   checks it against `recording.exitAddresses`, has rtc make a paused exit there, tells the recorder what it will
 *   receive, and resumes the exit once the recorder says it is ready (RTC-038). Joins, leaves, mutes and new media
 *   epochs become marks on the one timeline, and a track published again under a new epoch is a track of its own
 *   (RTC-039). The exits are renewed as a device's media is, and stop when this stops renewing them.
 * - Stopping, by a host or because the call ended, closes the exits, stops the recorder's capture and puts the
 *   recording in `finalizing`, with its task in the recording queue in the same transaction (RTC-040, RTC-062).
 * - Finalizing, in the worker: the recorder muxes and checks; the workspace copies each delivered object into its own
 *   store, checking the bytes against the SHA-256 the signed manifest named, and decides: `ready` only when every
 *   track that sent anything has a checked, playable object and no segment was lost; `partial` when some valid media
 *   was kept; `failed` with none. A finished upload is never `ready` by itself (RAT-21).
 * - Reading, playing, exporting and sharing are each authorized on their own, every time, by the recording's own
 *   access (RTC-027, RTC-041): its owner is whoever started it, and nobody else reads it without a grant.
 * - With Drive installed, a recording that became `ready` or `partial` is filed in Drive as Google Meet files one, in
 *   the same task (drive.ts): in its meeting's organizer's "Meet Recordings" folder, owned by the organizer, shared with
 *   the organizer's invited colleagues when it started within the meeting's scheduled time, and, with the calendar
 *   installed, attached to the organizer's event that holds the meeting when it started while that event was on. From
 *   then on its access is the Drive file's, and its owner and starter are told. Without Drive, the first point above holds.
 */

/** How long a recorder session's exits go on without a renewal, in seconds. The sweep renews them every `SWEEP_MS`. */
export const EXIT_LEASE_SECONDS = 10;
/** How often recordings in progress are followed, in milliseconds. */
export const SWEEP_MS = 2000;
/** How long a recording may wait for its recorder to open a session before it fails, in milliseconds. */
const OPEN_WITHIN_MS = 60_000;
export const RECORDING_TYPE = "recording.recording";
export const FINALIZE_KIND = "recording.recording.finalize";
export const RECORDING_QUEUE = "recording.finalize";
export const playbackRoute = (id: string, name: string) => `/workspace-api/recording/recordings/${encodeURIComponent(id)}/objects/${encodeURIComponent(name)}`;
/** The recorder session a recording's exits belong to at the media service. */
export const recorderEndpoint = (id: string) => `recording:${id}`;

const notFound = () => new WorkspaceError("not_found", "There is no such recording, or it is not shared with you.");
const ref = (workspace: string, id: string): ResourceRef => ({ workspace, type: RECORDING_TYPE, id });

export interface RecordingServiceOptions {
  repository: RecordingRepository;
  configuration: ConfigurationService;
  permissions: ArtifactPermissions;
  calls?: Calls;
  exits?: CallExits;
  authorization?: Authorization;
  events: Pick<Events, "publish">;
  tasks?: Tasks;
  blobs?: BlobStorage;
  historicalWindows?: BlobStorage;
  /** Drive's files: where it is there, a finished recording is filed in its organizer's Drive. */
  documents?: Documents;
  memberships?: Memberships;
  notifications?: Notifications;
  /** Where the organization's residency policy lets a recording be made and kept (residency.ts), where the region module is installed. */
  residency?: RecordingResidency;
  /** The calendar's events (CALL_EVENTS): a recording filed in Drive is attached to its meeting's. */
  calendar?: OriginEvents;
  /** What a call's origin says of its organizer, invitees and schedule (CALL_SCHEDULES). */
  schedule?(workspace: string, origin: { type: string; id: string }, at: number): Promise<OriginSchedule | undefined>;
  log(error: unknown, message: string): void;
  now?: () => number;
  /** Replaces the recorder's client, for tests of this file alone. */
  recorder?: RecorderClient;
}

/** The spans of [start, end) that none of `covered` covers. */
export function gapsOf(covered: { startMs: number; endMs: number }[], start: number, end: number) {
  const gaps: { startMs: number; endMs: number }[] = [];
  let at = start;
  for (const span of [...covered].sort((a, b) => a.startMs - b.startMs)) {
    if (span.startMs > at) gaps.push({ startMs: at, endMs: Math.min(span.startMs, end) });
    at = Math.max(at, span.endMs);
    if (at >= end) break;
  }
  if (at < end) gaps.push({ startMs: at, endMs: end });
  return gaps.filter((gap) => gap.endMs > gap.startMs);
}

export function createRecordings(options: RecordingServiceOptions) {
  const { repository, configuration, permissions, calls, exits, authorization, events, tasks, blobs, log } = options;
  const now = options.now ?? Date.now;
  const { documents, notifications } = options;
  const filing = documents && authorization ? driveFiling({ documents, authorization, memberships: options.memberships, now, log,
    schedule: async (workspace, origin, at) => options.schedule?.(workspace, origin, at), ...(options.calendar ? { calendar: options.calendar } : {}) }) : undefined;
  let cached: { key: string; client: RecorderClient } | undefined;
  let parkTranscription: ((context: ExecutionContext, recording: string) => Promise<void>) | undefined;
  const transcriptionSetting = (workspace: string) => configuration.value<(typeof transcriptionAfter)[number]>("recording.transcription", placesOf(workspace));
  const membershipOf = async (workspace: string, user: string) => (await options.memberships?.of(user))?.find(member => member.id === workspace);
  async function organizerForTranscript(starter: ExecutionContext, organizer: string): Promise<ExecutionContext | undefined> {
    const membership = await membershipOf(starter.workspace, organizer);
    if (!membership || membership.role === "guest" || !options.memberships) return;
    if (organizer === starter.actor.id) return starter;
    const [person] = await options.memberships.people(starter.workspace, [organizer]);
    if (person?.id !== organizer) return;
    // The organization's recording policy requests this work. The co-host's session and program grant remain theirs.
    return { workspace: starter.workspace, actor: { kind: "person", id: person.id, name: person.name }, role: membership.role,
      scopes: ["read", "write"], channel: "automation", requestId: randomUUID(), correlationId: starter.correlationId ?? starter.requestId };
  }
  const automatic: NonNullable<RecordingSpeechSource["automatic"]> = {
    onStart(park) { parkTranscription = park; },
    waitsForFiling: Boolean(filing),
    async revision(context, id) {
      const row = await repository.get(context.workspace, id);
      if (!row || row.deletedAt !== undefined || row.transcription !== "follows" || context.actor.kind !== "person") return;
      if (filing && row.drive?.owner !== context.actor.id) return;
      const schedule = await options.schedule?.(context.workspace, row.origin, row.startedAt ?? row.requestedAt);
      const setting = await transcriptionSetting(context.workspace);
      const effective = schedule?.autoCapture?.transcript ? (setting === "ready-or-partial" ? "ready-or-partial" : "ready") : setting;
      if (!effective || effective === "off" || !(row.state === "ready" || (row.state === "partial" && effective === "ready-or-partial"))) return;
      if (schedule?.organizer !== context.actor.id) return;
      const membership = await membershipOf(context.workspace, context.actor.id);
      if (!membership || membership.role === "guest") return;
      return row.revision;
    },
  };

  /** The recorder this deployment has, or nothing: recording is then `not_configured` and calls go on (RTC-059). */
  async function recorder(): Promise<RecorderClient | undefined> {
    if (options.recorder) return options.recorder;
    const url = await configuration.value<string>("recording.recorderUrl");
    const secret = await configuration.secret("recording.recorderSecret");
    if (!url || !secret || Buffer.byteLength(secret) < RECORDER_RPC.secretBytes) return undefined;
    const timeoutMs = ((await configuration.value<number>("recording.recorderTimeoutSeconds")) ?? 10) * 1000;
    const key = JSON.stringify([url, secret, timeoutMs]);
    if (cached?.key !== key) cached = { key, client: recorderClient({ url, secret, timeoutMs }) };
    return cached.client;
  }
  /**
   * The remote SRTP parameters for the media node's connect, derived from the recorder secret and the operation, so
   * that a retried step gives the media service and the recorder the same key without the key being kept anywhere.
   */
  async function srtpFor(operation: string): Promise<MediaSrtpParameters> {
    const secret = await configuration.secret("recording.recorderSecret") ?? "";
    // AES_CM_128_HMAC_SHA1_80 takes 30 bytes of key and salt.
    return { cryptoSuite: "AES_CM_128_HMAC_SHA1_80", keyBase64: createHmac("sha256", secret).update("open-workspace-exit-srtp\n" + operation).digest().subarray(0, 30).toString("base64") };
  }
  const system = (workspace: string): ExecutionContext => ({ workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "page", requestId: randomUUID() });

  /** Why recording cannot start in this call now, or nothing when it can. */
  async function unavailable(workspace: string, call: string): Promise<WorkspaceError | undefined> {
    if (!await recorder()) return new WorkspaceError("not_configured", "Recording needs a recorder service. An administrator sets its address and secret (recording.recorderUrl, recording.recorderSecret).");
    const media = exits ? await exits.tracks(workspace, call) : undefined;
    if (!media) return new WorkspaceError("not_configured", "This workspace has no media service, so calls carry no audio or video to record.");
    if (media.over) return new WorkspaceError("conflict", "This call is over.");
    // DTLS-SRTP protects media in transit and is read by the media service; media only the participants could read is never recorded (RTC-035, RAT-18).
    if (media.encryption !== "transport") return new WorkspaceError("unsupported", "This call's media is end-to-end encrypted: a server recorder cannot read it, so it cannot be recorded.");
    return undefined;
  }

  // ---- What everyone in a call sees ----

  async function status(context: ExecutionContext, call: string): Promise<CallRecordingStatus> {
    const participant = calls ? await calls.participant(context, call) : undefined;
    if (!participant || participant.admission !== "admitted") throw new WorkspaceError("not_found", "You are not in this call.");
    const shown = await repository.current(context.workspace, call)
      ?? (await repository.ofCalls(context.workspace, [call], 1)).find((recording) => recording.state === "finalizing");
    const allowed = await configuration.value<boolean>("recording.allowed", placesOf(context.workspace)) === true;
    const may = mayRecord(participant.role, allowed) && context.scopes.includes("write");
    const why = !allowed ? "Your organization does not allow recording. An administrator can allow it in Admin › Apps › Recording."
      : !hosts(participant.role) ? "Only the meeting's hosts can record." : !context.scopes.includes("write") ? "This app may only read." : undefined;
    // A recording still finishing does not stop another from starting: what would stop one is said all the same.
    const blocked = may && !(shown && inProgress.includes(shown.state)) ? await unavailable(context.workspace, call) ?? await options.residency?.refusal(context, call, false) : undefined;
    return {
      call, encryption: "transport",
      ...(shown ? { recording: { id: shown.id, state: shown.state, mode: shown.mode, quality: shown.quality ?? "standard", ...(shown.startedAt ? { startedAt: shown.startedAt } : {}), startedBy: shown.startedBy, ...(shown.startedByAgent ? { startedByAgent: shown.startedByAgent } : {}) } } : {}),
      start: shown && inProgress.includes(shown.state) ? { allowed: false, reason: "This call is being recorded." }
        : blocked ? { allowed: false, reason: blocked.message } : may ? { allowed: true } : { allowed: false, reason: why! },
      stop: shown && inProgress.includes(shown.state) ? (may ? { allowed: true } : { allowed: false, reason: why ?? "Only the meeting's hosts can stop recording." })
        : { allowed: false, reason: "This call is not being recorded." },
    };
  }

  const agentAttribution = (context?: ExecutionContext) => context?.actor.agent
    ? { id: context.actor.agent.id, name: context.actor.agent.name, of: context.actor.id, ofName: context.actor.name, ...(appointmentMark(context) ? { delegation: appointmentMark(context) } : {}) }
    : undefined;

  async function changed(store: RecordingRepository, recording: RecordingRecord, expected: number, context?: ExecutionContext) {
    if (!await store.put(recording, expected)) return false;
    const byAgent = agentAttribution(context);
    await events.publish(context ?? system(recording.workspace), "recording.call.changed",
      { call: recording.call, recording: recording.id, state: recording.state, ...(byAgent ? { byAgent } : {}) }, { subject: recording.call });
    return true;
  }

  async function start(context: ExecutionContext, input: { call: string; mode?: "audio" | "tracks"; quality?: RecordingQuality; operationId?: string; oncePerCall?: boolean }) {
    await permissions.record(context, input.call, "recording.start");
    const view = calls ? await calls.get(context, input.call) : undefined;
    if (!view) throw new WorkspaceError("not_found", "You are not in this call.");
    const known = await repository.current(context.workspace, input.call);
    if (!known) {
      const refusal = await unavailable(context.workspace, input.call);
      if (refusal) throw refusal;
      // Where the recorder or the store is somewhere the organization's data may not go, nothing is recorded (RAT-28).
      const refused = await options.residency?.refusal(context, input.call);
      if (refused) throw refused;
      const at = now();
      const schedule = await options.schedule?.(context.workspace, view.origin, at).catch(error => {
        options.log(error, "The recording will have no source time zone for interpreting relative meeting dates.");
        return undefined;
      });
      const timeZone = schedule?.timeZone ?? schedule?.scheduled?.timeZone;
      const defaultQuality = await configuration.value<RecordingQuality>("recording.quality", placesOf(context.workspace)) ?? "standard";
      const quality: RecordingQuality = input.quality ?? schedule?.autoCapture?.quality ?? defaultQuality;
      const startedByAgent = context.actor.agent
        ? { id: context.actor.agent.id, name: context.actor.agent.name, ...(appointmentMark(context) ? { delegation: appointmentMark(context) } : {}) }
        : undefined;
      const byAgent = agentAttribution(context);
      const record: RecordingRecord = {
        ...(timeZone && { originTimeZone: timeZone }),
        workspace: context.workspace, id: randomUUID(), call: input.call, origin: view.origin, ...(view.title ? { title: view.title } : {}),
        mode: input.mode ?? "audio", quality, state: "requested", startedBy: { id: context.actor.id, name: context.actor.name },
        ...(startedByAgent ? { startedByAgent } : {}),
        operationId: input.operationId ?? context.idempotencyKey ?? randomUUID(), requestedAt: at, revision: 1, updatedAt: at,
        tracks: [], marks: [], objects: [], gaps: [],
      };
      let organizer: ExecutionContext | undefined;
      if (parkTranscription && context.actor.kind === "person" && schedule?.organizer) {
        const setting = await transcriptionSetting(context.workspace);
        if ((setting && setting !== "off") || schedule.autoCapture?.transcript) organizer = await organizerForTranscript(context, schedule.organizer);
      }
      let optionalRefusal: unknown;
      const add = (admission: NonNullable<RecordingRecord["transcription"]>, as?: ExecutionContext) => repository.atomically(async (store) => {
        const kept = await store.add({ ...record, transcription: admission }, input.oncePerCall);
        if (kept.id === record.id) {
          if (as && parkTranscription) {
            try { await parkTranscription(as, record.id); }
            catch (error) { optionalRefusal = error; throw error; }
          }
          await events.publish(context, "recording.call.changed", { call: record.call, recording: record.id, state: record.state, ...(byAgent ? { byAgent } : {}) }, { subject: record.call });
        }
        return kept;
      });
      const added = await add(organizer ? "follows" : parkTranscription ? "not_requested" : "not_configured", organizer).catch(error => {
        // Optional work can be refused, for example at the queue limit. Its transaction rolled back; capture still starts.
        if (error !== optionalRefusal || !isWorkspaceError(error) || !["rate_limited", "forbidden", "not_enabled", "not_configured"].includes(error.code)) throw error;
        return add(error.code === "rate_limited" ? "queue_full" : "not_requested");
      });
      follow(added.workspace, added.id);
    }
    return status(context, input.call);
  }

  async function stop(context: ExecutionContext, call: string) {
    await permissions.record(context, call, "recording.stop");
    const current = await repository.current(context.workspace, call);
    const actorLabel = context.actor.agent ? context.actor.agent.name : context.actor.name;
    if (current) await end(current.workspace, current.id, "Stopped by " + actorLabel + ".", context);
    return status(context, call);
  }

  // ---- Following a recording in progress ----

  const following = new Map<string, Promise<void>>();
  /** Follows a recording once now, after any follow of it under way: one at a time per recording in this process. */
  function follow(workspace: string, id: string): Promise<void> {
    const key = JSON.stringify([workspace, id]);
    const next = (following.get(key) ?? Promise.resolve()).then(() => step(workspace, id)).catch((error) => log(error, "Following a recording failed"));
    following.set(key, next);
    void next.finally(() => { if (following.get(key) === next) following.delete(key); });
    return next;
  }

  async function step(workspace: string, id: string) {
    const recording = await repository.get(workspace, id);
    if (!recording || recording.deletedAt !== undefined || !inProgress.includes(recording.state)) return;
    const client = await recorder();
    if (recording.state === "requested") {
      if (!client) return fail(recording, "Recording needs a recorder service, and none is configured.");
      try {
        const session = await client.call("session.open", { operationId: stableId("recorder.open", recording.id), recordingId: recording.id, workspace, mode: recording.mode, ...(recording.quality ? { quality: recording.quality } : {}) });
        // Every time the recorder gives counts from the moment it opened the session; that moment, by this clock, is the timeline's start.
        const startedAt = now() - Math.max(0, session.elapsedMs);
        const next: RecordingRecord = { ...recording, state: "starting", startedAt, revision: recording.revision + 1, updatedAt: now(),
          marks: [{ atMs: 0, kind: "started" }] };
        await repository.atomically((store) => changed(store, next, recording.revision));
      } catch (error) {
        if (error instanceof RecorderError && error.code === "unreachable" && now() - recording.requestedAt < OPEN_WITHIN_MS) return;
        return fail(recording, error instanceof RecorderError && error.code !== "unreachable" ? `The recorder refused: ${error.message}` : "The recorder could not be reached.");
      }
      return step(workspace, id);
    }
    if (!client) return end(workspace, id, "The recorder is no longer configured.");
    await sync(recording, client);
  }

  async function fail(recording: RecordingRecord, reason: string) {
    const next: RecordingRecord = { ...recording, state: "failed", transcription: undefined, reason, endedAt: now(), revision: recording.revision + 1, updatedAt: now() };
    await repository.atomically(async (store) => {
      if (!await changed(store, next, recording.revision)) return;
      await events.publish(system(recording.workspace), "recording.recording.failed", { recording: recording.id, call: recording.call, state: "failed", reason, revision: next.revision }, { subject: recording.id });
    });
  }

  /** Brings a recording in line with its call's tracks: new tracks get an exit, gone ones end, mutes and epochs are marked. */
  async function sync(recording: RecordingRecord, client: RecorderClient) {
    const media = exits ? await exits.tracks(recording.workspace, recording.call) : undefined;
    if (!media || media.over) return end(recording.workspace, recording.id, media ? "The call ended." : "The call's media service is no longer configured.");
    const at = now() - recording.startedAt!;
    const marks: RecordingMark[] = [];
    const tracks = recording.tracks.map((track) => ({ ...track }));
    const wanted = media.ready ? media.tracks.filter((track) => recording.mode === "tracks" || track.kind === "audio") : [];
    const lastEpoch = Math.max(0, ...recording.tracks.map((track) => track.mediaEpoch));
    if (lastEpoch && media.ready && media.mediaEpoch !== lastEpoch && !recording.marks.some((mark) => mark.kind === "epoch" && mark.epoch === media.mediaEpoch)) {
      marks.push({ atMs: at, kind: "epoch", epoch: media.mediaEpoch, detail: "The call's media was placed again: its tracks start again as new tracks." });
    }
    for (const track of tracks) {
      if (track.state !== "pending" && track.state !== "receiving") continue;
      const live = wanted.find(candidate => candidate.id === track.sourceTrack && candidate.mediaEpoch === track.mediaEpoch);
      if (!live) {
        track.state = "ended";
        track.endMs = at;
        marks.push({ atMs: at, kind: "left", track: track.id, epoch: track.mediaEpoch });
        await client.call("track.stop", { recordingId: recording.id, trackId: track.id, reason: "unpublished" }).catch(() => undefined);
        if (track.exit && exits) await exits.close(recording.workspace, recording.call, recorderEndpoint(recording.id), track.mediaEpoch, track.exit).catch(() => undefined);
      } else if (live.paused !== Boolean(track.paused)) {
        track.paused = live.paused;
        marks.push({ atMs: at, kind: live.paused ? "muted" : "unmuted", track: track.id, epoch: track.mediaEpoch });
      }
    }
    for (const source of wanted) {
      if (tracks.some(track => track.sourceTrack === source.id && track.mediaEpoch === source.mediaEpoch)) continue;
      const id = tracks.some(track => track.id === source.id) ? stableId(recording.id, source.id, String(source.mediaEpoch)) : source.id;
      tracks.push({ id, sourceTrack: source.id, source: source.source, kind: source.kind, participant: source.participant, user: source.user,
        endpoint: source.endpoint, mediaEpoch: source.mediaEpoch, state: "pending", segments: [], gaps: [], exitOperation: `exit:${recording.id}:${id}`, paused: source.paused });
      marks.push({ atMs: at, kind: "joined", track: id, epoch: source.mediaEpoch });
    }
    let current = recording;
    const save = async (change: (record: RecordingRecord) => RecordingRecord) => {
      const fresh = await repository.get(current.workspace, current.id);
      if (!fresh || !inProgress.includes(fresh.state)) return false;
      const next = { ...change(fresh), revision: fresh.revision + 1, updatedAt: now() };
      const saved = await repository.atomically((store) => next.state !== fresh.state ? changed(store, next, fresh.revision) : store.put(next, fresh.revision));
      if (saved) current = next;
      return saved;
    };
    if (!await save((fresh) => ({ ...fresh, tracks, marks: [...fresh.marks, ...marks] }))) return;
    // Each new track is given its exit, one step at a time, each step recorded so that a retry takes it up where it stopped.
    for (const track of current.tracks.filter((track) => track.state === "pending")) {
      const outcome = await connect(current, track, client).catch((error: unknown) => {
        if (isWorkspaceError(error) && error.code === "not_found") return { state: "ended" as const, reason: "The track ended before the recorder received it." };
        if (error instanceof RecorderError && error.code !== "unreachable") return { state: "failed" as const, reason: `The recorder refused this track: ${error.message}` };
        if (isWorkspaceError(error) && (error.code === "forbidden" || error.code === "conflict")) return { state: "failed" as const, reason: error.message };
        log(error, "Sending a track to the recorder failed; it is tried again");
        return undefined;
      });
      if (!outcome) continue;
      await save((fresh) => ({ ...fresh, tracks: fresh.tracks.map((kept) => kept.id === track.id ? { ...kept, ...outcome, ...(outcome.state !== "receiving" ? { endMs: now() - fresh.startedAt! } : {}) } : kept) }));
    }
    // What the recorder says of its tracks: a segment cut short is a mark of its own (RTC-040).
    try {
      const session = await client.call("session.get", { recordingId: current.id });
      if (session.state !== "open") return end(current.workspace, current.id, "The recorder stopped. Its surviving segments are being checked.");
      const recheck = current.tracks.filter(track => track.state === "receiving" && track.exit && track.checkExit);
      for (const track of recheck) {
        try { await exits!.resume(current.workspace, current.call, recorderEndpoint(current.id), track.mediaEpoch, track.exit!); }
        catch (error) {
          if (!isWorkspaceError(error) || error.code !== "not_found") throw error;
          const reason = "The recorder connection was lost and the media exit expired.";
          await save(fresh => ({ ...fresh, tracks: fresh.tracks.map(kept => kept.id === track.id ? { ...kept, state: "failed", endMs: at, reason } : kept),
            marks: [...fresh.marks, { atMs: at, kind: "interrupted", track: track.id, epoch: track.mediaEpoch, detail: reason }] }));
          return end(current.workspace, current.id, reason);
        }
      }
      // An unreachable recorder must not keep receiving media through a workspace-renewed lease.
      if (exits && current.tracks.some(track => track.exit && track.state === "receiving")) {
        await exits.renew(current.workspace, current.call, recorderEndpoint(current.id), media.mediaEpoch, EXIT_LEASE_SECONDS).catch((error) => log(error, "Renewing a recording's exits failed"));
      }
      const started = new Map(session.tracks.filter(track => track.firstPacketMs !== undefined).map(track => [track.trackId, track.firstPacketMs!]));
      const interrupted = new Map(session.tracks.map((track) => [track.trackId, track.interrupted]));
      const more = current.tracks.filter((track) => (interrupted.get(track.id) ?? 0) > current.marks.filter((mark) => mark.kind === "interrupted" && mark.track === track.id).length)
        .map((track): RecordingMark => ({ atMs: now() - current.startedAt!, kind: "interrupted", track: track.id, epoch: track.mediaEpoch, detail: "The recorder's input stopped; the segment was closed." }));
      if (recheck.length || more.length || current.state === "starting" || current.tracks.some(track => started.has(track.id) && started.get(track.id) !== track.offsetMs)) {
        await save(fresh => ({ ...fresh, state: "recording", marks: [...fresh.marks, ...more],
          tracks: fresh.tracks.map(track => ({ ...track, checkExit: undefined, ...(started.has(track.id) && { offsetMs: started.get(track.id) }) })) }));
      }
    } catch (error) {
      if (error instanceof RecorderError && error.code === "not_found") return end(current.workspace, current.id, "The recorder restarted and lost this recording's session.");
      if (current.state === "starting" || current.tracks.some(track => track.exit && track.state === "receiving" && !track.checkExit)) {
        await save(fresh => ({ ...fresh, state: "recording",
          tracks: fresh.tracks.map(track => track.exit && track.state === "receiving" ? { ...track, checkExit: true } : track) }));
      }
    }
  }

  /** Gives one track its exit (RTC-038): an address from the recorder, checked, an exit there, the recorder ready, then media. */
  async function connect(recording: RecordingRecord, track: TrackRecord, client: RecorderClient): Promise<Partial<TrackRecord> & { state: TrackRecord["state"] }> {
    if (!exits) throw new WorkspaceError("not_configured", "Calls are not installed.");
    const { target } = await client.call("track.add", { operationId: stableId("recorder.add", recording.id, track.id), recordingId: recording.id, trackId: track.id, kind: track.kind, ...(track.source === "microphone" && { prepareSpeech: true }) });
    // The address comes from the recorder and from nobody else, and only one this deployment allows is used (RAT-19).
    const allowed = await configuration.value<string[]>("recording.exitAddresses") ?? [];
    if (!exitAddressAllowed(target.ip, allowed)) {
      return { state: "failed", reason: "The recorder asked for the track at an address this deployment does not allow, and nothing was sent there." };
    }
    const srtp = loopbackAddress(target.ip) ? undefined : await srtpFor(track.exitOperation);
    const exit = await exits.open(recording.workspace, recording.call, { recorder: recorderEndpoint(recording.id), track: track.sourceTrack, mediaEpoch: track.mediaEpoch,
      operationId: track.exitOperation, target, ...(srtp ? { srtp } : {}) });
    if (srtp && !exit.sendSrtp) {
      await exits.close(recording.workspace, recording.call, recorderEndpoint(recording.id), track.mediaEpoch, exit.exit);
      return { state: "failed", reason: "The media service did not provide its SRTP sender parameters." };
    }
    await client.call("track.start", { recordingId: recording.id, trackId: track.id, rtpParameters: exit.rtpParameters, ...(exit.sendSrtp && { srtp: exit.sendSrtp }) });
    // Media flows only now, once the recorder listens, so that its first packets are not lost (RTC-038).
    await exits.resume(recording.workspace, recording.call, recorderEndpoint(recording.id), track.mediaEpoch, exit.exit);
    return { state: "receiving", exit: exit.exit, resumed: true, codec: codecOf(exit.rtpParameters) };
  }

  /** Ends capture and hands the recording to the queue (RTC-040): `finalizing`, or `failed` when nothing was captured. */
  async function end(workspace: string, id: string, reason: string, context?: ExecutionContext) {
    for (;;) {
      const recording = await repository.get(workspace, id);
      if (!recording || !inProgress.includes(recording.state)) return;
      const client = await recorder();
      for (const track of recording.tracks) {
        if (track.exit && exits && track.state === "receiving") await exits.close(workspace, recording.call, recorderEndpoint(id), track.mediaEpoch, track.exit).catch(() => undefined);
      }
      let stoppedMs: number | undefined;
      if (client && recording.state !== "requested") {
        stoppedMs = await client.call("session.stop", { recordingId: id }).then((session) => session.elapsedMs, () => undefined);
      }
      const at = now(), elapsed = stoppedMs ?? (recording.startedAt ? at - recording.startedAt : 0);
      const captured = recording.state !== "requested";
      const next: RecordingRecord = {
        ...recording, state: captured ? "finalizing" : "failed", reason, stoppedAt: at, revision: recording.revision + 1, updatedAt: at,
        ...(captured ? { durationMs: elapsed } : { endedAt: at, transcription: undefined }),
        tracks: recording.tracks.map((track) => track.state === "receiving" || track.state === "pending" ? { ...track, state: track.state === "pending" ? "failed" : "ended", endMs: elapsed,
          ...(track.state === "pending" ? { reason: "The recording stopped before this track reached the recorder." } : {}) } : track),
        marks: captured ? [...recording.marks, { atMs: elapsed, kind: "stopped", detail: reason }] : recording.marks,
      };
      // The task that finalizes runs as the one who stopped it, or as the one who started it when the call ended by itself.
      const asking: ExecutionContext = context?.actor.kind === "person" ? context
        : { workspace, actor: { id: recording.startedBy.id, name: recording.startedBy.name, kind: "person" }, scopes: ["read", "write"], channel: "automation", requestId: randomUUID() };
      const done = await repository.atomically(async (store) => {
        // Only the stop that wins this revision can publish a task. The worker may pick it up as soon as this transaction commits.
        const task = captured && tasks ? randomUUID() : undefined;
        if (!await changed(store, task ? { ...next, task } : next, recording.revision, context)) return false;
        if (task && tasks) {
          await tasks.enqueue(FINALIZE_KIND, { recording: id }, asking, { id: task, priority: "interactive" });
        } else if (!captured) {
          await events.publish(context ?? system(workspace), "recording.recording.failed", { recording: id, call: recording.call, state: "failed", reason, revision: next.revision }, { subject: id });
        }
        return true;
      });
      if (done) return;
    }
  }

  // ---- Finalizing, in the recording queue ----

  async function finalize(id: string, context: ExecutionContext, signal: AbortSignal) {
    if (!context.scopes.includes("write")) throw new WorkspaceError("forbidden", "Finishing a recording requires write access.");
    const recording = await repository.get(context.workspace, id);
    // Finished, it is filed in Drive; a task retried after that failed takes it up there.
    if (recording && recording.deletedAt === undefined && filed(recording)) return fileInDrive(recording, context);
    if (!recording || recording.deletedAt !== undefined || recording.state !== "finalizing") return { state: recording?.state ?? "deleted" };
    const client = await recorder();
    if (!client) throw new RetryLater("Waiting for the recorder to be configured again.", 60_000, { unavailable: true });
    let final;
    try {
      final = await client.call("session.finalize", { operationId: stableId("recorder.finalize", id), recordingId: id }, { signal });
    } catch (error) {
      if (error instanceof RecorderError && error.code === "unreachable") throw new RetryLater("Waiting for the recorder to answer.", 30_000, { unavailable: true });
      if (error instanceof RecorderError && error.code === "not_found") return conclude(recording, undefined, [], "The recorder no longer has this recording's files.");
      throw error;
    }
    if (final.state === "running") throw new RetryLater("The recorder is muxing and checking the recording.", 2000);
    if (final.state === "failed") return conclude(recording, undefined, [], `The recorder could not finish: ${final.reason}`);
    // The policy may have changed while the task waited: nothing is copied into a store it no longer allows (G9).
    const refused = await options.residency?.storing(context, recording.call);
    if (refused?.code === "unavailable") throw new RetryLater(refused.message, 60_000, { unavailable: true });
    if (refused) return conclude(recording, undefined, [], `Your organization's residency policy no longer allows keeping it here: ${refused.message}`);
    const kept: StoredObject[] = [];
    for (const track of final.manifest.tracks) {
      const microphone = recording.tracks.find(source => source.id === track.trackId && source.source === "microphone" && source.kind === "audio");
      const store = (object: RecorderObject) => {
        signal.throwIfAborted();
        return keep(client, recording, object, track.trackId).catch((error: unknown) => {
          log(error, "Keeping a recorded object failed");
          return undefined;
        });
      };
      const output = track.output && await store(track.output);
      if (output) kept.push(output);
      const objects: RecorderObject[] = [];
      // One joined file plays the whole capture. Segmented microphones also need the actual independently timed originals.
      if (!output || (microphone && track.segments.length > 1)) {
        for (const part of track.segments) {
          if (part.state !== "invalid" && part.object?.playable && part.object.name !== track.output?.name) objects.push(part.object);
        }
      }
      const originals = new Set(objects.map(object => object.name));
      if (track.output) originals.add(track.output.name);
      const first = track.segments[0], last = track.segments.at(-1);
      const continuous = first && last && microphone && !interrupted(recording, microphone, first.startMs, last.endMs) &&
        track.segments.every((part, index) => part.state === "valid" && (index === 0 ||
          (part.startMs === track.segments[index - 1].endMs && part.index === track.segments[index - 1].index + 1)));
      const windows = output && continuous && track.output ? (track.speechWindows?.entries ?? []).filter(window =>
        !originals.has(window.object.name) && window.object.mediaType === "audio/flac" && window.object.playable &&
        window.object.size > 0 && window.object.size <= 25_000_000) : [];
      const prepared = new Map(windows.map((window, index) => [window.object.name, { ...window, index }]));
      for (const object of [...objects, ...windows.map(window => window.object)]) {
        const stored = await store(object);
        if (stored) {
          const window = prepared.get(object.name);
          if (window && track.output && track.speechWindows) stored.speech = { startMs: window.startMs, original: track.output.sha256, index: window.index, count: track.speechWindows.entries.length, sourceDurationMs: track.speechWindows.durationMs };
          kept.push(stored);
        }
      }
    }
    const result = await conclude(recording, final.manifest, kept);
    await client.call("session.discard", { recordingId: id }).catch(() => undefined);
    const concluded = await repository.get(context.workspace, id);
    return concluded && filed(concluded) ? fileInDrive(concluded, context) : result;
  }

  /** Whether a recording is still to be filed in Drive: one that was kept, where Drive is installed, and only once. */
  const filed = (recording: RecordingRecord) => !!filing && !recording.drive && (recording.state === "ready" || recording.state === "partial");

  /**
   * Files a finished recording in its organizer's Drive and shares it (drive.ts), then says so: the event, and a
   * notification to its owner and its starter, as Google Meet mails them the link, in the transaction that keeps it.
   */
  async function fileInDrive(recording: RecordingRecord, context: ExecutionContext) {
    const drive: DriveFiling = await filing!.file(recording);
    for (;;) {
      const fresh = await repository.get(recording.workspace, recording.id);
      if (!fresh || fresh.deletedAt !== undefined || fresh.drive) return { state: fresh?.state ?? "deleted" };
      const next: RecordingRecord = { ...fresh, drive, revision: fresh.revision + 1, updatedAt: now() };
      const saved = await repository.atomically(async (store) => {
        if (!await store.put(next, fresh.revision)) return false;
        await events.publish(context, "recording.recording.filed", { recording: next.id, call: next.call, file: drive.file, owner: drive.owner, scheduled: drive.scheduled,
          shared: drive.shared.length, revision: next.revision }, { subject: next.id });
        if (notifications) {
          await notifications.notify(context, {
            recipients: [...new Set([drive.owner, next.startedBy.id])], includeActor: true, app: "recording", category: "recording", key: `recording:${next.id}:filed`,
            actor: context.actor.id, link: `/#/file/${encodeURIComponent(drive.file)}`, resource: { type: RECORDING_TYPE, id: next.id },
            title: next.title ? { id: "recording.notify.filed", params: { title: next.title, owner: { person: drive.owner } } } : { id: "recording.notify.filedUntitled", params: { owner: { person: drive.owner } } },
          });
        }
        return true;
      });
      if (saved) return { state: next.state };
    }
  }

  /** Copies one object of the recorder into this workspace's store, believing its bytes only when their digest is the signed one (RTC-040). */
  async function keep(client: RecorderClient, recording: RecordingRecord, object: RecorderObject, track: string): Promise<StoredObject | undefined> {
    if (!blobs) throw new WorkspaceError("not_configured", "This workspace has no store of bytes.");
    const extension = /\.([A-Za-z0-9]{1,8})$/.exec(object.name)?.[1] ?? "bin";
    const key = `${stableId(recording.id, track, object.name, object.sha256)}.${extension}`;
    const view: StoredObject = { name: object.name, track, mediaType: object.mediaType, size: object.size, sha256: object.sha256, durationMs: object.durationMs, key };
    const there = await blobs.stat(key);
    if (there && there.size === object.size) return view;
    if (there) await blobs.remove(key);
    const pending = await blobs.begin(key);
    try {
      const hash = createHash("sha256");
      const bytes = await client.object(recording.id, object.name);
      // Streamed into the store as it comes, digested on the way: a long video is never held in memory whole.
      await pending.write((async function* () { for await (const chunk of bytes) { hash.update(chunk as Uint8Array); yield chunk as Uint8Array; } })(), { final: true });
      if (hash.digest("hex") !== object.sha256) { await pending.abort(); return undefined; }
      await pending.commit({ size: object.size, sha256: object.sha256 });
      return view;
    } catch (error) {
      await pending.abort().catch(() => undefined);
      throw error;
    }
  }

  async function conclude(recording: RecordingRecord, manifest: RecorderManifest | undefined, kept: StoredObject[], failure?: string) {
    const results = new Map((manifest?.tracks ?? []).map((track) => [track.trackId, track]));
    const duration = manifest?.stoppedMs ?? recording.durationMs ?? 0;
    // Whole means every track the call published while recording was kept: one refused or lost leaves a partial recording.
    let complete = recording.tracks.length > 0;
    const tracks: TrackRecord[] = recording.tracks.map((track) => {
      const result: RecorderTrackResult | undefined = results.get(track.id);
      const object = kept.find((stored) => stored.track === track.id && !stored.speech);
      const storedNames = new Set(kept.filter(stored => stored.track === track.id).map(stored => stored.name));
      const segmented = !result?.output || !storedNames.has(result.output.name) || (track.source === "microphone" && track.kind === "audio" && result.segments.length > 1);
      const segments = (result?.segments ?? []).map(segment => {
        const { index, startMs, endMs, state, reason } = segment;
        if (segmented && (state === "valid" || (state === "interrupted" && segment.object))) {
          if (segment.object?.playable && storedNames.has(segment.object.name)) return { index, startMs, endMs, state, object: segment.object.name, ...(reason && { reason }) };
          return { index, startMs, endMs, state: "invalid" as const, reason: "The original segment could not be verified in storage." };
        }
        return { index, startMs, endMs, state, ...(reason && { reason }) };
      });
      const valid = segments.filter((segment) => segment.state === "valid");
      const start = result?.firstPacketMs ?? track.offsetMs ?? 0, finish = track.endMs ?? duration;
      // A track is whole when its one object was kept and checked, and none of its segments was lost.
      const whole = track.state !== "failed" && !!result?.output && object?.name === result.output.name && result.output.playable && segments.every((segment) => segment.state === "valid") && !!segments.length;
      if (!whole) complete = false;
      return { ...track, segments, gaps: gapsOf(valid, start, finish), ...(result?.codec ? { codec: result.codec } : {}),
        ...(result?.firstPacketMs !== undefined ? { offsetMs: result.firstPacketMs } : {}), ...(object ? { object: object.name } : {}),
        ...(result?.muxError ? { reason: `Its segments could not be joined: ${result.muxError}` } : !result && track.state !== "failed" ? { reason: "The recorder delivered nothing of this track." } : {}) };
    });
    const valid = tracks.flatMap((track) => track.segments.filter((segment) => segment.state === "valid"));
    const state: RecordingState = failure || !kept.some(object => !object.speech) ? "failed" : complete ? "ready" : "partial";
    const reason = failure ?? (state === "failed" ? "No valid media was recorded." : state === "partial" ? "Some of the recording could not be kept; its gaps are marked." : recording.reason);
    const schedule = await options.schedule?.(recording.workspace, recording.origin, recording.startedAt ?? recording.requestedAt).catch(() => undefined);
    const orgAfter = await transcriptionSetting(recording.workspace) ?? "off";
    const after = schedule?.autoCapture?.transcript ? (orgAfter === "ready-or-partial" ? "ready-or-partial" : "ready") : orgAfter;
    let transcription = recording.transcription ?? "not_requested";
    if (after === "off") transcription = "not_configured";
    else if (state === "partial" && after !== "ready-or-partial") transcription = "not_for_partial";
    for (;;) {
      const fresh = await repository.get(recording.workspace, recording.id);
      if (!fresh || fresh.state !== "finalizing" || fresh.task !== recording.task) return { state: fresh?.state ?? "deleted" };
      const at = now();
      const next: RecordingRecord = { ...fresh, state, tracks, objects: kept, gaps: gapsOf(valid, 0, duration), durationMs: duration, endedAt: at,
        revision: fresh.revision + 1, updatedAt: at, ...(reason ? { reason } : {}), transcription: state === "failed" ? undefined : transcription };
      const saved = await repository.atomically(async (store) => {
        if (!await changed(store, next, fresh.revision)) return false;
        await events.publish(system(next.workspace), `recording.recording.${state}`, { recording: next.id, call: next.call, state, revision: next.revision,
          ...(reason ? { reason } : {}), ...(next.transcription && { transcription: next.transcription }) }, { subject: next.id });
        return true;
      });
      if (saved) return { state };
    }
  }

  // ---- Reading, playing, exporting, sharing, deleting ----

  type Rights = RecordingView["you"];
  const rightsOf = (you: { role?: Role; owner: boolean }): Rights => ({
    ...(you.owner ? { role: "owner" as const } : you.role && you.role !== "commenter" ? { role: you.role } : {}),
    read: atLeast(you.role, "viewer"), export: atLeast(you.role, "editor"), share: atLeast(you.role, "manager"), delete: you.owner,
  });
  /** What the caller may do with it: by its Drive file once filed there, else by its own access. */
  async function rightsOn(context: ExecutionContext, recording: RecordingRecord): Promise<Rights> {
    if (recording.drive && filing) return await filing.rights(context, recording.drive) ?? { read: false, export: false, share: false, delete: false };
    return rightsOf(await roleOn(context, recording));
  }
  async function roleOn(context: ExecutionContext, recording: RecordingRecord): Promise<{ role?: Role; owner: boolean }> {
    if (!authorization) return { owner: recording.startedBy.id === context.actor.id, ...(recording.startedBy.id === context.actor.id ? { role: "manager" as Role } : {}) };
    try {
      const reach = await authorization.check(context, ref(recording.workspace, recording.id), "read");
      return { role: reach.role, owner: reach.owner };
    } catch { return { owner: false }; }
  }
  function viewOf(recording: RecordingRecord, you: Rights): RecordingView {
    return {
      id: recording.id, callId: recording.call, mode: recording.mode, quality: recording.quality ?? "standard", state: recording.state, revision: recording.revision, workspace: recording.workspace,
      origin: recording.origin, ...(recording.title ? { title: recording.title } : {}), startedBy: recording.startedBy, ...(recording.startedByAgent ? { startedByAgent: recording.startedByAgent } : {}), requestedAt: recording.requestedAt,
      ...(recording.endedAt ? { endedAt: recording.endedAt } : {}), ...(recording.reason ? { reason: recording.reason } : {}),
      timeline: { startedAt: recording.startedAt ?? recording.requestedAt, ...(recording.durationMs !== undefined ? { durationMs: recording.durationMs } : {}), gaps: recording.gaps },
      encryption: "transport",
      tracks: recording.tracks.map(({ exit: _exit, exitOperation: _operation, resumed: _resumed, paused: _paused, checkExit: _checkExit, ...track }): RecordingTrack => track),
      marks: recording.marks,
      objects: recording.objects.filter(object => !object.speech).map(({ key: _key, ...object }): RecordingObject => object),
      ...(recording.task ? { task: recording.task } : {}), ...(recording.transcription ? { transcription: recording.transcription } : {}),
      ...(recording.drive ? { drive: { file: recording.drive.file, owner: recording.drive.owner, scheduled: recording.drive.scheduled } } : {}),
      you,
    };
  }
  async function readable(context: ExecutionContext, id: string, action: "recording.read" | "recording.export" | "recording.share" = "recording.read") {
    const recording = await repository.get(context.workspace, id);
    if (!recording || recording.deletedAt !== undefined) throw notFound();
    await permissions.artifact(context, ref(context.workspace, id), action);
    return recording;
  }

  /**
   * A recording already kept is held to the residency policy as it stands now, as a new one is: when a narrower policy
   * no longer allows keeping it here, it is not played, downloaded or shared, and says why, until an administrator
   * moves or deletes it. What it is stays readable, so that its owner and the administrators see why.
   */
  async function usable(context: ExecutionContext, id: string, action: "recording.read" | "recording.export" | "recording.share") {
    const recording = await readable(context, id, action);
    const refused = await options.residency?.storing(context, recording.call);
    if (refused) throw new WorkspaceError(refused.code === "unavailable" ? "unavailable" : "forbidden", `Your organization's residency policy no longer allows keeping this recording here: ${refused.message}`);
    return recording;
  }

  async function get(context: ExecutionContext, id: string) {
    const recording = await readable(context, id);
    return viewOf(recording, await rightsOn(context, recording));
  }

  async function list(context: ExecutionContext, input: { call?: string; origin?: { type: string; id: string }; limit?: number }) {
    const limit = Math.min(input.limit ?? 50, 200);
    let ids: string[] = [];
    if (input.call) ids = [input.call];
    else if (input.origin && calls) ids = (await calls.history(context.workspace, input.origin, limit)).map((call) => call.id);
    if (!ids.length) return { recordings: [] };
    const all = await repository.ofCalls(context.workspace, ids, limit);
    // A recording filed in Drive is listed for whoever may read its Drive file, as Drive would list it.
    const inDrive = filing ? all.filter((recording) => recording.drive) : [];
    const fromDrive = new Map<string, Rights>();
    for (const recording of inDrive) {
      const rights = await filing!.rights(context, recording.drive!);
      if (rights) fromDrive.set(recording.id, rights);
    }
    const found = all.filter((recording) => !inDrive.includes(recording));
    const own = async (): Promise<Map<string, Rights>> => {
      if (!authorization) return new Map(found.filter((recording) => recording.startedBy.id === context.actor.id).map((recording) => [recording.id, rightsOf({ owner: true, role: "manager" })]));
      const placements = new Map(found.map((recording) => [recording.id, { owner: recording.startedBy.id, parents: [] as string[] }]));
      const reach = await authorization.reach(context, RECORDING_TYPE, placements);
      return new Map([...reach].filter(([, entry]) => atLeast(entry.role, "viewer")).map(([id, entry]) => [id, rightsOf({ role: entry.role, owner: entry.owner })]));
    };
    const rights = new Map([...await own(), ...fromDrive]);
    return { recordings: all.filter((recording) => rights.has(recording.id)).map((recording) => viewOf(recording, rights.get(recording.id)!)) };
  }

  /** The object a player or a download reads, after the right to it is asked again now (RTC-041): never a lasting address. */
  async function object(context: ExecutionContext, id: string, name: string, download: boolean) {
    const recording = await usable(context, id, download ? "recording.export" : "recording.read");
    const stored = recording.objects.find((candidate) => candidate.name === name && !candidate.speech);
    if (!stored || !blobs) throw notFound();
    return { stored, blobs };
  }

  async function exportOf(context: ExecutionContext, id: string, name?: string) {
    const recording = await usable(context, id, "recording.export");
    const chosen = recording.objects.filter((candidate) => !candidate.speech && (!name || candidate.name === name));
    if (!chosen.length) throw new WorkspaceError(recording.state === "finalizing" ? "conflict" : "not_found", recording.state === "finalizing" ? "This recording is still being finished." : "This recording has no such object.");
    return { recording: recording.id, objects: chosen.map(({ key: _key, ...object }) => ({ ...object, url: playbackRoute(recording.id, object.name) + "?download=1" })) };
  }

  async function share(context: ExecutionContext, id: string, user: string, role: "viewer" | "editor" | "manager") {
    const recording = await usable(context, id, "recording.share");
    if (!authorization) throw new WorkspaceError("not_configured", "Sharing needs the authorization module.");
    // Filed in Drive, it is shared as its Drive file is, by Drive's rules.
    await authorization.grant(context, recording.drive && filing ? fileRef(recording.workspace, recording.drive.file) : ref(recording.workspace, recording.id), { kind: "user", id: user }, role);
    await events.publish(context, "recording.recording.shared", { recording: recording.id, call: recording.call, user, role }, { subject: recording.id });
    return get(context, id);
  }

  async function remove(recording: RecordingRecord, reason: "deleted" | "retention", context: ExecutionContext) {
    for (;;) {
      const fresh = await repository.get(recording.workspace, recording.id);
      if (!fresh || fresh.deletedAt !== undefined) return;
      if (inProgress.includes(fresh.state) || fresh.state === "finalizing") throw new WorkspaceError("conflict", "Stop the recording and let it finish before deleting it.");
      const at = now();
      const next: RecordingRecord = { ...fresh, deletedAt: at, objects: [], revision: fresh.revision + 1, updatedAt: at };
      const saved = await repository.atomically(async (store) => {
        if (!await store.put(next, fresh.revision)) return false;
        await events.publish(context, "recording.recording.deleted", { recording: fresh.id, call: fresh.call, reason }, { subject: fresh.id });
        return true;
      });
      if (!saved) continue;
      // The bytes go once the row no longer names them; one left by a failure here is a key nothing names.
      for (const stored of fresh.objects) await (stored.speech?.historical ? options.historicalWindows : blobs)?.remove(stored.key).catch((error) => log(error, "Removing a deleted recording's bytes failed"));
      return;
    }
  }
  async function deleteOne(context: ExecutionContext, id: string) {
    const recording = await repository.get(context.workspace, id);
    if (!recording || recording.deletedAt !== undefined) throw notFound();
    await permissions.artifact(context, ref(context.workspace, id), "recording.read");
    const you = await rightsOn(context, recording);
    if (!you.delete) throw new WorkspaceError("forbidden", "Only the recording's owner can delete it.");
    await remove(recording, "deleted", context);
    return { deleted: true };
  }

  let recovery: Promise<void> | undefined;
  async function recoverFinalizer(recording: RecordingRecord) {
    if (!tasks || !recording.task) return;
    const input = { recording: recording.id };
    if (await finalizerFailed(recording.workspace, recording.task)) return;
    const earlier = await tasks.completed(recording.task, recording.workspace, FINALIZE_KIND, input);
    if (!earlier || earlier.actor.kind !== "person") return;
    const output = earlier.output;
    if (!output || typeof output !== "object" || !("state" in output) || (output.state !== "starting" && output.state !== "recording")) return;

    // Older stops could commit a task against a capturing recording. Continue only the prematurely completed task under its original principal.
    const task = randomUUID();
    await repository.atomically(async (store) => {
      if (!await changed(store, { ...recording, task, revision: recording.revision + 1, updatedAt: now() }, recording.revision)) return;
      // Recheck the receipt and its target inside this transaction, including if retention removed it.
      await tasks.enqueue(FINALIZE_KIND, input, system(recording.workspace), { id: task, like: earlier, priority: "interactive" });
    });
  }

  async function finalizerFailed(workspace: string, id: string) {
    const input = await tasks?.refusedInput(id, workspace, FINALIZE_KIND);
    if (!input || typeof input !== "object" || !("recording" in input) || typeof input.recording !== "string") return false;
    const recording = await repository.get(workspace, input.recording);
    if (recording?.state !== "finalizing" || recording.task !== id) return false;
    const result = await conclude(recording, undefined, [], "The person who requested finalization no longer has permission to keep this recording.");
    if (result.state === "failed") await (await recorder())?.call("session.discard", { recordingId: recording.id }).catch(() => undefined);
    return true;
  }

  /** Removes what passed the organization's retention (RTC-042): `recording.retentionDays`, unset keeps everything. */
  let nextWindowCleanup = 0;
  async function retain() {
    if (options.historicalWindows && now() >= nextWindowCleanup) {
      await discardAbandonedWindows(options.historicalWindows, repository, now() - 86_400_000);
      nextWindowCleanup = now() + 86_400_000;
    }
    for (const workspace of await repository.workspaces()) {
      const days = await configuration.value<number>("recording.retentionDays", placesOf(workspace));
      if (!days) continue;
      for (const recording of await repository.endedBefore(workspace, now() - days * 86_400_000, 100)) {
        await remove(recording, "retention", system(workspace)).catch((error) => log(error, "Removing a recording past its retention failed"));
      }
    }
  }

  async function sweep() {
    for (const recording of await repository.inStates(inProgress, 200)) await follow(recording.workspace, recording.id);
  }

  // Independent of the live sweep: a slow receipt lookup must never delay renewal of a media exit.
  async function reconcile(signal: AbortSignal) {
    if (!tasks) return;
    let after: RecordingCursor | undefined;
    const through = now(), limit = 200;
    while (!signal.aborted) {
      const page = await repository.inStates(["finalizing"], limit, after);
      for (const recording of page) {
        if (signal.aborted || recording.updatedAt > through) return;
        await recoverFinalizer(recording).catch((error) => log(error, "Reconciling a recording finalizer failed"));
      }
      if (page.length < limit) return;
      after = page.at(-1);
      await yieldToMedia();
    }
  }

  function recover(signal: AbortSignal) {
    recovery ??= reconcile(signal).catch((error) => log(error, "Scanning recording finalizers failed")).finally(() => { recovery = undefined; });
    return recovery;
  }

  return {
    status, start, stop, get, list, object, export: exportOf, share, delete: deleteOne, finalize, finalizerFailed, sweep, recover, retain, follow,
    automatic, recorder,
    /** Follows the recordings of a call whose media may have changed, at once. */
    async changed(workspace: string, call: string) {
      const current = await repository.current(workspace, call);
      if (current) await follow(workspace, current.id);
    },
    /** The placement ARTIFACT_PERMISSIONS and authorization read (RTC-027): owner, revision, and the call's origin as its source. */
    async placement(workspace: string, id: string) {
      const recording = await repository.get(workspace, id);
      if (!recording || recording.deletedAt !== undefined) return undefined;
      const inDrive = recording.drive && filing ? recording.drive : undefined;
      return { resource: ref(workspace, id), callId: recording.call, owner: inDrive?.owner ?? recording.startedBy.id, revision: recording.revision,
        source: { workspace, type: recording.origin.type, id: recording.origin.id }, ...(inDrive ? { file: inDrive.file } : {}) };
    },
    async idle() { await Promise.all([...following.values(), recovery]); },
  };
}

const codecOf = (parameters: MediaRtpParameters) => {
  const codec = parameters.codecs?.[0];
  if (!codec || typeof codec.mimeType !== "string" || typeof codec.clockRate !== "number") return undefined;
  return { mimeType: codec.mimeType, clockRate: codec.clockRate, ...(typeof codec.channels === "number" ? { channels: codec.channels } : {}) };
};
export type Recordings = ReturnType<typeof createRecordings>;
