import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  BooleanNumber, IUniverInstanceService, isValidRange, Rectangle,
  type IRange, type Nullable, type Workbook as WorkbookModel,
} from "@univerjs/core";
import { deserializeRangeWithSheet, serializeRange } from "@univerjs/engine-formula";
import {
  RangeThemeStyle, SetRangeThemeMutation, SheetRangeThemeModel, SheetsSelectionsService,
  type IRangeThemeStyleJSON,
} from "@univerjs/sheets";
import {
  AddTableThemeCommand, customEmptyThemeWithBorderStyle, processStyleWithBorderStyle,
  RemoveTableThemeCommand, SetSheetTableCommand, SHEET_TABLE_CUSTOM_THEME_PREFIX, TableManager,
} from "@univerjs/preset-sheets-table";
import { useT } from "@open-workspace/client-core/i18n";
import { PaintBucket, Plus, Trash2, X } from "@open-workspace/client-core/ui/icons";
import type { SheetSession } from "./sheet";
import "./pickers.css";

export interface AlternatingColorsControls {
  isOpen: () => boolean;
  open: () => void;
  close: () => void;
  subscribe: (listener: () => void) => () => void;
}

interface PalettePreset {
  id: string;
  labelKey: string;
  header: string;
  color1: string;
  color2: string;
  footer: string;
}

/** Twelve Google Sheets–aligned alternating row palettes (2 rows × 6 cards). */
const RANGE_PRESETS: readonly PalettePreset[] = [
  { id: "gray", labelKey: "office.altColors.preset.gray", header: "#bdbdbd", color1: "#ffffff", color2: "#f3f3f3", footer: "#dedede" },
  { id: "teal", labelKey: "office.altColors.preset.teal", header: "#4dd0e1", color1: "#ffffff", color2: "#e0f7fa", footer: "#a2e8f0" },
  { id: "green", labelKey: "office.altColors.preset.green", header: "#63d297", color1: "#ffffff", color2: "#e7f9ef", footer: "#afe9ca" },
  { id: "yellow", labelKey: "office.altColors.preset.yellow", header: "#f7cb4d", color1: "#ffffff", color2: "#fef8e3", footer: "#fbe5a5" },
  { id: "orange", labelKey: "office.altColors.preset.orange", header: "#f46524", color1: "#ffffff", color2: "#fdebe3", footer: "#f9b191" },
  { id: "red", labelKey: "office.altColors.preset.red", header: "#e06666", color1: "#ffffff", color2: "#f9e7e7", footer: "#efb2b2" },
  { id: "blue", labelKey: "office.altColors.preset.blue", header: "#46bdc6", color1: "#ffffff", color2: "#e4f6f7", footer: "#a2dee2" },
  { id: "slate", labelKey: "office.altColors.preset.slate", header: "#78909c", color1: "#ffffff", color2: "#eceff1", footer: "#bbc7cd" },
  { id: "brown", labelKey: "office.altColors.preset.brown", header: "#c6a477", color1: "#ffffff", color2: "#f6f1eb", footer: "#e2d1bb" },
  { id: "olive", labelKey: "office.altColors.preset.olive", header: "#a4c28f", color1: "#ffffff", color2: "#f1f6ee", footer: "#d1e0c7" },
  { id: "purple", labelKey: "office.altColors.preset.purple", header: "#9b7ede", color1: "#ffffff", color2: "#f1ecfa", footer: "#cdbeee" },
  { id: "charcoal", labelKey: "office.altColors.preset.charcoal", header: "#5f6368", color1: "#ffffff", color2: "#f1f3f4", footer: "#dadce0" },
];

const QUICK_SWATCHES = [
  "#ffffff", "#f3f3f3", "#dadce0", "#9aa0a6", "#5f6368", "#1f1f1f",
  "#e8f0fe", "#aecbfa", "#4285f4", "#1a73e8", "#e6f4ea", "#34a853",
  "#fef7e0", "#fbbc04", "#fce8e6", "#ea4335", "#f3e8fd", "#9334e6",
];

