import { imageEmojiUrl } from "@open-workspace/chat-contracts";
import { MESSAGE_LIMIT, textColors } from "@open-workspace/chat-contracts/text";
import type { RichDraft } from "./rich-draft.ts";

// Template contents stay inert. Only text, safe link destinations and Chat's own marks leave the template.
export function pastedRich(html: string): RichDraft | undefined {
  if (!html || html.length > 512_000) return;
  const template = document.createElement("template");
  template.innerHTML = html;
  const draft: RichDraft = { text: "", styles: [], picked: [] };
  function append(value: string, style = "") {
    draft.text += value;
    for (let i = 0; i < value.length; i++) draft.styles.push(style);
  }
  function line() { if (draft.text && !draft.text.endsWith("\n")) append("\n"); }
  function visit(node: Node, style = "", depth = 0) {
    if (depth > 64 || draft.text.length > MESSAGE_LIMIT) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      if (!/^\s*\n\s*$/.test(text) || style === "pre") append(text.replaceAll("\u00a0", " "), style);
      return;
    }
    if (!(node instanceof HTMLElement)) return;
    const tag = node.localName;
    const css = node.style;
    if (["style", "script", "noscript", "iframe", "object", "template", "head"].includes(tag) || node.hidden || css.display === "none") return;
    if (tag === "br") { append("\n"); return; }
    if (tag === "img") {
      const alt = node.getAttribute("alt") ?? "";
      if (imageEmojiUrl(alt) || /\p{Extended_Pictographic}/u.test(alt)) append(alt, style);
      return;
    }
    const block = /^(p|div|pre|blockquote|li|ul|ol|h[1-6]|tr)$/.test(tag);
    if (block) line();
    if (tag === "blockquote" && node.firstElementChild?.localName !== "p") append("> ");
    if (tag === "p" && node.parentElement?.localName === "blockquote") append("> ");
    if (tag === "li") {
      const list = node.parentElement;
      append(list?.localName === "ol" ? `${Array.from(list.children).indexOf(node) + 1}. ` : "- ");
    }
    if (tag === "td" && node.previousElementSibling) append("\t");
    if (tag === "pre" || (tag === "code" && node.classList.contains("ch-code-block"))) style = "pre";
    if (style !== "pre") {
      if (/^(b|strong|h[1-6])$/.test(tag) || css.fontWeight === "bold" || Number(css.fontWeight) >= 600) style += "*";
      const color = Object.entries(textColors).find(([, name]) => name === node.dataset.chatColor);
      if (color) style += color[0];
      if (tag === "u" || css.textDecoration.includes("underline") || css.textDecorationLine.includes("underline")) style += "U";
      if (tag === "em" || tag === "i" || css.fontStyle === "italic") style += "_";
      if (/^(s|strike|del)$/.test(tag) || css.textDecoration.includes("line-through") || css.textDecorationLine.includes("line-through")) style += "~";
      if (tag === "code" || style.includes("`")) style = "`";
      style = [...new Set(style)].join("");
    }
    for (const child of node.childNodes) visit(child, style, depth + 1);
    if (tag === "a") {
      const url = node.getAttribute("href") ?? "";
      if (/^https?:\/\/[^\s<>]+$/i.test(url) && url !== node.textContent?.trim()) append(" " + url);
    }
    if (block) line();
  }
  for (const node of template.content.childNodes) visit(node);
  draft.text = draft.text.trimEnd();
  draft.styles.length = draft.text.length;
  if (draft.text && draft.text.length <= MESSAGE_LIMIT) return draft;
}
