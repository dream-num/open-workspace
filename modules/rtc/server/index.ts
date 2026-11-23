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
import { createRtcPermissions } from "./permissions.ts";
import { RTC_REPOSITORY } from "./repository.ts";
import { rtcSettings } from "./settings.ts";

export function rtcModule(authority?: CallAuthority): ServerModule {
  return {
    manifest: { id: "rtc", version: "0.1.0", platform: PLATFORM_API, configuration: rtcSettings, events: rtcEvents,
      requires: [CONFIGURATION, JOIN_GRANT_USES, RTC_REPOSITORY, EVENTS], optional: [MEMBERSHIPS, AUTHORIZATION], provides: [RTC_PERMISSIONS, CALLS] },
    start({ app }, services) {
      const directory = services.find(MEMBERSHIPS) ?? { async of() { return []; }, async people() { return []; } };
      const calls = createCallService(services.get(RTC_REPOSITORY), directory, services.get(EVENTS));
      const permissions = createRtcPermissions(services.get(CONFIGURATION), services.get(JOIN_GRANT_USES));
      permissions.register(authority ?? calls.authority);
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
      return { capabilities: rtcCapabilities(calls), async close() { clearInterval(timer); await sweep; } };
    },
  };
}
export const rtc = rtcModule();
