import { MESSAGE_LIMIT } from "@open-workspace/chat-contracts/text";
import { replaceText, type ComposerDraft } from "./mentions.ts";

/** Put the marks inside each list item or paragraph, leaving the user's selection on the words. */
export function formatSelection(draft: ComposerDraft, start: number, end: number, mark: string) {
  const { text } = draft;
  const spans: { from: number; to: number; marked: boolean }[] = [];
  let lineStart = 0;
  let inCodeBlock = false;
  for (const line of text.split("\n")) {
    const lineEnd = lineStart + line.length;
    const fence = line.trim() === "```";
    if (!inCodeBlock && !fence && lineStart <= end && lineEnd >= start) {
      const prefix = /^(?:\s*(?:[-*•]|\d+[.)])\s+)/.exec(line)?.[0].length ?? 0;
      let from = Math.max(start, lineStart + prefix);
      let to = Math.min(end, lineEnd);
      while (from < to && /\s/.test(text[from])) from++;
      while (from < to && /\s/.test(text[to - 1])) to--;
      if (from < to || (start === end && from === to)) {
        // Selecting the visible marks as well as the words still toggles that span off.
        if (to - from >= 2 && text[from] === mark && text[to - 1] === mark) {
          from++;
          to--;
        } else if (from < to && text[from - 1] === mark && text[to - 1] === mark) {
          to--;
        } else if (from < to && text[from] === mark && text[to] === mark) {
          from++;
        }
        spans.push({ from, to, marked: text[from - 1] === mark && text[to] === mark });
      }
    }
    if (fence) inCodeBlock = !inCodeBlock;
    lineStart = lineEnd + 1;
    if (lineStart > end) break;
  }
  if (!spans.length) return;
  const remove = spans.every((span) => span.marked);
  if (!remove && text.length + 2 * spans.filter((span) => !span.marked).length > MESSAGE_LIMIT) return;
  let next = draft;
  let shift = 0;
  let first = start, last = end;
  for (const [index, span] of spans.entries()) {
    let from = span.from + shift, to = span.to + shift;
    if (remove) {
      next = replaceText(replaceText(next, to, to + 1, ""), from - 1, from, "");
      from--; to--; shift -= 2;
    } else if (!span.marked) {
      next = replaceText(replaceText(next, to, to, mark, "format"), from, from, mark, "format");
      from++; to++; shift += 2;
    }
    if (index === 0) first = from;
    last = to;
  }
  return { draft: next, start: first, end: last };
}
