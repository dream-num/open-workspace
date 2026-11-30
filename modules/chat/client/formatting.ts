import { hasInlineTag, inlineDelimiters, inlineTags, MESSAGE_LIMIT, type InlineMark } from "@open-workspace/chat-contracts/text";
import { replaceText, type ComposerDraft } from "./mentions.ts";

/** The selection may include one or both visible delimiters, particularly across lines. */
function enclosed(text: string, start: number, end: number, mark: InlineMark, open: string, close: string) {
  const from = hasInlineTag(text, start - open.length, open) ? start : hasInlineTag(text, start, open) ? start + open.length : -1;
  const to = hasInlineTag(text, end, close) ? end : hasInlineTag(text, end - close.length, close) ? end - close.length : -1;
  if (from < 0 || from > to) return;
  if (open.length === 1 && inlineDelimiters(text, from - 1, to + 1, mark).open !== open) return;
  return { from, to, open, close, marked: true };
}

/** Put the marks inside each list item or paragraph, leaving the user's selection on the words. */
export function formatSelection(draft: ComposerDraft, start: number, end: number, mark: InlineMark) {
  const { text } = draft;
  const spans: { from: number; to: number; open: string; close: string; marked: boolean }[] = [];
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
        const tag = inlineTags[mark];
        const existing = enclosed(text, from, to, mark, tag.open, tag.close) ?? enclosed(text, from, to, mark, mark, mark);
        spans.push(existing ?? { from, to, ...inlineDelimiters(text, from, to, mark), marked: false });
      }
    }
    if (fence) inCodeBlock = !inCodeBlock;
    lineStart = lineEnd + 1;
    if (lineStart > end) break;
  }
  if (!spans.length) return;
  const remove = spans.every((span) => span.marked);
  const added = spans.reduce((count, span) => count + (span.marked ? 0 : span.open.length + span.close.length), 0);
  if (text.length + added > MESSAGE_LIMIT) return;
  let next = draft;
  let shift = 0;
  let first = start, last = end;
  for (const [index, span] of spans.entries()) {
    let from = span.from + shift, to = span.to + shift;
    if (remove) {
      next = replaceText(replaceText(next, to, to + span.close.length, ""), from - span.open.length, from, "");
      from -= span.open.length;
      to -= span.open.length;
      shift -= span.open.length + span.close.length;
    } else if (!span.marked) {
      next = replaceText(replaceText(next, to, to, span.close, "format"), from, from, span.open, "format");
      from += span.open.length;
      to += span.open.length;
      shift += span.open.length + span.close.length;
    }
    if (index === 0) first = from;
    last = to;
  }
  return { draft: next, start: first, end: last };
}
