import type { ExecutionContext } from "@open-workspace/core/context";
import { textOfHtml } from "@open-workspace/core/html-text";
import type { Authorization } from "@open-workspace/server-core/authorization";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { NativeKnowledgeHit, NativeKnowledgeSource } from "@open-workspace/server-core/knowledge";
import { productPage, productPassages, productRead } from "@open-workspace/server-core/knowledge-query";
import { isPage, PUBLISHED_SITE, sitesAddresses } from "@open-workspace/sites-contracts";
import type { SiteAccessService } from "./access.ts";
import type { Drafts } from "./drafts.ts";
import type { SitesRepository } from "./repository.ts";

export function siteKnowledge(registry: CapabilityRegistry, repository: SitesRepository, access: SiteAccessService, drafts: Drafts, authorization: Authorization): NativeKnowledgeSource {
  async function visible(context: ExecutionContext, id: string) {
    return (await access.of(context, id))?.canView && !(await authorization.protectedPlaces?.(context.workspace, { workspace: context.workspace, type: "drive.file", id }))?.length;
  }
  async function published(context: ExecutionContext, id: string, wanted?: string) {
    const check = await registry.check("sites.project.get", { site: id }, context);
    if (check.refusal || !await access.entryOf(context.workspace, id) || !await visible(context, id)) return [];
    const project = await repository.project(context.workspace, id);
    if (!project?.release) return [];
    const release = await repository.release(context.workspace, project.release);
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
    if ((await repository.project(context.workspace, id))?.release !== release.id || !await visible(context, id)) return [];
    return hits;
  }
  return {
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
}
