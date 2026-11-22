import { useEffect, useRef, useState } from "react";
import type { DirectoryEntry, PersonCardData, PersonKind } from "@open-workspace/core/people";
import { callCapability } from "../capabilities.ts";

/*
 * The directory as the page asks it (PE1, decision 0030): the capability organization.people.search behind the picker and the @
 * menu, and organization.people.get behind the person card. The server decides whom the reader may find (PEO-001); the
 * page only asks, waits a moment while someone types, and keeps a card for a minute so that hovering the same name
 * twice asks once.
 */

/** The place a picker is for, so that its people come first (PEO-003), and what kinds it offers. */
export interface PeopleQuery {
  /** People already in the place: a conversation's, a to-do's, ids the place knows. */
  near?: string[];
  /** The resource the place is, such as a document: its people come first, and the card says whether each can open it. */
  resource?: { type: string; id: string };
  kinds?: PersonKind[];
  limit?: number;
}

export const searchPeople = (query: string, options: PeopleQuery = {}) =>
  callCapability<DirectoryEntry[]>("organization.people.search", { query, ...options });

const CARD_LIFE = 60_000;
const cards = new Map<string, { at: number; card: Promise<PersonCardData | undefined> }>();

/** One person's card, as the reader may see it; with a resource, whether they can open it too. */
export function personCard(id: string, resource?: PeopleQuery["resource"]): Promise<PersonCardData | undefined> {
  const key = `${id}\u0000${resource ? `${resource.type}:${resource.id}` : ""}`;
  const kept = cards.get(key);
  if (kept && Date.now() - kept.at < CARD_LIFE) return kept.card;
  const card = callCapability<PersonCardData[]>("organization.people.get", { ids: [id], ...(resource ? { resource } : {}) })
    .then((found) => found[0]).catch(() => undefined);
  cards.set(key, { at: Date.now(), card });
  return card;
}

/** Forgets the cards kept, after something about people changed. */
export const forgetCards = () => cards.clear();

/** The people a query finds, asked once typing pauses; `undefined` asks nothing. */
export function usePeopleSearch(query: string | undefined, options: PeopleQuery = {}) {
  const [entries, setEntries] = useState<DirectoryEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [failure, setFailure] = useState("");
  const pass = useRef(0);
  const asked = JSON.stringify(options);
  useEffect(() => {
    const mine = ++pass.current;
    if (query === undefined) { setEntries([]); setLoading(false); return; }
    setLoading(true);
    const timer = window.setTimeout(() => {
      searchPeople(query, JSON.parse(asked) as PeopleQuery)
        .then((found) => { if (pass.current === mine) { setEntries(found); setFailure(""); } })
        .catch((error: unknown) => { if (pass.current === mine) { setEntries([]); setFailure(error instanceof Error ? error.message : String(error)); } })
        .finally(() => { if (pass.current === mine) setLoading(false); });
    }, query ? 120 : 0);
    return () => window.clearTimeout(timer);
  }, [query, asked]);
  return { entries, loading, failure };
}

/** The person's card, read when `id` is given. */
export function usePersonCard(id: string | undefined, resource?: PeopleQuery["resource"]) {
  const [card, setCard] = useState<PersonCardData>();
  const where = resource ? `${resource.type}:${resource.id}` : "";
  useEffect(() => {
    let current = true;
    setCard(undefined);
    if (id) void personCard(id, resource).then((found) => { if (current) setCard(found); });
    return () => { current = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, where]);
  return card;
}

/**
 * The query of a mention being typed at the caret (PEO-003): the text after an @ that starts the text or follows a
 * space or an opening bracket, up to the caret, of at most two words. `undefined` when the caret is not in one.
 */
export function mentionQueryAt(text: string, caret: number): { start: number; query: string } | undefined {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0) return undefined;
  if (at > 0 && !/[\s(\[{"'\u3000-\u303f\uff08]/u.test(before[at - 1])) return undefined;
  const query = before.slice(at + 1);
  if (query.length > 64 || /[\r\n\t]/.test(query) || /\s\s/.test(query) || query.trim().split(/\s+/).length > 2 || /^\s/.test(query)) return undefined;
  return { start: at, query };
}
