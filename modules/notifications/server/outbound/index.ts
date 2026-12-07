import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import { translateSettings } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { FALLBACK_LANGUAGE } from "@open-workspace/core/localization";
import { mailRoutes } from "@open-workspace/core/notification";
import { grantedAdminPrivilege } from "@open-workspace/server-core/admin-roles";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { SECRETS } from "@open-workspace/server-core/config/secrets";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { EVENTS } from "@open-workspace/server-core/events";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { OUTBOUND_MAIL } from "@open-workspace/server-core/outbound-mail";
import { TASKS } from "@open-workspace/server-core/tasks";
import { formatMessage, loadMessageRuntime } from "@open-workspace/intl/messages";
import { fallbackChain } from "@open-workspace/intl/negotiate";
import english from "../messages.ts";
import chinese from "../messages.zh-CN.ts";
import { NOTIFICATIONS_REPOSITORY } from "../repository.ts";
import { createSender, outboundEvents, type Sender } from "./sender.ts";
import { outboundSettings } from "./settings.ts";
import settingsZhCN from "../settings.zh-CN.ts";

/*
 * The workspace's own mail, as a module of the notifications package (K3, the owner's decision of 2026-11-25): it
 * provides `OUTBOUND_MAIL`, through which invitations, notification mail and notices leave as each organization's
 * administrators chose in Admin › Apps › Workspace mail.
 *
 * It is a module of its own, beside `notifications`, because of the order modules start in: identity and organization
 * name `OUTBOUND_MAIL` and so start after whoever provides it, while the notifications module needs both of them (who
 * is calling, who belongs where). This one needs no module at all, only what the server binds, so every module can
 * name the port; the organization's name and domains and its own mail server are registered with it instead.
 */

const MODULE = "outbound";
const base = { version: 1, module: MODULE, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, execution: "inline" } as const;
const answer = (properties: Record<string, JsonSchema>, required: string[] = Object.keys(properties)): JsonSchema => ({ type: "object", required, properties });

const record: JsonSchema = answer({
  purpose: { type: "string", enum: ["spf", "dkim", "dmarc"], description: "SPF names who may send for the domain, DKIM signs its mail, DMARC says what to do with mail that fails both." },
  type: { type: "string", enum: ["TXT", "CNAME"] }, name: { type: "string", description: "The host the record is published at." },
  value: { type: "string", description: "Absent where only whoever runs the sending server knows it, such as a relay's own DKIM key." },
}, ["purpose", "type", "name"]);
const view: JsonSchema = answer({
  route: { type: "string", enum: [...mailRoutes] },
  state: { type: "string", enum: ["not_configured", "ready", "failing"], description: "not_configured: nothing is sent. ready: mail leaves. failing: the last message could not be handed over." },
  reason: { type: "string", description: "Why nothing is sent, while it is not configured." },
  from: answer({
    address: { type: "string" }, name: { type: "string" }, addressFrom: { type: "string", enum: ["setting", "domain"], description: "domain: no-reply at the primary verified domain." },
    nameFrom: { type: "string", enum: ["setting", "organization"] },
  }),
  domains: { type: "array", items: { type: "string" }, description: "The domains the organization verified, its primary first." },
  verified: { type: "boolean", description: "Whether the sender's address is at one of them." },
  server: answer({ offered: { type: "boolean" }, ready: { type: "boolean" }, module: { type: "string" }, host: { type: "string" }, reason: { type: "string" } }, ["offered", "ready"]),
  smtp: answer({ host: { type: "string" }, port: { type: "integer" }, security: { type: "string", enum: ["starttls", "tls", "none"] }, user: { type: "string" }, password: { type: "boolean", description: "Whether a password is kept; it is never shown." } }, ["port", "security", "password"]),
  lastSent: { type: "integer", description: "When the last message was handed over, in milliseconds since 1970." },
  lastFailure: answer({ at: { type: "integer" }, reason: { type: "string" } }),
  records: { type: "array", items: record },
}, ["route", "state", "domains", "verified", "server", "smtp", "records"]);

