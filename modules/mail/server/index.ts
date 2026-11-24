import { mailEvents } from "@open-workspace/mail-contracts";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { mailCapabilities } from "./capabilities.ts";
import { stalwartProvider } from "./providers/stalwart.ts";
import { MAIL_REPOSITORY } from "./repository.ts";
import { createMail } from "./service.ts";
import { mailSettings, mailSettingsOf } from "./settings.ts";

/*
 * Company mail (E1, E2; modules/mail/README.md): the contract and its first provider, Stalwart over JMAP, one instance
 * per organization (decision 0027). The instance is run apart and reached by URL (decision 0016): the local test by
 * `open-workspace add mail --test` (apps/server/bin/mail.mjs), a company's own by the address its administrators
 * set. Without one, Mail says so and nothing else changes. E2 adds Web Mail's capabilities, people's and shared
 * mailboxes, and sends kept until their outcome is known, in Mail's own tables (MAIL_REPOSITORY).
 */
export const mail: ServerModule = {
  manifest: {
    id: "mail", version: "0.2.0", platform: PLATFORM_API,
    requires: [CONFIGURATION, MAIL_REPOSITORY], optional: [EVENTS, AUDIT_LOG, MEMBERSHIPS],
    configuration: mailSettings, events: mailEvents,
  },
  start(_context, services) {
    const settings = mailSettingsOf(services.get(CONFIGURATION));
    const provider = stalwartProvider((workspace) => settings.connection(workspace));
    const memberships = services.find(MEMBERSHIPS);
    const service = createMail({
      settings, provider, repository: services.get(MAIL_REPOSITORY), events: services.find(EVENTS), audit: services.find(AUDIT_LOG),
      ...(memberships ? { people: (workspace: string, ids: string[]) => memberships.people(workspace, ids) } : {}),
    });
    return { capabilities: mailCapabilities(service), status: () => ({ ready: true }) };
  },
};
