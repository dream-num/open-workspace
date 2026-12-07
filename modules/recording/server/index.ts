import { translateSettings } from "@open-workspace/core/configuration";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import { HOST_ACTS, type HostActs } from "@open-workspace/server-core/agent-delegations";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CALL_EXITS } from "@open-workspace/server-core/call-exits";
import { ARTIFACT_PERMISSIONS, MEETING_CAPTURE, RECORDING_SPEECH_SOURCE, RTC_PERMISSIONS } from "@open-workspace/server-core/call-permissions";
import { CALL_EVENTS, CALL_SCHEDULES, CALLS } from "@open-workspace/server-core/calls";
import { CAPABILITIES, contextFor } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { STORAGE_QUOTA_PORT } from "@open-workspace/server-core/storage-quota";
import { TASKS } from "@open-workspace/server-core/tasks";
import { recordingCapabilities } from "./capabilities.ts";
import { originSchedules } from "./drive.ts";
import { recordingEvents } from "./events.ts";
import { createArtifactPermissions } from "./permissions.ts";
import { recordingSpeechSource } from "./speech-source.ts";
import { byteRange } from "./range.ts";
import { recordingResidency } from "./residency.ts";
import { RECORDING_REPOSITORY } from "./repository.ts";
import { createRecordings, FINALIZE_KIND, RECORDING_QUEUE, RECORDING_TYPE, SWEEP_MS } from "./service.ts";
import { recordingSettings } from "./settings.ts";
import settingsZhCN from "./settings.zh-CN.ts";

/** How often recordings past their organization's retention are removed, in milliseconds. */
const RETENTION_MS = 60 * 60_000;
/** What the module tells a recording's owner and starter once it is in Drive, rendered in each reader's language (K3). */
const notificationTexts = {
  "en-US": {
    "recording.notify.filed": "The recording of {title} is in {owner}'s Drive, in Meet Recordings",
    "recording.notify.filedUntitled": "A meeting's recording is in {owner}'s Drive, in Meet Recordings",
  },
  "zh-CN": {
    "recording.notify.filed": "{title} 的录制已保存在 {owner} 的云端硬盘中的 Meet Recordings 文件夹",
    "recording.notify.filedUntitled": "一场会议的录制已保存在 {owner} 的云端硬盘中的 Meet Recordings 文件夹",
  },
};
const statusOf: Record<string, number> = { not_found: 404, forbidden: 403, unauthenticated: 401, conflict: 409, not_configured: 503, unavailable: 503 };

