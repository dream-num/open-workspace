import { blocks, inlineDelimiters, inlineTags, isColorMark, namedLinks, type Inline, type InlineMark } from "@open-workspace/chat-contracts/text";
import { replaceText, type ComposerDraft } from "./mentions.ts";

// One style per UTF-16 position, the same units as the editor, mentions and Chat's 4096-character limit.
export interface RichDraft extends ComposerDraft { styles: string[] }

export function readRich(draft: ComposerDraft): RichDraft {
  const { text, picked } = draft;
  const plain: RichDraft = { ...draft, styles: [] };
  if (!/[*_~\x60]|\[(?:b|s|i|u|code|color=\w+)\]|\]\(https?:|^>|^(?:\s*[-•]|\s*\d+[.)])\s/m.test(text)) return plain;
  // The reader accepts an unfinished fence. While typing, keep its delimiters until it has a body and a closing line.
  if (text.includes("```")) {
    const lines = text.split("\n");
    let opening = -1;
    for (let index = 0; index < lines.length; index++) {
      if (lines[index].trim() !== "```") continue;
      if (opening === -1) opening = index;
      else {
        if (!lines.slice(opening + 1, index).join("\n")) return plain;
        opening = -1;
      }
    }
    if (opening !== -1) return plain;
  }
  const mentions = picked.flatMap(({ ref, start, length }) => ref ? [{ ref, start, length }] : []);
  const result: RichDraft = { text: "", styles: [], picked: [] };
  let offset = 0;
  function append(value: string, style = "") {
    const start = text.indexOf(value, offset);
    if (start >= 0) {
      for (const mention of picked) {
        if (mention.start >= start && mention.start + mention.length <= start + value.length) {
          result.picked.push({ ...mention, start: result.text.length + mention.start - start });
        }
      }
      offset = start + value.length;
    }
    result.text += value;
    for (let i = 0; i < value.length; i++) result.styles.push(style);
  }
  function inline(nodes: Inline[], style = "") {
    for (const node of nodes) {
      if (node.type === "color") inline(node.children, withMark(style, node.mark, false));
      else if ("children" in node) inline(node.children, style + ({ bold: "*", italic: "_", underline: "U", strike: "~" })[node.type]);
      else if (node.type === "link" && node.source) append(node.source, style);
      else append(node.text, node.type === "code" ? "`" : style);
    }
  }
  for (const [index, block] of blocks(text, mentions).entries()) {
    if (index) append("\n");
    if (block.type === "paragraph") {
      if (block.quote) append(block.quote);
      inline(block.children);
    }
    else if (block.type === "code") append(block.text, "pre");
    else for (const [at, item] of block.items.entries()) {
      if (at) append("\n");
      const prefix = /^(\s*)([-*•]|\d+[.)])\s+/.exec(text.slice(offset).split("\n", 1)[0]);
      append(prefix?.[0] ?? (block.ordered ? `${at + 1}. ` : "- "));
      inline(item);
    }
  }
  return result;
}

export function styled(draft: RichDraft) {
  return draft.styles.some(Boolean) || /^>|^\s*(?:[-*•]|\d+[.)])\s/m.test(draft.text) || !namedLinks(draft.text).next().done;
}

export function changeRich(draft: RichDraft, start: number, end: number, value: string, styles: string[]) {
  const next = replaceText(draft, start, end, value);
  const before = draft.styles.length ? draft.styles : Array<string>(draft.text.length).fill("");
  return { ...next, styles: [...before.slice(0, start), ...styles, ...before.slice(end)] };
}

export function withMark(style: string, mark: InlineMark, remove: boolean) {
  if (style === "pre") return style;
  const rest = isColorMark(mark) ? [...style].filter(key => !isColorMark(key)).join("") : style.replaceAll(mark, "");
  if (remove) return rest;
  return mark === "`" ? mark : rest.replace("`", "") + mark;
}

export function toggleMark(draft: RichDraft, start: number, end: number, mark: InlineMark) {
  const styles = Array.from({ length: draft.text.length }, (_, i) => draft.styles[i] ?? "");
  const remove = styles.slice(start, end).every((style, i) => /\s/.test(draft.text[start + i]) || style.includes(mark));
  for (let at = start; at < end; at++) {
    styles[at] = withMark(styles[at], mark, remove);
  }
  return { ...draft, styles };
}

// Serialize only supported marks. Never send pasted HTML or trust a clipboard mention identity.
export function writeRich({ text, picked, styles }: RichDraft): ComposerDraft {
  let value = "";
  const offsets: number[] = [];
  for (let at = 0; at < text.length;) {
    let end = at + 1;
    const style = styles[at] ?? "";
    while (end < text.length && styles[end] === style && (style === "pre" || (text[at] !== "\n" && text[end] !== "\n"))) end++;
    let from = at, to = end;
    const prefix = (at === 0 || text[at - 1] === "\n") && /^(?:> ?|[ \t]*(?:[-*•]|\d+[.)])[ \t]+)/.exec(text.slice(at));
    if (prefix) from = Math.min(to, at + prefix[0].length);
    while (from < to && /\s/.test(text[from])) from++;
    while (from < to && /\s/.test(text[to - 1])) to--;
    let open = "", close = "";
    if (style === "pre") {
      from = at;
      to = end;
      open = "```\n";
      close = "\n```";
    } else if (to > from) {
      for (const mark of style as Iterable<InlineMark>) {
        const tag = inlineDelimiters(text, from, to, mark);
        const pair = style.length > 1 || text.slice(from, to).includes(mark) ? inlineTags[mark] : tag;
        open += pair.open;
        close = pair.close + close;
      }
    }
    for (let i = at; i < end; i++) {
      if (i === from) value += open;
      if (i === to) value += close;
      offsets[i] = value.length;
      value += text[i];
    }
    if (to === end) value += close;
    at = end;
  }
  return { text: value, picked: picked.flatMap(entry => {
    // Code is literal. A hidden pick must never notify a person or the whole conversation.
    if (styles.slice(entry.start, entry.start + entry.length).some(style => style === "pre" || style.includes("`"))) return [];
    const start = offsets[entry.start];
    return value.slice(start, start + entry.length) === text.slice(entry.start, entry.start + entry.length) ? [{ ...entry, start }] : [];
  }) };
}
