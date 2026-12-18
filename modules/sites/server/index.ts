import { translateSettings } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { createHmac } from "node:crypto";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { COMPANY_HOME, COMPANY_HOME_PATH, HOME_LOGO_KILOBYTES, PUBLISHED_SITE } from "@open-workspace/sites-contracts";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { secretKey } from "@open-workspace/server-core/config/secrets";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { DOCUMENTS, IMAGE_RESULT, SITE_COVER_PAGES, SITE_TEMPLATES } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { PASSAGE_SOURCES } from "@open-workspace/server-core/knowledge";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, SettingError, type ServerModule } from "@open-workspace/server-core/module";
import { RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { AI_DISCLOSURE_PORT } from "@open-workspace/server-core/ai-disclosure";
import { siteAssets } from "./assets.ts";
import { siteAccess, siteRef } from "./access.ts";
import { bindingCapabilities, bindingEvents } from "./binding.capabilities.ts";
import { bindings as makeBindings } from "./bindings.ts";
import { fromProgram, siteCapabilities, siteEvents } from "./capabilities.ts";
import { drafts as makeDrafts } from "./drafts.ts";
import { homeCapabilities, homeEvents } from "./home.ts";
import { siteKnowledge } from "./knowledge.ts";
import { sharedSiteTemplates } from "./library.ts";
import { siteCoverPages } from "./cover.ts";
import { originOf, serveOrigin } from "./origin.ts";
import { SITES_REPOSITORY } from "./repository.ts";
import { sitesResourceLinkResolver, sitesResourceLinks } from "./resource-links.ts";
import { tickets as makeTickets } from "./tickets.ts";
import settingsZhCN from "./settings.zh-CN.ts";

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
}, {
  key: "sites.publicPublishing", version: 1, type: "boolean", label: "Allow public anonymous Sites",
  description: "Whether Site owners and managers may publish Sites publicly for anonymous visitors without signing in. Off by default; private spreadsheet bindings are never exposed to anonymous visitors.",
  default: false, scopes: ["organization"], effect: "live",
}, {
  key: "sites.home.landing", version: 1, type: "boolean", label: "Start on the company home",
  description: "Whether the people in the company home's audience start on it after signing in. Off, they start where they did before, and the company home stays in the launcher and at its address (SITE-12).",
  default: true, scopes: ["organization"], effect: "live",
}, {
  key: "sites.home.logoKilobytes", version: 1, type: "integer", label: "Largest company home logo",
  description: "The largest image the company home's logo may be, in kilobytes. It is sent with the header to everyone who opens the company home. 256 KB by default, the module's own number: Google publishes none for a Sites logo.",
  default: HOME_LOGO_KILOBYTES, minimum: 1, maximum: 2048, scopes: ["organization"], narrows: true, effect: "live",
}];

