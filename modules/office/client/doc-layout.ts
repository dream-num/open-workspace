import {
  BlockType, BooleanNumber, createParagraphId, createSectionId, DashStyleType, DataStreamTreeTokenType as Token,
  DrawingTypeEnum, generateRandomId, HorizontalAlign, ImageSourceType, NamedStyleType, PositionedObjectLayoutType, PresetListType, TableLayoutType, TableSizeType, TabStopAlignment, WrapTextType,
  type IDocDrawingBase, type IDocumentData, type IParagraphStyle, type ITextStyle,
} from "@univerjs/core";
import { buildDocTransform, docDrawingPositionToTransform } from "@univerjs/docs";
import { genTableSource, getTableColumn } from "@univerjs/docs-ui";
import { ornament } from "./doc-banners";
import { printedPhoto, type Photograph } from "./starter-photos";

interface TypeStyle {
  size?: number;
  color?: string;
  bold?: boolean;
  face?: string;
  italic?: boolean;
}

interface Line extends TypeStyle {
  before?: number;
  after?: number;
  spacing?: number;
  align?: HorizontalAlign;
  rule?: string;
  background?: string;
  heading?: NamedStyleType;
  nextPage?: boolean;
  inset?: number;
  checked?: boolean;
}

interface Grid {
  widths: number[];
  header?: string;
  headerInk?: string;
  stripe?: string;
  color?: string;
  size?: number;
  emphasizeFirst?: boolean;
  rowColors?: string[];
  right?: number[];
}

export type DocLayout = ReturnType<typeof docLayout>;

