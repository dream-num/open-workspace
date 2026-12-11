import type { ExecutionContext } from "@open-workspace/core/context";
import { isWorkspaceError, WorkspaceError } from "@open-workspace/core/errors";
import type { KnowledgeSearchInput, PassageAnchor, PassageSnapshot } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { decodeCursor, encodeCursor, sortContext } from "@open-workspace/intl/paging";
import { contentLanguage, searchQuery, searchRules, type SearchQuery } from "@open-workspace/intl/search";
import { agentCall } from "./agents.ts";
import type { CapabilityRegistry } from "./capabilities.ts";
import type { AccountAddresses, Memberships } from "./memberships.ts";
import type { IndexedSource, NativeKnowledgeHit } from "./knowledge.ts";

const sharedReaders = new WeakSet<ExecutionContext>();

/** The shared-room port supplies this exact synthetic reader and checks its named service, cards and current audience. */
export function sharedSpaceReader(context: ExecutionContext) {
  if (context.actor.kind !== "service" || context.delegation) throw new Error("Shared source reading requires the space's service account.");
  const reader = { ...context };
  sharedReaders.add(reader);
  return reader;
}

/** Public service calls and organization Flow steps need the product grant even when they carry no OAuth delegation. */
export function needsProductGrant(context: ExecutionContext) {
  return agentCall(context) && !sharedReaders.has(context);
}

/** Use the product's normal capability, including the caller's program grant, scope and current resource access. */
export async function productRead<T>(registry: CapabilityRegistry, context: ExecutionContext, capability: string, input: Record<string, unknown>): Promise<T | undefined> {
  try {
    return await registry.execute(capability, input, context) as T;
  } catch (error) {
    if (isWorkspaceError(error) && ["not_found", "forbidden", "unauthenticated", "not_enabled", "not_configured"].includes(error.code)) return;
    throw error;
  }
}

/** Resolve only verified addresses belonging to current members. An address by itself remains searchable. */
export async function peopleAtAddresses(workspace: string, addresses: string[], verified?: AccountAddresses, members?: Memberships) {
  const emails = [...new Set(addresses.map(address => address.trim().toLowerCase()).filter(Boolean))];
  if (!verified || !members) return emails;
  const accounts = await verified.accountsOf(emails);
  const ids = new Set([...accounts.values()].flat());
  const people = [...emails];
  for (const id of ids) if ((await members.of(id)).some(membership => membership.id === workspace)) people.push(id);
  return people;
}

export function searchCursor(context: ExecutionContext, type: string, input: KnowledgeSearchInput) {
  return sortContext({ actor: context.actor.id, workspace: context.workspace, type, query: input.query, person: input.person ?? "",
    from: input.from ?? "", to: input.to ?? "", field: input.field ?? "", place: JSON.stringify(input.place ?? null) });
}

/** Keep product search aliases such as English "resume" for "résumé" without changing the quoted text. */
export function productIndexWords(words: string[], language: string) {
  const rules = searchRules(language);
  return words.flatMap(word => {
    const alias = rules.fold(word);
    return alias && alias !== word ? [word, alias] : [word];
  });
}

export function productMatcher(input: KnowledgeSearchInput) {
  const person = input.person?.trim().toLowerCase();
  const phrase = searchQuery(input.query);
  return (hit: NativeKnowledgeHit) => {
    if (person && !hit.people?.some(p => p.toLowerCase() === person)) return false;
    if ((input.from !== undefined || input.to !== undefined) && (!hit.updatedAt || hit.updatedAt < (input.from ?? -Infinity) || hit.updatedAt >= (input.to ?? Infinity))) return false;
    if (input.field && (hit.field ?? "body") !== input.field) return false;
    return matchesText(phrase, hit.text, hit.language, hit.field);
  };
}

function matchesText(phrase: SearchQuery, text: string, language: string, field = "body") {
  return !phrase.empty && !!phrase.match([{ field, original: text, language, terms: searchRules(language).terms(text) }]);
}

/** Check source-owned text before opening candidates, using the same chunks, language and matching as the final hits. */
export function productTextMatcher(context: ExecutionContext, query: string) {
  const phrase = searchQuery(query);
  return (value: string | undefined) => {
    for (const { part } of fragments(value)) {
      if (matchesText(phrase, part, contentLanguage(part, context.localization?.uiLocale ?? "en-US"))) return true;
    }
    return false;
  };
}

