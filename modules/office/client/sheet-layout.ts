import { HorizontalAlign, mergeWorksheetSnapshotWithDefault, VerticalAlign, type IStyleData, type IWorkbookData } from "@univerjs/core";
import { translateText, type Locale } from "@open-workspace/client-core/i18n";
import type { SheetSession } from "./sheet";

type Sheet = ReturnType<SheetSession["workbook"]["getActiveSheet"]>;
type ChartTypes = SheetSession["api"]["Enum"]["ChartTypeString"];
type Chart = {
  type: "Area" | "Line" | "Bar" | "Column" | "ColumnStacked" | "Donut" | "Funnel";
  range: string;
  position: string;
  width: number;
  height: number;
  colors: string[];
  fields?: number[];
  axisFormat?: string;
  legend?: boolean;
  background?: string;
};
type Cell = string | number;
type Paint = { fill?: string; color?: string; size?: number; bold?: boolean; align?: "left" | "right"; format?: string };

export const integer = "#,##0;[Red](#,##0);0";
export const percent = "0.0%;[Red](0.0%);0.0%";

/** Build the initial snapshot before mounting the grid. Addresses here are one-based, like the formulas. */
export function sheetLayout(locale: Locale, name: string, accent: string, widths: number[]) {
  const text = (key: string, english: string) => translateText(`office.template.sheet.shared.${key}`, english, locale);
  const sheet = mergeWorksheetSnapshotWithDefault({
    id: "overview", name, tabColor: accent, showGridlines: 0, defaultRowHeight: 28,
    columnData: Object.fromEntries(widths.map((w, i) => [i, { w }])),
  });
  const styles: Record<string, IStyleData> = {};
  const styleIds = new Map<string, string>();
  const charts: Chart[] = [];
  const rules: { range: string; condition: string; fill: string; color: string }[] = [];
  function styleId(paint: Paint) {
    const key = JSON.stringify(paint);
    const existing = styleIds.get(key);
    if (existing) return existing;
    const id = `s${styleIds.size}`;
    styleIds.set(key, id);
    styles[id] = {
      fs: paint.size ?? 10, bl: paint.bold ? 1 : 0, cl: { rgb: paint.color ?? "#203047" },
      bg: { rgb: paint.fill ?? "#ffffff" }, vt: VerticalAlign.MIDDLE,
      ht: paint.align === "left" ? HorizontalAlign.LEFT : paint.align === "right" ? HorizontalAlign.RIGHT : HorizontalAlign.CENTER,
      pd: { l: 10, r: 10 },
      ...(paint.format ? { n: { pattern: paint.format } } : {}),
    };
    return id;
  }
  function put(row: number, col: number, value: Cell, paint: Paint = {}, span = 1) {
    const cells = sheet.cellData[row - 1] ??= {};
    const s = styleId(paint);
    cells[col - 1] = typeof value === "string" && value.startsWith("=") ? { f: value, s } : { v: value, s };
    if (span > 1) sheet.mergeData.push({ startRow: row - 1, endRow: row - 1, startColumn: col - 1, endColumn: col + span - 2 });
  }
  function rowHeight(row: number, h: number) {
    sheet.rowData[row - 1] = { h };
  }
  function heading(row: number, labels: string[], fill: string, color = "#ffffff") {
    labels.forEach((label, i) => put(row, i + 2, label, { fill, color, bold: true, align: i === 0 ? "left" : undefined }));
    rowHeight(row, 32);
  }
  function stat(row: number, col: number, label: string, formula: string, fill: string, color: string, format = integer, span = 2) {
    put(row, col, label, { fill, color, size: 10, bold: true, align: "left" }, span);
    put(row + 1, col, formula, { fill, color, size: 20, bold: true, align: "left", format }, span);
    rowHeight(row + 1, 42);
  }
  function band(row: number, col: number, span: number, label: string, fill: string, color = "#ffffff", size = 11) {
    put(row, col, label, { fill, color, bold: true, size, align: "left" }, span);
  }
  function table(row: number, values: Cell[], stripe: string, columns: Record<number, Paint> = {}) {
    values.forEach((value, i) => {
      const col = i + 2;
      put(row, col, value, {
        fill: row % 2 ? "#ffffff" : stripe, align: i ? undefined : "left", bold: !i,
        format: i ? integer : undefined, ...columns[col],
      });
    });
  }
  const monthFormat = Intl.DateTimeFormat(locale, { month: "short", timeZone: "UTC" });
  function month(i: number) {
    return monthFormat.format(Date.UTC(2026, i, 1));
  }
  const initial: Partial<IWorkbookData> = { sheetOrder: [sheet.id], sheets: { [sheet.id]: sheet }, styles };
  // Charts are drawings attached to the active unit, with live ranges in this copy of the workbook.
  async function draw(target: Sheet, types: ChartTypes) {
    for (const { range, condition, fill, color } of rules) {
      const rule = target.newConditionalFormattingRule().whenFormulaSatisfied(condition)
        .setRanges([target.getRange(range).getRange()]).setBackground(fill).setFontColor(color).build();
      target.addConditionalFormattingRule(rule);
    }
    for (const chart of charts) {
      const builder = target.newChart(types[chart.type])
        .setSource(chart.range).setPosition(chart.position).setSize(chart.width, chart.height)
        .setCategoryField(0).setValueFields(chart.fields ?? [1])
        .setLegend(chart.legend ?? false).setPalette(chart.colors)
        .setAppearance({ background: { color: chart.background ?? "#ffffff" }, border: { width: 0 } });
      if (chart.axisFormat && "setYAxis" in builder) builder.setYAxis({ format: chart.axisFormat });
      await target.insertChart(builder.build());
    }
  }
  return { text, put, heading, band, table, rowHeight, stat, month, charts, rules, initial, draw };
}
