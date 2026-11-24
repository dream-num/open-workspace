import { peopleCapabilities, type DirectoryCard, type DirectoryEntry, type PeopleSearchInput, type PeopleSearchResult } from "@open-workspace/core/people";
import { callCapability } from "../capabilities";

/*
 * The page's side of the directory (PE1): the picker searches it, the card and every mention read it, each through the
 * organization's capabilities, which decide what the reader may find. Cards are kept a minute so that a message list
 * with many names asks once per person, and are read again afterwards, so a renamed person reads right (PAT-05).
 *
 * "Recent" is what this browser remembers the reader picked, most recent first: it only orders what the server answers,
 * and the server never widens what it finds because of it.
 */

const CARD_LIFE = 60_000;
const RECENT = "ow.people.recent";
const RECENT_LIMIT = 20;

export const searchPeople = (input: PeopleSearchInput) => callCapability<PeopleSearchResult>(peopleCapabilities.search.id, input);

const cards = new Map<string, { at: number; card: Promise<DirectoryCard | undefined> }>();
let batch: { ids: Set<string>; done: Promise<Map<string, DirectoryCard>> } | undefined;

/** Reads the ids asked in the same moment together, in one call. */
function readSoon(id: string): Promise<DirectoryCard | undefined> {
  // One call reads at most 100 ids (GET_LIMIT); a longer list is read in several.
  if (!batch || batch.ids.size >= 100) {
    const ids = new Set<string>();
    const done = new Promise<Map<string, DirectoryCard>>((resolve) => setTimeout(() => {
      if (batch?.ids === ids) batch = undefined;
      callCapability<{ people: DirectoryCard[] }>(peopleCapabilities.get.id, { ids: [...ids] })
        .then(({ people }) => resolve(new Map(people.map((card) => [card.id, card]))), () => resolve(new Map()));
    }, 0));
    batch = { ids, done };
  }
  batch.ids.add(id);
  return batch.done.then((found) => found.get(id));
}

/** A person's, group's or agent's card, or `undefined` when the reader may not find them. */
export function readCard(id: string): Promise<DirectoryCard | undefined> {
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
export function rememberPick(entry: Pick<DirectoryEntry, "kind" | "id">) {
  if (entry.kind !== "person") return;
  try {
    localStorage.setItem(RECENT, JSON.stringify([entry.id, ...recentPeople().filter((id) => id !== entry.id)].slice(0, RECENT_LIMIT)));
  } catch { /* A browser that keeps nothing still picks. */ }
}
