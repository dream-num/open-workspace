import type { ExecutionContext } from "@open-workspace/core/context";
import type {
  ResolvedCard,
  ResolvedCardReader,
  ResourceLinkDeclaration,
} from "@open-workspace/core/resource-links";
import { PUBLISHED_SITE } from "@open-workspace/sites-contracts";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type {
  ResourceLinkModuleResolver,
  ResourceLinkResolveItem,
} from "@open-workspace/server-core/resource-links";
import type { SiteAccessService } from "./access.ts";
import type { SitesRepository } from "./repository.ts";

/*
 * Sites workspace resource links and per-reader card resolver (LK2; CHAT-129).
 *
 * Matches Sites' published, preview, and direct routes (`#/sites/view/:site`, `#/sites/view/:site/:page`,
 * `#/sites/preview/:site/:version`, `/s/:site`, `#/sites/:site`, `#/sites/:site/:page`) and resolves each item
 * through Sites' audience and authorization rules (`access.of` + `access.entryOf`). Unauthorized, missing,
 * trashed, or cross-organization references resolve strictly to `{ ref, state: "restricted" }`.
 */

export const sitesResourceLinks: ResourceLinkDeclaration = {
  module: "sites",
  patterns: [
    "#/sites/view/:site/:page",
    "#/sites/view/:site",
    "#/sites/preview/:site/:version",
    "/s/:site",
    "#/sites/:site/:page",
    "#/sites/:site",
  ],
  types: [PUBLISHED_SITE, "sites.page"],
  patternTypes: {
    "#/sites/view/:site/:page": "sites.page",
    "#/sites/view/:site": PUBLISHED_SITE,
    "#/sites/preview/:site/:version": PUBLISHED_SITE,
    "/s/:site": PUBLISHED_SITE,
    "#/sites/:site/:page": "sites.page",
    "#/sites/:site": PUBLISHED_SITE,
  },
  idParam: "site",
};

function restrictedOf(item: ResourceLinkResolveItem): ResolvedCard {
  return {
    ref: item.ref,
    ...(item.target ? { target: item.target } : {}),
    ...(item.url ? { url: item.url } : {}),
    state: "restricted",
  };
}

export function sitesResourceLinkResolver(options: {
  repository: SitesRepository;
  access: SiteAccessService;
  memberships?: Memberships;
}): ResourceLinkModuleResolver {
  const { repository, access, memberships } = options;

  return {
    declaration: sitesResourceLinks,
    async resolve(context: ExecutionContext, items: readonly ResourceLinkResolveItem[]): Promise<readonly ResolvedCard[]> {
      const results: ResolvedCard[] = [];
      for (const item of items) {
        if (item.ref.type !== PUBLISHED_SITE && item.ref.type !== "sites.page") {
          results.push(restrictedOf(item));
          continue;
        }
        if (item.ref.workspace && item.ref.workspace !== context.workspace) {
          results.push(restrictedOf(item));
          continue;
        }

        let project = await repository.project(context.workspace, item.ref.id);
        let siteId = item.ref.id;
        let entry = await access.entryOf(context.workspace, siteId);
        if (!entry && !project) {
          project = await repository.projectAt(context.workspace, item.ref.id);
          if (project) {
            siteId = project.id;
            entry = await access.entryOf(context.workspace, siteId);
          }
        }
        if (!entry) {
          results.push(restrictedOf(item));
          continue;
        }

        const perms = await access.of(context, siteId).catch(() => undefined);
        if (!perms) {
          results.push(restrictedOf(item));
          continue;
        }
        // Preview links require draft edit or publish permission, matching `access.preview`.
        if (item.target?.params?.version && !perms.canEdit && !perms.canPublish) {
          results.push(restrictedOf(item));
          continue;
        }

        const ownerId = entry.accessOwner ?? entry.owner ?? project?.createdBy.id ?? "unknown";
        const ownerPerson = (await memberships?.people(context.workspace, [ownerId]).catch(() => []))?.[0];
        const ownerName = ownerPerson?.name ?? (project?.createdBy.id === ownerId ? project.createdBy.name : undefined) ?? ownerId;
        const reader: ResolvedCardReader = {
          role: perms.canManage ? "manager" : (perms.canEdit || perms.canPublish) ? "editor" : "viewer",
          canShare: perms.canShare,
          canManage: perms.canManage,
        };
        const page = item.target?.params?.page;

        results.push({
          ref: item.ref,
          ...(item.target ? { target: item.target } : {}),
          ...(item.url ? { url: item.url } : {}),
          state: "ok",
          kind: "site",
          name: entry.name,
          owner: {
            id: ownerId,
            name: ownerName,
            isCaller: ownerId === context.actor.id,
          },
          activity: {
            savedAt: Math.max(0, Math.floor(project?.updatedAt ?? entry.modifiedAt ?? entry.createdAt ?? 0)),
            ...(project?.updatedBy.name ? { lastEditorName: project.updatedBy.name } : {}),
          },
          reader,
          summarize: false,
          details: {
            siteId,
            published: Boolean(project?.release),
            ...(project?.address ? { address: project.address } : {}),
            ...(page ? { page } : {}),
            ...(project?.version ? { version: project.version } : {}),
          },
        });
      }
      return results;
    },
  };
}
