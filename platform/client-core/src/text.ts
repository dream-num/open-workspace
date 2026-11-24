import { createElement, useEffect, type ReactNode } from "react";
import { hasDirectionControls, hasRightToLeft, isolate, text } from "@open-workspace/intl/text";

/*
 * Text that people wrote, shown and taken by the page (G5; GLB-044 to GLB-047). A name may be in any language and
 * direction whatever the interface is in, so wherever one is shown it is isolated: its direction comes from itself
 * and it does not reorder what stands beside it. Keys pressed while an input method composes belong to the input
 * method, and a length is counted in what a person sees. The order and the search of names are in names.ts, which
 * only the pages that list files load.
 */

/**
 * A name or any text a person wrote, inside the interface's own text. `<bdi>` isolates it and takes its direction
 * from its first strong character, so an Arabic file name in an English list reads right to left within its own
 * box, and the size, date and buttons beside it stay where the interface puts them. Written without JSX so that
 * Node's tests can load this file as it is.
 */
export function UserText({ children, className }: { children: ReactNode; className?: string }) {
  // A name in a script the interface language does not use brings that script's fonts with it (GLB-043).
  // The fonts load apart from the first script, and only once a text beyond Latin is on screen.
  useEffect(() => {
    if (typeof children === "string" && /[^\u0000-\u024F]/.test(children)) void import("./fonts.ts").then(({ needFontsFor }) => needFontsFor(children));
  }, [children]);
  return createElement("bdi", { className }, children);
}

/**
 * A name to put into a message, a title or a label, where there is no markup to isolate it. A name in a
 * right-to-left script, or one that carries characters which turn direction, is wrapped in isolates; any other
 * is returned as it is, so that a plain name stays the plain string it was.
 */
export function embedded(name: string): string {
  return hasRightToLeft(name) || hasDirectionControls(name) ? isolate(name) : name;
}

type KeyLike = { key?: string; keyCode?: number; isComposing?: boolean; nativeEvent?: { isComposing?: boolean; keyCode?: number } };

/**
 * Whether a key was pressed while an input method was composing. Enter then confirms a candidate and Escape
 * discards it: neither sends, submits, closes or runs a shortcut (GLB-045). Safari reports the Enter that ends a
 * composition after `compositionend`, with `isComposing` false and the key code 229, which is why both are read.
 */
export function composing(event: KeyLike): boolean {
  const native = event.nativeEvent ?? event;
  return Boolean(native.isComposing) || native.keyCode === 229 || event.keyCode === 229;
}

/**
 * The longest name a file is given in the page, in characters as a person counts them. The fields that take a name
 * were held to 200 UTF-16 units before; the number is kept and its unit is now the grapheme.
 */
export const NAME_LENGTH = 200;

/** The value of a field held to `max` characters as a person counts them, with no character cut (GLB-045). */
export const limited = (value: string, max: number) => text.limit(value, max);

/**
 * What a field's value becomes on a change: held to `max` graphemes, except while an input method composes, when
 * what stands in the field is not text yet and cutting it would break the composition. The field is held to the
 * limit again when the composition ends, by the change that follows it.
 */
export function limitedInput(event: { target: { value: string }; nativeEvent: Event }, max: number): string {
  return (event.nativeEvent as InputEvent).isComposing ? event.target.value : limited(event.target.value, max);
}
