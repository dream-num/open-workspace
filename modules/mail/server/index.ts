import { mailEvents } from "@open-workspace/mail-contracts";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { mailCapabilities } from "./capabilities.ts";
import { stalwartProvider } from "./providers/stalwart.ts";
import { createMail } from "./service.ts";
import { mailSettings, mailSettingsOf } from "./settings.ts";

/*
 * Company mail (E1; modules/mail/README.md): the contract and its first provider, Stalwart over JMAP, one instance per
 * organization (decision 0027). The instance is run apart and reached by URL (decision 0016): the local test by
 * `open-workspace add mail --test` (apps/server/bin/mail.mjs), a company's own by the address its administrators
 * set. Without one, Mail says so and nothing else changes.
 */
export const mail: ServerModule = {
  manifest: {
    id: "mail", version: "0.1.0", platform: PLATFORM_API,
    requires: [CONFIGURATION], optional: [EVENTS],
    configuration: mailSettings, events: mailEvents,
  },
  start(_context, services) {
    const settings = mailSettingsOf(services.get(CONFIGURATION));
    const provider = stalwartProvider((workspace) => settings.connection(workspace));
    const service = createMail({ settings, provider, events: services.find(EVENTS) });
    return { capabilities: mailCapabilities(service), status: () => ({ ready: true }) };
  },
};
