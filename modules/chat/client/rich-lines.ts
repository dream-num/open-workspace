import { changeRich, type RichDraft } from "./rich-draft.ts";

export type LineFormat = "bullet" | "number" | "quote" | "pre";

function lineAt(draft: RichDraft, at: number) {
  const { text, styles } = draft;
  const start = !at ? 0 : text.lastIndexOf("\n", at - 1) + 1;
  const stop = text.indexOf("\n", at);
  const end = stop < 0 ? text.length : stop;
  const line = text.slice(start, end);
  let format: LineFormat | undefined;
  let prefix = "";
  if (styles[start] === "pre" || (!line && styles[start - 1] === "pre")) format = "pre";
  else if (line.startsWith(">")) {
    format = "quote";
    prefix = line.startsWith("> ") ? "> " : ">";
  } else {
    prefix = /^[ \t]*(?:[-*•]|\d+[.)])[ \t]+/.exec(line)?.[0] ?? "";
    if (prefix) format = /\d/.test(prefix) ? "number" : "bullet";
  }
  return { start, end, format, prefix };
}

export function lineFormat(draft: RichDraft, at: number) {
  return lineAt(draft, at).format;
}

function plainEdit(draft: RichDraft, start: number, end: number, value: string) {
  return changeRich(draft, start, end, value, Array<string>(value.length).fill(""));
}

function renumber(draft: RichDraft, after: number, number: number) {
  let next = draft;
  let end = next.text.indexOf("\n", after);
  while (end !== -1) {
    const line = lineAt(next, end + 1);
    if (line.format !== "number") break;
    const prefix = line.prefix.replace(/\d+/, String(++number));
    if (prefix !== line.prefix) next = plainEdit(next, line.start, line.start + line.prefix.length, prefix);
    end = next.text.indexOf("\n", line.start);
  }
  return next;
}

/** Return continues a line format. Return on its empty last line leaves it. */
export function breakLine(draft: RichDraft, start: number, end: number, soft = false) {
  const line = lineAt(draft, start);
  const body = line.start + line.prefix.length;
  if (line.format === "pre") {
    const leave = !soft && start === end && start === line.start && start === line.end && draft.styles[start - 1] === "pre";
    const from = leave ? start - 1 : start;
    return { next: changeRich(draft, from, end, "\n", [leave ? "" : "pre"]), caret: from + 1 };
  }
  if (soft || !line.prefix || start < body) return { next: plainEdit(draft, start, end, "\n"), caret: start + 1 };
  if (start === end && !draft.text.slice(body, line.end).trim()) {
    return { next: plainEdit(draft, line.start, line.end, ""), caret: line.start };
  }
  const number = Number.parseInt(line.prefix, 10) + 1;
  const prefix = line.format === "number" && Number.isSafeInteger(number) ? line.prefix.replace(/\d+/, String(number)) : line.prefix;
  const next = plainEdit(draft, start, end, "\n" + prefix);
  const caret = start + 1 + prefix.length;
  return { next: Number.isSafeInteger(number) ? renumber(next, caret, number) : next, caret };
}

/** Change whole lines but keep a collapsed caret collapsed and map both ends of a selection. */
export function formatLines(draft: RichDraft, start: number, end: number, format: LineFormat) {
  const first = lineAt(draft, start);
  const lines = [first];
  let last = first;
  while (last.end + 1 < end) {
    last = lineAt(draft, last.end + 1);
    lines.push(last);
  }
  const remove = lines.every(line => line.format === format);
  if (format === "pre") {
    let from = first.start, to = last.end;
    while (from > 0 && draft.styles[from - 1] === "pre") from--;
    while (to < draft.text.length && draft.styles[to] === "pre") to++;
    const styles = draft.styles.length ? draft.styles.slice() : Array<string>(draft.text.length).fill("");
    styles.fill(remove ? "" : "pre", from, to);
    return { next: { ...draft, styles }, start, end, pending: from === to && !remove ? "pre" : undefined };
  }
  let next = draft;
  let shift = 0;
  let number = 0;
  if (first.start > 0) {
    const previous = lineAt(draft, first.start - 1);
    if (previous.format === "number") number = Number.parseInt(previous.prefix, 10);
  }
  for (const line of lines) {
    if (line.format === "pre") continue;
    const at = line.start + shift;
    const prefix = remove ? "" : format === "number" ? `${++number}. ` : format === "quote" ? "> " : "- ";
    next = plainEdit(next, at, at + line.prefix.length, prefix);
    const delta = prefix.length - line.prefix.length;
    if (line === first) start = Math.max(at + prefix.length, start + delta);
    end = Math.max(at + prefix.length, end + delta);
    shift += delta;
  }
  if (format === "number" && !remove) next = renumber(next, last.end + shift, number);
  return { next, start, end };
}
