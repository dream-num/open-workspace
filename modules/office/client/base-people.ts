import type { IBasePeopleOption } from "@univerjs-pro/bases-ui";
import type { AvatarStyle } from "@open-workspace/core/accounts";
import { memberPicture } from "@open-workspace/core/member-portraits";
import { SEARCH_LIMIT, type DirectoryEntry, type PeopleSearchInput, type PeopleSearchResult } from "@open-workspace/core/people";

type Kind = "person" | "group";
// The plugin registration checks this adapter against the installed SDK. Keep its inputs in workspace terms.
type Request = { kind: Kind; signal?: AbortSignal };
type Page = Request & Required<Pick<PeopleSearchInput, "query" | "offset" | "limit">>;
type Search = (input: PeopleSearchInput, signal?: AbortSignal) => Promise<PeopleSearchResult>;
type Lookup = Promise<Map<string, IBasePeopleOption>>;
const CACHE_LIFE = 60_000;
const CACHE_LIMIT = 1000;

/** One viewer and editor only. Never copy directory entries into the Base snapshot. */
export function basePeopleProvider(search: Search, recent: () => string[], guest: string, style: AvatarStyle = "portraits") {
  function option(entry: DirectoryEntry): IBasePeopleOption {
    const name = entry.guest ? `${entry.name} · ${guest}` : entry.name;
    const avatar = entry.kind === "person" ? memberPicture(entry.id, entry.picture, style) : undefined;
    return { id: entry.id, name, ...(avatar ? { avatar } : {}) };
  }

  function directory(kind: Kind) {
    const cache = new Map<string, { at: number; value?: IBasePeopleOption }>();
    const pending = new Map<string, Lookup>();
    let batch: { ids: string[]; lookup: Lookup } | undefined;

    function remember(id: string, value?: IBasePeopleOption) {
      cache.delete(id);
      cache.set(id, { at: Date.now(), value });
      if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    }

    async function readBatch(ids: string[]) {
      if (batch?.ids === ids) batch = undefined;
      try {
        const page = await search({ kinds: [kind], ids, limit: ids.length });
        const visible = new Map(page.results.filter(entry => entry.kind === kind).map(entry => [entry.id, option(entry)]));
        for (const key of ids) {
          // A search may have returned a newer label while this batch was in flight.
          const newer = cache.get(key)?.value;
          if (newer) visible.set(key, newer);
          else remember(key, visible.get(key));
        }
        return visible;
      } finally {
        for (const key of ids) pending.delete(key);
      }
    }

    // Mobile rows and the canvas can ask for the same IDs in one turn. Share in-flight reads,
    // including when one of the consumers scrolls out of view before the answer arrives.
    async function resolve(id: string) {
      const hit = cache.get(id);
      if (hit && Date.now() - hit.at < CACHE_LIFE) return hit.value;
      cache.delete(id);
      let lookup = pending.get(id);
      if (!lookup) {
        if (!batch) {
          const ids: string[] = [];
          batch = { ids, lookup: Promise.resolve().then(() => readBatch(ids)) };
        }
        batch.ids.push(id);
        lookup = batch.lookup;
        pending.set(id, lookup);
        if (batch.ids.length === SEARCH_LIMIT) batch = undefined;
      }
      return (await lookup).get(id);
    }
    return { remember, resolve };
  }

  const byKind = { person: directory("person"), group: directory("group") };
  return {
    async searchPeople({ kind, query, limit, offset, signal }: Page) {
      signal?.throwIfAborted();
      const page = await search({
        kinds: [kind], query: query.trim().slice(0, 200), limit: Math.min(SEARCH_LIMIT, limit), offset,
        ...(kind === "person" ? { recent: recent() } : {}),
      }, signal);
      signal?.throwIfAborted();
      const options = page.results.filter(entry => entry.kind === kind).map(option);
      for (const item of options) byKind[kind].remember(item.id, item);
      return { options, more: page.more };
    },
    async resolvePeople({ kind, ids, signal }: Request & { ids: string[] }) {
      signal?.throwIfAborted();
      const values = await Promise.all([...new Set(ids.filter(Boolean))].map(byKind[kind].resolve));
      signal?.throwIfAborted();
      return values.filter((value): value is IBasePeopleOption => value !== undefined);
    },
  };
}
