/*
 * The call this tab is in, for the pages that are not it (RTC-063). The room itself is held by the shell above the
 * routes (`@open-workspace/client-core/kept`), in one slot: a browser tab is in one call at a time. While the person
 * is in it, the room says so here, so that the page of another meeting offers to go back to it or to leave it rather
 * than replacing it.
 */

/** The shell's slot the room is held in. */
export const CALL_SLOT = "meet/call";

/** The room of a meeting or a call, by what its address names. */
export const roomKey = (kind: "meeting" | "call", id: string) => `${kind}:${id}`;

export interface KeptCall {
  /** `roomKey` of the room that is in the call. */
  key: string;
  /** Where its page is. */
  href: string;
  /** Leaves the call, as the room's own Leave does. */
  leave(): Promise<void>;
}

let current: KeptCall | undefined;
const listeners = new Set<() => void>();

export const keptCall = {
  get: (): KeptCall | undefined => current,
  /** The room is in its call. */
  set(call: KeptCall) { current = call; for (const listener of listeners) listener(); },
  /** The room `key` is no longer in a call. */
  clear(key: string) {
    if (current?.key !== key) return;
    current = undefined;
    for (const listener of listeners) listener();
  },
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
};
