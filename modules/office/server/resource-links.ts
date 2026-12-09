import { sanitizeResolvedCard, type ResolvedCard, type ResourceLinkDeclaration } from "@open-workspace/core/resource-links";
import type { ResourceLinkModuleResolver, ResourceLinkResolveItem, ResourceLinks } from "@open-workspace/server-core/resource-links";

/*
 * Office resource link declarations and resolver (LK1; CHAT-129, CHAT-135).
 *
 * Declares deep-link patterns carrying Sheet ranges (`?range=`), Slide targets (`?slide=`), and Doc headings
 * (`?heading=`). Resolution delegates in one batch per caller to Drive's `drive.file` resolver through
 * `RESOURCE_LINKS` so Office never imports Drive directly, preserves `target`, and fails closed to
 * `state: "restricted"` when Drive is absent or denies access.
 */

export const officeResourceLinks: ResourceLinkDeclaration = {
  module: "office",
  patterns: [
    "#/sheets/:file?range=:range",
    "#/sheets/:file",
    "#/slides/:file?slide=:slide",
    "#/slides/:file",
    "#/docs/:file?heading=:heading",
    "#/docs/:file",
    "#/file/:file?range=:range",
    "#/file/:file?slide=:slide",
    "#/file/:file?heading=:heading",
  ],
  types: ["office.link"],
};

export interface OfficeResourceLinkResolverOptions {
  resourceLinks: ResourceLinks;
}

function restrictedCard(item: ResourceLinkResolveItem): ResolvedCard {
  return sanitizeResolvedCard({
    ref: item.ref,
    ...(item.target ? { target: item.target } : {}),
    ...(item.url ? { url: item.url } : {}),
    state: "restricted",
  });
}

export function officeResourceLinkResolver({ resourceLinks }: OfficeResourceLinkResolverOptions): ResourceLinkModuleResolver {
  return {
    declaration: officeResourceLinks,
    async resolve(context, items): Promise<readonly ResolvedCard[]> {
      if (!items.length) return [];

      const output = new Array<ResolvedCard>(items.length);
      const delegated: { index: number; item: ResourceLinkResolveItem }[] = [];

      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        if (item.ref.workspace && item.ref.workspace !== context.workspace) {
          output[i] = restrictedCard(item);
          continue;
        }
        delegated.push({ index: i, item });
      }

      if (delegated.length) {
        const cards = await resourceLinks.resolve(
          context,
          delegated.map(({ item }) => ({
            ref: { workspace: context.workspace, type: "drive.file", id: item.ref.id },
            ...(item.target ? { target: item.target } : {}),
            ...(item.url ? { url: item.url } : {}),
          })),
        );
        for (let k = 0; k < delegated.length; k++) {
          const { index, item } = delegated[k]!;
          const card = cards[k];
          output[index] = card
            ? sanitizeResolvedCard({
              ...card,
              ref: item.ref,
              ...(item.target ? { target: item.target } : {}),
              ...(item.url ? { url: item.url } : {}),
            })
            : restrictedCard(item);
        }
      }

      return output;
    },
  };
}
