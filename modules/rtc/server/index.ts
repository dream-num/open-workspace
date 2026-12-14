import { CALL_DEFAULTS, CALL_RESOURCE, defaultCallPolicy, hosts, LOBBY_RESOURCE } from "@open-workspace/core/call";
import { translateSettings } from "@open-workspace/core/configuration";
import { CALL_AGENT_DEFAULTS, type CallLiveMessage } from "@open-workspace/core/call-agent";
import { AGENT_DELEGATIONS } from "@open-workspace/server-core/agent-delegations";
import { CALL_AGENTS, CALL_VOICE_SESSIONS } from "@open-workspace/server-core/call-agents";
import { CALL_PRESENTATIONS } from "@open-workspace/server-core/call-presentations";
import { KEPT_CONNECTIONS } from "@open-workspace/server-core/kept-connections";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { JOIN_GRANT_USES, MEETING_CAPTURE, RTC_PERMISSIONS, type CallAuthority } from "@open-workspace/server-core/call-permissions";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { createCallAgents } from "./agent.ts";
import { createAttendance } from "./attendance.ts";
import { createVoiceSessions } from "./voice-session.ts";
import { createCaptions } from "./captions.ts";
import { createHearing } from "./hearing.ts";
import { createCallVoice, type CallVoice } from "./voice.ts";
import { BUS } from "@open-workspace/server-core/bus";
import { CALL_ATTENDANCE, CALLS, type Calls, type StartCall } from "@open-workspace/server-core/calls";
import { CALL_EXITS } from "@open-workspace/server-core/call-exits";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { AUDIENCES } from "@open-workspace/server-core/audiences";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { callAudience } from "./audience.ts";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { TIME } from "@open-workspace/server-core/time";
import { rtcCapabilities } from "./capabilities.ts";
import { createCallService, participantView } from "./call-service.ts";
import { rtcEvents } from "./events.ts";
import { RTC_MEDIA_NODES } from "./media-cluster.ts";
import { createCallMedia, type CallMedia } from "./media.ts";
import { createRtcPermissions } from "./permissions.ts";
import { RTC_REPOSITORY } from "./repository.ts";
import { mediaResidency } from "./residency.ts";
import { relayCapabilities } from "./relay-settings.ts";
import { rtcSettings } from "./settings.ts";
import settingsZhCN from "./settings.zh-CN.ts";
import { serveSignaling } from "./signaling.ts";
import { rtcStatus, statusCapabilities } from "./status.ts";

/** How often the calls that have media are reconciled with their rows, in milliseconds: the lease of section 9.1. */
const MEDIA_SWEEP_MS = 5000;
/** What starting or joining a call is told where the organization turned calls off (RTC-001). */
export const callsTurnedOff = "Your organization has turned calls off: nobody can start or join a call, and text chat goes on. An administrator can turn Calls on in Admin › Apps.";

