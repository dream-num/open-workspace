import type { ConfigDefinition, ConfigValue } from "@open-workspace/core/configuration";
import type { EventDefinition } from "@open-workspace/core/event";
import { SECRETS } from "@open-workspace/server-core/config/secrets";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { mailCapabilities } from "./capabilities.ts";
import { createInstances, DEFAULT_RELEASES } from "./instance.ts";
import { stopAllLocal } from "./local.ts";
import type { MailProvider } from "./providers/provider.ts";
import { stalwartProvider } from "./providers/stalwart.ts";
import { MAIL_REPOSITORY } from "./repository.ts";
import { serveMailRoutes } from "./routes.ts";
import { createMailService } from "./service.ts";

/*
 * A person's mail (docs/requirements-mail.md, decision 0027): one contract with its providers, the organization's
 * Stalwart instance reached over JMAP and its management, the mailboxes each person may use, sending once with each
 * recipient's delivery, and Admin › Apps › Mail. The mail stays with its provider: the module keeps bindings with
 * sealed credentials, sends and their delivery, never a copy of a mail store.
 */

const event = (type: string, description: string, properties: Record<string, unknown>, required: string[], resource?: string): EventDefinition => ({
  type, version: 1, description, ...(resource ? { resource } : {}), data: { type: "object", required, properties },
});

export const mailEvents: EventDefinition[] = [
  event("mail.instance.changed", "The organization's mail instance was connected, tested, disconnected, or its local test became ready. `change` says which.", {
    change: { enum: ["connected", "tested", "disconnected", "test-ready"] }, mode: { enum: ["off", "test", "connected"] }, ok: { type: "boolean" },
  }, ["change", "mode"]),
  event("mail.mailbox.changed", "A mailbox of the organization was made or taken out of the workspace, or a member was given it, had their rights changed or lost it. `change` says which; never anything of its mail.", {
    mailbox: { type: "string" }, change: { enum: ["created", "removed", "member-set", "member-removed"] }, kind: { enum: ["personal", "shared", "delegated"] },
    user: { type: "string" }, rights: { type: "object", properties: { read: { type: "boolean" }, sendAs: { type: "boolean" }, manage: { type: "boolean" } } },
  }, ["mailbox", "change"], "mail.mailbox"),
  event("mail.message.sent", "A message was submitted from a mailbox, by the actor, as the address `from`, to `recipients` people. Its content is not in the event: read it from the mailbox's Sent with your own access.", {
    mailbox: { type: "string" }, send: { type: "string", description: "The send's id, for mail.send.get." }, from: { type: "string" }, recipients: { type: "integer" },
  }, ["mailbox", "send", "from", "recipients"], "mail.mailbox"),
  event("mail.message.changed", "Messages of a mailbox were marked read or unread, starred, moved, or moved to Trash. `fields` says which marks changed.", {
    mailbox: { type: "string" }, messages: { type: "integer" }, fields: { type: "array", items: { type: "string" } },
  }, ["mailbox", "messages", "fields"], "mail.mailbox"),
  event("mail.binding.changed", "A mailbox at Gmail, Microsoft 365 or an IMAP server was bound, unbound, or its provider stopped accepting the workspace's access and it needs reconnecting.", {
    mailbox: { type: "string" }, provider: { enum: ["stalwart", "gmail", "microsoft", "imap"] }, change: { enum: ["bound", "unbound", "reconnect"] },
  }, ["mailbox", "provider", "change"], "mail.mailbox"),
];

