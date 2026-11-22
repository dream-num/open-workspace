import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, SettingError, type ServerModule } from "@open-workspace/server-core/module";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { siteAssets } from "./assets.ts";
import { siteAccess } from "./access.ts";
import { fromProgram, siteCapabilities, siteEvents } from "./capabilities.ts";
import { drafts as makeDrafts } from "./drafts.ts";
import { originOf, serveOrigin } from "./origin.ts";
import { SITES_REPOSITORY } from "./repository.ts";
import { tickets as makeTickets } from "./tickets.ts";

/*
 * Sites (docs/design/sites.md): pages a person or an agent writes as HTML, kept as a draft with versions, previewed by
 * those who edit or publish, published as releases at an address of the workspace, and served in a frame from an origin
 * of their own (S1). A Site is a Drive file, so that it is found, shared, moved and handed over as any file is; its source
 * is this module's. The draft changes through one capability whoever calls it, based on a version; programs submit
 * drafts and ask for previews, and publish only where the organization allows it.
 */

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
  key: "sites.programsPublish", version: 1, type: "boolean", label: "Programs may publish Sites",
  description: "Whether an app acting for a person, over MCP or the command line, may publish and restore a Site's releases, for a person who may. Off, programs submit drafts and ask for previews, and people publish from the Sites page.",
  default: false, scopes: ["organization"], effect: "live",
}];

export const sites: ServerModule = {
  manifest: {
    id: "sites", version: "0.1.0", platform: PLATFORM_API,
    requires: [SITES_REPOSITORY, DOCUMENTS, AUTHORIZATION, CONFIGURATION, BLOB_STORAGE], optional: [EVENTS, MEMBERSHIPS],
    configuration: settings, events: siteEvents,
  },
  async start(context, services) {
    const repository = services.get(SITES_REPOSITORY);
    const documents = services.get(DOCUMENTS);
    const authorization = services.get(AUTHORIZATION);
    const configuration = services.get(CONFIGURATION);
    const events = services.find(EVENTS);
    const given = await configuration.value<string>("sites.origin");
    const origin = originOf(given);
    if (given && !origin) throw new SettingError(`WORKSPACE_SITES_ORIGIN=${given} is not an http or https address.`);
    if (origin && context.config.url && new URL(context.config.url).hostname === new URL(origin).hostname) {
      throw new SettingError("WORKSPACE_SITES_ORIGIN is the workspace's own origin. Sites are served from an origin apart from it, such as https://sites.example.com.");
    }
    // Derive a separate encryption key for frame links on every node using the deployment's existing secret.
    const tokens = makeTickets(() => createHmac("sha256", secretKey(context.config.secretKey, join(context.config.data, "secret.key")))
      .update("open-workspace.sites.frame.v1").digest());
    const tickets = async () => tokens;

    const access = siteAccess(documents, authorization, repository);
    const assets = siteAssets(documents, authorization, services.get(BLOB_STORAGE).area("blobs"), repository);
    async function publishing(caller: ExecutionContext, site: string) {
      await access.publish(caller, site);
      if (!origin) throw new WorkspaceError("not_configured", "Set a separate Sites origin before publishing.");
      if (fromProgram(caller) && !await configuration.value<boolean>("sites.programsPublish", placesOf(caller.workspace))) {
        throw new WorkspaceError("forbidden", "Your organization lets programs submit drafts and ask for previews, not publish. Publish from the Sites page, or ask an administrator to let programs publish (Admin › Apps › Sites).");
      }
    }
    const drafts = makeDrafts({ repository, events, assets, async beforeWrite(caller, site, action, sources) {
      const check = async () => {
        if (action === "publish") await publishing(caller, site);
        else await access.edit(caller, site);
        for (const id of new Set(sources)) await assets.checkReadable(caller, id);
      };
      if (authorization.withTransactionReads) await authorization.withTransactionReads(check);
      else await check();
    } });
    serveOrigin({ context, repository, drafts, access, assets, tickets, memberships: services.find(MEMBERSHIPS), origin: async () => origin });
    const capabilities = siteCapabilities({
      repository, drafts, access, assets, documents, authorization, events, origin, workspaceUrl: context.config.url,
      async limits(caller) {
        const at = placesOf(caller.workspace);
        return {
          uploadBytes: (await configuration.value<number>("files.maxUploadMegabytes", at) ?? 1024) * 1024 * 1024,
          bytes: (await configuration.value<number>("sites.draftMegabytes", at) ?? 10) * 1024 * 1024,
          files: await configuration.value<number>("sites.draftFiles", at) ?? 500,
        };
      },
      publishing,
    });
    return {
      capabilities,
      status: () => ({ origin: origin ?? null }),
      notes: () => origin ? [] : ["Sites: set WORKSPACE_SITES_ORIGIN to an origin apart from the workspace's, pointed at this server, to preview and publish Sites."],
    };
  },
};