export const sites: ServerModule = {
  manifest: {
    id: "sites", version: "0.1.0", platform: PLATFORM_API,
    provides: [SITE_COVER_PAGES, SITE_TEMPLATES], requires: [SITES_REPOSITORY, DOCUMENTS, AUTHORIZATION, CONFIGURATION, BLOB_STORAGE], optional: [{ ...IMAGE_RESULT, lookup: "on-use" }, PASSAGE_SOURCES, EVENTS, MEMBERSHIPS, CAPABILITIES, AUDIT_LOG, SERVER_SKILLS, REGION_POLICY, RESOURCE_LINKS, { ...AI_DISCLOSURE_PORT, lookup: "on-use" }],
    resourceLinks: [sitesResourceLinks],
    configuration: translateSettings(settings, { "zh-CN": settingsZhCN }), events: [...siteEvents, ...bindingEvents, ...homeEvents],
    privileges: [
      {
        id: "sites.home.manage",
        name: "Company Home & Sites governance",
        description: "Configures Company Home designation, audience, navigation, publishers, and Sites settings.",
        acts: ["read", "edit", "share", "transfer_ownership", "manage_access"],
        resourceKinds: ["sites.home"],
        settingPrefixes: ["sites."],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      {
        resourceKind: "sites.site",
        label: "Site",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Views published releases (governed by publication audience) or shared drafts." },
          { role: "commenter", coreRole: "commenter", description: "Reviews and proposes changes on a Site draft." },
          { role: "editor", coreRole: "editor", description: "Edits drafts, previews changes, and publishes releases." },
          { role: "manager", coreRole: "manager", description: "Manages Site access, publication audience, settings, and ownership." },
        ],
        notes: "Publication audience controls who may view published Site releases separately from draft editing grants.",
      },
      { resourceKind: "sites.binding", label: "Site spreadsheet binding", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "sites.proposal", label: "Site change proposal", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "commenter", coreRole: "commenter" }, { role: "editor", coreRole: "editor" }] },
      { resourceKind: "sites.home", label: "Company Home site", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
    ],
  },
  async start(context, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("sites", new URL("../skills/", import.meta.url));
    const region = services.find(REGION_POLICY);
    region?.declareProviders("sites", async () => [{
      id: "sites.content",
      name: "Sites drafts, blobs and published releases store",
      kind: "storage",
      region: region.homeRegion?.() ?? "local-primary",
      stores: true,
      processes: false,
      private: true,
    }]);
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
    const siteKey = (purpose: string) => createHmac("sha256", secretKey(context.config.secretKey, join(context.config.data, "secret.key")))
      .update(purpose).digest();
    const tokens = makeTickets(() => siteKey("open-workspace.sites.frame.v1"));
    const tickets = async () => tokens;

    const access = siteAccess(documents, authorization, repository);
    services.find(RESOURCE_LINKS)?.register(sitesResourceLinkResolver({
      repository,
      access,
      memberships: services.find(MEMBERSHIPS),
    }));
    const assets = siteAssets(documents, authorization, services.get(BLOB_STORAGE).area("blobs"), repository, async (context, id) => {
      const images = services.find(IMAGE_RESULT);
      if (!images) throw new WorkspaceError("not_configured", "The image renderer is unavailable.");
      return images.png(context, id);
    });
    async function publishing(caller: ExecutionContext, site: string) {
      await access.publish(caller, site);
      if (!origin) throw new WorkspaceError("not_configured", "Set a separate Sites origin before publishing.");
      if (fromProgram(caller) && !await configuration.value<boolean>("sites.programsPublish", placesOf(caller.workspace))) {
        throw new WorkspaceError("forbidden", "Your organization lets programs submit drafts and ask for previews, not publish. Publish from the Sites page, or ask an administrator to let programs publish (Admin › Apps › Sites).");
      }
    }
    const getAiDisclosure = () => services.find(AI_DISCLOSURE_PORT);
    const drafts = makeDrafts({ repository, events, assets, aiDisclosure: getAiDisclosure, async beforeWrite(caller, site, action, sources) {
      const check = async () => {
        if (action === "publish") await publishing(caller, site);
        else await access.edit(caller, site);
        for (const id of new Set(sources)) await assets.checkReadable(caller, id);
      };
      if (authorization.withTransactionReads) await authorization.withTransactionReads(check);
      else await check();
    } });
    const limits = async (caller: ExecutionContext) => {
      const at = placesOf(caller.workspace);
      return {
        uploadBytes: (await configuration.value<number>("files.maxUploadMegabytes", at) ?? 1024) * 1024 * 1024,
        bytes: (await configuration.value<number>("sites.draftMegabytes", at) ?? 10) * 1024 * 1024,
        files: await configuration.value<number>("sites.draftFiles", at) ?? 500,
      };
    };
    // Bound to sheets (S2): the spreadsheet is reached through the catalog's pipeline, as whoever is looking.
    const registry = services.find(CAPABILITIES);
    if (registry && origin) services.find(PASSAGE_SOURCES)?.register(PUBLISHED_SITE, siteKnowledge(registry, repository, access, drafts, authorization,
      workspace => context.isOn(workspace, { fresh: true })));
    const publicPublishingAllowed = async (workspace: string) =>
      await configuration.value<boolean>("sites.publicPublishing", placesOf(workspace)) ?? false;
    const bindings = makeBindings({ repository, drafts, access, documents, registry, memberships: services.find(MEMBERSHIPS), events, limits });
    const served = serveOrigin({ context, repository, drafts, access, assets, tickets, memberships: services.find(MEMBERSHIPS), origin: async () => origin, bindings, registry, publicPublishingAllowed, aiDisclosure: getAiDisclosure });
    authorization.registerPublications?.(async workspace =>
      (await served.publicSites(workspace)).map(site => ({
        ...site, type: PUBLISHED_SITE, action: "view", related: { type: "drive.file", id: site.id },
      })));
    services.provide(SITE_COVER_PAGES, siteCoverPages(repository, access, workspace => context.isOn(workspace)));
    services.provide(SITE_TEMPLATES, sharedSiteTemplates({
      repository, access, documents, drafts, limits, events, enabled: workspace => context.isOn(workspace, { fresh: true }),
    }));
    const capabilities = siteCapabilities({
      repository, drafts, bindings, registry, access, assets, documents, authorization, events, origin, workspaceUrl: context.config.url,
      signPublication: material => createHmac("sha256", siteKey("open-workspace.sites.publication.v1")).update(material).digest("hex"),
      limits,
      publishing,
      publicPublishingAllowed,
      // A release of the company home is recorded as one, with who published or restored it (SITE-12): the pipeline's
      // own record names the capability and the person, and not which Site.
      async released(caller, site, action) {
        const audit = services.find(AUDIT_LOG);
        if (!audit || (await repository.home(caller.workspace))?.site !== site) return;
        await audit.add({
          id: randomUUID(), workspace: caller.workspace, at: Date.now(), actor: caller.actor, channel: caller.channel, capability: `sites.home.${action}`, outcome: "done",
          requestId: caller.requestId, ...(caller.delegation ? { delegation: caller.delegation } : {}), operation: { service: "sites", resource: siteRef(caller.workspace, site) },
        }).catch(() => undefined);
      },
    });
    const home = homeCapabilities({
      repository, access, documents, authorization, events, registry, workspaceUrl: context.config.url,
      landing: async (caller) => await configuration.value<boolean>("sites.home.landing", placesOf(caller.workspace)) ?? true,
      logoBytes: async (caller) => (await configuration.value<number>("sites.home.logoKilobytes", placesOf(caller.workspace)) ?? HOME_LOGO_KILOBYTES) * 1024,
    });
    // The company home's address is the workspace's own and stays whichever Site is designated: it leads to the page,
    // which signs the person in first.
    context.app.get(COMPANY_HOME_PATH, { schema: { summary: "The address of the organization's company home", tags: ["sites"] } }, async (request, reply) => {
      if (await served.onSiteOrigin(request)) return reply.code(404).send({ message: "Not found." });
      return reply.redirect(`/${COMPANY_HOME}`, 302);
    });
    return {
      capabilities: [...capabilities, ...bindingCapabilities({ bindings, workspaceUrl: context.config.url }), ...home],
      status: () => ({ origin: origin ?? null }),
      notes: () => origin ? [] : ["Sites: set WORKSPACE_SITES_ORIGIN to an origin apart from the workspace's, pointed at this server, to preview and publish Sites."],
    };
  },
};