export function rtcModule(authority?: CallAuthority): ServerModule {
  return {
    manifest: { id: "rtc", version: "0.1.0", platform: PLATFORM_API, configuration: translateSettings(rtcSettings, { "zh-CN": settingsZhCN }), events: rtcEvents,
      requires: [CONFIGURATION, JOIN_GRANT_USES, RTC_REPOSITORY, EVENTS], optional: [{ ...MEETING_CAPTURE, lookup: "on-use" }, { ...AGENT_DELEGATIONS, lookup: "on-use" }, { ...CALL_PRESENTATIONS, lookup: "on-use" }, RTC_MEDIA_NODES, KEPT_CONNECTIONS, BUS, MEMBERSHIPS, AUTHORIZATION, AUDIENCES, AGENT_ACCOUNTS, REGION_POLICY, SERVER_SKILLS, TIME],
      provides: [RTC_PERMISSIONS, CALLS, CALL_EXITS, CALL_ATTENDANCE, CALL_AGENTS, CALL_VOICE_SESSIONS],
      privileges: [
        {
          id: "rtc.deployment.manage",
          name: "RTC & TURN deployment",
          description: "Inspects and configures deployment-level RTC relay and TURN servers.",
          acts: ["read", "edit"],
          resourceKinds: ["workspace.deployment"],
          settingPrefixes: ["rtc."],
          departmentScopable: false,
          deploymentOnly: true,
        },
      ],
      resourceRoles: [
        {
          resourceKind: "rtc.call",
          label: "Live voice or video call",
          roles: [
            { role: "host", coreRole: "manager", description: "Moderates the call, admits participants, and ends the call." },
            { role: "participant", coreRole: "editor", description: "Joins and participates in the call." },
            { role: "viewer", coreRole: "viewer", description: "Views call metadata and status." },
          ],
        },
      ] },
    async start(server, services) {
      // Its skills for agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
      services.find(SERVER_SKILLS)?.add("rtc", new URL("../skills/", import.meta.url));
      const { app } = server;
      const members = services.find(MEMBERSHIPS);
      const directory = members ?? { async of() { return []; }, async people() { return []; } };
      const repository = services.get(RTC_REPOSITORY), bus = services.get(EVENTS), configuration = services.get(CONFIGURATION);
      // The media needs the calls and the permissions, and a join needs the media: it is bound once all three exist.
      let media: CallMedia | undefined;
      // Where the media is computed is asked of the organization's residency policy before its room is placed (RTC-050).
      const region = services.find(REGION_POLICY);
      const residency = mediaResidency(configuration, region);
      const cluster = await configuration.value<boolean>("rtc.mediaCluster") ? services.find(RTC_MEDIA_NODES) ?? (async () => []) : undefined;
      const hasMedia = async () => Boolean(cluster || await configuration.value<string>("rtc.mediaUrl"));
      const meetingLimit = async () => (await configuration.value<number>("rtc.meetingParticipants")) ?? CALL_DEFAULTS.participants;
      const maxDurationMinutes = async (workspace: string) =>
        (await configuration.value<number>("rtc.maxCallDurationMinutes", placesOf(workspace))) ?? CALL_DEFAULTS.maxDurationMinutes;
      const time = services.find(TIME);
      const clock = time ? () => Date.parse(time.now()) : Date.now;
      const calls = createCallService(repository, directory, bus, clock, async (ctx, answer) => {
        if (!media) return answer;
        if (answer.endpoint && await hasMedia()) {
          const refused = await residency.refusal(ctx, answer.call.id);
          if (refused) return { ...answer, media: refused };
        }
        const joined = await media.prepare(ctx, answer);
        if (joined.endpoint && joined.media.state === "ready" && joined.call.origin.type === "meet.meeting" && hosts(joined.admission.role)) {
          // A recording failure must never prevent the caller from entering or hide their media grant.
          await services.find(MEETING_CAPTURE)?.hostJoined(ctx, joined.call.id)
            .catch(error => app.log.warn(error, "Automatic meeting recording did not start"));
        }
        return joined;
      }, { membership: Boolean(members), meetingLimit, maxDurationMinutes, presenting: (workspace, call) => services.find(CALL_PRESENTATIONS)?.get(workspace, call) });
      region?.declareProviders("rtc", async () => residency.placements(await hasMedia()));
      const permissions = createRtcPermissions(configuration, services.get(JOIN_GRANT_USES));
      media = createCallMedia({ repository, configuration, cluster, permissions, events: bus, unstop: calls.unstop,
        log: (error, message) => app.log.error(error, message),
        // What the lease renews: nothing where the organization turned calls off, and otherwise whom the call admits now (RTC-025).
        authorized: async (workspace, call) => await server.isOn(workspace) ? calls.authorize(workspace, call) : [] });
      const running = media;
      // The agent in a call (MA1): its participant and endpoint, and the call's voice session a worker holds by a lease
      // of its own length. A stop is done by the process asked; the holder and every process's sweep are the net beneath.
      const log = (error: unknown, message: string) => app.log.error(error, message);
      const available = async (ctx: ExecutionContext): Promise<Availability> =>
        await server.isOn(ctx.workspace) ? { state: "ready" } : { state: "not_enabled", reason: callsTurnedOff };
      // Hearing a call (MA2): captions people read and agents that hear, carried by the call's voice session while
      // anything needs it. Each is told of the other late, since each needs the other's answer.
      const captions = createCaptions({ repository, bus: services.find(BUS), log, admit: (ctx, id) => hearing.admit(ctx, id), heard: (store, ws, id) => hearing.needed(store, ws, id),
        wake: (ws, id) => voice.registry.wake(ws, id) });
      const hearing = createHearing({
        repository, exits: running.exits, configuration, captions, part: () => voice.parts().hearing, mediaConfigured: () => running.configured(),
        onChange: running.onChange, poke: (ws, id) => { running.poke(ws, id); callVoice?.poke(ws, id); },
        wake: (ws, id) => voice.registry.wake(ws, id), settle: (ws, id) => voice.settle(ws, id), log,
      });
      // The agents' leaving asks the voice sessions whether anything still needs the call's session, and clears voice directly.
      let callVoice: CallVoice | undefined;
      const agents = createCallAgents({
        repository, events: bus, media: running, directory: members, meetingLimit, log,
        settle: (workspace, call) => voice.settle(workspace, call),
        clearVoice: (workspace, call, delegation, hold) => callVoice ? callVoice.clear(workspace, call, delegation, hold) : Promise.resolve(),
        releaseFloor: (workspace, call, delegation) => callVoice ? callVoice.releaseFloor(workspace, call, delegation) : Promise.resolve(),
      });
      const keeper = services.find(KEPT_CONNECTIONS);
      const voiceLeaseMs = ((await configuration.value<number>("rtc.voiceLeaseSeconds")) ?? CALL_AGENT_DEFAULTS.leaseSeconds) * 1000;
      const voice = createVoiceSessions({ repository, events: bus, agents, media: running, keeper, leaseMs: voiceLeaseMs, log,
        delegations: () => services.find(AGENT_DELEGATIONS), carry: (held) => callVoice!.carry(held) });
      callVoice = createCallVoice({
        repository, media: running, exits: running.exits, configuration, captions, hearing,
        bus: services.find(BUS), memberships: members, delegations: () => services.find(AGENT_DELEGATIONS),
        parts: () => voice.parts(), callsAvailable: available, setState: agents.state,
        wake: (ws, id) => voice.registry.wake(ws, id), emitStage: voice.emitStage, log,
      });
      // Hearing keeps the call's session while someone reads captions or an agent hears, with no agent in the call too.
      voice.registry.need({ name: "rtc.hearing", wanted: (ws, id) => hearing.needed(repository, ws, id), on: (ws) => server.isOn(ws) });
      keeper?.add(voice.source);
      services.provide(CALL_AGENTS, {
        ...agents,
        list: async (ws, id) => {
          const [entries, activeFloor] = await Promise.all([agents.list!(ws, id), callVoice!.floor(ws, id)]);
          return entries.map((entry) => ({ ...entry, ...(activeFloor?.delegation === entry.delegation ? { hasFloor: true } : {}) }));
        },
        floor: (ws, id) => callVoice!.floor(ws, id),
        grantFloor: (ws, id, delegation, grantedBy) => callVoice!.grantFloor(ws, id, delegation, grantedBy),
        releaseFloor: (ws, id, delegation) => callVoice!.releaseFloor(ws, id, delegation),
        hearingAvailable: async (ctx) => {
          const callsReady = await available(ctx);
          return callsReady.state === "ready" ? hearing.available() : callsReady;
        },
        speakingAvailable: (ctx) => callVoice!.speakingAvailable(ctx),
        listening: (ctx, id, delegation, on, notes, options) => hearing.setListening(ctx, id, delegation, on, notes, options),
        say: (ws, id, delegation, utterance) => callVoice!.say(ws, id, delegation, utterance),
        clear: (ws, id, delegation) => callVoice!.clear(ws, id, delegation),
        captions: (ctx, id, on) => captions.set(ctx, id, on),
        captionsAfter: (ctx, id, after, limit) => captions.after(ctx, id, after, limit),
        callCaptions: async (ws, id, options) => {
          const all = await captions.kept(ws, id, 0, options?.limit ?? 200);
          return options?.since !== undefined ? all.filter((entry) => entry.startAt >= options.since!) : all;
        },
        notifySources: (ws, id, answer, at) => captions.notifySources(ws, id, answer, at),
        captionPreference: (ctx, id) => captions.preference(ctx, id),
        setCaptionPreference: (ctx, id, pref) => captions.setPreference(ctx, id, pref),
        admittedCaptionsAfter: (ctx, id, after, limit) => captions.admittedAfter(ctx, id, after, limit),
        captionById: (ctx, id, captionId) => captions.captionById(ctx, id, captionId),
        cachedCaptionTranslation: (ws, id, captionId, lang) => captions.cachedTranslation(ws, id, captionId, lang),
        putCaptionTranslation: (ws, id, captionId, translation) => captions.putTranslation(ws, id, captionId, translation),
      });
      services.provide(CALL_VOICE_SESSIONS, voice.registry);
      let voiceSweep: Promise<void> | undefined;
      const voiceTimer = setInterval(() => {
        voiceSweep ??= voice.sweep().then(() => captions.sweep()).catch(err => app.log.error(err, "Looking at calls' voice sessions failed")).finally(() => { voiceSweep = undefined; });
      }, Math.floor(voiceLeaseMs / 3));
      voiceTimer.unref();
      // Removing an agent's participant is its stop (AGH-004): its part in the call ends here, at once, and its
      // appointment with it, which its place's module hears of and tells everyone.
      const removing: typeof calls.remove = async (ctx, id, participant) => {
        const view = await calls.remove(ctx, id, participant);
        if (view.kind !== "agent") return view;
        const agent = (await repository.callAgents(ctx.workspace, id)).find(each => each.participant === view.id && each.leftAt === undefined);
        if (agent) {
          await agents.left(ctx.workspace, id, agent.delegation);
          await services.find(AGENT_DELEGATIONS)?.end(ctx, agent.delegation, "removed").catch(err => app.log.warn(err, "Ending a removed agent's appointment failed"));
        }
        return view;
      };
      // The ownership of media objects is this module's rows (RTC-024), also where the calls themselves are a test's.
      permissions.register({ ...(authority ?? calls.authority), ...(authority ? {} : { mediaObject: running.mediaObject }) });
      const signaling = serveSignaling(server, { media: running, permissions, configuration, captions,
        translator: () => voice.parts().translator,
        dropped: (session) => calls.dropped(session.workspace, session.call, session.endpoint, session.connectionEpoch) });
      // Ephemeral live call messages (e.g. emoji reactions, AGH-046): fan out across processes via BUS, off the outbox.
      const LIVE_CHANNEL = "rtc.live";
      const clusterBus = services.find(BUS);
      const stopLiveBus = clusterBus?.subscribe(LIVE_CHANNEL, (text) => {
        try {
          const parsed = JSON.parse(text) as { workspace?: string; call?: string; message?: CallLiveMessage };
          if (typeof parsed?.workspace === "string" && typeof parsed.call === "string" && parsed.message) {
            signaling.broadcast(parsed.workspace, parsed.call, parsed.message);
          }
        } catch { /* ignore malformed live fanout */ }
      });
      const broadcastLive = async (workspace: string, call: string, message: CallLiveMessage) => {
        if (!clusterBus) { signaling.broadcast(workspace, call, message); return; }
        if (!await clusterBus.publish(LIVE_CHANNEL, JSON.stringify({ workspace, call, message })).catch(() => false)) {
          signaling.broadcast(workspace, call, message);
        }
      };
      // Whatever changed a call, its media is made to match once the change is committed: ended, left, removed, stopped.
      const unlisten = bus.listen((event) => {
        if (!event.type.startsWith("rtc.") || event.type === "rtc.call.media" || typeof event.subject !== "string") return;
        // An admission cannot invalidate an existing track. Let the room watcher report the new revision
        // on its next pass instead of rescanning every device and subscription for each arrival.
        if (event.type === "rtc.participant.admitted") return;
        void running.reconcile(event.workspace, event.subject).catch(err => app.log.error(err, "Reconciling a call's media failed"));
      });
      running.start();
      let mediaSweep: Promise<void> | undefined;
      const mediaTimer = setInterval(() => {
        mediaSweep ??= running.sweep().catch(err => app.log.error(err, "Reconciling calls' media failed")).finally(() => { mediaSweep = undefined; });
      }, MEDIA_SWEEP_MS);
      mediaTimer.unref();
      // The media authorization lease (R4; section 9.1): renewed three times within each lease, so that one lost
      // renewal ends no media. Devices that stayed away past the reconnection grace leave on the same beat.
      let leasing: NodeJS.Timeout | undefined, renewing: Promise<void> | undefined, stopped = false;
      const lease = async () => {
        const seconds = (await configuration.value<number>("rtc.mediaLeaseSeconds")) ?? CALL_DEFAULTS.leaseSeconds;
        const grace = ((await configuration.value<number>("rtc.reconnectGraceSeconds")) ?? CALL_DEFAULTS.reconnectGraceSeconds) * 1000;
        if (stopped) return;
        renewing = (async () => {
          await running.renew().catch(err => app.log.warn(err, "Renewing calls' media leases failed"));
          for (const binding of await repository.reconnectingRooms(clock() - grace, 1000)) {
            await calls.expireReconnecting(binding.workspace, binding.call, grace).catch(err => app.log.error(err, "Ending a device that did not come back failed"));
          }
        })().catch(err => app.log.error(err, "Renewing calls' media leases failed")).finally(() => { renewing = undefined; });
        await renewing;
        if (!stopped) { leasing = setTimeout(() => void lease(), Math.max(1000, seconds * 1000 / 3)); leasing.unref(); }
      };
      leasing = setTimeout(() => void lease(), 1000);
      leasing.unref();
      services.provide(RTC_PERMISSIONS, permissions);
      // What the modules that start calls reach (RTC-001, RTC-006). Starting, joining and answering are refused where the
      // organization turned calls off, though Chat and Meet reach them through this port and not through rtc's own
      // capabilities, which the registry refuses by itself. A new call takes the organization's defaults (RTC-049).
      const enabled = async (ctx: ExecutionContext) => {
        if ((await available(ctx)).state !== "ready") throw new WorkspaceError("not_enabled", callsTurnedOff);
      };
      const withDefaults = async (ctx: ExecutionContext, input: StartCall): Promise<StartCall> => {
        if (input.policy?.publish?.screen) return input;
        const screen = await configuration.value<"everyone" | "hosts">("rtc.screenSharing", placesOf(ctx.workspace));
        return screen ? { ...input, policy: { ...input.policy, publish: { ...defaultCallPolicy.publish, ...input.policy?.publish, screen } } } : input;
      };
      const port: Calls = {
        ...calls, available, broadcastLive,
        originOf: async (workspace, call) => {
          const found = await repository.call(workspace, call);
          return found ? { type: found.originType, id: found.originId } : undefined;
        },
        async start(ctx, input) { await enabled(ctx); return calls.start(ctx, await withDefaults(ctx, input)); },
        async join(ctx, call, options) { await enabled(ctx); return calls.join(ctx, call, options); },
        async answer(ctx, call, accept, options) { await enabled(ctx); return calls.answer(ctx, call, accept, options); },
      };
      services.provide(CALLS, port);
      // Who is present in a call, for what an agent may say to the room (AX2).
      services.find(AUDIENCES)?.register(callAudience(repository, members, services.find(AGENT_ACCOUNTS)));
      services.provide(CALL_ATTENDANCE, createAttendance(repository, bus));
      // A call's tracks for a recorder, and the exits that send them there (R5; RTC-038).
      services.provide(CALL_EXITS, running.exits);
      const authorization = services.find(AUTHORIZATION);
      for (const type of [CALL_RESOURCE, LOBBY_RESOURCE]) {
        authorization?.register({ type, async resolve(workspace, ids, ctx) {
          const visible = new Map<string, Placement>();
          if (workspace !== ctx.workspace) return visible;
          for (const id of ids) {
            const call = await calls.get(ctx, id);
            if (!call) continue;
            if (type === LOBBY_RESOURCE) {
              const p = await calls.participant(ctx, id);
              if (!p || p.admission !== "admitted" || !hosts(p.role)) continue;
            }
            visible.set(id, { owner: call.createdBy, parents: [], boundary: { id, role: "viewer" } });
          }
          return visible;
        } });
      }
      let sweep: Promise<void> | undefined;
      const timer = setInterval(() => {
        sweep ??= calls.sweep().catch(err => app.log.error(err, "Expiring call invitations and empty rooms failed")).finally(() => { sweep = undefined; });
      }, 1000);
      timer.unref();
      return {
        capabilities: [...rtcCapabilities({ ...calls, remove: removing }), ...relayCapabilities(configuration), ...statusCapabilities(rtcStatus({ configuration, residency, cluster, allowLoopback: server.config.testing }))],
        async close() {
          clearInterval(timer); clearInterval(mediaTimer); clearInterval(voiceTimer);
          stopped = true; clearTimeout(leasing);
          unlisten();
          stopLiveBus?.();
          callVoice.close();
          captions.close();
          await signaling.close();
          await running.close();
          await Promise.all([sweep, mediaSweep, renewing, voiceSweep]);
        },
      };
    },
  };
}
export const rtc = rtcModule();
