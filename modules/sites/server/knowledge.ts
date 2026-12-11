import type { ExecutionContext } from "@open-workspace/core/context";
import { textOfHtml } from "@open-workspace/core/html-text";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { IndexedSource, NativeKnowledgeHit, NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import { needsProductGrant, productPage, productPassages, productRead, productResources, productRevisions, productSnapshot } from "@open-workspace/server-core/knowledge-query";
import { isPage, PUBLISHED_SITE, SITE_KIND, sitesAddresses } from "@open-workspace/sites-contracts";
import { siteRef, type SiteAccessService } from "./access.ts";
import type { Drafts } from "./drafts.ts";
import type { SitesRepository } from "./repository.ts";

export function siteKnowledge(registry: CapabilityRegistry, repository: SitesRepository, access: SiteAccessService, drafts: Drafts,
  authorization: Authorization, enabled: (workspace: string) => Promise<boolean>): IndexedSource {
  const drive = (workspace: string, id: string) => ({ workspace, type: "drive.file", id });
  const protectedSite = async (workspace: string, id: string) => !!(await authorization.protectedPlaces?.(workspace, drive(workspace, id)))?.length;
  async function visible(context: ExecutionContext, id: string) {
    return (await access.of(context, id))?.canView && !await protectedSite(context.workspace, id);
  }
  async function published(context: ExecutionContext, id: string, wanted?: string) {
    const project = await productRead<{ published?: { id: string } }>(registry, context, "sites.project.get", { site: id });
    if (!project?.published || !await visible(context, id)) return [];
    const hits = await pages(context, id, project.published.id, wanted);
    return await visible(context, id) ? hits : [];
  }
  async function pages(context: Pick<ExecutionContext, "workspace" | "localization">, id: string, publication: string, wanted?: string) {
    const release = await repository.release(context.workspace, publication);
    const version = release && await repository.version(context.workspace, id, release.version);
    if (!release || !version) return [];
    const hits: NativeKnowledgeHit[] = [];
    for (const file of version.files) {
      if (!isPage(file.path) || file.driveFile || (wanted && file.path !== wanted)) continue;
      const found = await drafts.read(context.workspace, version.files, file.path);
      if (!found) continue;
      const text = textOfHtml(found.bytes.toString("utf8"));
      hits.push(...productPassages({ context, type: PUBLISHED_SITE, id, revision: release.id, at: release.publishedAt, places: [{ type: PUBLISHED_SITE, id }],
        href: sitesAddresses.view(encodeURIComponent(id), file.path.split("/").map(encodeURIComponent).join("/")),
        people: [release.publishedBy.id], prefix: file.path, fields: [["body", text]] }));
    }
    if ((await repository.project(context.workspace, id))?.release !== release.id) return [];
    return hits;
  }
  const original: NativeKnowledgeSource = {
    module: "sites", placeTypes: [PUBLISHED_SITE],
    async search(context, input) {
      if (input.place && (input.place.workspace !== context.workspace || input.place.type !== PUBLISHED_SITE)) return { hits: [] };
      const list = input.place ? [{ id: input.place.id }] : await productRead<{ id: string; published?: unknown }[]>(registry, context, "sites.project.list", {});
      const pageOut = productPage(context, PUBLISHED_SITE, input);
      for (const item of list ?? []) if (!("published" in item) || item.published) pageOut.add(await published(context, item.id));
      return pageOut.finish();
    },
    async get(context, resource, key) {
      if (resource.workspace !== context.workspace || resource.type !== PUBLISHED_SITE) return;
      let parts: unknown;
      try { parts = JSON.parse(key); } catch { return; }
      if (!Array.isArray(parts) || typeof parts[0] !== "string") return;
      return (await published(context, resource.id, parts[0])).find(hit => hit.key === key);
    },
  };
  authorization.registerSearchTokens?.(PUBLISHED_SITE, async ({ workspace, id }) => authorization.indexTokensFor?.(drive(workspace, id)));
  return {
    module: "sites", original,
    events: ["sites.release.published", "sites.release.restored", "sites.release.unpublished", "files.file.changed", "files.file.deleted", "authorization.protection.changed"],
    existing: productResources(PUBLISHED_SITE, repository.listForIndex),
    async affected(event) {
      if (event.type.startsWith("sites.")) return event.subject ? [siteRef(event.workspace, event.subject)] : [];
      const data = event.data as { id?: string; kind?: string; fields?: string[]; type?: string; resource?: string };
      if (data.id && data.kind === SITE_KIND && data.fields?.some(key => key === "parentId" || key === "trashedAt")) return [siteRef(event.workspace, data.id)];
      if (data.type === "drive.file" && data.resource && await repository.project(event.workspace, data.resource)) return [siteRef(event.workspace, data.resource)];
      return [];
    },
    affectedPlaces(event) {
      const data = event.data as { ids?: string[] };
      return event.type === "files.file.deleted" ? (data.ids ?? []).map(id => drive(event.workspace, id)) : [];
    },
    async read(resource) {
      if (resource.type !== PUBLISHED_SITE || resource.source) return;
      const { workspace, id } = resource;
      const release = (await repository.project(workspace, id))?.release;
      if (!release || !await access.entryOf(workspace, id) || await protectedSite(workspace, id)) return;
      const snapshot = productSnapshot(resource, await pages(resource, id, release));
      snapshot?.places.push(drive(workspace, id));
      return snapshot;
    },
    readableRevisions: productRevisions(PUBLISHED_SITE, enabled, async (context, { source, id }, mode) => {
      if (source || !await visible(context, id)) return;
      if (needsProductGrant(context) && !await registry.admitRead("sites.project.get", { site: id }, context, mode)) return;
      return (await repository.project(context.workspace, id))?.release ?? undefined;
    }),
  };
}
