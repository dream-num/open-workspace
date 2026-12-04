import { CALL_DEFAULTS, CALL_RESOURCE, defaultCallPolicy, hosts, LOBBY_RESOURCE } from "@open-workspace/core/call";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { JOIN_GRANT_USES, MEETING_CAPTURE, RTC_PERMISSIONS, type CallAuthority } from "@open-workspace/server-core/call-permissions";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { createAttendance } from "./attendance.ts";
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
import { rtcCapabilities } from "./capabilities.ts";
import { createCallService } from "./call-service.ts";
import { rtcEvents } from "./events.ts";
import { createCallMedia, type CallMedia } from "./media.ts";
import { createRtcPermissions } from "./permissions.ts";
import { RTC_REPOSITORY } from "./repository.ts";
import { mediaResidency } from "./residency.ts";
import { relayCapabilities } from "./relay-settings.ts";
import { rtcSettings } from "./settings.ts";
import { serveSignaling } from "./signaling.ts";
import { rtcStatus, statusCapabilities } from "./status.ts";

/** How often the calls that have media are reconciled with their rows, in milliseconds: the lease of section 9.1. */
const MEDIA_SWEEP_MS = 5000;
/** What starting or joining a call is told where the organization turned calls off (RTC-001). */
export const callsTurnedOff = "Your organization has turned calls off: nobody can start or join a call, and text chat goes on. An administrator can turn Calls on in Admin › Apps.";

export function rtcModule(authority?: CallAuthority): ServerModule {
  return {
    manifest: { id: "rtc", version: "0.1.0", platform: PLATFORM_API, configuration: rtcSettings, events: rtcEvents,
      requires: [CONFIGURATION, JOIN_GRANT_USES, RTC_REPOSITORY, EVENTS], optional: [{ ...MEETING_CAPTURE, lookup: "on-use" }, MEMBERSHIPS, AUTHORIZATION, AUDIENCES, AGENT_ACCOUNTS, REGION_POLICY, SERVER_SKILLS], provides: [RTC_PERMISSIONS, CALLS, CALL_EXITS, CALL_ATTENDANCE] },
    start(server, services) {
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
      const calls = createCallService(repository, directory, bus, Date.now, async (ctx, answer) => {
        if (!media) return answer;
        if (answer.endpoint && await configuration.value<string>("rtc.mediaUrl")) {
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
      }, { membership: Boolean(members), meetingLimit: async () => (await configuration.value<number>("rtc.meetingParticipants")) ?? CALL_DEFAULTS.participants });
      region?.declareProviders("rtc", async () => residency.placements(Boolean(await configuration.value<string>("rtc.mediaUrl"))));
      const permissions = createRtcPermissions(configuration, services.get(JOIN_GRANT_USES));
      media = createCallMedia({ repository, configuration, permissions, events: bus, unstop: calls.unstop,
        log: (error, message) => app.log.error(error, message),
        // What the lease renews: nothing where the organization turned calls off, and otherwise whom the call admits now (RTC-025).
        authorized: async (workspace, call) => await server.isOn(workspace) ? calls.authorize(workspace, call) : [] });
      const running = media;
      // The ownership of media objects is this module's rows (RTC-024), also where the calls themselves are a test's.
      permissions.register({ ...(authority ?? calls.authority), ...(authority ? {} : { mediaObject: running.mediaObject }) });
      const signaling = serveSignaling(server, { media: running, permissions, configuration,
        dropped: (session) => calls.dropped(session.workspace, session.call, session.endpoint, session.connectionEpoch) });
      // Whatever changed a call, its media is made to match once the change is committed: ended, left, removed, stopped.
      const unlisten = bus.listen((event) => {
        if (!event.type.startsWith("rtc.") || event.type === "rtc.call.media" || typeof event.subject !== "string") return;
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
          for (const binding of await repository.bindings(["ready"], 1000)) {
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
      const available = async (ctx: ExecutionContext): Promise<Availability> =>
        await server.isOn(ctx.workspace) ? { state: "ready" } : { state: "not_enabled", reason: callsTurnedOff };
      const enabled = async (ctx: ExecutionContext) => {
        if ((await available(ctx)).state !== "ready") throw new WorkspaceError("not_enabled", callsTurnedOff);
      };
      const withDefaults = async (ctx: ExecutionContext, input: StartCall): Promise<StartCall> => {
        if (input.policy?.publish?.screen) return input;
        const screen = await configuration.value<"everyone" | "hosts">("rtc.screenSharing", placesOf(ctx.workspace));
        return screen ? { ...input, policy: { ...input.policy, publish: { ...defaultCallPolicy.publish, ...input.policy?.publish, screen } } } : input;
      };
      const port: Calls = {
        ...calls, available,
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
        capabilities: [...rtcCapabilities(calls), ...relayCapabilities(configuration), ...statusCapabilities(rtcStatus({ configuration, residency }))],
        async close() {
          clearInterval(timer); clearInterval(mediaTimer);
          stopped = true; clearTimeout(leasing);
          unlisten();
          await signaling.close();
          await running.close();
          await Promise.all([sweep, mediaSweep, renewing]);
        },
      };
    },
  };
}
export const rtc = rtcModule();