/** Compose the editor's native stream and index its paragraphs, inline objects and table cells as we write. */
export function docLayout(doc: IDocumentData, smart: boolean) {
  const body = doc.body!;
  const style = doc.documentStyle!;
  const width = smart ? 824 : 666;
  style.autoHyphenation = BooleanNumber.FALSE;
  if (!smart) {
    style.marginLeft = style.marginRight = 64;
    style.marginTop = style.marginBottom = 54;
  }
  body.dataStream = "";
  body.textRuns = [];
  body.paragraphs = [];
  body.sectionBreaks = [];
  body.customBlocks = [];
  body.tables = [];
  const paragraphIds = new Set<string>();
  const sectionIds = new Set<string>();
  const listId = generateRandomId(9);
  const serif = "Georgia";
  const sans = "Arial";

  function type(options: TypeStyle): ITextStyle {
    return {
      ff: options.face ?? sans, fs: options.size ?? (smart ? 13 : 12), cl: { rgb: options.color ?? "#24282c" },
      bl: options.bold ? BooleanNumber.TRUE : BooleanNumber.FALSE,
      it: options.italic ? BooleanNumber.TRUE : BooleanNumber.FALSE,
    };
  }
  function paragraph(value: string, line: Line = {}) {
    const st = body.dataStream.length;
    if (line.bold && / {8,}/.test(value)) value = value.replace(/ {8,}/, Token.TAB);
    const ts = type(line);
    body.dataStream += value;
    const end = body.dataStream.length;
    if (end > st) body.textRuns!.push({ st, ed: end, ts });
    const paragraphStyle: IParagraphStyle = {
      textStyle: ts, spaceAbove: { v: line.before ?? 0 }, spaceBelow: { v: line.after ?? 8 },
      lineSpacing: line.spacing ?? 1.18, horizontalAlign: line.align ?? HorizontalAlign.LEFT,
    };
    if (value.includes(Token.TAB)) paragraphStyle.tabStops = [{ alignment: TabStopAlignment.END, offset: width - 4 }];
    if (line.heading) {
      paragraphStyle.namedStyleType = line.heading;
      paragraphStyle.headingId = generateRandomId(12);
      paragraphStyle.keepNext = BooleanNumber.TRUE;
    }
    if (line.nextPage) paragraphStyle.pageBreakBefore = BooleanNumber.TRUE;
    if (line.rule) paragraphStyle.borderBottom = { color: { rgb: line.rule }, width: 2, padding: 5, dashStyle: DashStyleType.SOLID };
    if (line.background) paragraphStyle.shading = { backgroundColor: { rgb: line.background } };
    if (line.inset) paragraphStyle.indentStart = { v: line.inset };
    const bullet = line.checked === undefined ? undefined : {
      listId, listType: line.checked ? PresetListType.CHECK_LIST_CHECKED : PresetListType.CHECK_LIST, nestingLevel: 0,
    };
    body.paragraphs!.push({ startIndex: end, paragraphId: createParagraphId(paragraphIds), paragraphStyle, bullet });
    body.dataStream += Token.PARAGRAPH;
  }
  function section() {
    body.sectionBreaks!.push({ startIndex: body.dataStream.length, sectionId: createSectionId(sectionIds) });
    body.dataStream += Token.SECTION_BREAK;
  }
  function title(value: string, line: Line = {}) {
    paragraph(value, { bold: true, size: smart ? 34 : 44, after: 12, spacing: 1.03, heading: NamedStyleType.TITLE, ...line });
  }
  function heading(value: string, line: Line = {}) {
    paragraph(value, { size: 18, bold: true, before: 13, after: 7, heading: NamedStyleType.HEADING_1, ...line });
  }
  function label(value: string, line: Line = {}) {
    paragraph(value, { size: 10, bold: true, after: 14, ...line });
  }
  function drawingBlock(source: string, alt: string, height: number, w: number, line: Line = {}) {
    const drawingId = generateRandomId(10);
    const docTransform = buildDocTransform(w, height);
    const drawing: IDocDrawingBase & { imageSourceType: ImageSourceType; source: string } = {
      unitId: doc.id, subUnitId: doc.id, drawingId, drawingType: DrawingTypeEnum.DRAWING_IMAGE,
      imageSourceType: ImageSourceType.BASE64, source,
      docTransform, transform: docDrawingPositionToTransform(docTransform), behindDoc: BooleanNumber.FALSE,
      title: alt, description: alt, layoutType: PositionedObjectLayoutType.INLINE, wrapText: WrapTextType.BOTH_SIDES,
      distB: 0, distL: 0, distR: 0, distT: 0,
    };
    (doc.drawings ??= {})[drawingId] = drawing;
    (doc.drawingsOrder ??= []).push(drawingId);
    return () => {
      body.customBlocks!.push({ startIndex: body.dataStream.length, blockId: drawingId, blockType: BlockType.DRAWING });
      paragraph(Token.CUSTOM_BLOCK, { size: 8, spacing: 1, after: 12, ...line });
    };
  }
  function banner(name: Parameters<typeof ornament>[0], alt: string, height: number) {
    drawingBlock(ornament(name, width, height), alt, height, width)();
  }
  async function photo(name: Photograph, alt: string, height: number, w = width, line: Line = {}) {
    return drawingBlock(await printedPhoto(name, w, height), alt, height, w, line);
  }
  async function image(...args: Parameters<typeof photo>) {
    const insert = await photo(...args);
    insert();
  }
  function table(rows: (string | (() => void))[][], options: Grid) {
    const { widths, header, stripe, color, size, right } = options;
    const source = genTableSource(rows.length, widths.length, width);
    source.layout = TableLayoutType.FIXED;
    source.size.type = TableSizeType.SPECIFIED;
    const weight = widths.reduce((sum, n) => sum + n, 0);
    source.tableColumns = widths.map(n => getTableColumn(Math.floor(width * n / weight)));
    const startIndex = body.dataStream.length;
    body.dataStream += Token.TABLE_START;
    rows.forEach((row, r) => {
      const head = !!header && r === 0;
      body.dataStream += Token.TABLE_ROW_START;
      row.forEach((value, c) => {
        const cell = source.tableRows[r].tableCells[c];
        cell.size = source.tableColumns[c].size;
        cell.tcWidthType = "dxa";
        const fill = options.rowColors?.[r] ?? (head ? header : stripe && r % 2 === 0 ? stripe : "#ffffff");
        cell.backgroundColor = { rgb: fill! };
        const border = { width: { v: 1 }, color: { rgb: "#ffffff" }, dashStyle: DashStyleType.SOLID };
        cell.borderLeft = cell.borderRight = cell.borderTop = cell.borderBottom = border;
        body.dataStream += Token.TABLE_CELL_START;
        if (typeof value === "function") value();
        else paragraph(value, {
          size: size ?? 11, color: head ? options.headerInk ?? "#ffffff" : color, bold: head || c === 0 && options.emphasizeFirst,
          align: right?.includes(c) ? HorizontalAlign.RIGHT : HorizontalAlign.LEFT, spacing: 1.13, before: 2, after: 2,
        });
        section();
        body.dataStream += Token.TABLE_CELL_END;
      });
      body.dataStream += Token.TABLE_ROW_END;
    });
    body.dataStream += Token.TABLE_END;
    (doc.tableSource ??= {})[source.tableId] = source;
    body.tables!.push({ tableId: source.tableId, startIndex, endIndex: body.dataStream.length });
    paragraph("", { size: 5, after: 0, spacing: 1 });
  }
  return { width, serif, sans, paragraph, title, heading, label, image, photo, banner, table, finish: section };
}
