import { LoadingBar } from "./ui/LoadingBar";
import { Suspense, useLayoutEffect, useRef, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";

/*
 * What keeps running while the person moves through the workspace (CAP-003): a call now, a recording later. A module
 * hands it to the shell with `keep`, and the shell holds it above the routes, so that another app or a file opened in
 * the same tab does not end it. Where the module's own page shows a `KeptPlace`, it is drawn there; everywhere else it
 * stands in the dock at the edge of the page, and draws there what it chooses: `useKeptPlaced` tells it which.
 *
 * A kept part is drawn once, into an element of its own, and that element is moved between its place and the dock.
 * Moving an element keeps React's state and keeps its media playing; drawing it again under another parent would
 * start it anew. The move happens while the page changes, in one task, so a playing video is never paused by it.
 *
 * One slot holds one part. A module that wants to hold another in the same slot releases the first, or asks the
 * person; `keep` with another key replaces what was held.
 */

interface Held { key: string; node: ReactNode; element: HTMLDivElement }

const held = new Map<string, Held>();
const places = new Map<string, HTMLElement>();
const listeners = new Set<() => void>();
let version = 0;
let dock: HTMLElement | null = null;

const changed = () => { version += 1; for (const listener of listeners) listener(); };
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const current = () => version;

/** Puts a slot's element where it belongs now: its place when one is shown, the dock otherwise. */
function settle(slot: string) {
  const part = held.get(slot);
  const target = places.get(slot) ?? dock;
  if (part && target && part.element.parentElement !== target) target.appendChild(part.element);
}

/** Holds `node` in `slot` above the routes until `release`. The same key again only gives it new properties. */
export function keep(slot: string, key: string, node: ReactNode): void {
  const before = held.get(slot);
  if (before?.key === key) {
    before.node = node;
  } else {
    before?.element.remove();
    const element = document.createElement("div");
    element.className = "ow-kept";
    element.dataset.kept = slot;
    held.set(slot, { key, node, element });
    settle(slot);
  }
  changed();
}

/** Lets go of what `slot` holds, when it is still the part named `key`: its component unmounts. */
export function release(slot: string, key: string): void {
  const part = held.get(slot);
  if (!part || part.key !== key) return;
  held.delete(slot);
  part.element.remove();
  changed();
}

/** The key of the part a slot holds, read again when it changes. */
export function useKept(slot: string): string | undefined {
  useSyncExternalStore(subscribe, current, current);
  return held.get(slot)?.key;
}

/** Whether the slot's part is shown in its place on the page (true) or stands in the dock (false). */
export function useKeptPlaced(slot: string): boolean {
  useSyncExternalStore(subscribe, current, current);
  return places.has(slot);
}

/** Where a page shows the part its slot holds. It takes no room of its own. */
export function KeptPlace({ slot }: { slot: string }) {
  const place = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = place.current;
    if (!element) return;
    places.set(slot, element);
    settle(slot);
    changed();
    return () => {
      if (places.get(slot) === element) places.delete(slot);
      settle(slot);
      changed();
    };
  }, [slot]);
  return <div ref={place} className="ow-kept-place" data-kept-place={slot}/>;
}

/** The shell's part: the dock, and every kept part drawn into its own element. Rendered once, beside the routes. */
export function KeptHost() {
  useSyncExternalStore(subscribe, current, current);
  const own = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    dock = own.current;
    for (const slot of held.keys()) settle(slot);
    return () => { dock = null; };
  }, []);
  return <>
    <div ref={own} className="ow-kept-dock"/>
    {[...held].map(([slot, part]) => createPortal(<Suspense fallback={<LoadingBar/>}>{part.node}</Suspense>, part.element, `${slot}:${part.key}`))}
  </>;
}
