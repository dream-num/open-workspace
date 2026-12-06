import { DRIVE_SOURCES } from "@open-workspace/drive-contracts";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import { translateSettings, type ConfigValue } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { SECRETS } from "@open-workspace/server-core/config/secrets";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { EVENTS } from "@open-workspace/server-core/events";
import type { ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { checkAddress, type AddressRules } from "@open-workspace/server-core/subscriptions/webhooks";
import { sealedAccounts } from "./accounts.ts";
import { nextcloudDrive } from "./drive.ts";
import settingsZhCN from "./settings.zh-CN.ts";

/*
 * Nextcloud as a source of files (W11; NC-01, NC-04, CON-01 to CON-04): a module that hands Drive a read-only
 * `DriveProvider` and lets each member connect their own Nextcloud account. What a member then does with their
 * files there, browsing, mounting one and opening it, is Drive's to offer (`drive.source.*`), for this source and
 * for any other.
 *
 * An organization's administrator says where its Nextcloud is (`nextcloud.address`, in Admin). A member connects
 * with their login name and an app password they made in Nextcloud; the server asks that Nextcloud whose sign-in it
 * is, and keeps the answer and the app password sealed, for that member in that organization at that address.
 */

/** The address as it is kept: scheme, host and the path Nextcloud is installed under, nothing else. */
function normalized(value: ConfigValue): ConfigValue {
  const url = new URL(String(value));
  if (url.username || url.password) throw new WorkspaceError("invalid_input", "nextcloud.address holds no user name or password: each person connects their own account.");
  if (url.search || url.hash) throw new WorkspaceError("invalid_input", "nextcloud.address is the address Nextcloud answers at, without ? or #.");
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

const settings: ServerConfigDefinition[] = [{
  key: "nextcloud.address", version: 1, type: "url", label: "Nextcloud address",
  description: "Where the organization's Nextcloud answers, such as https://cloud.example.com. Members connect their own accounts there and mount files from it in Drive, read-only. A Nextcloud on a private network also needs WORKSPACE_WEBHOOKS_PRIVATE_ADDRESSES.",
  scopes: ["organization"], effect: "live", normalize: normalized,
}];

const memberData = {
  type: "object" as const, required: ["user"],
  properties: { user: { type: "string", description: "The member whose account it is, by their id in the workspace." } },
};
const events: EventDefinition[] = [{
  type: "nextcloud.account.connected", version: 1, description: "A member connected their own Nextcloud account to the workspace. The event names the member, never their account or address in Nextcloud.",
  data: memberData,
}, {
  type: "nextcloud.account.disconnected", version: 1, description: "A member took their Nextcloud account off the workspace, and the server forgot its sign-in.",
  data: memberData,
}];

const accountSchema = {
  type: "object", required: ["configured", "connected"],
  properties: {
    configured: { type: "boolean", description: "Whether the organization has said where its Nextcloud is." },
    address: { type: "string", description: "The organization's Nextcloud address." },
    connected: { type: "boolean", description: "Whether the caller's account there is connected, at this address." },
    account: { type: "string", description: "The caller's account in Nextcloud, as Nextcloud named it." },
    name: { type: "string", description: "The caller's name in Nextcloud." },
  },
} as const;

export const nextcloud: ServerModule = {
  manifest: {
    id: "nextcloud", version: "0.1.0", platform: 1, requires: [DRIVE_SOURCES, CONFIGURATION, SECRETS], optional: [EVENTS, SERVER_SKILLS],
    configuration: translateSettings(settings, { "zh-CN": settingsZhCN }), events,
    resourceRoles: [
      { resourceKind: "nextcloud.account", label: "Nextcloud connection", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
  },
  start(context, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("nextcloud", new URL("./skills/", import.meta.url));
    const configuration = services.get(CONFIGURATION);
    const events = services.find(EVENTS);
    const accounts = sealedAccounts(services.get(SECRETS));
    const address = async (workspace: string) => await configuration.value<string>("nextcloud.address", { organization: workspace }) || undefined;
    // As for every address someone chose: a private network only where the deployment lets requests go there, this
    // machine only while the server runs for the tests.
    const rules = async (): Promise<AddressRules> => ({ privateNetworks: await configuration.value<boolean>("workspace.webhooks.privateAddresses") ?? false, loopback: context.config.testing });
    const drive = nextcloudDrive({ address, rules, accounts, isOn: context.isOn });
    services.get(DRIVE_SOURCES).register(drive.provider);

    const base = { version: 1, module: "nextcloud", execution: "inline" } as const;
    // A person's sign-in at another system is theirs to give and to take back, in person.
    const personal = {
      mcp: "Not offered to agents: an app password is a person's own sign-in at Nextcloud, which an assistant is not handed and does not give away. Agents see whether an account is connected with nextcloud.account.get.",
      automation: "Not a step of flows: connecting an account takes a person's own app password, which a flow does not hold.",
    } as const;
    const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
    const described = async (as: ExecutionContext) => {
      const [at, bound] = await Promise.all([address(as.workspace), drive.provider.identity(as)]);
      return { configured: Boolean(at), ...(at ? { address: at } : {}), connected: Boolean(bound), ...(bound ? { account: bound.account, ...(bound.name ? { name: bound.name } : {}) } : {}) };
    };
    const person = (as: ExecutionContext) => {
      if (as.actor.kind !== "person") throw new WorkspaceError("forbidden", "A Nextcloud account is connected by the person whose it is.");
    };

    return {
      capabilities: [
        capability<Record<string, never>>({
          ...base, id: "nextcloud.account.get", kind: "query", effect: "none", idempotent: true, openWorld: false,
          acts: [{ act: "read", resource: "nextcloud.account" }],
          channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] },
          description: "Says whether the organization has a Nextcloud address and whether the caller's own Nextcloud account is connected to it, with the account's id and name there. The app password is never shown. Files are browsed and mounted with drive.source.browse and drive.source.mount.",
          input: { type: "object", additionalProperties: false, properties: {} }, output: accountSchema,
        }, (_input, as) => described(as)),
        capability<{ login: string; appPassword: string }>({
          ...base, id: "nextcloud.account.connect", kind: "command", effect: "write", idempotent: true, openWorld: true,
          acts: [{ act: "connect", resource: "nextcloud.account", reaches: ["outside"] }],
          channels: ["http", "cli"], leftOut: personal, requires: { scopes: ["write"] },
          description: "Connects the caller's own Nextcloud account: the server signs in to the organization's Nextcloud with the login name and app password given, asks it whose sign-in that is, and keeps both sealed for the caller alone. Connecting again replaces what was kept. Answers with the account Nextcloud named; the app password is never shown again.",
          input: {
            type: "object", required: ["login", "appPassword"], additionalProperties: false,
            properties: {
              login: { type: "string", minLength: 1, maxLength: 255, description: "The login name in Nextcloud: the user name or the e-mail address the person signs in with." },
              appPassword: { type: "string", minLength: 1, maxLength: 512, description: "An app password made in Nextcloud under Settings › Security › Devices & sessions. Not the account's own password." },
            },
          },
          output: accountSchema,
        }, async ({ login, appPassword }, as) => {
          person(as);
          const at = await address(as.workspace);
          if (!at) throw new WorkspaceError("not_configured", "Your organization has not said where its Nextcloud is.", { hint: "An administrator sets the Nextcloud address in Admin." });
          // Checked where it is now, before the sign-in is sent anywhere; the request itself checks again.
          await checkAddress(at, await rules()).catch((error: unknown) => {
            throw new WorkspaceError("not_configured", `The organization's Nextcloud address cannot be used: ${error instanceof Error ? error.message : String(error)}`);
          });
          const who = await drive.verify(at, login, appPassword);
          await accounts.write(as.workspace, as.actor.id, { address: at, account: who.account, ...(who.name ? { name: who.name } : {}), login, password: appPassword, boundAt: Date.now() });
          await events?.publish(as, "nextcloud.account.connected", { user: as.actor.id }, { subject: as.actor.id });
          return described(as);
        }),
        capability<Record<string, never>>({
          ...base, id: "nextcloud.account.disconnect", kind: "command", effect: "write", idempotent: true, openWorld: false,
          acts: [{ act: "disconnect", resource: "nextcloud.account" }],
          channels: ["http", "cli"], leftOut: personal, requires: { scopes: ["write"] },
          description: "Takes the caller's Nextcloud account off the workspace: the server forgets the app password it kept, and the files the caller mounted from Nextcloud stop opening until they connect again. Nothing changes in Nextcloud; the app password is revoked there, in its security settings. Answers with the state afterwards.",
          input: { type: "object", additionalProperties: false, properties: {} }, output: accountSchema,
        }, async (_input, as) => {
          person(as);
          if (await accounts.forget(as.workspace, as.actor.id)) await events?.publish(as, "nextcloud.account.disconnected", { user: as.actor.id }, { subject: as.actor.id });
          return described(as);
        }),
      ],
    };
  },
};
