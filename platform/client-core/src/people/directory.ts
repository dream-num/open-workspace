import {
  addressBookCapabilityIds, fromDirectoryEntry,
  type AddressBookCard, type AddressBookEntry, type AddressBookResolveResult, type AddressBookSearchInput, type AddressBookSearchResult,
} from "@open-workspace/core/address-book";
import { peopleCapabilities, type DirectoryCard, type DirectoryEntry, type PeopleSearchInput, type PeopleSearchResult } from "@open-workspace/core/people";
import { callCapability } from "../capabilities";

/*
 * The page's side of the directory and unified address book (PE1, BP50):
 * - searchPeople queries the organization directory.
 * - searchAddressBook queries the unified address book across directory, visible groups,
 *   personal contacts, Other contacts, shared external contacts and labels, falling back
 *   cleanly to directory search when Contacts is disabled.
 * - readCard resolves both directory ids and prefixed contact/other/external/label ids.
 */

const CARD_LIFE = 60_000;
const RECENT = "ow.people.recent";
const RECENT_LIMIT = 20;

export const searchPeople = (input: PeopleSearchInput) => callCapability<PeopleSearchResult>(peopleCapabilities.search.id, input);

export async function searchAddressBook(input: AddressBookSearchInput): Promise<AddressBookSearchResult> {
  try {
    return await callCapability<AddressBookSearchResult>(addressBookCapabilityIds.search, input);
  } catch {
    // Graceful fallback when Contacts is disabled or not installed in the workspace.
    const kinds = input.kinds?.filter((k): k is "person" | "group" | "agent" => k !== "label");
    const fallback = await searchPeople({
      query: input.query,
      ...(kinds?.length ? { kinds } : {}),
      ...(input.among?.length ? { among: input.among } : {}),
      ...(input.recent?.length ? { recent: input.recent } : {}),
      ...(input.limit ? { limit: input.limit } : {}),
    });
    return { results: fallback.results.map(fromDirectoryEntry), more: fallback.more };
  }
}

export async function resolveAddressBook(ids: string[]): Promise<AddressBookCard[]> {
  if (!ids.length) return [];
  try {
    const res = await callCapability<AddressBookResolveResult>(addressBookCapabilityIds.resolve, { ids });
    return res.entries;
  } catch {
    const dirIds = ids.filter(id => !id.includes(":"));
    if (!dirIds.length) return [];
    const { people } = await callCapability<{ people: DirectoryCard[] }>(peopleCapabilities.get.id, { ids: dirIds });
    return people.map(card => ({ ...card, source: card.kind === "group" ? "group" : card.kind === "agent" ? "agent" : "directory" }));
  }
}

const cards = new Map<string, { at: number; card: Promise<(DirectoryCard | AddressBookCard) | undefined> }>();
let batch: { ids: Set<string>; done: Promise<Map<string, DirectoryCard | AddressBookCard>> } | undefined;

/** Reads the ids asked in the same moment together, in one call. */
function readSoon(id: string): Promise<(DirectoryCard | AddressBookCard) | undefined> {
  if (!batch || batch.ids.size >= 100) {
    const ids = new Set<string>();
    const done = new Promise<Map<string, DirectoryCard | AddressBookCard>>((resolve) => setTimeout(() => {
      if (batch?.ids === ids) batch = undefined;
      const list = [...ids];
      const hasPrefixed = list.some(entry => entry.startsWith("contact:") || entry.startsWith("other:") || entry.startsWith("external:") || entry.startsWith("label:"));
      if (hasPrefixed) {
        void resolveAddressBook(list)
          .then(entries => resolve(new Map(entries.map(card => [card.id, card]))), () => resolve(new Map()));
      } else {
        void callCapability<{ people: DirectoryCard[] }>(peopleCapabilities.get.id, { ids: list })
          .then(({ people }) => resolve(new Map(people.map((card) => [card.id, card]))), () => resolve(new Map()));
      }
    }, 0));
    batch = { ids, done };
  }
  batch.ids.add(id);
  return batch.done.then((found) => found.get(id));
}

/** A person's, group's, agent's or contact's card, or `undefined` when the reader may not find them. */
export function readCard(id: string): Promise<(DirectoryCard | AddressBookCard) | undefined> {
  const kept = cards.get(id);
  if (kept && Date.now() - kept.at < CARD_LIFE) return kept.card;
  const card = readSoon(id);
  cards.set(id, { at: Date.now(), card });
  return card;
}

/** Forgets the cards kept, as after a rename the page itself made. */
export const forgetCards = () => cards.clear();

/** The people the reader picked lately, most recent first. */
export function recentPeople(): string[] {
  try {
    const kept = JSON.parse(localStorage.getItem(RECENT) ?? "[]") as unknown;
    return Array.isArray(kept) ? kept.filter((id): id is string => typeof id === "string").slice(0, RECENT_LIMIT) : [];
  } catch {
    return [];
  }
}

/** Remembers a pick, so that the person is offered sooner next time. */
export function rememberPick(entry: Pick<DirectoryEntry | AddressBookEntry, "kind" | "id">) {
  if (entry.kind !== "person") return;
  try {
    localStorage.setItem(RECENT, JSON.stringify([entry.id, ...recentPeople().filter((id) => id !== entry.id)].slice(0, RECENT_LIMIT)));
  } catch { /* A browser that keeps nothing still picks. */ }
}
