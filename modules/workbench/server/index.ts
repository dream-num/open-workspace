import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { eventStorageDays } from "@open-workspace/server-core/config/platform";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { personalHistory } from "./history.ts";

export const workbench: ServerModule = {
  manifest: { id: "workbench", version: "0.1.0", platform: PLATFORM_API, requires: [CAPABILITIES, AUDIT_LOG, EVENTS, CONFIGURATION] },
  start({ now }, services) {
    const configuration = services.get(CONFIGURATION);
    const history = personalHistory({
      retention: workspace => eventStorageDays(configuration, workspace),
      registry: services.get(CAPABILITIES), audit: services.get(AUDIT_LOG), events: services.get(EVENTS), now: now ?? Date.now,
    });
    return { capabilities: [history], status: () => ({ ready: true }) };
  },
};
