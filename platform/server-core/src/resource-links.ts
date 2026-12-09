import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import {
  extractResourceLinks,
  matchResourceLink,
  sanitizeResolvedCard,
  type ParsedResourceLink,
  type ResolvedCard,
  type ResourceLinkDeclaration,
  type ResourceLinkTarget,
} from "@open-workspace/core/resource-links";
import { token } from "./module.ts";

/*
 * Platform registry for module-declared workspace resource links and per-reader card resolution (LK0; CHAT-129).
 *
 * Each module registers its URL patterns and resolver when starting. Consumers such as Chat call `parse`,
 * `extract`, and `resolve` through `RESOURCE_LINKS` without importing any other module. Cross-organization
 * references and unauthorized resources always resolve to `state: "restricted"` with all private metadata stripped.
 */

export interface ResourceLinkResolveItem {
  ref: ResourceRef;
  target?: ResourceLinkTarget;
  url?: string;
}

export interface ResourceLinkModuleResolver {
  declaration: ResourceLinkDeclaration;
  resolve(context: ExecutionContext, items: readonly ResourceLinkResolveItem[]): Promise<readonly ResolvedCard[]>;
}

export interface ResourceLinks {
  /** Registers a module's resource link patterns and batch per-reader resolver. */
  register(resolver: ResourceLinkModuleResolver): void;
  /** All registered declarations across loaded modules. */
  declarations(): readonly ResourceLinkDeclaration[];
  /** Pure match of a single URL against registered declarations for this deployment's public address. */
  parse(url: string, workspace?: string): ParsedResourceLink | undefined;
  /** Extracts up to `limit` (default 5) unique workspace links in order from text or markdown links. */
  extract(text: string, options?: { workspace?: string; limit?: number }): ParsedResourceLink[];
  /**
   * Resolves a batch of resource references for `context`'s caller, delegating each `<module>.<type>` group once
   * to its owning module. Unknown types, cross-organization references, and unreadable resources resolve strictly
   * to `{ ref, state: "restricted" }`.
   */
  resolve(context: ExecutionContext, refs: readonly (ResourceRef | ResourceLinkResolveItem)[]): Promise<ResolvedCard[]>;
}

function toResolveItem(entry: ResourceRef | ResourceLinkResolveItem): ResourceLinkResolveItem {
  return "ref" in entry ? entry : { ref: entry };
}

export function createResourceLinks(publicUrl: string): ResourceLinks {
  const registered: ResourceLinkModuleResolver[] = [];
  const byType = new Map<string, ResourceLinkModuleResolver>();
  const declarationsList: ResourceLinkDeclaration[] = [];

  return {
    register(resolver) {
      if (!resolver.declaration.patterns.length || !resolver.declaration.types.length) {
        throw new Error(`Resource link declaration for "${resolver.declaration.module}" must list at least one pattern and one type.`);
      }
      registered.push(resolver);
      declarationsList.push(resolver.declaration);
      for (const type of resolver.declaration.types) {
        if (!byType.has(type)) byType.set(type, resolver);
      }
    },
    declarations() {
      return declarationsList;
    },
    parse(url, workspace = "") {
      return matchResourceLink(url, publicUrl, declarationsList, workspace);
    },
    extract(text, options) {
      return extractResourceLinks(text, publicUrl, declarationsList, options);
    },
    async resolve(context, refs) {
      if (!refs.length) return [];
      const items = refs.map(toResolveItem);
      const output = new Array<ResolvedCard>(items.length);
      const groups = new Map<ResourceLinkModuleResolver, { index: number; item: ResourceLinkResolveItem }[]>();

      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        const ref: ResourceRef = item.ref.workspace
          ? item.ref
          : { ...item.ref, workspace: context.workspace };
        // Cross-organization references never leave the boundary; return restricted without querying any module.
        if (ref.workspace !== context.workspace) {
          output[i] = sanitizeResolvedCard({
            ref,
            ...(item.target ? { target: item.target } : {}),
            ...(item.url ? { url: item.url } : {}),
            state: "restricted",
          });
          continue;
        }
        const resolver = byType.get(ref.type);
        if (!resolver) {
          output[i] = sanitizeResolvedCard({
            ref,
            ...(item.target ? { target: item.target } : {}),
            ...(item.url ? { url: item.url } : {}),
            state: "restricted",
          });
          continue;
        }
        const bucket = groups.get(resolver) ?? [];
        bucket.push({ index: i, item: { ...item, ref } });
        groups.set(resolver, bucket);
      }

      await Promise.all([...groups.entries()].map(async ([resolver, entries]) => {
        let resolved: readonly ResolvedCard[];
        try {
          resolved = await resolver.resolve(context, entries.map((e) => e.item));
        } catch {
          resolved = [];
        }
        for (let k = 0; k < entries.length; k++) {
          const entry = entries[k]!;
          const card = resolved[k];
          output[entry.index] = card
            ? sanitizeResolvedCard({
              ...card,
              ref: entry.item.ref,
              ...(entry.item.target && !card.target ? { target: entry.item.target } : {}),
              ...(entry.item.url && !card.url ? { url: entry.item.url } : {}),
            })
            : sanitizeResolvedCard({
              ref: entry.item.ref,
              ...(entry.item.target ? { target: entry.item.target } : {}),
              ...(entry.item.url ? { url: entry.item.url } : {}),
              state: "restricted",
            });
        }
      }));

      return output;
    },
  };
}

/** Bound by the server host; modules register their resource links and resolvers when starting. */
export const RESOURCE_LINKS = token<ResourceLinks>("workspace.resource-links", "resource link parser and per-reader card resolver");
