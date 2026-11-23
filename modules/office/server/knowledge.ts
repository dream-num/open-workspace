import type { SourcePassage } from "@open-workspace/core/knowledge";
import type { IDocumentData, IWorkbookData } from "@univerjs/core";
import type { ISlideData } from "@univerjs-pro/slides";
import { slideElementText } from "./slide-text.ts";

function language(tag: unknown) {
  if (typeof tag !== "string" || !tag) return "und";
  // Univer stores locales such as zhCN and jaJP. Keep an ordinary BCP 47 tag when a source already has one.
  try { return Intl.getCanonicalLocales(tag.replace(/^([a-z]{2,3})([A-Z]{2})$/, "$1-$2"))[0] ?? "und"; }
  catch { return "und"; }
}
const plain = (s: string) => s.replace(/[\u0000-\u0008\u000b-\u001f]/gu, " ").trim();

export function officePassages(kind: string, snapshot: unknown): SourcePassage[] {
  const passages: SourcePassage[] = [];
  if (!snapshot || typeof snapshot !== "object") return passages;
  const locale = language((snapshot as { locale?: string }).locale);
  const add = (anchor: SourcePassage["anchor"], text: string | undefined) => {
    if (text && plain(text)) passages.push({ key: JSON.stringify(anchor), anchor, language: locale, text: plain(text) });
  };
  if (kind === "doc" || kind === "smartdoc") {
    const doc = snapshot as IDocumentData;
    const collect = (body: IDocumentData["body"], segmentId?: string) => {
      if (!body?.dataStream) return;
      for (const match of body.dataStream.matchAll(/[^\r\n]+/gu)) {
        add({ kind: "paragraph", start: match.index, ...(segmentId ? { segmentId } : {}) }, match[0]);
      }
    };
    collect(doc.body);
    for (const [segmentId, segment] of [...Object.entries(doc.headers ?? {}), ...Object.entries(doc.footers ?? {})]) collect(segment.body, segmentId);
  } else if (kind === "sheet") {
    const book = snapshot as IWorkbookData;
    for (const sheetId of book.sheetOrder ?? []) {
      const sheet = book.sheets?.[sheetId];
      for (const [row, cells] of Object.entries(sheet?.cellData ?? {})) {
        for (const column of Object.keys(cells ?? {})) {
          const cell = sheet?.cellData?.[Number(row)]?.[Number(column)];
          const text = cell?.p?.body?.dataStream ?? (cell?.v === undefined || cell.v === null ? undefined : String(cell.v));
          add({ kind: "cell", sheetId, row: Number(row), column: Number(column) }, text);
        }
      }
    }
  } else if (kind === "slide") {
    const deck = snapshot as ISlideData;
    for (const slideId of deck.slideOrder ?? []) {
      const slide = deck.slides?.[slideId];
      if (!slide) continue;
      for (const elementId of slide.elementOrder ?? []) {
        const element = slide.elements[elementId];
        if (element) add({ kind: "slide", slideId, elementId }, slideElementText(element));
      }
      add({ kind: "slide", slideId }, slide.speakerNotes);
    }
  }
  return passages;
}
