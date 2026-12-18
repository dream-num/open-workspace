import { useState } from "react";
import { ReadOnlyAnswer } from "./Answer";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { describeSurface } from "@open-workspace/client-core/surface";
import { openSheet, sheetBlocked } from "@open-workspace/copilot-contracts";
import { capability } from "./availability";
import { DocumentSources } from "./DocumentSources";

/*
 * Sheets AI forms inside the Spreadsheet assistant panel (BP28; SAI-001 to SAI-004):
 * - SheetAiCell: evaluate `=AI()` prompts across a cell/range or scan `=AI(...)` formulas on the sheet.
 * - SheetGenerate: generate structured tables, headers and formulas with preview before inserting.
 * - SheetRevise: propose and apply revisions to an existing range or sheet.
 * - SheetCanvas: build, edit live (KPIs, headers, cells), refine iteratively and apply a spreadsheet canvas.
 */

export interface OpenSheet { workspace: string; id: string; sheet?: string; range?: string }
type Cell = string | number | boolean | null;

export function sheetRevisionNow(sheet: OpenSheet): { revision: number; sheet?: string; range?: string } | { reason: string } {
  const surface = describeSurface();
  if (surface.surfaceId !== `sheet:${sheet.id}`) return { reason: "copilot.sheetAi.notOpen" };
  const blocked = sheetBlocked(surface);
  const open = openSheet(surface);
  if (blocked === "unsaved") return { reason: "copilot.sheetAi.unsaved" };
  if (!open || open.id !== sheet.id || open.workspace !== sheet.workspace) return { reason: "copilot.sheetAi.notOpen" };
  return { revision: open.revision, ...(open.sheet ? { sheet: open.sheet } : {}), ...(open.range ? { range: open.range } : {}) };
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const displayCell = (value: Cell) => value === null || value === undefined ? "" : String(value);

// ---------------------------------------------------------------------------
// 1. =AI() cell & range formula helper (SAI-001)
// ---------------------------------------------------------------------------
interface AiCellResult { cell: string; prompt: string; contextRange?: string; value: string }
interface AiCellAnswer {
  applied: boolean;
  sheet: string;
  range: string;
  revision: number;
  results: AiCellResult[];
  provenance?: { id: string; recordedAt: number };
  notices?: string[];
}

export function SheetAiCell({ sheet, onClose }: { sheet: OpenSheet; onClose(): void }) {
  const t = useT();
  const [targetRange, setTargetRange] = useState(sheet.range ?? "C2");
  const [prompt, setPrompt] = useState("");
  const [contextRange, setContextRange] = useState("");
  const [answer, setAnswer] = useState<AiCellAnswer>();
  const [busy, setBusy] = useState<"evaluating" | "applying">();
  const [error, setError] = useState<string>();

  async function run(apply: boolean, scanFormulas = false) {
    const now = sheetRevisionNow(sheet);
    if ("reason" in now) { setError(t(now.reason)); return; }
    setBusy(apply ? "applying" : "evaluating");
    setError(undefined);
    try {
      const target = targetRange.trim();
      const input: Record<string, unknown> = {
        id: sheet.id,
        expectedRevision: now.revision,
        apply,
        ...(now.sheet ?? sheet.sheet ? { sheet: now.sheet ?? sheet.sheet } : {}),
      };
      if (target) {
        if (target.includes(":")) input.range = target;
        else input.cell = target;
      }
      if (!scanFormulas && prompt.trim()) {
        input.prompt = prompt.trim();
        if (contextRange.trim()) input.contextRange = contextRange.trim();
      }
      const result = await callCapability<AiCellAnswer>(capability("office.sheet.ai.cell"), input);
      setAnswer(result);
    } catch (failure) {
      setError(message(failure));
    }
    setBusy(undefined);
  }

  return <section className="cp-plan" aria-label={t("copilot.sheetAi.cell.title")}>
    <h2 className="cp-plan-title">{t("copilot.sheetAi.cell.title")}</h2>
    <p className="cp-plan-note">{t("copilot.sheetAi.cell.hint")}</p>
    <label className="cp-plan-field"><span>{t("copilot.sheetAi.cell.target")}</span>
      <input type="text" value={targetRange} maxLength={32} disabled={Boolean(busy)} placeholder={t("copilot.sheetAi.cell.targetExample")} onChange={(event) => setTargetRange(event.target.value)}/>
    </label>
    <label className="cp-plan-field"><span>{t("copilot.sheetAi.cell.prompt")}</span>
      <textarea rows={3} value={prompt} maxLength={2000} disabled={Boolean(busy)} placeholder={t("copilot.sheetAi.cell.promptExample")} onChange={(event) => setPrompt(event.target.value)}/>
    </label>
    <label className="cp-plan-field"><span>{t("copilot.sheetAi.cell.context")}</span>
      <input type="text" value={contextRange} maxLength={32} disabled={Boolean(busy)} placeholder={t("copilot.sheetAi.cell.contextExample")} onChange={(event) => setContextRange(event.target.value)}/>
    </label>
    {answer && <article className="cp-doc-preview" aria-label={t("copilot.sheetAi.cell.results")}>
      <table className="cp-table-preview">
        <thead><tr><th>{t("copilot.sheetAi.cell.colCell")}</th><th>{t("copilot.sheetAi.cell.colValue")}</th></tr></thead>
        <tbody>{answer.results.map((item) => <tr key={item.cell}><td><code>{item.cell}</code></td><td>{item.value}</td></tr>)}</tbody>
      </table>
      {answer.applied && <p role="status" className="cp-plan-note">{t("copilot.sheetAi.cell.applied", { count: answer.results.length, range: answer.range })}</p>}
      {answer.notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
    </article>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {busy && <p role="status">{t(busy === "applying" ? "copilot.sheetAi.applying" : "copilot.sheetAi.working")}</p>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip" disabled={Boolean(busy) || !prompt.trim() || !targetRange.trim()} onClick={() => void run(false)}>{t("copilot.sheetAi.preview")}</button>
      <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy) || !prompt.trim() || !targetRange.trim()} onClick={() => void run(true)}>{t("copilot.sheetAi.cell.run")}</button>
      <button type="button" className="cp-chip" disabled={Boolean(busy)} onClick={() => void run(true, true)}>{t("copilot.sheetAi.cell.scanFormulas")}</button>
      <button type="button" className="cp-chip" disabled={busy === "applying"} onClick={onClose}>{t("copilot.deck.close")}</button>
    </div>
  </section>;
}

// ---------------------------------------------------------------------------
// 2. Generate a spreadsheet table (SAI-002)
// ---------------------------------------------------------------------------
interface SheetPlan { title: string; sheetName: string; headers: string[]; rows: Cell[][]; summary?: string }
interface GenerateAnswer { applied: boolean; plan: SheetPlan; range?: string | null; notices?: string[] }

export function SheetGenerate({ sheet, onClose }: { sheet: OpenSheet; onClose(): void }) {
  const t = useT();
  const [instructions, setInstructions] = useState("");
  const [sheetName, setSheetName] = useState(sheet.sheet ?? "");
  const [startCell, setStartCell] = useState("A1");
  const [sources, setSources] = useState<string[]>([]);
  const [preview, setPreview] = useState<{ plan: SheetPlan; revision: number; notices?: string[] }>();
  const [busy, setBusy] = useState<"generating" | "applying">();
  const [error, setError] = useState<string>();
  const [done, setDone] = useState(false);

  async function ask() {
    const now = sheetRevisionNow(sheet);
    if ("reason" in now) { setError(t(now.reason)); return; }
    setBusy("generating");
    setError(undefined);
    try {
      const answer = await callCapability<GenerateAnswer>(capability("office.sheet.generate"), {
        id: sheet.id,
        expectedRevision: now.revision,
        instructions,
        apply: false,
        ...(sheetName.trim() ? { sheet: sheetName.trim() } : {}),
        ...(startCell.trim() ? { cell: startCell.trim() } : {}),
        ...(sources.length ? { sources } : {}),
      });
      setPreview({ plan: answer.plan, revision: now.revision, notices: answer.notices });
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }

  async function apply() {
    if (!preview) return;
    setBusy("applying");
    setError(undefined);
    try {
      await callCapability<GenerateAnswer>(capability("office.sheet.generate"), {
        id: sheet.id,
        expectedRevision: preview.revision,
        plan: preview.plan,
        apply: true,
        ...(sheetName.trim() ? { sheet: sheetName.trim() } : {}),
        ...(startCell.trim() ? { cell: startCell.trim() } : {}),
      });
      setDone(true);
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }

  if (done) return <section className="cp-plan" aria-label={t("copilot.sheetAi.generate.title")}>
    <h2 className="cp-plan-title">{t("copilot.sheetAi.generate.title")}</h2>
    <p role="status">{t("copilot.sheetAi.generate.applied")}</p>
    <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
  </section>;

  return <section className="cp-plan" aria-label={t("copilot.sheetAi.generate.title")}>
    <h2 className="cp-plan-title">{t("copilot.sheetAi.generate.title")}</h2>
    <label className="cp-plan-field"><span>{t("copilot.sheetAi.generate.about")}</span>
      <textarea rows={3} value={instructions} maxLength={4000} disabled={Boolean(busy)} placeholder={t("copilot.sheetAi.generate.example")} onChange={(event) => setInstructions(event.target.value)}/>
    </label>
    <label className="cp-plan-field"><span>{t("copilot.sheetAi.sheetName")}</span>
      <input type="text" value={sheetName} maxLength={60} disabled={Boolean(busy)} placeholder={t("copilot.sheetAi.sheetNameExample")} onChange={(event) => setSheetName(event.target.value)}/>
    </label>
    <label className="cp-plan-field"><span>{t("copilot.sheetAi.startCell")}</span>
      <input type="text" value={startCell} maxLength={16} disabled={Boolean(busy)} placeholder={t("copilot.sheetAi.startCellExample")} onChange={(event) => setStartCell(event.target.value)}/>
    </label>
    <DocumentSources current={sheet.id} selected={sources} onChange={setSources}/>
    {preview && <article className="cp-doc-preview" aria-label={t("copilot.sheetAi.generate.preview")}>
      <h4>{preview.plan.title}</h4>
      {preview.plan.summary && <div className="cp-plan-note"><ReadOnlyAnswer text={preview.plan.summary}/></div>}
      <table className="cp-table-preview">
        <thead><tr>{preview.plan.headers.map((header, i) => <th key={i}>{header}</th>)}</tr></thead>
        <tbody>{preview.plan.rows.slice(0, 12).map((row, r) => <tr key={r}>{row.map((val, c) => <td key={c}>{displayCell(val)}</td>)}</tr>)}</tbody>
      </table>
      {preview.notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
    </article>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {busy && <p role="status">{t(busy === "applying" ? "copilot.sheetAi.applying" : "copilot.sheetAi.working")}</p>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip" disabled={Boolean(busy) || !instructions.trim()} onClick={() => void ask()}>{t(preview ? "copilot.docDraft.again" : "copilot.sheetAi.preview")}</button>
      {preview && <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy)} onClick={() => void apply()}>{t("copilot.sheetAi.generate.insert")}</button>}
      <button type="button" className="cp-chip" disabled={busy === "applying"} onClick={onClose}>{t("copilot.deck.cancel")}</button>
    </div>
  </section>;
}

// ---------------------------------------------------------------------------
// 3. Revise existing ranges / formulas (SAI-002)
// ---------------------------------------------------------------------------
interface EditBlock { cell: string; rows: Cell[][] }
interface ReviseAnswer { applied: boolean; sheet: string; revision: number; summary: string; edits: EditBlock[]; notices?: string[] }

export function SheetRevise({ sheet, onClose }: { sheet: OpenSheet; onClose(): void }) {
  const t = useT();
  const [range, setRange] = useState(sheet.range ?? "");
  const [instructions, setInstructions] = useState("");
  const [preview, setPreview] = useState<{ summary: string; edits: EditBlock[]; revision: number; sheetName: string; notices?: string[] }>();
  const [busy, setBusy] = useState<"revising" | "applying">();
  const [error, setError] = useState<string>();
  const [done, setDone] = useState(false);

  async function ask() {
    const now = sheetRevisionNow(sheet);
    if ("reason" in now) { setError(t(now.reason)); return; }
    setBusy("revising");
    setError(undefined);
    try {
      const answer = await callCapability<ReviseAnswer>(capability("office.sheet.revise"), {
        id: sheet.id,
        expectedRevision: now.revision,
        instructions,
        apply: false,
        ...(now.sheet ?? sheet.sheet ? { sheet: now.sheet ?? sheet.sheet } : {}),
        ...(range.trim() ? { range: range.trim() } : {}),
      });
      setPreview({ summary: answer.summary, edits: answer.edits, revision: now.revision, sheetName: answer.sheet, notices: answer.notices });
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }

  async function apply() {
    if (!preview) return;
    setBusy("applying");
    setError(undefined);
    try {
      await callCapability<ReviseAnswer>(capability("office.sheet.revise"), {
        id: sheet.id,
        expectedRevision: preview.revision,
        sheet: preview.sheetName,
        edits: preview.edits,
        summary: preview.summary,
        apply: true,
        ...(range.trim() ? { range: range.trim() } : {}),
      });
      setDone(true);
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }

  if (done) return <section className="cp-plan" aria-label={t("copilot.sheetAi.revise.title")}>
    <h2 className="cp-plan-title">{t("copilot.sheetAi.revise.title")}</h2>
    <p role="status">{t("copilot.sheetAi.revise.applied")}</p>
    <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
  </section>;

  return <section className="cp-plan" aria-label={t("copilot.sheetAi.revise.title")}>
    <h2 className="cp-plan-title">{t("copilot.sheetAi.revise.title")}</h2>
    <label className="cp-plan-field"><span>{t("copilot.sheetAi.revise.range")}</span>
      <input type="text" value={range} maxLength={32} disabled={Boolean(busy)} placeholder={t("copilot.sheetAi.revise.rangePlaceholder")} onChange={(event) => setRange(event.target.value)}/>
    </label>
    <label className="cp-plan-field"><span>{t("copilot.sheetAi.revise.about")}</span>
      <textarea rows={3} value={instructions} maxLength={4000} disabled={Boolean(busy)} placeholder={t("copilot.sheetAi.revise.example")} onChange={(event) => setInstructions(event.target.value)}/>
    </label>
    {preview && <article className="cp-doc-preview" aria-label={t("copilot.sheetAi.revise.preview")}>
      <ReadOnlyAnswer text={preview.summary}/>
      {preview.edits.map((block, index) => <div key={index} className="cp-edit-block">
        <p className="cp-plan-note"><code>{block.cell}</code></p>
        <table className="cp-table-preview">
          <tbody>{block.rows.slice(0, 8).map((row, r) => <tr key={r}>{row.map((val, c) => <td key={c}>{displayCell(val)}</td>)}</tr>)}</tbody>
        </table>
      </div>)}
      {preview.notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
    </article>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {busy && <p role="status">{t(busy === "applying" ? "copilot.sheetAi.applying" : "copilot.sheetAi.working")}</p>}
    <div className="cp-plan-actions">
      <button type="button" className="cp-chip" disabled={Boolean(busy) || !instructions.trim()} onClick={() => void ask()}>{t(preview ? "copilot.docDraft.again" : "copilot.sheetAi.preview")}</button>
      {preview && <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy)} onClick={() => void apply()}>{t("copilot.sheetAi.revise.apply")}</button>}
      <button type="button" className="cp-chip" disabled={busy === "applying"} onClick={onClose}>{t("copilot.deck.cancel")}</button>
    </div>
  </section>;
}

// ---------------------------------------------------------------------------
// 4. Interactive Spreadsheet Canvas (SAI-003)
// ---------------------------------------------------------------------------
interface CanvasKpi { label: string; value?: string | number; formula?: string }
interface CanvasTable { title: string; headers: string[]; rows: Cell[][] }
interface CanvasModel { title: string; sheetName: string; summary: string; kpis: CanvasKpi[]; tables: CanvasTable[]; accentColor?: string }
interface CanvasAnswer { applied: boolean; canvas: CanvasModel; notices?: string[] }

export function SheetCanvas({ sheet, onClose }: { sheet: OpenSheet; onClose(): void }) {
  const t = useT();
  const [instructions, setInstructions] = useState("");
  const [refineText, setRefineText] = useState("");
  const [sources, setSources] = useState<string[]>([]);
  const [canvas, setCanvas] = useState<CanvasModel>();
  const [notices, setNotices] = useState<string[]>();
  const [busy, setBusy] = useState<"creating" | "refining" | "applying">();
  const [error, setError] = useState<string>();
  const [done, setDone] = useState(false);

  async function generate(refining = false) {
    const prompt = refining ? refineText.trim() : instructions.trim();
    if (!prompt) return;
    setBusy(refining ? "refining" : "creating");
    setError(undefined);
    try {
      const answer = await callCapability<CanvasAnswer>(capability("office.sheet.canvas"), {
        id: sheet.id,
        instructions: prompt,
        apply: false,
        ...(refining && canvas ? { canvas } : {}),
        ...(sources.length ? { sources } : {}),
      });
      setCanvas(answer.canvas);
      setNotices(answer.notices);
      if (refining) setRefineText("");
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }

  async function apply() {
    if (!canvas) return;
    const now = sheetRevisionNow(sheet);
    if ("reason" in now) { setError(t(now.reason)); return; }
    setBusy("applying");
    setError(undefined);
    try {
      await callCapability<CanvasAnswer>(capability("office.sheet.canvas"), {
        id: sheet.id,
        expectedRevision: now.revision,
        canvas,
        apply: true,
      });
      setDone(true);
    } catch (failure) { setError(message(failure)); }
    setBusy(undefined);
  }

  const updateKpi = (index: number, patch: Partial<CanvasKpi>) => {
    if (!canvas) return;
    const next = canvas.kpis.map((kpi, i) => i === index ? { ...kpi, ...patch } : kpi);
    setCanvas({ ...canvas, kpis: next });
  };

  const updateCell = (tableIndex: number, rowIndex: number, colIndex: number, raw: string) => {
    if (!canvas) return;
    const parsed: Cell = raw === "" ? null : !raw.startsWith("=") && !Number.isNaN(Number(raw)) && raw.trim() !== "" ? Number(raw) : raw;
    const tables = canvas.tables.map((table, ti) => ti !== tableIndex ? table : {
      ...table,
      rows: table.rows.map((row, ri) => ri !== rowIndex ? row : row.map((cell, ci) => ci === colIndex ? parsed : cell)),
    });
    setCanvas({ ...canvas, tables });
  };

  if (done) return <section className="cp-plan" aria-label={t("copilot.sheetAi.canvas.title")}>
    <h2 className="cp-plan-title">{t("copilot.sheetAi.canvas.title")}</h2>
    <p role="status">{t("copilot.sheetAi.canvas.applied", { sheet: canvas?.sheetName ?? "" })}</p>
    <button type="button" className="cp-chip" onClick={onClose}>{t("copilot.deck.close")}</button>
  </section>;

  return <section className="cp-plan" aria-label={t("copilot.sheetAi.canvas.title")}>
    <h2 className="cp-plan-title">{t("copilot.sheetAi.canvas.title")}</h2>
    {!canvas && <>
      <label className="cp-plan-field"><span>{t("copilot.sheetAi.canvas.about")}</span>
        <textarea rows={3} value={instructions} maxLength={4000} disabled={Boolean(busy)} placeholder={t("copilot.sheetAi.canvas.example")} onChange={(event) => setInstructions(event.target.value)}/>
      </label>
      <DocumentSources current={sheet.id} selected={sources} onChange={setSources}/>
    </>}
    {canvas && <article className="cp-doc-preview cp-canvas-editor" aria-label={t("copilot.sheetAi.canvas.preview")}>
      <label className="cp-plan-field"><span>{t("copilot.sheetAi.canvas.planTitle")}</span>
        <input type="text" value={canvas.title} disabled={Boolean(busy)} onChange={(event) => setCanvas({ ...canvas, title: event.target.value })}/>
      </label>
      <label className="cp-plan-field"><span>{t("copilot.sheetAi.sheetName")}</span>
        <input type="text" value={canvas.sheetName} disabled={Boolean(busy)} onChange={(event) => setCanvas({ ...canvas, sheetName: event.target.value })}/>
      </label>
      {canvas.kpis.length > 0 && <div className="cp-canvas-kpis">
        <h4>{t("copilot.sheetAi.canvas.kpis")}</h4>
        {canvas.kpis.map((kpi, index) => <div key={index} className="cp-canvas-kpi">
          <input type="text" aria-label={t("copilot.sheetAi.canvas.kpiLabel", { number: index + 1 })} value={kpi.label} disabled={Boolean(busy)}
            onChange={(event) => updateKpi(index, { label: event.target.value })}/>
          <input type="text" aria-label={t("copilot.sheetAi.canvas.kpiValue", { number: index + 1 })} value={kpi.formula ?? String(kpi.value ?? "")} disabled={Boolean(busy)}
            onChange={(event) => {
              const v = event.target.value;
              updateKpi(index, v.trim().startsWith("=") ? { formula: v, value: undefined } : { formula: undefined, value: v });
            }}/>
        </div>)}
      </div>}
      {canvas.tables.map((table, ti) => <div key={ti} className="cp-canvas-table">
        <h4>{table.title}</h4>
        <table className="cp-table-preview">
          <thead><tr>{table.headers.map((header, hi) => <th key={hi}>{header}</th>)}</tr></thead>
          <tbody>{table.rows.map((row, ri) => <tr key={ri}>{row.map((val, ci) => <td key={ci}>
            <input type="text" aria-label={`${table.title} ${table.headers[ci] ?? ci + 1} ${ri + 1}`} value={displayCell(val)} disabled={Boolean(busy)}
              onChange={(event) => updateCell(ti, ri, ci, event.target.value)}/>
          </td>)}</tr>)}</tbody>
        </table>
      </div>)}
      <label className="cp-plan-field"><span>{t("copilot.sheetAi.canvas.refine")}</span>
        <input type="text" value={refineText} maxLength={2000} disabled={Boolean(busy)} placeholder={t("copilot.sheetAi.canvas.refineExample")} onChange={(event) => setRefineText(event.target.value)}/>
      </label>
      {notices?.map((notice) => <p key={notice} className="cp-plan-note">{notice}</p>)}
    </article>}
    {error && <p role="alert" className="cp-plan-error">{error}</p>}
    {busy && <p role="status">{t(busy === "applying" ? "copilot.sheetAi.applying" : "copilot.sheetAi.working")}</p>}
    <div className="cp-plan-actions">
      {!canvas
        ? <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy) || !instructions.trim()} onClick={() => void generate(false)}>{t("copilot.sheetAi.canvas.create")}</button>
        : <>
          <button type="button" className="cp-chip" disabled={Boolean(busy) || !refineText.trim()} onClick={() => void generate(true)}>{t("copilot.sheetAi.canvas.refineAction")}</button>
          <button type="button" className="cp-chip cp-plan-approve" disabled={Boolean(busy)} onClick={() => void apply()}>{t("copilot.sheetAi.canvas.apply")}</button>
        </>}
      <button type="button" className="cp-chip" disabled={busy === "applying"} onClick={onClose}>{t("copilot.deck.cancel")}</button>
    </div>
  </section>;
}
