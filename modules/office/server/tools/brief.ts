import {
  DashStyleType, DocumentFlavor, generateRandomId, HorizontalAlign, NamedStyleType, VerticalAlign,
  type IDocumentData, type IStyleData, type IWorkbookData,
} from "@univerjs/core";
import { ShapeFillEnum, ShapeLineTypeEnum, ShapeTypeEnum } from "@univerjs-pro/engine-shape";
import {
  applySlideElementPlainText, PageElementTypeEnum, PlaceholderTypeEnum, SlideBackgroundTypeEnum,
  type ISlideData, type ISlidePageElement, type ISlidePlaceholderElement,
} from "@univerjs-pro/slides";
import type { NewSlide } from "./slides.ts";

// Applied only to fresh agent-authored content. Existing files and organization templates own their formatting.
const ink = "#102741";
const teal = "#006D67";
const mint = "#60E2BF";
const mist = "#EEF5F8";
const white = "#FFFFFF";

/** Preserve Markdown spans, native list IDs, table offsets and heading levels. */
export function formatBriefDocument(doc: IDocumentData) {
  const body = doc.body;
  if (!body?.paragraphs) return;
  const runs = body.textRuns ??= [];
  const paged = doc.documentStyle?.documentFlavor === DocumentFlavor.TRADITIONAL;
  const original = runs.slice();
  let span = 0;
  let start = 0;
  for (const paragraph of body.paragraphs) {
    const style = paragraph.paragraphStyle ??= {};
    const title = style.namedStyleType === NamedStyleType.HEADING_1;
    while (span < original.length && original[span].ed <= start) span++;
    const plain = paragraph.startIndex > start && (!original[span] || original[span].st >= paragraph.startIndex);
    if (title || style.namedStyleType === NamedStyleType.HEADING_2) {
      const ts = { fs: title ? 26 : 16, bl: 1, cl: { rgb: title ? ink : teal } };
      style.textStyle = ts;
      style.spaceAbove = { v: start ? 14 : 0 };
      style.spaceBelow = { v: title ? 12 : 5 };
      if (title) style.borderBottom = { dashStyle: DashStyleType.SOLID, color: { rgb: teal }, width: 2, padding: 6 };
      if (plain) runs.push({ st: start, ed: paragraph.startIndex, ts });
    } else if (paged && plain && !style.namedStyleType) {
      style.lineSpacing = 1.45;
      style.spaceBelow = { v: 6 };
      runs.push({ st: start, ed: paragraph.startIndex, ts: { fs: 12, cl: { rgb: ink } } });
    }
    start = paragraph.startIndex + 1;
  }
  runs.sort((a, b) => a.st - b.st);
  for (const table of Object.values(doc.tableSource ?? {})) {
    const header = table.tableRows[0];
    if (header?.repeatHeaderRow) for (const cell of header.tableCells) cell.backgroundColor = { rgb: "#CCF3E9" };
  }
}

/** Estimate the display width of a short label in units of Latin characters. */
function textWidth(value: string) {
  return value.replace(/[^\u0000-\u00ff]/gu, "xx").length;
}

