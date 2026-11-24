import type { MentionAnchor, MentionKind, MentionRef } from "@open-workspace/core/mention";
import type { ResourceRef } from "@open-workspace/core/resource";

/*
 * The @ behavior of any text that takes mentions (PEO-003, PEO-004; CHAT-011 for every app), without a framework, so
 * that it is the same in Chat's composer, a to-do, a comment and a field of Mail, and can be tested without a browser.
 *
 * A draft is its text and the mentions picked in it, each a kind and an id with the place of its name in the text, in
 * UTF-16 code units as JavaScript counts. Only a pick makes a mention: "@Bob" typed or pasted stays text and tells
 * nobody (PAT-06). Editing inside a picked name unmakes that mention, as Google Chat does; editing elsewhere moves the
 * mentions after it along.
 */

export interface PickedMention { kind: MentionKind; id: string; start: number; length: number }
export interface MentionDraft { text: string; picked: PickedMention[] }

/** The longest question after an @, in characters, and its most words: a name, not a sentence. */
const LONGEST = 64;
const MOST_WORDS = 3;
/** What may stand right before an @ that opens the picker: the start, a space, or an opening mark. An address does not. */
const OPENS = /[\s([{"'«‘“　-〿（［｛]/u;

/**
 * The @ the caret is in the question of, and the question: the text from after the @ to the caret. `undefined` when
 * the caret is not after an @ that begins a word, or the question has grown too long to be a name.
 */
export function mentionQueryAt(text: string, caret: number): { start: number; query: string } | undefined {
  const before = text.slice(0, caret);
  const at = before.lastIndexOf("@");
  if (at < 0) return undefined;
  if (at > 0 && !OPENS.test(before[at - 1])) return undefined;
  const query = before.slice(at + 1);
  if (query.length > LONGEST || /[\n\r@]/.test(query) || /^\s/.test(query) || /\s{2}/.test(query)) return undefined;
  if (query.split(" ").length > MOST_WORDS) return undefined;
  return { start: at, query };
}

/** Whether the caret is inside a mention already picked, where no picker opens. */
export const insideMention = (draft: MentionDraft, caret: number) => draft.picked.some((one) => caret > one.start && caret < one.start + one.length);

/**
 * The draft with the question at `start` (the @ and what follows it up to `caret`) replaced by the picked name, a mention
 * of it, and a space after it. Answers the new draft and where the caret goes.
 */
export function pickMention(draft: MentionDraft, start: number, caret: number, picked: { kind: MentionKind; id: string; name: string }): { draft: MentionDraft; caret: number } {
  const name = `@${picked.name}`;
  const after = draft.text.slice(caret);
  const spacer = after.startsWith(" ") ? "" : " ";
  const text = draft.text.slice(0, start) + name + spacer + after;
  const moved = moveMentions(draft.picked, start, caret - start, name.length + spacer.length);
  const mention: PickedMention = { kind: picked.kind, id: picked.id, start, length: name.length };
  return { draft: { text, picked: [...moved, mention].sort((left, right) => left.start - right.start) }, caret: start + name.length + spacer.length };
}

/** The mentions after an edit that replaced `removed` units at `at` with `inserted` ones. A mention the edit touches is undone. */
function moveMentions(picked: PickedMention[], at: number, removed: number, inserted: number): PickedMention[] {
  const end = at + removed;
  return picked.flatMap((one) => {
    const until = one.start + one.length;
    if (until <= at) return [one];
    if (one.start >= end) return [{ ...one, start: one.start + inserted - removed }];
    return [];
  });
}

/**
 * The draft after the text changed from `draft.text` to `text` by any edit: typing, deleting, pasting, cutting, an undo.
 * The edit is found as what lies between the longest common start and end of the two texts.
 */
export function editDraft(draft: MentionDraft, text: string): MentionDraft {
  const before = draft.text;
  if (before === text) return draft;
  let head = 0;
  while (head < before.length && head < text.length && before[head] === text[head]) head += 1;
  let tail = 0;
  while (tail < before.length - head && tail < text.length - head && before[before.length - 1 - tail] === text[text.length - 1 - tail]) tail += 1;
  const removed = before.length - head - tail;
  const inserted = text.length - head - tail;
  // A mention whose name the edit only borders stays, unless the edit typed into it.
  return { text, picked: moveMentions(draft.picked, head, removed, inserted).filter((one) => text.slice(one.start, one.start + one.length).startsWith("@")) };
}

/** The mentions of a draft as references, for the module that keeps the text to store and announce (PEO-004). */
export function mentionRefs(draft: MentionDraft, resource: ResourceRef, anchor?: MentionAnchor): MentionRef[] {
  const seen = new Set<string>();
  return draft.picked.flatMap((one) => {
    const key = `${one.kind}:${one.id}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ kind: one.kind, id: one.id, resource, ...(anchor ? { anchor } : {}) }];
  });
}

/**
 * The draft's text cut into plain runs and mentions, for drawing a stored text with each name drawn from its id when
 * read (PAT-05): a renamed person reads right, whatever the text kept.
 */
export function mentionRuns(draft: MentionDraft): ({ text: string } | { mention: PickedMention })[] {
  const runs: ({ text: string } | { mention: PickedMention })[] = [];
  let at = 0;
  for (const one of [...draft.picked].sort((left, right) => left.start - right.start)) {
    if (one.start < at || one.start + one.length > draft.text.length) continue;
    if (one.start > at) runs.push({ text: draft.text.slice(at, one.start) });
    runs.push({ mention: one });
    at = one.start + one.length;
  }
  if (at < draft.text.length) runs.push({ text: draft.text.slice(at) });
  return runs;
}
