import { useMemo, useState } from "react";
import {
  generateRandomId, IUniverInstanceService, isValidRange, LocaleService, SheetTypes,
  type IRange, type Workbook as WorkbookModel,
} from "@univerjs/core";
import { deserializeRangeWithSheet, serializeRange } from "@univerjs/engine-formula";
import { expandToContinuousRange, isSingleCellSelection, SheetsSelectionsService } from "@univerjs/sheets";
import { CHART_TYPE_CATALOG, chartTypeToIcon, type IChartTypeCatalogEntry } from "@univerjs-pro/chart-ui";
import type { EditorDialogProps } from "@open-workspace/client-core/editor/session";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { ChartColumn, X } from "@open-workspace/client-core/ui/icons";
import type { SheetSession } from "./sheet";
import "./pickers.css";

interface ChartCategory {
  id: string;
  labelKey: string;
  labelIds: readonly string[];
}

const CHART_CATEGORIES: readonly ChartCategory[] = [
  { id: "column", labelKey: "office.chart.category.column", labelIds: ["column", "columnStacked", "columnPercentStacked", "column3D", "columnStacked3D", "columnPercentStacked3D"] },
  { id: "bar", labelKey: "office.chart.category.bar", labelIds: ["bar", "barStacked", "barPercentStacked", "bar3D", "barStacked3D", "barPercentStacked3D"] },
  { id: "line", labelKey: "office.chart.category.line", labelIds: ["line", "lineStacked", "linePercentStacked", "line3D"] },
  { id: "area", labelKey: "office.chart.category.area", labelIds: ["area", "areaStacked", "areaPercentStacked", "area3D", "areaStacked3D", "areaPercentStacked3D"] },
  { id: "pie", labelKey: "office.chart.category.pie", labelIds: ["pie", "donut", "pieOfPie", "barOfPie", "pie3D"] },
  { id: "scatter", labelKey: "office.chart.category.scatter", labelIds: ["scatter", "bubble", "radar", "combination"] },
  { id: "advanced", labelKey: "office.chart.category.advanced", labelIds: ["funnel", "waterfall", "pareto", "histogram", "boxplot", "candlestick", "heatmap", "treemap", "sunburst", "sankey", "relation", "chord", "gauge", "wordCloud"] },
];

function entryKey(entry: IChartTypeCatalogEntry): string {
  return "id" in entry && entry.id ? entry.id : entry.labelId;
}

function initialChartRange(session: SheetSession): { rangeText: string; isChartSheet: boolean; sheetName: string } {
  const unitId = session.workbook.getId();
  const model = session.injector.get(IUniverInstanceService).getUnit<WorkbookModel>(unitId);
  const worksheet = model?.getActiveSheet();
  if (!worksheet) return { rangeText: "A1:B5", isChartSheet: false, sheetName: "" };
  const isChartSheet = (worksheet.getConfig().type ?? SheetTypes.GRID) === SheetTypes.CHART;
  const sheetName = worksheet.getName();
  if (isChartSheet) return { rangeText: "", isChartSheet: true, sheetName };
  const selections = session.injector.get(SheetsSelectionsService);
  const last = selections.getCurrentLastSelection();
  const raw: IRange = last?.range ?? { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 };
  const expanded = last && isSingleCellSelection(last)
    ? expandToContinuousRange(raw, { up: true, down: true, left: true, right: true }, worksheet)
    : raw;
  const chosen = (expanded.endRow > expanded.startRow || expanded.endColumn > expanded.startColumn) ? expanded : raw;
  return { rangeText: serializeRange(chosen), isChartSheet: false, sheetName };
}

/**
 * Interactive Sheets Chart insert dialog combining Google Sheets' range-first workflow
 * with Univer Pro's categorized chart catalog (`CHART_TYPE_CATALOG`). Inserting a chart
 * immediately opens Univer's native right-hand Chart Editor sidebar for live customization.
 */
