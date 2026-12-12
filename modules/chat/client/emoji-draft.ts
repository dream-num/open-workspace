import { imageEmojiPattern, imageEmojiUrl } from "@open-workspace/chat-contracts";
import type { TextSelection } from "./mentions.ts";

// A native editing position for each image. Genuine spaces are never expanded:
// the offsets below belong only to images parsed from the canonical draft.
export const emojiSpace = "\u3000";
interface Slot { at: number; start: number; token: string }

const literal = /\x60\x60\x60[\s\S]*?(?:\x60\x60\x60|$)|\x60[^\x60\n]*(?:\x60|$)|\[code\][\s\S]*?(?:\[\/code\]|$)|https?:\/\/\S+/gi;

export function emojiQuery(value: string, caret: number) {
  if (!value.includes(":")) return;
  const before = value.slice(0, caret);
  const match = /(?:^|[\s([{:\p{Extended_Pictographic}\ufe0f\p{Script=Han}])(:[\p{L}\p{N}_+-]{0,36})$/u.exec(before);
  if (!match) return;
  const start = caret - match[1].length;
  for (const range of before.matchAll(literal)) {
    if (range.index + range[0].length > start) return;
  }
  return { start, query: match[1].slice(1) };
}

export function draftPattern(drawings: readonly string[]) {
  return new RegExp(`${imageEmojiPattern.source}|(?<!\\u200d)(?:${drawings.join("|")})(?![\\u200d\\ufe0e\\ufe0f]|\\p{Emoji_Modifier}|\\p{Mark})`, "gu");
}

export function emojiDraft(source: string, pattern = imageEmojiPattern) {
  const slots: Slot[] = [];
  let value = source;
  const matches = source.matchAll(pattern);
  const excluded = source.matchAll(literal);
  let range = excluded.next().value;
  let start = 0;
  let field = "";
  for (const match of matches) {
    const token = match[0];
    if (token.startsWith(":") && !imageEmojiUrl(token)) continue;
    while (range && range.index + range[0].length <= match.index) range = excluded.next().value;
    if (range && range.index <= match.index) continue;
    field += source.slice(start, match.index);
    slots.push({ at: field.length, start: match.index, token });
    field += emojiSpace;
    start = match.index + token.length;
    if (slots.length === 24) break;
  }
  if (start) value = field + source.slice(start);

  function toSource(offset: number) {
    let result = offset;
    for (const slot of slots) {
      if (slot.at >= offset) break;
      result += slot.token.length - 1;
    }
    return result;
  }

  function toField(offset: number) {
    let result = offset;
    for (const slot of slots) {
      if (slot.start >= offset) break;
      result -= Math.min(offset - slot.start - 1, slot.token.length - 1);
    }
    return result;
  }

  // Only the range touched by the browser is new text. Bound the common prefix
  // by the caret so deleting one of two adjacent images keeps the correct one.
  function read(next: string, caret: number, before?: TextSelection) {
    const range = before && { ...before, start: toSource(before.start), end: toSource(before.end) };
    if (!slots.length) return { text: next, caret, range };
    let left = 0;
    const limit = Math.min(caret, before?.start ?? caret, value.length);
    while (left < limit && value[left] === next[left]) left++;
    let tail = 0;
    while (tail < value.length - left && tail < next.length - caret && value[value.length - 1 - tail] === next[next.length - 1 - tail]) tail++;
    const prefix = source.slice(0, toSource(left));
    const text = prefix + next.slice(left, next.length - tail) + source.slice(toSource(value.length - tail));
    return { text, caret: prefix.length + caret - left, range };
  }
  return { value, slots, toSource, toField, read };
}
