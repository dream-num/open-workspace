import {
  ADDRESS_BOOK_RESOLVE_LIMIT, addressBookCapabilityIds, fromDirectoryEntry,
  type AddressBookCard, type AddressBookEntry, type AddressBookResolveResult, type AddressBookSearchInput, type AddressBookSearchResult,
} from "@open-workspace/core/address-book";
import { SEARCH_LIMIT, peopleCapabilities, type DirectoryCard, type DirectoryEntry, type PeopleSearchInput, type PeopleSearchResult } from "@open-workspace/core/people";
import { currentSession, sessionScope } from "../account";
import { callCapability, CapabilityRefusal } from "../capabilities";

/*
 * The page's side of the directory and unified address book (PE1, BP50):
 * - searchPeople queries the organization directory.
 * - searchAddressBook queries the unified address book across directory, visible groups,
 *   personal contacts, Other contacts, shared external contacts and labels, falling back
 *   cleanly to directory search when Contacts is disabled.
 * - readCard resolves both directory ids and prefixed contact/other/external/label ids.
 */

const CARD_LIFE = 60_000;
const scope = () => sessionScope(currentSession());
const recentKey = () => `ow.people.recent:${scope() ?? "local"}`;
const RECENT_LIMIT = 20;

export const searchPeople = (input: PeopleSearchInput, signal?: AbortSignal) =>
  callCapability<PeopleSearchResult>(peopleCapabilities.search.id, input, { signal });

function missingAddressBook(error: unknown) {
  return error instanceof CapabilityRefusal && ["not_found", "not_enabled", "not_configured"].includes(error.code);
}

export async function searchAddressBook(input: AddressBookSearchInput, signal?: AbortSignal): Promise<AddressBookSearchResult> {
  try {
    return await callCapability<AddressBookSearchResult>(addressBookCapabilityIds.search, input, { signal });
  } catch (error) {
    if (signal?.aborted || !missingAddressBook(error)) throw error;
    // Graceful fallback when Contacts is disabled or not installed in the workspace.
    const kinds = (["person", "group", "agent"] as const).filter(kind =>
      (!input.kinds?.length || input.kinds.includes(kind)) && (!input.sources?.length || input.sources.includes(kind === "person" ? "directory" : kind)));
    if (!kinds.length) return { results: [], more: false };
    const fallback = await searchPeople({
      query: input.query,
      kinds,
      ...(input.among?.length ? { among: input.among } : {}),
      ...(input.recent?.length ? { recent: input.recent } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    }, signal);
    return { results: fallback.results.map(fromDirectoryEntry), more: fallback.more };
  }
}

export async function resolveAddressBook(ids: string[]): Promise<AddressBookCard[]> {
  if (!ids.length) return [];
  try {
    const res = await callCapability<AddressBookResolveResult>(addressBookCapabilityIds.resolve, { ids });
    return res.entries;
  } catch (error) {
    if (!missingAddressBook(error)) throw error;
    const dirIds = ids.filter(id => !id.includes(":"));
    if (!dirIds.length) return [];
    const { people } = await callCapability<{ people: DirectoryCard[] }>(peopleCapabilities.get.id, { ids: dirIds });
    return people.map(card => ({ ...card, source: card.kind === "group" ? "group" : card.kind === "agent" ? "agent" : "directory" }));
  }
}

/** Resolve only the displayed subjects. Search by id avoids fetching reporting lines and group rosters. */
export async function directoryEntries(ids: string[], signal?: AbortSignal) {
  const unique = [...new Set(ids)];
  const entries: DirectoryEntry[] = [];
  for (let start = 0; start < unique.length; start += SEARCH_LIMIT) {
    const batch = unique.slice(start, start + SEARCH_LIMIT);
    const answer = await searchPeople({ ids: batch, kinds: ["person", "group"], limit: SEARCH_LIMIT }, signal);
    entries.push(...answer.results);
  }
  return entries;
}

/** Only the server can associate a private contact address with a visible organization account. */
export async function membersForContacts(entries: AddressBookEntry[], signal?: AbortSignal) {
  const emails = [...new Set(entries.flatMap(entry => entry.kind === "person" && entry.source !== "directory"
    ? [...(entry.email ? [entry.email] : []), ...(entry.emails ?? [])] : []))];
  const members = new Map<string, AddressBookCard>();
  for (let start = 0; start < emails.length; start += ADDRESS_BOOK_RESOLVE_LIMIT) {
    const answer = await callCapability<AddressBookResolveResult>(addressBookCapabilityIds.resolve,
      { emails: emails.slice(start, start + ADDRESS_BOOK_RESOLVE_LIMIT) }, { signal });
    for (const entry of answer.entries) {
      if (entry.source === "directory" && entry.kind === "person" && entry.email && (!entry.memberState || entry.memberState === "active")) {
        members.set(entry.email.trim().toLowerCase(), entry);
      }
    }
  }
  return members;
}

const cards = new Map<string, { at: number; card: Promise<(DirectoryCard | AddressBookCard) | undefined> }>();
let batch: { scope: string | undefined; ids: Set<string>; done: Promise<Map<string, DirectoryCard | AddressBookCard>> } | undefined;

/** Reads the ids asked in the same moment together, in one call. */
function readSoon(id: string): Promise<(DirectoryCard | AddressBookCard) | undefined> {
  const reader = scope();
  if (!batch || batch.scope !== reader || batch.ids.size >= ADDRESS_BOOK_RESOLVE_LIMIT) {
    const ids = new Set<string>();
    const done = new Promise<Map<string, DirectoryCard | AddressBookCard>>((resolve) => setTimeout(() => {
      if (batch?.ids === ids) batch = undefined;
      if (scope() !== reader) { resolve(new Map()); return; }
      const list = [...ids];
      void resolveAddressBook(list)
        .then(entries => resolve(new Map(entries.map(card => [card.id, card]))), () => resolve(new Map()));
    }, 0));
    batch = { scope: reader, ids, done };
  }
  batch.ids.add(id);
  return batch.done.then(found => scope() === reader ? found.get(id) : undefined);
}

/** A person's, group's, agent's or contact's card, or `undefined` when the reader may not find them. */
export function readCard(id: string): Promise<(DirectoryCard | AddressBookCard) | undefined> {
  const key = JSON.stringify([scope(), id]);
  const kept = cards.get(key);
  if (kept && Date.now() - kept.at < CARD_LIFE) return kept.card;
  const card = readSoon(id);
  cards.set(key, { at: Date.now(), card });
  return card;
}

/** Forgets the cards kept, as after a rename the page itself made. */
export const forgetCards = () => cards.clear();

/** The people the reader picked lately, most recent first. */
export function recentPeople(): string[] {
  try {
    const kept = JSON.parse(localStorage.getItem(recentKey()) ?? "[]") as unknown;
    return Array.isArray(kept) ? kept.filter((id): id is string => typeof id === "string").slice(0, RECENT_LIMIT) : [];
  } catch {
    return [];
  }
}

/** Remembers a pick, so that the person is offered sooner next time. */
export function rememberPick(entry: Pick<DirectoryEntry | AddressBookEntry, "kind" | "id">) {
  if (entry.kind !== "person") return;
  try {
    localStorage.setItem(recentKey(), JSON.stringify([entry.id, ...recentPeople().filter((id) => id !== entry.id)].slice(0, RECENT_LIMIT)));
  } catch { /* A browser that keeps nothing still picks. */ }
}
