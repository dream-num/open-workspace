import { CALL_RESOURCE, hosts, LOBBY_RESOURCE } from "@open-workspace/core/call";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { JOIN_GRANT_USES, RTC_PERMISSIONS, type CallAuthority } from "@open-workspace/server-core/call-permissions";
import { CALLS } from "@open-workspace/server-core/calls";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { rtcCapabilities } from "./capabilities.ts";
import { createCallService } from "./call-service.ts";
import { rtcEvents } from "./events.ts";
import { createCallMedia, type CallMedia } from "./media.ts";
import { createRtcPermissions } from "./permissions.ts";
import { RTC_REPOSITORY } from "./repository.ts";
import { rtcSettings } from "./settings.ts";
import { serveSignaling } from "./signaling.ts";

/** How often the calls that have media are reconciled with their rows, in milliseconds: the lease of section 9.1. */
const MEDIA_SWEEP_MS = 5000;

export function rtcModule(authority?: CallAuthority): ServerModule {
  return {
    manifest: { id: "rtc", version: "0.1.0", platform: PLATFORM_API, configuration: rtcSettings, events: rtcEvents,
      requires: [CONFIGURATION, JOIN_GRANT_USES, RTC_REPOSITORY, EVENTS], optional: [MEMBERSHIPS, AUTHORIZATION], provides: [RTC_PERMISSIONS, CALLS] },
    start(server, services) {
      const { app } = server;
      const directory = services.find(MEMBERSHIPS) ?? { async of() { return []; }, async people() { return []; } };
      const repository = services.get(RTC_REPOSITORY), bus = services.get(EVENTS), configuration = services.get(CONFIGURATION);
      // The media needs the calls and the permissions, and a join needs the media: it is bound once all three exist.
      let media: CallMedia | undefined;
      const calls = createCallService(repository, directory, bus, Date.now, (ctx, answer) => media ? media.prepare(ctx, answer) : Promise.resolve(answer));
      const permissions = createRtcPermissions(configuration, services.get(JOIN_GRANT_USES));
      media = createCallMedia({ repository, configuration, permissions, events: bus, unstop: calls.unstop,
        log: (error, message) => app.log.error(error, message) });
      const running = media;
      // The ownership of media objects is this module's rows (RTC-024), also where the calls themselves are a test's.
      permissions.register({ ...(authority ?? calls.authority), ...(authority ? {} : { mediaObject: running.mediaObject }) });
      const signaling = serveSignaling(server, { media: running, permissions, configuration });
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
      services.provide(RTC_PERMISSIONS, permissions);
      services.provide(CALLS, calls);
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
        capabilities: rtcCapabilities(calls),
        async close() {
          clearInterval(timer); clearInterval(mediaTimer);
          unlisten();
          await signaling.close();
          await running.close();
          await Promise.all([sweep, mediaSweep]);
        },
      };
    },
  };
}
export const rtc = rtcModule();