export function SheetChartDialog({ session, onClose }: EditorDialogProps & { session: SheetSession }) {
  const t = useT();
  const initial = useMemo(() => initialChartRange(session), [session]);
  const [rangeText, setRangeText] = useState(initial.rangeText);
  const [selectedKey, setSelectedKey] = useState("column");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const localeService = useMemo(() => {
    try { return session.injector.get(LocaleService); } catch { return undefined; }
  }, [session]);

  const byLabelId = useMemo(() => {
    const map = new Map<string, IChartTypeCatalogEntry>();
    for (const entry of CHART_TYPE_CATALOG) map.set(entry.labelId, entry);
    return map;
  }, []);

  const labelOf = (entry: IChartTypeCatalogEntry) => {
    const key = `sheets-chart-ui.chartTypes.${entry.labelId}`;
    const resolved = localeService?.t(key);
    return resolved && resolved !== key ? resolved : entry.labelId;
  };

  const selectedEntry = useMemo(
    () => CHART_TYPE_CATALOG.find((entry) => entryKey(entry) === selectedKey) ?? CHART_TYPE_CATALOG[0],
    [selectedKey],
  );

  async function insert(entry: IChartTypeCatalogEntry) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      const unitId = session.workbook.getId();
      const model = session.injector.get(IUniverInstanceService).getUnit<WorkbookModel>(unitId);
      const activeSheet = model?.getActiveSheet();
      if (!activeSheet) {
        setError(t("office.chart.invalidRange"));
        return;
      }
      const subUnitId = activeSheet.getSheetId();
      const secondary = "pieSecondaryPlotType" in entry ? entry.pieSecondaryPlotType : undefined;

      if (initial.isChartSheet) {
        const ok = await session.commands.execute("sheet.command.menu-insert-chart", {
          value: entry.value,
          ...(secondary ? { pieSecondaryPlotType: secondary } : {}),
        });
        if (!ok) {
          setError(t("office.chart.insertFailed"));
          return;
        }
        onClose();
        return;
      }

      const trimmed = rangeText.trim();
      if (!trimmed) {
        setError(t("office.chart.invalidRange"));
        return;
      }
      const parsed = deserializeRangeWithSheet(trimmed);
      const sourceSheet = parsed.sheetName
        ? model?.getSheetBySheetName(parsed.sheetName)
        : activeSheet;
      if (!sourceSheet || !isValidRange(parsed.range, sourceSheet)) {
        setError(t("office.chart.invalidRange"));
        return;
      }

      const chartId = generateRandomId();
      const compositeConfig = secondary
        ? {
          unitId,
          chartModelId: chartId,
          style: { pie: { composite: { enabled: true, secondaryPlot: { type: secondary } } } },
        }
        : undefined;

      const ok = await session.commands.execute("sheet.command.insert-chart", {
        unitId,
        subUnitId,
        chartId,
        chartType: entry.value,
        ...(compositeConfig ? { config: compositeConfig } : {}),
        source: {
          rangeInfo: {
            unitId,
            subUnitId: sourceSheet.getSheetId(),
            range: parsed.range,
          },
        },
      });
      if (!ok) {
        setError(t("office.chart.insertFailed"));
        return;
      }
      onClose();
      // Open Univer's native right-hand Chart Editor sidebar right after creation, matching Google Sheets.
      requestAnimationFrame(() => {
        void session.commands.execute("sheet.operation.open-chart-panel", {
          unitId,
          subUnitId,
          drawingId: chartId,
        });
      });
    } finally {
      setBusy(false);
    }
  }

  return <Modal className="app-dialog office-chart-dialog" labelledBy="office-chart-title" onClose={() => { if (!busy) onClose(); }}>
    <div className="office-dialog-head">
      <div className="office-dialog-title">
        <ChartColumn size={20} aria-hidden/>
        <h2 id="office-chart-title">{t("office.chart.dialogTitle")}</h2>
      </div>
      <button type="button" className="office-proofread-icon-btn" aria-label={t("workspace.close")} disabled={busy} onClick={onClose}>
        <X size={20}/>
      </button>
    </div>

    {!initial.isChartSheet && <div className="office-chart-range-row">
      <label htmlFor="office-chart-range-input">{t("office.chart.dataRange")}</label>
      <input
        id="office-chart-range-input"
        type="text"
        value={rangeText}
        placeholder={t("office.chart.rangePlaceholder")}
        disabled={busy}
        onChange={(event) => { setRangeText(event.target.value); setError(""); }}
        onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void insert(selectedEntry); } }}
      />
    </div>}

    {error && <p className="error" role="alert">{error}</p>}

    <div className="office-chart-gallery" role="listbox" aria-label={t("office.chart.typeLabel")}>
      {CHART_CATEGORIES.map((category) => {
        const items = category.labelIds.map((id) => byLabelId.get(id)).filter((item): item is IChartTypeCatalogEntry => Boolean(item));
        if (!items.length) return null;
        return <section key={category.id} className="office-chart-group">
          <h3>{t(category.labelKey)}</h3>
          <div className="office-chart-cards">
            {items.map((entry) => {
              const key = entryKey(entry);
              const active = key === selectedKey;
              const label = labelOf(entry);
              return <button
                key={key}
                type="button"
                role="option"
                aria-selected={active}
                data-chart-type={key}
                className={`office-chart-card ${active ? "is-selected" : ""}`}
                disabled={busy}
                onClick={() => setSelectedKey(key)}
                onDoubleClick={() => void insert(entry)}
              >
                <span className="office-chart-icon" aria-hidden>{chartTypeToIcon[entry.value] ?? <ChartColumn size={20}/>}</span>
                <span className="office-chart-label">{label}</span>
              </button>;
            })}
          </div>
        </section>;
      })}
    </div>

    <div className="dialog-actions">
      <button type="button" className="text-button" disabled={busy} onClick={onClose}>{t("workspace.cancel")}</button>
      <button type="button" className="primary" disabled={busy} onClick={() => void insert(selectedEntry)}>
        {t("office.chart.insert")}
      </button>
    </div>
  </Modal>;
}