/** Pages a product's own already-authorized listing, using a stable coordinate when an earlier result disappears. */
export function productPage(context: ExecutionContext, type: string, input: KnowledgeSearchInput) {
  const order = searchCursor(context, type, input), limit = input.limit ?? 20;
  const matches = productMatcher(input);
  const coordinate = (hit: NativeKnowledgeHit) => JSON.stringify([hit.resource.id, hit.key]);
  let after = "";
  let afterIdJson: string | undefined;
  if (input.cursor) {
    const parts = decodeCursor(order, input.cursor);
    if (parts.length !== 1 || typeof parts[0] !== "string") throw new WorkspaceError("invalid_input", "Use the cursor returned by this product search.");
    after = parts[0];
    try {
      const parsed: unknown = JSON.parse(after);
      if (Array.isArray(parsed) && typeof parsed[0] === "string") afterIdJson = JSON.stringify(parsed[0]);
    } catch { /* Non-JSON cursor keeps full scan fallback. */ }
  }
  // A broad query can match hundreds of published pages or speech segments. Keep only this page and its lookahead.
  const selected: { position: string; hit: NativeKnowledgeHit }[] = [];
  function add(hits: Iterable<NativeKnowledgeHit>) {
    for (const hit of hits) {
      const position = coordinate(hit);
      if (position <= after || (selected.length > limit && position >= selected[limit].position) || !matches(hit)) continue;
      const i = selected.findIndex(entry => entry.position >= position);
      if (i >= 0 && selected[i].position === position) continue;
      selected.splice(i === -1 ? selected.length : i, 0, { position, hit });
      if (selected.length > limit + 1) selected.pop();
    }
  }
  function finish() {
    const hits = selected.slice(0, limit).map(entry => entry.hit);
    return { hits, ...(selected.length > limit && { nextCursor: encodeCursor(order, [selected[limit - 1].position]) }) };
  }
  /** True when `resourceId` (and every id sorting after it by `JSON.stringify(id)`) cannot enter the current page or lookahead. */
  function isPastPage(resourceId: string) {
    return selected.length > limit && JSON.stringify(resourceId) > JSON.stringify(selected[limit].hit.resource.id);
  }
  /** True when `resourceId` (with every possible key) strictly precedes the active cursor's resource id. */
  function isBeforeCursor(resourceId: string) {
    return afterIdJson !== undefined && JSON.stringify(resourceId) < afterIdJson;
  }
  return { add, matches, finish, isPastPage, isBeforeCursor };
}

function* fragments(value?: string) {
  const text = value?.trim() ?? "";
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + 1600);
    if (end < text.length) {
      // Prefer a whole word; a long unbroken sequence still advances. Never split a surrogate pair.
      const boundary = text.slice(start + 1280, end).search(/\s+\S*$/u);
      if (boundary >= 0) end = start + 1280 + boundary + 1;
      if (text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
    }
    yield { start, part: text.slice(start, end) };
    start = end;
  }
}

export type ProductPassageAnchor =
  | PassageAnchor
  | ((fragment: { field: string; start: number; text: string }) => PassageAnchor);

export type ProductPassageField =
  | readonly [field: string, value: string | undefined]
  | readonly [field: string, value: string | undefined, anchor: ProductPassageAnchor];

/** Reconstruct exactly the same source fragment when a citation is opened, without storing private product text. */
export function productPassages(options: {
  context: Pick<ExecutionContext, "workspace" | "localization">; type: string; id: string; revision: string; at?: number; href?: string;
  anchor?: ProductPassageAnchor;
  places: { type: string; id: string }[]; people: string[]; fields: readonly ProductPassageField[]; prefix?: string; language?: string;
}): NativeKnowledgeHit[] {
  const hits: NativeKnowledgeHit[] = [];
  for (const [field, value, fieldAnchor] of options.fields) {
    for (const { start, part } of fragments(value)) {
      const configured = fieldAnchor ?? options.anchor;
      let anchor: PassageAnchor;
      if (configured) {
        anchor = typeof configured === "function" ? configured({ field, start, text: part }) : configured;
      } else if (options.href) {
        anchor = { kind: "source", href: options.href };
      } else {
        throw new Error("productPassages requires either an anchor or href.");
      }
      hits.push({ resource: { workspace: options.context.workspace, type: options.type, id: options.id }, key: JSON.stringify([options.prefix ?? "", field, start]),
        revision: options.revision, updatedAt: options.at ?? 0, text: part, field: "body", language: options.language ?? contentLanguage(part, options.context.localization?.uiLocale ?? "en-US"),
        places: options.places.map(place => ({ workspace: options.context.workspace, ...place })),
        people: options.people, anchor });
    }
  }
  return hits;
}

/** Keep the same keys and anchors as existing product citations. Only the snapshot owns resource metadata. */
export function productSnapshot(resource: ResourceRef, hits: NativeKnowledgeHit[]): PassageSnapshot | undefined {
  const first = hits[0];
  if (!first) return;
  return { resource, revision: first.revision, updatedAt: first.updatedAt, places: [...first.places ?? []],
    passages: hits.map(({ resource: _resource, revision: _revision, updatedAt: _at, places: _places, ...passage }) => passage) };
}

export function productResources(type: string, list: (workspace: string, after: string, limit: number) => Promise<string[]>): IndexedSource["existing"] {
  return async (workspace, after, limit) => {
    const ids = await list(workspace, after ?? "", limit + 1);
    return { resources: ids.slice(0, limit).map(id => ({ workspace, type, id })), ...(ids.length > limit && { nextCursor: ids[limit - 1] }) };
  };
}

/** The caller owns the product grant. Looking ahead to the next page must not spend a single-use grant. */
export function productRevisions(type: string, enabled: (workspace: string) => Promise<boolean>,
  current: (context: ExecutionContext, resource: ResourceRef, mode?: "candidate") => Promise<string | undefined>): IndexedSource["readableRevisions"] {
  return async (context, resources, mode) => {
    if (!await enabled(context.workspace)) return resources.map(() => undefined);
    const revisions: (string | undefined)[] = [];
    for (const resource of resources) {
      if (resource.type !== type || resource.workspace !== context.workspace) { revisions.push(undefined); continue; }
      try { revisions.push(await current(context, resource, mode)); }
      catch (error) {
        if (!isWorkspaceError(error) || !["not_found", "forbidden", "unauthenticated", "not_enabled", "not_configured"].includes(error.code)) throw error;
        revisions.push(undefined);
      }
    }
    return revisions;
  };
}