export const recording: ServerModule = {
  manifest: { id: "recording", version: "0.2.0", platform: PLATFORM_API, configuration: translateSettings(recordingSettings, { "zh-CN": settingsZhCN }), events: recordingEvents,
    requires: [CAPABILITIES, RTC_PERMISSIONS, AUTHORIZATION, CONFIGURATION, AUDIT_LOG, MEMBERSHIPS, RECORDING_REPOSITORY, EVENTS, TASKS],
    optional: [CALLS, CALL_EXITS, BLOB_STORAGE, DOCUMENTS, NOTIFICATIONS, CALL_EVENTS, REGION_POLICY, STORAGE_QUOTA_PORT, { ...HOST_ACTS, lookup: "on-use" }], provides: [MEETING_CAPTURE, ARTIFACT_PERMISSIONS, RECORDING_SPEECH_SOURCE, CALL_SCHEDULES],
    resourceRoles: [
      { resourceKind: "recording.recording", label: "Call or meeting recording", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
    ],
    attentionKinds: [
      {
        id: "recording.filed",
        defaultLevel: "P3",
        decision: false,
        p0Criteria: "Never P0; informational notice that a finished recording was filed in Drive.",
        description: "A meeting recording finished processing and was saved to Drive.",
      },
    ] },
  start(server, services) {
    const { app } = server;
    const configuration = services.get(CONFIGURATION), authorization = services.get(AUTHORIZATION), tasks = services.get(TASKS);
    // With Drive installed, a finished recording is filed in its organizer's Drive and its access is the file's (R5).
    const documents = services.find(DOCUMENTS), notifications = services.find(NOTIFICATIONS), memberships = services.get(MEMBERSHIPS);
    const permissions = createArtifactPermissions(services.get(RTC_PERMISSIONS), authorization, configuration, services.get(AUDIT_LOG), memberships, documents);
    services.provide(ARTIFACT_PERMISSIONS, permissions);
    // Who organizes a call's origin and whom it invites: the modules whose origins are scheduled register them, Meet first.
    const schedules = originSchedules();
    services.provide(CALL_SCHEDULES, schedules.registry);
    notifications?.catalog("recording", notificationTexts);
    const exits = services.find(CALL_EXITS), stores = services.find(BLOB_STORAGE), calendar = services.find(CALL_EVENTS);
    // Where the region module is installed, a recording is made and kept only where the organization's policy allows (RAT-28).
    const region = services.find(REGION_POLICY);
    const residency = recordingResidency(configuration, region);
    region?.declareProviders("recording", async () => residency.placements(Boolean(await configuration.value<string>("recording.recorderUrl"))));
    const recordingRepo = services.get(RECORDING_REPOSITORY);
    services.find(STORAGE_QUOTA_PORT)?.registerContributor({
      app: "meet",
      async measure(workspace, snapshots) {
        const live = recordingRepo.inWorkspace ? await recordingRepo.inWorkspace(workspace) : [];
        let totalBytes = 0;
        const byUser: Record<string, number> = {};
        for (const rec of live) {
          const recBytes = rec.objects.reduce((sum, obj) => sum + Math.max(0, obj.size ?? 0), 0);
          if (recBytes <= 0) continue;
          const owner = rec.drive?.owner ?? rec.startedBy.id;
          totalBytes += recBytes;
          byUser[owner] = (byUser[owner] ?? 0) + recBytes;
        }
        for (const snap of snapshots) {
          const bytes = Math.max(0, snap.bytes);
          if (bytes <= 0) continue;
          totalBytes += bytes;
          if (snap.subjectKind === "user") {
            byUser[snap.subjectId] = (byUser[snap.subjectId] ?? 0) + bytes;
          }
        }
        return { totalBytes, byUser };
      },
    });
    const recordings = createRecordings({
      repository: recordingRepo, configuration, permissions, calls: services.find(CALLS), exits, authorization,
      events: services.get(EVENTS), tasks, ...(stores ? { blobs: stores.area("recording"), historicalWindows: stores.area("recording-speech") } : {}),
      ...(documents ? { documents } : {}), ...(notifications ? { notifications } : {}), memberships, schedule: schedules.of,
      // With the calendar installed, a recording filed in Drive is attached to its meeting's event (R5).
      ...(calendar ? { calendar } : {}), residency,
      log: (error, message) => app.log.error(error, message),
    });
    // AGH-171 (MA8): an appointed agent stops a recording it started without asking, and asks before stopping one a person started.
    // `identity` (providing HOST_ACTS) may start after `recording`, so bind lazily and idempotently.
    let guardedActs: HostActs | undefined;
    const bindStopGuard = () => {
      const acts = services.find(HOST_ACTS);
      if (!acts || acts === guardedActs) return;
      guardedActs = acts;
      acts.setGuard?.("host", "recording.recording.stop", async (input, _context, delegation) => {
        const call = typeof input.call === "string" ? input.call : undefined;
        if (!call) return "ask";
        const current = await recordingRepo.current(delegation.workspace, call);
        if (!current) return "ask";
        return current.startedByAgent?.delegation === delegation.id ? "free" : "ask";
      });
    };
    bindStopGuard();
    const unlistenGuard = services.get(EVENTS).listen(() => bindStopGuard());
    const registry = services.get(CAPABILITIES);
    const callsPort = services.find(CALLS);
    services.provide(MEETING_CAPTURE, { async hostJoined(context, call) {
      const orgAuto = await configuration.value<boolean>("recording.autoStart", placesOf(context.workspace));
      const origin = await callsPort?.originOf?.(context.workspace, call);
      const schedule = origin ? await schedules.of(context.workspace, origin, Date.now()).catch(() => undefined) : undefined;
      if (!orgAuto && !schedule?.autoCapture?.recording) return;
      const quality = schedule?.autoCapture?.quality ?? await configuration.value<"standard" | "high" | "screen_hd">("recording.quality", placesOf(context.workspace)) ?? "standard";
      await registry.execute("recording.recording.start", { call, mode: "tracks", quality, oncePerCall: true },
        { ...context, idempotencyKey: undefined });
    } });
    services.provide(RECORDING_SPEECH_SOURCE, {
      ...recordingSpeechSource(services.get(RECORDING_REPOSITORY), permissions, stores?.area("recording"), stores && {
        originals: stores.area("recording"), windows: stores.area("recording-speech"), recorder: recordings.recorder, residency,
      }), automatic: recordings.automatic,
      async organizer(context, id) {
        await permissions.artifact(context, { workspace: context.workspace, type: "recording.recording", id }, "recording.read");
        const row = await services.get(RECORDING_REPOSITORY).get(context.workspace, id);
        if (!row || row.deletedAt !== undefined) return;
        const schedule = await schedules.of(context.workspace, row.origin, row.startedAt ?? row.requestedAt);
        return schedule?.organizer ?? row.drive?.owner ?? (row.origin.type === "meet.meeting" ? undefined : row.startedBy.id);
      },
      duringCapture(workspace, call, recording, reserve) {
        return services.get(RECORDING_REPOSITORY).atomically(async store => {
          const current = await store.current(workspace, call);
          if (current?.id !== recording || current.state !== "recording") throw new WorkspaceError("precondition_failed", "Request notes while this recording is running.");
          return reserve();
        });
      },
    });
    // A recording's access is its own (RTC-027): its owner, its grants, and its call's origin as the source a wider share needs.
    permissions.register(RECORDING_TYPE, { get: (workspace, id) => recordings.placement(workspace, id) });

    // Finishing waits in the recording queue, never in a request or on a call's media path (RTC-062). One recorder
    // muxes a few at once; a waiting organization has a fair share; a recorder that keeps failing rests the queue.
    tasks.defineQueue({ name: RECORDING_QUEUE, concurrency: 2, timeoutMs: 10 * 60_000, maxWaiting: 1000, maxWaitingPerOrganization: 50, organizationShare: 1,
      breaker: { failures: 5, cooldownMs: 60_000 } });
    tasks.define({ kind: FINALIZE_KIND, queue: RECORDING_QUEUE, description: "Join a stopped recording's tracks, check them and keep them.",
      run: ({ recording }: { recording: string }, { context, signal }) => recordings.finalize(recording, context, signal) });

    // The player and downloads read through here, and only here: every request, every range, asks for the right again (RTC-041).
    app.get<{ Params: { id: string; name: string }; Querystring: { download?: string } }>("/workspace-api/recording/recordings/:id/objects/:name", {
      // A recording's bytes come out here: for a program it is recording.recording.export, decided as that is (AGP-070).
      preHandler: server.allow("read", { capability: "recording.recording.export", input: (request) => ({ recording: (request.params as { id: string }).id }) }),
      schema: { summary: "Play or download a recording's file", tags: ["recording"],
        params: { type: "object", required: ["id", "name"], properties: { id: { type: "string", maxLength: 64 }, name: { type: "string", maxLength: 200 } } },
        querystring: { type: "object", properties: { download: { type: "string", enum: ["1"] } } } },
    }, async (request, reply) => {
      const context = contextFor(request.principal!, "page", request.id);
      try {
        const { stored, blobs } = await recordings.object(context, request.params.id, request.params.name, request.query.download === "1");
        const range = byteRange(request.headers.range, stored.size);
        reply.header("Accept-Ranges", "bytes").header("Cache-Control", "private, no-store");
        if (range === "unsatisfiable") return reply.code(416).header("Content-Range", `bytes */${stored.size}`).send();
        const bytes = await blobs.read(stored.key, range);
        reply.type(stored.mediaType);
        if (request.query.download === "1") reply.header("Content-Disposition", `attachment; filename="${stored.name.replace(/[^A-Za-z0-9._-]/g, "_")}"`);
        if (range) return reply.code(206).header("Content-Range", `bytes ${range.start}-${range.end}/${stored.size}`).header("Content-Length", range.end - range.start + 1).send(bytes);
        return reply.header("Content-Length", stored.size).send(bytes);
      } catch (error) {
        if (!isWorkspaceError(error)) throw error;
        return reply.code(statusOf[error.code] ?? 400).send({ code: error.code, message: error.message });
      }
    });

    const unwatch = exits?.watch((workspace, call) => void recordings.changed(workspace, call).catch((error) => app.log.error(error, "Following a recorded call failed")));
    let sweeping: Promise<void> | undefined;
    const timer = setInterval(() => {
      sweeping ??= recordings.sweep().catch((error) => app.log.error(error, "Following recordings failed")).finally(() => { sweeping = undefined; });
    }, SWEEP_MS);
    timer.unref();
    services.get(EVENTS).subscribe({ name: "recording.finalizerRefused", types: ["workspace.task.failed"],
      wants: event => (event.data as { kind?: string }).kind === FINALIZE_KIND && !!event.subject,
      async handle(event) { if (event.subject) await recordings.finalizerFailed(event.workspace, event.subject); } });
    const maintenance = new AbortController();
    void recordings.recover(maintenance.signal);
    let retaining: Promise<void> | undefined;
    const retention = setInterval(() => {
      void recordings.recover(maintenance.signal);
      retaining ??= recordings.retain().catch((error) => app.log.error(error, "Removing recordings past their retention failed")).finally(() => { retaining = undefined; });
    }, RETENTION_MS);
    retention.unref();

    const availability = async () => {
      const url = await configuration.value<string>("recording.recorderUrl");
      return url ? { state: "ready" as const } : { state: "not_configured" as const, reason: "Recording needs a recorder service. An administrator sets its address and secret (recording.recorderUrl, recording.recorderSecret)." };
    };
    return {
      capabilities: recordingCapabilities(recordings, permissions, availability),
      status: async () => ({ recorder: (await availability()).state }),
      async close() {
        clearInterval(timer); clearInterval(retention); maintenance.abort();
        unwatch?.();
        unlistenGuard?.();
        await Promise.all([sweeping, retaining, recordings.idle()]);
      },
    };
  },
};