function parseRgb(color: string): [number, number, number] | undefined {
  const hex = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (hex) {
    const n = parseInt(hex[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(color.trim());
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  return undefined;
}

function toHexColor(color: Nullable<string>, fallback: string): string {
  if (!color) return fallback;
  if (/^#[0-9a-f]{6}$/i.test(color.trim())) return color.trim().toLowerCase();
  const parsed = parseRgb(color);
  if (!parsed) return fallback;
  return `#${parsed.map((c) => Math.max(0, Math.min(255, c)).toString(16).padStart(2, "0")).join("")}`;
}

function isDarkColor(color: string): boolean {
  const rgb = parseRgb(color);
  if (!rgb) return false;
  return (rgb[0] * 0.299 + rgb[1] * 0.587 + rgb[2] * 0.114) < 150;
}

interface SwatchColors {
  header: string;
  color1: string;
  color2: string;
  footer: string;
}

function extractThemeColors(style: RangeThemeStyle | undefined): SwatchColors {
  return {
    header: toHexColor(style?.getHeaderRowStyle()?.bg?.rgb, "#4285f4"),
    color1: toHexColor(style?.getFirstRowStyle()?.bg?.rgb, "#ffffff"),
    color2: toHexColor(style?.getSecondRowStyle()?.bg?.rgb, "#e8f0fe"),
    footer: toHexColor(style?.getLastRowStyle()?.bg?.rgb, "#d2e3fc"),
  };
}

function buildRangeThemeJson(colors: SwatchColors, showHeader: boolean, showFooter: boolean): Omit<IRangeThemeStyleJSON, "name"> {
  return {
    ...(showHeader ? {
      headerRowStyle: {
        bg: { rgb: colors.header },
        cl: { rgb: isDarkColor(colors.header) ? "#ffffff" : "#1f1f1f" },
        bl: BooleanNumber.TRUE,
      },
    } : {}),
    firstRowStyle: { bg: { rgb: colors.color1 } },
    secondRowStyle: { bg: { rgb: colors.color2 } },
    ...(showFooter ? {
      lastRowStyle: {
        bg: { rgb: colors.footer },
        cl: { rgb: isDarkColor(colors.footer) ? "#ffffff" : "#1f1f1f" },
        bl: BooleanNumber.TRUE,
      },
    } : {}),
  };
}

function SwatchCard({ colors, showHeader, showFooter, selected, label, onClick }: {
  colors: SwatchColors;
  showHeader: boolean;
  showFooter: boolean;
  selected: boolean;
  label: string;
  onClick: () => void;
}) {
  const topBand = showHeader ? colors.header : colors.color1;
  const secondBand = showHeader ? colors.color1 : colors.color2;
  const thirdBand = showHeader ? colors.color2 : colors.color1;
  const bottomBand = showFooter ? colors.footer : (showHeader ? colors.color1 : colors.color2);
  return <button
    type="button"
    className={`office-alt-swatch ${selected ? "is-selected" : ""}`}
    aria-label={label}
    aria-pressed={selected}
    data-tooltip={label}
    onClick={onClick}
  >
    <span className="office-alt-band" style={{ background: topBand }}/>
    <span className="office-alt-band" style={{ background: secondBand }}/>
    <span className="office-alt-band" style={{ background: thirdBand }}/>
    <span className="office-alt-band" style={{ background: bottomBand }}/>
  </button>;
}

function ColorRow({ label, value, onChange }: { label: string; value: string; onChange: (hex: string) => void }) {
  const [open, setOpen] = useState(false);
  return <div className="office-alt-color-row">
    <span className="office-alt-color-label">{label}</span>
    <div className="office-alt-color-control">
      <button
        type="button"
        className="office-alt-color-trigger"
        aria-label={label}
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="office-alt-color-dot" style={{ background: value }}/>
      </button>
      {open && <div className="office-alt-color-popover" role="group" aria-label={label}>
        <div className="office-alt-mini-grid">
          {QUICK_SWATCHES.map((hex) => <button
            key={hex}
            type="button"
            className={`office-alt-mini-dot ${hex.toLowerCase() === value.toLowerCase() ? "is-active" : ""}`}
            style={{ background: hex }}
            aria-label={hex}
            onClick={() => { onChange(hex); setOpen(false); }}
          />)}
        </div>
        <label className="office-alt-native-color">
          <input type="color" value={value} onChange={(event) => onChange(event.target.value)}/>
          <span>{value.toUpperCase()}</span>
        </label>
      </div>}
    </div>
  </div>;
}

/**
 * Non-modal Google Sheets–style right-side "Alternating colors" panel.
 * Automatically adapts to both ordinary cell ranges (`RangeThemeStyle`) and Univer Sheet Tables
 * (`table-default-*` / `table-custom-*` via `TableManager` and `SetSheetTableCommand`).
 */
export function AlternatingColorsPanel({ session, controls }: {
  session: SheetSession;
  controls: AlternatingColorsControls;
}) {
  const open = useSyncExternalStore(controls.subscribe, controls.isOpen, controls.isOpen);
  if (!open) return null;
  return <AlternatingColorsBody session={session} controls={controls}/>;
}

function AlternatingColorsBody({ session, controls }: {
  session: SheetSession;
  controls: AlternatingColorsControls;
}) {
  const t = useT();
  const unitId = session.workbook.getId();
  const rangeThemeModel = useMemo(() => session.injector.get(SheetRangeThemeModel), [session]);
  const tableManager = useMemo(() => {
    try { return session.injector.get(TableManager); } catch { return undefined; }
  }, [session]);

  const initialContext = useMemo(() => {
    const model = session.injector.get(IUniverInstanceService).getUnit<WorkbookModel>(unitId);
    const worksheet = model?.getActiveSheet();
    const subUnitId = worksheet?.getSheetId() ?? "";
    const last = session.injector.get(SheetsSelectionsService).getCurrentLastSelection();
    const sel: IRange = last?.range ?? { startRow: 0, endRow: 0, startColumn: 0, endColumn: 0 };
    const table = tableManager?.getTablesBySubunitId(unitId, subUnitId)?.find((entry) => Rectangle.intersects(sel, entry.getRange()));
    if (table) {
      const styleId = table.getTableStyleId();
      const styleObj = rangeThemeModel.getRangeThemeStyle(unitId, styleId);
      return {
        mode: "table" as const,
        subUnitId,
        tableId: table.getId(),
        tableName: table.getDisplayName(),
        range: table.getRange(),
        rangeText: serializeRange(table.getRange()),
        initialTheme: styleId,
        colors: extractThemeColors(styleObj),
        showHeader: table.isShowHeader(),
        showFooter: table.isShowFooter(),
      };
    }
    const existingTheme = session.workbook.getActiveRange()?.getUsedThemeStyle();
    const styleObj = existingTheme ? rangeThemeModel.getRangeThemeStyle(unitId, existingTheme) : undefined;
    const preset = RANGE_PRESETS[0];
    return {
      mode: "range" as const,
      subUnitId,
      tableId: undefined,
      tableName: undefined,
      range: sel,
      rangeText: serializeRange(sel),
      initialTheme: existingTheme,
      colors: styleObj ? extractThemeColors(styleObj) : {
        header: preset.header, color1: preset.color1, color2: preset.color2, footer: preset.footer,
      },
      showHeader: existingTheme ? Boolean(styleObj?.getHeaderRowStyle()?.bg?.rgb) : true,
      showFooter: existingTheme ? Boolean(styleObj?.getLastRowStyle()?.bg?.rgb) : false,
    };
  }, [session, unitId, tableManager, rangeThemeModel]);

  const [rangeText, setRangeText] = useState(initialContext.rangeText);
  const [rangeError, setRangeError] = useState("");
  const [showHeader, setShowHeader] = useState(initialContext.showHeader);
  const [showFooter, setShowFooter] = useState(initialContext.showFooter);
  const [colors, setColors] = useState<SwatchColors>(initialContext.colors);
  const [selectedId, setSelectedId] = useState<string>(initialContext.initialTheme ?? RANGE_PRESETS[0].id);
  const [customVersion, setCustomVersion] = useState(0);
  const appliedRef = useRef<{ range: IRange; subUnitId: string; theme: string | undefined }>({
    range: initialContext.range,
    subUnitId: initialContext.subUnitId,
    theme: initialContext.initialTheme,
  });

  const tableDefaultThemes = useMemo(() => {
    if (initialContext.mode !== "table") return [];
    return rangeThemeModel.getRegisteredRangeThemes()
      .filter((name) => name?.startsWith("table-default-"))
      .map((name) => ({ name, colors: extractThemeColors(rangeThemeModel.getDefaultRangeThemeStyle(name)) }));
  }, [initialContext.mode, rangeThemeModel]);

  const tableCustomThemes = useMemo(() => {
    void customVersion;
    if (initialContext.mode !== "table") return [];
    return rangeThemeModel.getALLRegisteredTheme(unitId)
      .filter((name) => name?.startsWith(SHEET_TABLE_CUSTOM_THEME_PREFIX))
      .map((name) => ({ name, colors: extractThemeColors(rangeThemeModel.getCustomRangeThemeStyle(unitId, name)) }));
  }, [initialContext.mode, rangeThemeModel, unitId, customVersion]);

  const resolveRange = useCallback((text: string): { subUnitId: string; range: IRange } | undefined => {
    const model = session.injector.get(IUniverInstanceService).getUnit<WorkbookModel>(unitId);
    const active = model?.getActiveSheet();
    if (!active) return undefined;
    const trimmed = text.trim();
    if (!trimmed) return undefined;
    const parsed = deserializeRangeWithSheet(trimmed);
    const targetSheet = parsed.sheetName ? model?.getSheetBySheetName(parsed.sheetName) : active;
    if (!targetSheet || !isValidRange(parsed.range, targetSheet)) return undefined;
    return { subUnitId: targetSheet.getSheetId(), range: parsed.range };
  }, [session, unitId]);

  const clearRangeTheme = useCallback((subUnitId: string, range: IRange, themeHint?: string) => {
    const sheet = session.workbook.getSheetBySheetId(subUnitId) ?? session.workbook.getActiveSheet();
    const fRange = sheet.getRange(
      range.startRow,
      range.startColumn,
      range.endRow - range.startRow + 1,
      range.endColumn - range.startColumn + 1,
    );
    if (themeHint) fRange.removeThemeStyle(themeHint);
    // SheetRangeThemeModel keeps range themes in an R-tree and renders the first matching rule;
    // drain any previously stacked rule so a newly selected palette takes effect immediately.
    for (let guard = 0; guard < 10; guard++) {
      const existing = fRange.getUsedThemeStyle();
      if (!existing) break;
      fRange.removeThemeStyle(existing);
    }
  }, [session]);

  const applyRangeStyle = useCallback((nextColors: SwatchColors, nextHeader: boolean, nextFooter: boolean, nameHint: string, text = rangeText) => {
    const resolved = resolveRange(text);
    if (!resolved) {
      setRangeError(t("office.chart.invalidRange"));
      return;
    }
    setRangeError("");
    if (appliedRef.current.theme) {
      clearRangeTheme(appliedRef.current.subUnitId, appliedRef.current.range, appliedRef.current.theme);
    }
    clearRangeTheme(resolved.subUnitId, resolved.range);
    const safeTag = nameHint.replace(/[^a-z0-9_-]/gi, "");
    const themeName = `ow-alt-${safeTag}-${nextHeader ? "h1" : "h0"}-${nextFooter ? "f1" : "f0"}-${nextColors.header.slice(1)}-${nextColors.color1.slice(1)}-${nextColors.color2.slice(1)}-${nextColors.footer.slice(1)}`;
    const styleJson = buildRangeThemeJson(nextColors, nextHeader, nextFooter);
    if (!rangeThemeModel.getCustomRangeThemeStyle(unitId, themeName)) {
      const style = session.workbook.createRangeThemeStyle(themeName, styleJson);
      session.workbook.registerRangeTheme(style);
    }
    const sheet = session.workbook.getSheetBySheetId(resolved.subUnitId) ?? session.workbook.getActiveSheet();
    sheet.getRange(
      resolved.range.startRow,
      resolved.range.startColumn,
      resolved.range.endRow - resolved.range.startRow + 1,
      resolved.range.endColumn - resolved.range.startColumn + 1,
    ).useThemeStyle(themeName);
    appliedRef.current = { range: resolved.range, subUnitId: resolved.subUnitId, theme: themeName };
  }, [rangeText, resolveRange, clearRangeTheme, rangeThemeModel, unitId, session, t]);

  // Apply the initial default alternating style immediately on open for unstyled ranges, matching Google Sheets.
  useEffect(() => {
    if (initialContext.mode === "range" && !initialContext.initialTheme) {
      applyRangeStyle(initialContext.colors, initialContext.showHeader, initialContext.showFooter, RANGE_PRESETS[0].id, initialContext.rangeText);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selectRangePreset = (preset: PalettePreset) => {
    const next = { header: preset.header, color1: preset.color1, color2: preset.color2, footer: preset.footer };
    setSelectedId(preset.id);
    setColors(next);
    applyRangeStyle(next, showHeader, showFooter, preset.id);
  };

  const selectTableTheme = (themeName: string, swatch: SwatchColors) => {
    if (!initialContext.tableId) return;
    setSelectedId(themeName);
    setColors(swatch);
    void session.commands.execute(SetSheetTableCommand.id, { unitId, tableId: initialContext.tableId, theme: themeName });
  };

  const addCustomTableTheme = async () => {
    if (!initialContext.tableId) return;
    const last = tableCustomThemes[tableCustomThemes.length - 1]?.name;
    const nextIdx = last ? Number(last.split("-").at(-1) ?? 0) + 1 : 1;
    const nextName = `${SHEET_TABLE_CUSTOM_THEME_PREFIX}${nextIdx}`;
    const style = new RangeThemeStyle(nextName, { ...customEmptyThemeWithBorderStyle });
    await session.commands.execute(AddTableThemeCommand.id, { unitId, tableId: initialContext.tableId, themeStyle: style });
    setSelectedId(nextName);
    setColors(extractThemeColors(style));
    setCustomVersion((v) => v + 1);
  };

  const updateColor = (slot: keyof SwatchColors, hex: string) => {
    const next = { ...colors, [slot]: hex };
    setColors(next);
    if (initialContext.mode === "table" && initialContext.tableId) {
      const targetTheme = selectedId.startsWith(SHEET_TABLE_CUSTOM_THEME_PREFIX)
        ? selectedId
        : undefined;
      if (!targetTheme) {
        const last = tableCustomThemes[tableCustomThemes.length - 1]?.name;
        const nextIdx = last ? Number(last.split("-").at(-1) ?? 0) + 1 : 1;
        const nextName = `${SHEET_TABLE_CUSTOM_THEME_PREFIX}${nextIdx}`;
        const style = new RangeThemeStyle(nextName, {
          ...customEmptyThemeWithBorderStyle,
          headerRowStyle: processStyleWithBorderStyle("headerRowStyle", {
            bg: { rgb: next.header },
            cl: { rgb: isDarkColor(next.header) ? "#ffffff" : "#1f1f1f" },
          }),
          firstRowStyle: { bg: { rgb: next.color1 }, cl: { rgb: isDarkColor(next.color1) ? "#ffffff" : "#1f1f1f" } },
          secondRowStyle: { bg: { rgb: next.color2 }, cl: { rgb: isDarkColor(next.color2) ? "#ffffff" : "#1f1f1f" } },
          lastRowStyle: processStyleWithBorderStyle("lastRowStyle", {
            bg: { rgb: next.footer },
            cl: { rgb: isDarkColor(next.footer) ? "#ffffff" : "#1f1f1f" },
          }),
        });
        void session.commands.execute(AddTableThemeCommand.id, { unitId, tableId: initialContext.tableId, themeStyle: style })
          .then(() => { setSelectedId(nextName); setCustomVersion((v) => v + 1); });
        return;
      }
      const textColor = isDarkColor(hex) ? "#ffffff" : "#1f1f1f";
      const patch = slot === "header"
        ? { headerRowStyle: processStyleWithBorderStyle("headerRowStyle", { bg: { rgb: hex }, cl: { rgb: textColor } }) }
        : slot === "color1"
          ? { firstRowStyle: { bg: { rgb: hex }, cl: { rgb: textColor } } }
          : slot === "color2"
            ? { secondRowStyle: { bg: { rgb: hex }, cl: { rgb: textColor } } }
            : { lastRowStyle: processStyleWithBorderStyle("lastRowStyle", { bg: { rgb: hex }, cl: { rgb: textColor } }) };
      void session.commands.execute(SetRangeThemeMutation.id, {
        unitId,
        subUnitId: initialContext.subUnitId,
        styleName: targetTheme,
        style: patch,
      }).then(() => setCustomVersion((v) => v + 1));
    } else {
      setSelectedId("custom");
      applyRangeStyle(next, showHeader, showFooter, "custom");
    }
  };

  const toggleHeader = (checked: boolean) => {
    setShowHeader(checked);
    if (initialContext.mode === "table" && initialContext.tableId) {
      void session.commands.execute(SetSheetTableCommand.id, {
        unitId,
        tableId: initialContext.tableId,
        options: { showHeader: checked, showFooter },
      });
    } else {
      applyRangeStyle(colors, checked, showFooter, selectedId);
    }
  };

  const toggleFooter = (checked: boolean) => {
    setShowFooter(checked);
    if (initialContext.mode === "table" && initialContext.tableId) {
      void session.commands.execute(SetSheetTableCommand.id, {
        unitId,
        tableId: initialContext.tableId,
        options: { showHeader, showFooter: checked },
      });
    } else {
      applyRangeStyle(colors, showHeader, checked, selectedId);
    }
  };

  const handleCancel = () => {
    if (initialContext.mode === "table" && initialContext.tableId && initialContext.initialTheme) {
      void session.commands.execute(SetSheetTableCommand.id, {
        unitId,
        tableId: initialContext.tableId,
        theme: initialContext.initialTheme,
        options: { showHeader: initialContext.showHeader, showFooter: initialContext.showFooter },
      });
    } else if (initialContext.mode === "range") {
      clearRangeTheme(appliedRef.current.subUnitId, appliedRef.current.range, appliedRef.current.theme);
      if (initialContext.initialTheme) {
        const sheet = session.workbook.getSheetBySheetId(initialContext.subUnitId) ?? session.workbook.getActiveSheet();
        const r = initialContext.range;
        sheet.getRange(r.startRow, r.startColumn, r.endRow - r.startRow + 1, r.endColumn - r.startColumn + 1)
          .useThemeStyle(initialContext.initialTheme);
      }
    }
    controls.close();
  };

  const handleRemove = () => {
    if (initialContext.mode === "table" && initialContext.tableId) {
      if (selectedId.startsWith(SHEET_TABLE_CUSTOM_THEME_PREFIX)) {
        void session.commands.execute(RemoveTableThemeCommand.id, {
          unitId,
          tableId: initialContext.tableId,
          themeName: selectedId,
        });
      } else if (tableDefaultThemes[0]) {
        void session.commands.execute(SetSheetTableCommand.id, {
          unitId,
          tableId: initialContext.tableId,
          theme: tableDefaultThemes[0].name,
        });
      }
      controls.close();
      return;
    }
    clearRangeTheme(appliedRef.current.subUnitId, appliedRef.current.range, appliedRef.current.theme);
    const resolved = resolveRange(rangeText);
    if (resolved) clearRangeTheme(resolved.subUnitId, resolved.range);
    appliedRef.current = { ...appliedRef.current, theme: undefined };
    controls.close();
  };

  return <aside
    className="office-alt-panel"
    role="region"
    aria-label={t("office.altColors.title")}
    data-testid="office-alt-colors-panel"
  >
    <div className="office-proofread-head">
      <div className="office-proofread-title-wrap">
        <PaintBucket size={18} aria-hidden/>
        <h2>{t("office.altColors.title")}</h2>
      </div>
      <button type="button" className="office-proofread-icon-btn" aria-label={t("workspace.close")} onClick={controls.close}>
        <X size={18}/>
      </button>
    </div>

    <div className="office-alt-body">
      <div className="office-alt-section">
        <label className="office-alt-heading" htmlFor="office-alt-range">{t("office.altColors.applyToRange")}</label>
        <input
          id="office-alt-range"
          type="text"
          value={rangeText}
          readOnly={initialContext.mode === "table"}
          onChange={(event) => { setRangeText(event.target.value); setRangeError(""); }}
          onBlur={() => {
            if (initialContext.mode === "range") applyRangeStyle(colors, showHeader, showFooter, selectedId);
          }}
        />
        {initialContext.tableName && <p className="office-alt-hint">{t("office.altColors.tableHint", { name: initialContext.tableName })}</p>}
        {rangeError && <p className="error" role="alert">{rangeError}</p>}
      </div>

      <div className="office-alt-section">
        <span className="office-alt-heading">{t("office.altColors.styles")}</span>
        <div className="office-alt-checks">
          <label className="office-alt-check">
            <input type="checkbox" checked={showHeader} onChange={(event) => toggleHeader(event.target.checked)}/>
            <span>{t("office.altColors.header")}</span>
          </label>
          <label className="office-alt-check">
            <input type="checkbox" checked={showFooter} onChange={(event) => toggleFooter(event.target.checked)}/>
            <span>{t("office.altColors.footer")}</span>
          </label>
        </div>
      </div>

      <div className="office-alt-section">
        <span className="office-alt-heading">{t("office.altColors.defaultStyles")}</span>
        <div className="office-alt-grid" role="group" aria-label={t("office.altColors.defaultStyles")}>
          {initialContext.mode === "table"
            ? tableDefaultThemes.map((item, idx) => <SwatchCard
              key={item.name}
              colors={item.colors}
              showHeader={showHeader}
              showFooter={showFooter}
              selected={selectedId === item.name}
              label={`${t("office.altColors.tableStyle")} ${idx + 1}`}
              onClick={() => selectTableTheme(item.name, item.colors)}
            />)
            : RANGE_PRESETS.map((preset) => <SwatchCard
              key={preset.id}
              colors={preset}
              showHeader={showHeader}
              showFooter={showFooter}
              selected={selectedId === preset.id}
              label={t(preset.labelKey)}
              onClick={() => selectRangePreset(preset)}
            />)}
        </div>
      </div>

      <div className="office-alt-section">
        <span className="office-alt-heading">{t("office.altColors.customStyles")}</span>
        {initialContext.mode === "table"
          ? <div className="office-alt-custom-strip">
            <button type="button" className="office-alt-add-custom" aria-label={t("office.altColors.addCustom")}
              data-tooltip={t("office.altColors.addCustom")} onClick={() => void addCustomTableTheme()}>
              <Plus size={18}/>
            </button>
            {tableCustomThemes.map((item, idx) => <SwatchCard
              key={item.name}
              colors={item.colors}
              showHeader={showHeader}
              showFooter={showFooter}
              selected={selectedId === item.name}
              label={`${t("office.altColors.customStyle")} ${idx + 1}`}
              onClick={() => selectTableTheme(item.name, item.colors)}
            />)}
          </div>
          : <div className="office-alt-custom-strip">
            <SwatchCard
              colors={colors}
              showHeader={showHeader}
              showFooter={showFooter}
              selected={selectedId === "custom"}
              label={t("office.altColors.customStyle")}
              onClick={() => { setSelectedId("custom"); applyRangeStyle(colors, showHeader, showFooter, "custom"); }}
            />
          </div>}

        <div className="office-alt-colors">
          {showHeader && <ColorRow label={t("office.altColors.header")} value={colors.header} onChange={(hex) => updateColor("header", hex)}/>}
          <ColorRow label={t("office.altColors.color1")} value={colors.color1} onChange={(hex) => updateColor("color1", hex)}/>
          <ColorRow label={t("office.altColors.color2")} value={colors.color2} onChange={(hex) => updateColor("color2", hex)}/>
          {showFooter && (
            <ColorRow label={t("office.altColors.footer")} value={colors.footer} onChange={(hex) => updateColor("footer", hex)}/>
          )}
        </div>
      </div>

      <div className="office-alt-actions">
        <button type="button" className="secondary" onClick={handleCancel}>{t("workspace.cancel")}</button>
        <button type="button" className="primary" onClick={controls.close}>{t("office.altColors.done")}</button>
      </div>
    </div>

    <div className="office-alt-foot">
      <button type="button" className="office-alt-remove" onClick={handleRemove}>
        <Trash2 size={16} aria-hidden/>
        <span>{t(initialContext.mode === "table" ? "office.altColors.resetTableStyle" : "office.altColors.remove")}</span>
      </button>
    </div>
  </aside>;
}
