import { isMentionRef, type MentionRef } from "@open-workspace/core/mention";
import { EVERYONE, type Mention } from "@open-workspace/chat-contracts/text";

/** A missing reference identifies an explicit choice of Everyone. Positions are textarea (UTF-16) offsets. */
export interface PickedMention { ref?: MentionRef; start: number; length: number }
export interface ComposerDraft { text: string; picked: PickedMention[] }
export interface TextSelection { start: number; end: number; type: string }

/** Replacing any part of a selected name removes its reference, even if the replacement has the same letters. */
export function replaceText(draft: ComposerDraft, start: number, end: number, value: string, edit: "text" | "format" = "text"): ComposerDraft {
  const text = draft.text.slice(0, start) + value + draft.text.slice(end);
  const shift = value.length - (end - start);
  const picked: PickedMention[] = [];
  for (const entry of draft.picked) {
    const stop = entry.start + entry.length;
    // A toolbar-inserted closing underscore delimits italics. A typed underscore may extend a name.
    if (edit === "text" && stop === start && /^[\p{L}\p{M}\p{N}\p{Pc}]/u.test(text.slice(start))) continue;
    if (stop <= start) picked.push(entry);
    else if (entry.start >= end) picked.push({ ...entry, start: entry.start + shift });
  }
  return { text, picked };
}

/**
 * The text after speech was put into it by the voice input, as a draft: the stretch that changed replaces what was
 * there, so that the mentions chosen before and after it keep pointing at their names (CHAT-011, VOI-002).
 */
export function spokenInto(draft: ComposerDraft, next: string): ComposerDraft {
  const { text } = draft;
  let head = 0;
  while (head < text.length && head < next.length && text[head] === next[head]) head++;
  let tail = 0;
  while (tail < text.length - head && tail < next.length - head && text[text.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
  return replaceText(draft, head, text.length - tail, next.slice(head, next.length - tail));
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
  // A spell checker or external edit may supply no attributable range. Recover its text without guessing an identity.
  return { text: value, picked: [] };
}

function commonRanges(left: PickedMention[], right: PickedMention[]) {
  return left.filter((range) => right.some((other) =>
    other.ref?.kind === range.ref?.kind && other.ref?.id === range.ref?.id && other.start === range.start && other.length === range.length));
}

/** Track actual browser edits in this field. Browsers can undo a group of keystrokes as a single edit. */
export function createInputHistory(display = (text: string) => text) {
  let snapshots: ComposerDraft[] = [];
  let cursor = 0;
  let evictedRanges: PickedMention[] | undefined;
  return (draft: ComposerDraft, value: string, caret: number, type: string, before?: TextSelection): ComposerDraft => {
    // Choosing a mention, formatting, opening a different message or restoring a draft starts a new history.
    if (snapshots[cursor] !== draft) { snapshots = [draft]; cursor = 0; evictedRanges = undefined; }
    if (type === "historyUndo" || type === "historyRedo") {
      // Native undo restores the field, where an image occupies one position. Recover its original token
      // only from an unambiguous earlier draft. Equal-looking emoji need not have the same source length.
      const visible = display(value);
      const matching = snapshots.filter((entry, index) => (type === "historyUndo" ? index < cursor : index > cursor) && display(entry.text) === visible);
      if (matching.length && matching.every(entry => entry.text === matching[0].text)) value = matching[0].text;
      const crossesGap = evictedRanges !== undefined && (type === "historyUndo" || cursor === 0);
      if (matching.length === 1 && !crossesGap) {
        cursor = snapshots.indexOf(matching[0]);
        return matching[0];
      }
      // Identical text can have different recipients. Only restore ranges shared by every possible snapshot.
      let picked = matching.reduce((ranges, entry) => entry.text === value ? commonRanges(ranges, entry.picked) : [], matching[0]?.picked ?? []);
      if (crossesGap) picked = commonRanges(picked, evictedRanges!);
      evictedRanges = undefined;
      snapshots = [{ text: value, picked }];
      cursor = 0;
      return snapshots[0];
    }
    const next = applyInput(draft, value, caret, before);
    snapshots.length = cursor + 1;
    snapshots.push(next);
    // Keep the original state for a long typing group, plus its most recent input events.
    if (snapshots.length > 129) {
      const [evicted] = snapshots.splice(1, 1);
      evictedRanges = evictedRanges ? commonRanges(evictedRanges, evicted.picked) : evicted.picked;
    }
    cursor = snapshots.length - 1;
    return next;
  };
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
    && (isMentionRef(entry.ref) || (entry.ref === undefined && text.slice(entry.start, entry.start + entry.length) === EVERYONE))) : [];
  return { text, picked };
}