/** Style a rectangular table in place without shifting cell references or coercing the values. */
export function formatBriefSheet(book: IWorkbookData) {
  const sheet = book.sheets[book.sheetOrder[0]];
  const cells = sheet?.cellData;
  if (!sheet || !cells?.[0]) return;
  const heading = Object.values(cells[0]).filter(cell => (cell?.v != null && cell.v !== "") || cell?.f);
  const first = cells[0][0];
  const header = heading.length === 1 && typeof first?.v === "string" && first.v.trim() && !first.f ? 1 : 0;
  const labels = Object.entries(cells[header] ?? {});
  if (labels.length < 2 || !labels.every(([key, cell], i) => Number(key) === i && typeof cell?.v === "string" && cell.v.trim() && !cell.f)) return;
  const styles: Record<string, IStyleData> = {
    title: { bg: { rgb: ink }, cl: { rgb: white }, bl: 1, fs: 17, ht: HorizontalAlign.LEFT },
    header: { bg: { rgb: teal }, cl: { rgb: white }, bl: 1, fs: 11 },
    odd: { bg: { rgb: white }, cl: { rgb: ink } },
    even: { bg: { rgb: mist }, cl: { rgb: ink } },
    result: { bg: { rgb: "#DDF7F0" }, cl: { rgb: teal }, bl: 1 },
    total: { bg: { rgb: ink }, cl: { rgb: mint }, bl: 1, fs: 12 },
  };
  for (const [name, style] of Object.entries(styles)) {
    book.styles["brief-" + name] = { vt: VerticalAlign.MIDDLE, ht: HorizontalAlign.CENTER, ...style };
  }
  sheet.tabColor = teal;
  const rowData = sheet.rowData ??= {};
  const columnData = sheet.columnData ??= {};
  const rows = Object.keys(cells).map(Number);
  const widths = Array<number>(labels.length).fill(106);
  for (const row of rows) {
    const values = cells[row];
    const total = row === rows.at(-1) && Object.values(values).some(cell => /^=(SUM|SUBTOTAL|AVERAGE)\(/i.test(cell?.f ?? ""));
    rowData[row] = { h: row < header ? 58 : row === header || total ? 40 : 34 };
    for (const key of Object.keys(values)) {
      const col = Number(key);
      const cell = values[col];
      if (!cell) continue;
      if (row < header) cell.s = "brief-title";
      else if (row === header) cell.s = "brief-header";
      else if (total) cell.s = "brief-total";
      else if (cell.f) cell.s = "brief-result";
      else cell.s = row % 2 ? "brief-odd" : "brief-even";
      if (row >= header && col < widths.length && typeof cell.v === "string") {
        widths[col] = Math.min(360, Math.max(widths[col], textWidth(cell.v) * 8 + 38));
      }
    }
  }
  widths.forEach((w, col) => { columnData[col] = { w }; });
  if (header) (sheet.mergeData ??= []).push({ startRow: 0, endRow: 0, startColumn: 0, endColumn: labels.length - 1 });
}

/** Keep the actual title and body as editable, layout-bound placeholders. */
function lettering(element: ISlidePlaceholderElement, size: number, color: string, bold: boolean) {
  return applySlideElementPlainText({ ...element, custom: { ...element.custom, brief: true } }, element.text ?? "", {
    textStyle: { ff: "Arial", fs: size, bl: bold ? 1 : 0, cl: { rgb: color } },
    horizontalAlign: HorizontalAlign.LEFT, verticalAlign: VerticalAlign.MIDDLE,
  }) ?? element;
}

/** The standard Univer deck is 960 by 540. Respect layouts the author chose explicitly. */
export function formatBriefSlides(deck: ISlideData, slides: NewSlide[]) {
  for (const [index, id] of deck.slideOrder.entries()) {
    const page = deck.slides[id];
    const spec = slides[index];
    if (!spec?.title || (spec.layout && spec.layout !== "title_and_body" && spec.layout !== "title")) continue;
    const lead = index === 0;
    const closing = index > 1 && index === slides.length - 1;
    const dark = lead || closing;
    const lines = (spec.body ?? "").split("\n");
    const compact = textWidth(spec.title) <= 32 && lines.length <= 4 && lines.every(line => textWidth(line) <= (lines.length <= 2 ? 48 : 33));
    const split = compact && (dark || index % 2 === 0);
    const backdrop = dark ? ink : "#F4F8FB";
    page.background = { type: SlideBackgroundTypeEnum.Solid, color: backdrop };
    const art: ISlidePageElement[] = [];
    const shape = (left: number, top: number, width: number, height: number, color: string, shapeType = ShapeTypeEnum.Rect) => {
      art.push({
        id: generateRandomId(10), type: PageElementTypeEnum.Shape, transform: { left, top, width, height },
        shapeData: { shapeType, fill: { fillType: ShapeFillEnum.SolidFill, color }, stroke: { lineStrokeType: ShapeLineTypeEnum.NoLine, width: 0 } },
      });
    };
    shape(60, 52, 64, 7, dark ? mint : teal);
    shape(130, 52, 20, 7, "#5292FF");
    shape(60, 484, 840, 2, dark ? "#33506A" : "#D7E6EC");
    shape(60, 484, 840 * (index + 1) / deck.slideOrder.length, 2, dark ? mint : teal);
    if (split && closing) {
      // Close on the same palette as the cover, with the rings aligned on a single point.
      [330, 282, 232, 180, 126, 70].forEach((size, i) => {
        const color = ["#193F68", ink, "#2654B8", ink, "#0BA39D", mint][i];
        shape(738 - size / 2, 264 - size / 2, size, size, color, ShapeTypeEnum.Ellipse);
      });
    } else if (split && !lead && index % 4 === 2) {
      for (const [i, color] of ["#2654B8", "#3C84F6", "#0BA39D", mint].entries()) {
        shape(574 + i * 47, 190 - i * 30, 182, 182, color, ShapeTypeEnum.Ellipse);
        shape(610 + i * 47, 226 - i * 30, 110, 110, backdrop, ShapeTypeEnum.Ellipse);
      }
    } else if (split && !lead) {
      const bars = ["#2654B8", "#3C84F6", "#0BA39D", mint];
      bars.forEach((color, i) => {
        shape(575 + i * 84, 212 - i * 40, 66, 226, color, ShapeTypeEnum.RoundRect);
      });
    } else if (split) {
      // An offset series of circles builds an editable layered crescent on the cover.
      const bands = ["#193F68", "#2654B8", "#3C84F6", "#0BA39D", mint, backdrop];
      bands.forEach((color, i) => {
        const diameter = 328 - i * 41;
        shape(580 + i * 32, 94 + i * 25, diameter, diameter, color, ShapeTypeEnum.Ellipse);
      });
    } else {
      if (!dark && index % 4 === 3) shape(60, 190, 840, 262, "#E2F3F1", ShapeTypeEnum.RoundRect);
      else shape(60, 171, 840, 2, dark ? "#33506A" : "#D7E6EC");
      shape(60, 207, 5, 227, dark ? mint : teal);
    }
    for (const element of Object.values(page.elements)) {
      if (element.type !== PageElementTypeEnum.Placeholder) continue;
      const title = element.placeholder.type === PlaceholderTypeEnum.Title || element.placeholder.type === PlaceholderTypeEnum.CenterTitle;
      if (title) {
        element.transform = split ? { left: 60, top: 92, width: 492, height: 166 } : { left: 60, top: 70, width: 840, height: 94 };
        // Univer uses points for the text and pixels for the frame. Allow for CJK glyphs and insets.
        const size = Math.min(lead ? 48 : 36, Math.max(20, Math.floor((split ? 680 : 1160) / textWidth(spec.title))));
        page.elements[element.id] = lettering(element, size, dark ? white : ink, true);
      } else {
        element.transform = split ? { left: 60, top: 261, width: 486, height: 192 } : { left: 96, top: 185, width: 792, height: 275 };
        let size = compact ? 22 : 18;
        if (split) {
          const longest = Math.max(1, ...lines.map(textWidth));
          size = Math.max(14, Math.min(size, Math.floor(650 / longest)));
        }
        const formatted = lettering(element, size, dark ? mint : teal, false);
        if (formatted.type === PageElementTypeEnum.Placeholder) {
          const paragraphs = formatted.placeholder.textConfig?.textData?.body?.paragraphs ?? [];
          for (const p of paragraphs.slice(1)) if (p.paragraphStyle) p.paragraphStyle.spaceAbove = { v: compact ? 14 : 6 };
        }
        page.elements[element.id] = formatted;
      }
    }
    for (const element of art) page.elements[element.id] = element;
    page.elementOrder = [...art.map(element => element.id), ...page.elementOrder];
  }
}
