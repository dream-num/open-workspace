import { applyCaption, type Caption } from "@open-workspace/core/call-agent";

/*
 * The captions a person reads in a call (MA2; AGH-113; docs/design/agent-host.md, section 7), as the page keeps them:
 * the live messages of the call's signaling connection, a later text of a segment in the place of the earlier one
 * until one is final. What is shown is the last few lines, as Google Meet's band shows them, and a line that was
 * final a while ago goes. Nothing is kept once the person turns captions off or leaves.
 */

/** How many captions the band shows at once, the newest last. */
export const CAPTION_LINES = 3;
/** How long a final caption stays once nothing newer came, in milliseconds. */
export const CAPTION_LINGER_MS = 8000;

export interface CaptionStore {
  /** The captions shown now, oldest first. */
  state(): readonly Caption[];
  subscribe(listener: () => void): () => void;
  /** Takes a caption as the server sent it. */
  add(caption: Caption): void;
  /** Lets lines that lingered long enough go; the band calls it on a timer. */
  expire(): void;
  clear(): void;
}

export function createCaptionStore(now: () => number = Date.now): CaptionStore {
  let captions: readonly Caption[] = [];
  /** When each caption last changed, by id: a final one goes once it lingered. */
  const touched = new Map<string, number>();
  const listeners = new Set<() => void>();
  const changed = () => { for (const listener of [...listeners]) listener(); };
  const keep = (list: readonly Caption[]) => {
    const kept = list.slice(-CAPTION_LINES);
    for (const id of [...touched.keys()]) if (!kept.some((caption) => caption.id === id)) touched.delete(id);
    return kept;
  };
  return {
    state: () => captions,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    add(caption) {
      const next = applyCaption(captions, caption);
      if (next.length === captions.length && next.every((each, index) => each === captions[index])) return;
      touched.set(caption.id, now());
      captions = keep(next);
      changed();
    },
    expire() {
      const at = now();
      const kept = captions.filter((caption) => !caption.final || at - (touched.get(caption.id) ?? at) < CAPTION_LINGER_MS);
      if (kept.length === captions.length) return;
      captions = keep(kept);
      changed();
    },
    clear() {
      if (!captions.length) return;
      captions = [];
      touched.clear();
      changed();
    },
  };
}