const settings: ConfigDefinition[] = [
  { key: "mail.selfHosted", version: 1, type: "boolean", label: "Self-hosted mail", description: "Whether this deployment offers mail on a Stalwart instance of its own, as the local test or connected (MAIL-003).", default: true, scopes: [], effect: "live" },
  { key: "mail.mode", version: 1, type: "enum", options: ["off", "test", "connected"], label: "Mail mode", description: "The deployment's own instance for its first organization: off, or connected at the address below. The local test is started from Admin or with open-workspace add mail --test.", default: "off", scopes: [], effect: "live" },
  { key: "mail.jmapAddress", version: 1, type: "url", label: "JMAP address", description: "The address of the deployment's Stalwart instance, over https or on this machine.", scopes: [], effect: "live" },
  { key: "mail.adminUser", version: 1, type: "string", label: "Administrator's account", description: "The account the workspace manages the deployment's Stalwart instance as.", default: "admin", scopes: [], effect: "live" },
  { key: "mail.adminSecret", version: 1, type: "secret", label: "Administrator's secret", description: "The secret of that account. Kept sealed; never shown.", scopes: [], effect: "live" },
  { key: "mail.domains", version: 1, type: "list", label: "Domains", description: "The mail domains of the deployment's instance, until its first test reads them from it.", scopes: [], effect: "live" },
  { key: "mail.stalwartCommand", version: 1, type: "string", label: "Stalwart program", description: "A program to run as the local test's Stalwart in place of the pinned release, as a command line. For the tests, and for a deployment that keeps its own copy of the release.", scopes: [], effect: "live" },
  { key: "mail.stalwartReleases", version: 1, type: "url", label: "Stalwart's releases", description: "Where the local test fetches Stalwart's pinned release from: upstream's GitHub releases, or a mirror of them.", default: DEFAULT_RELEASES, scopes: [], effect: "live" },
  { key: "mail.stalwartSha256", version: 1, type: "string", label: "Release checksum", description: "The SHA-256 of this machine's archive of the pinned release, from upstream's release page, where the workspace has none recorded.", scopes: [], effect: "live" },
  { key: "mail.sendTimeoutSeconds", version: 1, type: "integer", label: "Submission wait", description: "How long a send waits for the mail server to confirm its submission before it says the outcome is unknown and checks it on the next try. 30 seconds; RFC 5321 lets a server take minutes, which a person does not wait.", default: 30, minimum: 5, maximum: 300, scopes: [], effect: "live" },
  { key: "mail.deliveryRetentionDays", version: 1, type: "integer", label: "Delivery records kept", description: "How many days a send's delivery records are kept, without its content (MAIL-031): 90 by default, from 7 days to 2 years.", default: 90, minimum: 7, maximum: 730, scopes: ["organization"], effect: "live" },
  { key: "mail.remotePrivateAddresses", version: 1, type: "boolean", label: "Remote pictures from private networks", description: "Whether the workspace fetches a message's remote pictures from private networks as well as from the internet, when a reader asks for them.", default: false, scopes: [], effect: "live" },
];

export const mail: ServerModule = {
  manifest: {
    id: "mail", version: "0.1.0", platform: PLATFORM_API,
    requires: [MAIL_REPOSITORY, SECRETS], optional: [EVENTS, CONFIGURATION, MEMBERSHIPS], configuration: settings, events: mailEvents,
  },
  async start(context, services) {
    const repository = services.get(MAIL_REPOSITORY);
    const secrets = services.get(SECRETS);
    const configuration = services.find(CONFIGURATION);
    const events = services.find(EVENTS);
    const setting = async <T extends ConfigValue>(key: string, at?: { organization?: string }) => configuration?.value<T>(key, at).catch(() => undefined);
    const instances = createInstances({ repository, secrets, configuration, events, memberships: services.find(MEMBERSHIPS), directory: () => context.directory("mail") });
    const providers: Partial<Record<MailProvider["kind"], MailProvider>> = { stalwart: stalwartProvider() };
    const page = context.config.url;
    const service = createMailService({
      repository, secrets, events, providers, instanceOf: instances.instanceOf,
      // A link to a file of this workspace, `/d/<id>` at its own address (MAIL-050).
      fileOf(href) {
        let url: URL;
        try { url = new URL(href, page ?? "http://workspace.invalid"); } catch { return undefined; }
        if (page && url.origin !== new URL(page).origin && !context.config.testing) return undefined;
        return /^\/d\/([A-Za-z0-9_-]+)$/.exec(url.pathname)?.[1];
      },
      sendTimeoutMs: async () => ((await setting<number>("mail.sendTimeoutSeconds")) ?? 30) * 1000,
      retentionDays: async (workspace) => (await setting<number>("mail.deliveryRetentionDays", { organization: workspace })) ?? 90,
    });
    await serveMailRoutes(context, service, { privateNetworks: async () => (await setting<boolean>("mail.remotePrivateAddresses")) ?? false, testing: context.config.testing });
    // The local tests this deployment set up start again as they were, without holding up the server.
    const resumed = context.config.worker === "only" ? Promise.resolve([]) : instances.resume();
    return {
      capabilities: mailCapabilities(service, instances),
      status: () => ({ providers: Object.keys(providers) }),
      notes: () => resumed,
      close: async () => { await resumed.catch(() => undefined); await stopAllLocal(); },
    };
  },
};
