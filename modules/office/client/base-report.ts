import type { FBase, FBaseTable } from "@univerjs-pro/bases/facade";
import { createDefaultBasePivotSnapshot } from "@univerjs-pro/bases-dashboard";
import { generateRandomId } from "@univerjs/core";
import { ShapeTypeEnum } from "@univerjs-pro/engine-shape";
import { ChartTypeBits } from "@univerjs-pro/engine-chart";

// SDK pivot subtotal values. The pivot engine is internal to the dashboard package.
const subtotals = { average: 1, count: 2, sum: 9 };
type Chart = [label: string, dimension: string, measure: string, subtotal: keyof typeof subtotals, type: "Column" | "Bar" | "Line" | "Doughnut" | "Area" | "Pie"];
type Indicator = [name: string, expression: string, format?: "currency" | "grouped" | "number", decimals?: number];
export type Report = [name: string, ink: string, indicators: Indicator[], left: Chart, right: Chart];

export function addReport(base: FBase, table: FBaseTable, ids: Record<string, string>, [name, ink, indicators, ...charts]: Report) {
  const dashboard = base.createDashboard(name);
  const tableId = table.getId();
  const sidebar = charts[0][4] === "Bar";
  indicators.forEach(([description, expression, numberFormat = "grouped", decimalPlaces = 0], i) => {
    const formula = "=" + expression.replaceAll("[", table.getFormulaName() + "[");
    const prefix = numberFormat === "currency" ? "$#,##0" : numberFormat === "number" ? "0" : "#,##0";
    const pattern = decimalPlaces ? prefix + "." + "0".repeat(decimalPlaces) : prefix;
    dashboard.addFormulaShape(tableId, {
      description, shapeType: ShapeTypeEnum.Rect, shapeData: { shapeType: ShapeTypeEnum.Rect, formulaBinding: { formula, numberFormat: { pattern } } },
      appearance: { textColor: i ? ink : "#ffffff", backgroundColor: i ? "#ffffff" : ink, numberFormat, currency: "USD", decimalPlaces },
      layout: sidebar
        ? { column: 0, row: 5 * i, columnSpan: 3, rowSpan: 5 }
        : { column: i * 4, row: 0, columnSpan: 4, rowSpan: 4 },
    });
  });
  charts.forEach(([title, category, metric, subtotal, type], i) => {
    const pivot = createDefaultBasePivotSnapshot({ ...table.getTable(), fieldOrder: [ids[category], ids[metric]] });
    const measure = pivot.measure[pivot.valueFields[0]];
    measure.displayName = title;
    measure.subtotal = subtotals[subtotal];
    const chart = { type: ChartTypeBits[type] };
    const view = base.createPivotView(title, tableId, { config: { pivot, chart, displayMode: "chart-and-table" } });
    const column = sidebar ? (i ? 8 : 3) : (i ? 7 : 0);
    const columnSpan = sidebar ? (i ? 4 : 5) : (i ? 5 : 7);
    const row = sidebar ? 0 : 4;
    dashboard.addText({
      document: {
        id: generateRandomId(10), documentStyle: {},
        body: { dataStream: title + "\r\n", paragraphs: [{ startIndex: title.length, paragraphId: generateRandomId(8) }] },
      },
      appearance: { backgroundColor: ink, textColor: "#ffffff", fontSizeMode: "custom", fontSize: 18 },
      layout: { column, row, columnSpan, rowSpan: 2 },
    });
    dashboard.addPivotChart(tableId, view.getId(), {
      title, chart,
      layout: { column, row: row + 2, columnSpan, rowSpan: sidebar ? 13 : 11 },
    });
  });
}