const definitions = {
  get: {
    ...base, id: "outbound.sender.get", kind: "query", effect: "none", idempotent: true, openWorld: false, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "outbound.sender" }],
    description: "Answers how the organization's own mail leaves (invitations, notification mail, notices) and whether it does: the route, whom it is from, the last message handed over and the last failure with its reason, and the DNS records (SPF, DKIM, DMARC) the sender's domain needs. Change the route with admin.setting.change on the outbound.* settings. For administrators.",
    input: { type: "object", additionalProperties: false, properties: {} }, output: view,
  },
  test: {
    ...base, id: "outbound.message.test", kind: "command", effect: "external", idempotent: false, openWorld: true, requires: { scopes: ["write"] },
    acts: [{ act: "notify", resource: "outbound.sender", reaches: ["people", "outside"] }],
    description: "Sends a test message to an address the way the organization's mail leaves, queued as any message is and tried once. Answers the task; outbound.sender.get then shows whether it was handed over or why not. Refused with not_configured where no way to send is set up. For administrators.",
    input: { type: "object", required: ["to"], additionalProperties: false, properties: { to: { type: "string", minLength: 3, maxLength: 320, description: "The address to send the test message to, usually the administrator's own." } }, examples: [{ to: "admin@example.com" }] },
    output: answer({ task: { type: "string", description: "The task that sends it." }, from: { type: "string", description: "The address it is sent from." } }),
  },
} satisfies Record<string, CapabilityDefinition>;

const administers = (context: ExecutionContext) => context.role === "owner" || context.role === "admin" || context.scopes.includes("admin");
const ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const catalogs: Record<string, Record<string, string>> = { "en-US": english, "zh-CN": chinese };
/** A message of the module's own in the caller's language, falling back to English. */
function words(language: string, id: string, params: Record<string, string>) {
  for (const tag of fallbackChain(language, Object.keys(catalogs), FALLBACK_LANGUAGE)) {
    const text = catalogs[tag]?.[id];
    if (text !== undefined) return { text: formatMessage(tag, text, params), language: tag };
  }
  return { text: id, language: FALLBACK_LANGUAGE };
}

function capabilities(sender: Sender): Capability[] {
  const guard = (context: ExecutionContext) => {
    if (!administers(context) && !grantedAdminPrivilege(context)) {
      throw new WorkspaceError("forbidden", "Only the organization's administrators set how its mail leaves.");
    }
  };
  return [
    { definition: definitions.get, async run(_input, context) { guard(context); return sender.view(context.workspace); } },
    {
      definition: definitions.test,
      async run(input, context) {
        guard(context);
        const to = String((input as { to: string }).to).trim().toLowerCase();
        if (!ADDRESS.test(to)) throw new WorkspaceError("invalid_input", "That is not an email address.", { detail: { fields: ["to"] } });
        const resolved = await sender.resolve(context.workspace);
        if (resolved.problem || !resolved.from) throw new WorkspaceError("not_configured", `This organization sends no mail: ${resolved.problem}`, { hint: "Choose how mail leaves in Admin › Apps › Workspace mail, then try again." });
        const language = context.localization?.uiLocale ?? FALLBACK_LANGUAGE;
        const params = { organization: resolved.from.name, from: resolved.from.address, route: resolved.route, host: resolved.relay?.host ?? resolved.server.host ?? "" };
        const subject = words(language, "notifications.outbound.test.subject", params);
        const text = words(language, "notifications.outbound.test.text", params);
        const { task } = await sender.test(context, to, { subject: subject.text, text: text.text, language: text.language });
        return { task, from: resolved.from.address };
      },
    },
  ];
}

export const outbound: ServerModule = {
  manifest: {
    id: MODULE, version: "0.1.0", platform: PLATFORM_API, essential: true,
    requires: [CONFIGURATION, TASKS, NOTIFICATIONS_REPOSITORY], optional: [SECRETS, EVENTS, AUDIT_LOG, SERVER_SKILLS],
    provides: [OUTBOUND_MAIL], configuration: translateSettings(outboundSettings, { "zh-CN": settingsZhCN }), events: outboundEvents,
    privileges: [
      {
        id: "outbound.mail.manage",
        name: "Outbound mail sender",
        description: "Inspects outbound transactional mail sender settings and sends diagnostic test messages.",
        acts: ["read", "notify"],
        resourceKinds: ["outbound.sender"],
        settingPrefixes: ["outbound."],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      { resourceKind: "outbound.sender", label: "Outbound mail sender", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
  },
  async start({ app }, services) {
    // Its skills for agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("outbound", new URL("../../skills/", import.meta.url));
    await loadMessageRuntime();
    const sender = createSender({
      configuration: services.get(CONFIGURATION), tasks: services.get(TASKS), repository: services.get(NOTIFICATIONS_REPOSITORY),
      secrets: services.find(SECRETS), events: services.find(EVENTS), audit: services.find(AUDIT_LOG), log: (error) => app.log.error(error),
    });
    services.provide(OUTBOUND_MAIL, sender.port);
    return { capabilities: capabilities(sender) };
  },
};
