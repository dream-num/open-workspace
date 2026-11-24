import { createElement, useEffect, type ReactNode } from "react";
import type { LocaleTag } from "@open-workspace/core/localization";
import { contentLanguage, indexText, searchQuery } from "@open-workspace/intl/search";
import { hasDirectionControls, hasRightToLeft, isolate, text } from "@open-workspace/intl/text";
import { needFontsFor } from "./fonts.ts";

/*
 * Text that people wrote, shown and taken by the page (G5; GLB-044 to GLB-047). A name may be in any language and
 * direction whatever the interface is in, so wherever one is shown it is isolated: its direction comes from itself
 * and it does not reorder what stands beside it. Keys pressed while an input method composes belong to the input
 * method; a length is counted in what a person sees; an order of names is the interface language's, stated.
 */

/**
 * A name or any text a person wrote, inside the interface's own text. `<bdi>` isolates it and takes its direction
 * from its first strong character, so an Arabic file name in an English list reads right to left within its own
 * box, and the size, date and buttons beside it stay where the interface puts them. Written without JSX so that
 * Node's tests can load this file as it is.
 */
export function UserText({ children, className }: { children: ReactNode; className?: string }) {
  // A name in a script the interface language does not use brings that script's fonts with it (GLB-043).
  useEffect(() => { if (typeof children === "string") needFontsFor(children); }, [children]);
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

/**
 * The order of names in a language, the interface's: by its collation, digits by their value. It is the order the
 * server pages by when a program asks Drive's search for the same language, so a list reads the same in both.
 */
export function byName(locale: LocaleTag): (left: { name: string }, right: { name: string }) => number {
  const { compare } = text.collation(locale, { numeric: true });
  return (left, right) => compare(left.name, right.name);
}

/**
 * Whether a name answers a question, by the rules of the name's own language: every piece of the question begins
 * a word of the name. Nothing asked matches everything. The server finds by the same rules.
 */
export function nameFilter(query: string, locale: LocaleTag): (name: string) => boolean {
  const question = searchQuery(query);
  if (question.empty) return () => true;
  return (name) => Boolean(question.match([indexText("name", name, contentLanguage(name, locale))]));
}
