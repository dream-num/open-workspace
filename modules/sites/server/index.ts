import { WorkspaceError } from "@open-workspace/core/errors";
import { PUBLISHED_SITE } from "@open-workspace/sites-contracts";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { SECRETS } from "@open-workspace/server-core/config/secrets";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, SettingError, type ServerModule } from "@open-workspace/server-core/module";
import { siteAccess } from "./access.ts";
import { bindingCapabilities, bindingHook } from "./binding-capabilities.ts";
import { siteBindings } from "./bindings.ts";
import { companyHome, homeEvent } from "./home.ts";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { BINDING_PROVIDER } from "@open-workspace/server-core/bindings";
import { siteCapabilities, siteEvents } from "./capabilities.ts";
import { drafts as makeDrafts } from "./drafts.ts";
import { originOf, serveOrigin } from "./origin.ts";
import { SITES_REPOSITORY } from "./repository.ts";
import { newTicketKey, tickets as makeTickets, type Tickets } from "./tickets.ts";

/*
 * Sites (docs/design/sites.md): pages a person or an agent writes as HTML, kept as a draft with versions, previewed by
 * those who edit or publish, published as releases at an address of the workspace, and served in a frame from an origin
 * of their own (S1). A Site is a Drive file, so that it is found, shared, moved and handed over as any file is; its source
 * is this module's. The draft changes through one capability whoever calls it, based on a version; programs submit
 * drafts and ask for previews, and publish only where the organization allows it.
 */

/** The reference the key of the frames' tickets is sealed under, among the workspace's secrets. */
const TICKET_KEY = "secret:5173e500-0000-4000-8000-000000000001";

const settings: ServerConfigDefinition[] = [{
  key: "sites.origin", version: 1, type: "url", label: "Origin of Sites",
  description: "The address Sites' pages are served from, apart from the workspace's own, such as https://sites.example.com, pointed at this server. Without it Sites keep drafts, and nothing is previewed or published.",
  scopes: [], effect: "restart",
}, {
  key: "sites.draftMegabytes", version: 1, type: "integer", label: "Largest draft",
  description: "The most a Site's draft holds, in megabytes, whoever sends it. Pictures, video and audio are kept in Drive. 10 MB by default, the owner's choice in the requirements (SITE-13).",
  default: 10, minimum: 1, maximum: 1024, scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: "sites.draftFiles", version: 1, type: "integer", label: "Most files in a draft",
  description: "The most files a Site's draft holds. 500 by default (SITE-13).",
  default: 500, minimum: 1, maximum: 10_000, scopes: ["organization"], narrows: true, effect: "live",
}, {
  key: "sites.home.landing", version: 1, type: "boolean", label: "Land on the company home",
  description: "Whether people in the company home's audience start on it after signing in. Off, they start where they did before, and the company home stays in the launcher and at /company.",
  default: true, scopes: ["organization"], effect: "live",
}, {
  key: "sites.programsPublish", version: 1, type: "boolean", label: "Programs may publish Sites",
  description: "Whether an app acting for a person, over MCP or the command line, may publish and restore a Site's releases, for a person who may. Off, programs submit drafts and ask for previews, and people publish from the Sites page.",
  default: false, scopes: ["organization"], effect: "live",
}];

export const sites: ServerModule = {
  manifest: {
    id: "sites", version: "0.1.0", platform: PLATFORM_API,
    requires: [SITES_REPOSITORY, DOCUMENTS, AUTHORIZATION, CONFIGURATION, SECRETS], optional: [EVENTS, MEMBERSHIPS, BINDING_PROVIDER, CAPABILITIES],
    configuration: settings, events: [...siteEvents, homeEvent],
  },
  async start(context, services) {
    const repository = services.get(SITES_REPOSITORY);
    const documents = services.get(DOCUMENTS);
    const authorization = services.get(AUTHORIZATION);
    const configuration = services.get(CONFIGURATION);
    const secrets = services.get(SECRETS);
    const events = services.find(EVENTS);
    const given = await configuration.value<string>("sites.origin");
    const origin = originOf(given);
    if (given && !origin) throw new SettingError(`WORKSPACE_SITES_ORIGIN=${given} is not an http or https address.`);
    if (origin && context.config.url && originOf(context.config.url) === origin) {
      throw new SettingError("WORKSPACE_SITES_ORIGIN is the workspace's own origin. Sites are served from an origin apart from it, such as https://sites.example.com.");
    }
    // The key is read when the first frame is made: one kept sealed, shared by every server of the deployment.
    let keyed: Promise<Tickets> | undefined;
    const tickets = () => keyed ??= (async () => {
      let key = await secrets.read(TICKET_KEY);
      if (!key) {
        await secrets.write(newTicketKey(), TICKET_KEY);
        key = await secrets.read(TICKET_KEY);
      }
      if (!key) throw new WorkspaceError("internal", "The key of Sites' frames could not be kept.");
      return makeTickets(Buffer.from(key, "base64"));
    })().catch((error: unknown) => { keyed = undefined; throw error; });

    // A Site deleted for good in Drive takes its source along; its address becomes free.
    events?.subscribe({
      name: "sites.forget", types: ["files.file.deleted"],
      async handle(event) {
        const { ids = [] } = (event.data ?? {}) as { ids?: string[] };
        for (const id of ids) {
          if (!await repository.project(event.workspace, id)) continue;
          await repository.removeProject(event.workspace, id);
          await authorization.forget(event.workspace, PUBLISHED_SITE, [id]);
        }
      },
    });
    const access = siteAccess(documents, authorization, repository);
    const drafts = makeDrafts({ repository, events });
    const provider = services.find(BINDING_PROVIDER);
    const bindings = siteBindings({ repository, documents, provider, access, events, memberships: services.find(MEMBERSHIPS) });
    const home = companyHome({
      repository, documents, authorization, access, drafts, events, capabilities: () => services.find(CAPABILITIES),
      landing: async (caller) => await configuration.value<boolean>("sites.home.landing", placesOf(caller.workspace)) ?? true,
    });
    serveOrigin({ context, repository, drafts, access, tickets, memberships: services.find(MEMBERSHIPS), origin: async () => origin, home: home.get });
    const capabilities = siteCapabilities({
      repository, drafts, access, documents, authorization, events, workspaceUrl: context.config.url,
      async limits(caller) {
        const at = placesOf(caller.workspace);
        return {
          bytes: (await configuration.value<number>("sites.draftMegabytes", at) ?? 10) * 1024 * 1024,
          files: await configuration.value<number>("sites.draftFiles", at) ?? 500,
        };
      },
      programsPublish: async (caller) => await configuration.value<boolean>("sites.programsPublish", placesOf(caller.workspace)) ?? false,
      bindings: bindingHook(bindings),
      repairs: async (caller, site) => (await bindings.states(caller, site)).filter((entry) => entry.state === "broken").map((entry) => `${entry.name} (${entry.reason})`),
    });
    return {
      capabilities: [...capabilities, ...bindingCapabilities(bindings, provider), ...home.capabilities],
      status: () => ({ origin: origin ?? null }),
      notes: () => origin ? [] : ["Sites: set WORKSPACE_SITES_ORIGIN to an origin apart from the workspace's, pointed at this server, to preview and publish Sites."],
    };
  },
};
