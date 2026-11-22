import { EVERYONE, type Mention } from "@open-workspace/chat-contracts/text";

/** A missing user identifies an explicit choice of Everyone. Positions are textarea (UTF-16) offsets. */
export interface PickedMention { user?: string; start: number; length: number }
export interface ComposerDraft { text: string; picked: PickedMention[] }
export interface TextSelection { start: number; end: number; type: string }

/** Replacing any part of a selected name removes its reference, even if the replacement has the same letters. */
export function replaceText(draft: ComposerDraft, start: number, end: number, value: string): ComposerDraft {
  const text = draft.text.slice(0, start) + value + draft.text.slice(end);
  const shift = value.length - (end - start);
  const picked: PickedMention[] = [];
  for (const entry of draft.picked) {
    const stop = entry.start + entry.length;
    if (stop === start && /^[\p{L}\p{M}\p{N}\p{Pc}]/u.test(text.slice(start))) continue;
    if (stop <= start) picked.push(entry);
    else if (entry.start >= end) picked.push({ ...entry, start: entry.start + shift });
  }
  return { text, picked };
}

/** beforeinput gives the range before a paste, selection replacement or IME edit. Deletion may expand a collapsed range. */
export function applyInput(draft: ComposerDraft, value: string, caret: number, before?: TextSelection): ComposerDraft {
  if (before && !before.type.startsWith("history")) {
    let { start, end } = before;
    if (start === end && before.type.startsWith("delete")) {
      start = Math.min(start, caret);
      end = start + draft.text.length - value.length;
    }
    const suffix = draft.text.slice(end);
    const insertedEnd = value.length - suffix.length;
    if (start >= 0 && start <= end && insertedEnd >= start && value.startsWith(draft.text.slice(0, start)) && value.endsWith(suffix)) {
      return replaceText(draft, start, end, value.slice(start, insertedEnd));
    }
  }
  // An undo, spell checker or external edit may supply no attributable range. Recover its text without guessing an identity.
  return { text: value, picked: [] };
}

/** Old sent messages store a message-wide everyone flag. A single visible @all identifies it unambiguously. */
export function editMessage(message: { text: string; mentions: Mention[]; everyone: boolean }): ComposerDraft {
  const picked: PickedMention[] = [...message.mentions];
  if (message.everyone) {
    const choices = [...message.text.matchAll(/(?<![\p{L}\p{M}\p{N}_])@all(?![\p{L}\p{M}\p{N}_])/gu)]
      .filter((match) => !picked.some((entry) => entry.start <= match.index && match.index < entry.start + entry.length));
    if (choices.length === 1) picked.push({ start: choices[0].index, length: EVERYONE.length });
  }
  return { text: message.text, picked };
}

/** Old browser drafts recorded a name per user but no positions, so only their text can be recovered. */
export function readDraft(draft: ComposerDraft | undefined): ComposerDraft {
  const text = typeof draft?.text === "string" ? draft.text : "";
  const picked = Array.isArray(draft?.picked) ? draft.picked.filter((entry) => entry && Number.isInteger(entry.start) && Number.isInteger(entry.length)
    && entry.start >= 0 && entry.length > 1 && entry.start + entry.length <= text.length && text[entry.start] === "@"
    && (typeof entry.user === "string" || (entry.user === undefined && text.slice(entry.start, entry.start + entry.length) === EVERYONE))) : [];
  return { text, picked };
}
