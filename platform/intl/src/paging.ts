import { WorkspaceError } from "@open-workspace/core/errors";

/*
 * Pages of a sorted list that mean the same on every request (GLB-047). A cursor is a place in one order: the
 * values the last item of a page was sorted by, and its id, which breaks every tie. It is bound to the order it was
 * made in, the sort context: what is sorted, in which direction, by which collation and which release of its data,
 * and what was asked for. A cursor shown to another order is refused, by name, and never read as a place in the new
 * order, where the same values stand somewhere else.
 *
 * A cursor is not a secret and grants nothing: it holds what its reader was already shown, and each page is
 * authorized again by whoever serves it.
 */

export type CursorValue = string | number | boolean | null;

/** One string for a sort context: the same for the same parts, whatever order they are given in. */
export function sortContext(parts: Record<string, CursorValue | undefined>): string {
  return JSON.stringify(Object.keys(parts).sort().filter((key) => parts[key] !== undefined).map((key) => [key, parts[key]]));
}

// FNV-1a over UTF-16 units, twice with different seeds: enough to tell two contexts apart, and the same in a
// browser and on the server. It protects nothing.
function fingerprint(value: string) {
  let a = 0x811c9dc5, b = 0x01000193;
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    a = Math.imul(a ^ unit, 0x01000193);
    b = Math.imul(b ^ unit, 0x85ebca6b) + index;
  }
  return (a >>> 0).toString(36) + (b >>> 0).toString(36);
}

const toBase64Url = (value: string) => {
  let binary = "";
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromBase64Url = (value: string) => {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(binary, (character) => character.charCodeAt(0)));
};

/** A cursor for the place after an item with these sort values, in this context. */
export function encodeCursor(context: string, position: readonly CursorValue[]): string {
  return toBase64Url(JSON.stringify([1, fingerprint(context), ...position]));
}

/** What a caller is told when a cursor belongs to another order (GLB-047). */
export const CURSOR_EXPIRED = "cursor_expired";

/**
 * The place a cursor names in this context. One that is not a cursor is `invalid_input`; one made in another
 * context is `precondition_failed` with `detail.reason` `cursor_expired`: the caller starts again without it.
 */
export function decodeCursor(context: string, cursor: string): CursorValue[] {
  let read: unknown;
  try { read = JSON.parse(fromBase64Url(cursor)); } catch { read = undefined; }
  const plain = (value: unknown) => value === null || ["string", "number", "boolean"].includes(typeof value);
  if (!Array.isArray(read) || read[0] !== 1 || typeof read[1] !== "string" || !read.every(plain)) {
    throw new WorkspaceError("invalid_input", "This is not a cursor. Use the nextCursor of the page before, as it was given.");
  }
  if (read[1] !== fingerprint(context)) {
    throw new WorkspaceError("precondition_failed", "This cursor was made for another order: the sorting, its language, the release of its rules or the question changed. Start again from the first page.", {
      detail: { reason: CURSOR_EXPIRED }, hint: "Ask again without a cursor.", retryable: false,
    });
  }
  return read.slice(2) as CursorValue[];
}

export interface PageOptions<T> {
  /** The sort context, from `sortContext`. */
  context: string;
  limit: number;
  cursor?: string;
  /** What an item is sorted by, its id last. */
  position(item: T): CursorValue[];
  /** Where an item stands relative to a place: below zero before it, zero at it, above zero after it. */
  compare(item: T, position: CursorValue[]): number;
}

/**
 * One page of a list that is already sorted by `compare`'s order: the items after the cursor's place, at most
 * `limit`, and the cursor for the next page when more follow. The place is found by value, not by counting, so an
 * item added or removed before it neither repeats nor skips what follows.
 */
export function pageOf<T>(sorted: readonly T[], options: PageOptions<T>): { items: T[]; nextCursor?: string } {
  let start = 0;
  if (options.cursor !== undefined) {
    const place = decodeCursor(options.context, options.cursor);
    let low = 0, high = sorted.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (options.compare(sorted[middle], place) > 0) high = middle; else low = middle + 1;
    }
    start = low;
  }
  const limit = Math.max(1, Math.floor(options.limit));
  const items = sorted.slice(start, start + limit);
  const more = start + limit < sorted.length;
  return { items, ...(more && items.length ? { nextCursor: encodeCursor(options.context, options.position(items[items.length - 1])) } : {}) };
}
