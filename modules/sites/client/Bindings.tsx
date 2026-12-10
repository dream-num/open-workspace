import { useEffect, useId, useState } from "react";
import { BINDING_NAME, CELL_ADDRESS, cellReference, type BindingFieldType, type BindingState, type DataBinding } from "@open-workspace/sites-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { listFiles } from "@open-workspace/client-core/storage";
import { documentRoute, withReturn } from "@open-workspace/core/navigation";
import { Table, Trash2 } from "@open-workspace/client-core/ui/icons";
import { createBinding, listBindings, listRanges, readHeaders, removeBinding, validateBindings, type Project, type SheetRanges } from "./api";

/*
 * Binding a Site to a sheet, from the editor (S2; docs/design/sites.md, section 5). The person picks a spreadsheet of
 * theirs and what of it to show: a named range, a table, or a range of cells, which the workspace keeps as a named
 * range so that rows inserted above do not move the data out of it. Each column is a field by its header: shown in the
 * list or not, of a type, and for a form set by the visitor, required, or filled by the workspace with who submitted
 * and when. The binding holds no data; visitors read and add with their own access to the spreadsheet, and the dialog
 * says so. The server checks all of it again, as this person: nothing here decides.
 */

const types: BindingFieldType[] = ["text", "number", "date", "boolean"];
const roles = ["visitor", "required", "submitter", "time", "none"] as const;
type Role = (typeof roles)[number];
interface Column { header: string; visible: boolean; type: BindingFieldType; role: Role }
const RANGE = "range";
/** A block of cells as people write one: the same in every language. */
const EXAMPLE_RANGE = "A1:C20";

/** A name a page can declare from what a person called the data: `Device list` is `device-list`. */
const nameFrom = (text: string) => {
  const made = text.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return /^[a-z]/.test(made) ? made : made ? `data-${made}`.slice(0, 40) : "";
};

export function BindingDialog({ project, onClose, onBound }: { project: Project; onClose: () => void; onBound: (piece: string, version: number) => void }) {
  const t = useT();
  const title = useId();
  const [books, setBooks] = useState<WorkspaceFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [book, setBook] = useState("");
  const [ranges, setRanges] = useState<SheetRanges>();
  const [target, setTarget] = useState("");
  const [sheet, setSheet] = useState("");
  const [range, setRange] = useState("");
  const [name, setName] = useState("");
  const [cellMode, setCellMode] = useState("output");
  const [columns, setColumns] = useState<Column[]>([]);
  const [list, setList] = useState(true);
  const [form, setForm] = useState(false);
  const [download, setDownload] = useState(false);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let open = true;
    listFiles().then((files) => { if (open) setBooks(files.filter((file) => !file.trashedAt && file.kind === "sheet")); },
      (error) => { if (open) setFailure(errorText(error)); }).finally(() => { if (open) setLoading(false); });
    return () => { open = false; };
  }, []);

  const fail = (error: unknown) => setFailure(errorText(error));
  function chooseBook(id: string) {
    setBook(id);
    setRanges(undefined);
    setTarget("");
    setColumns([]);
    setFailure("");
    if (!id) return;
    void listRanges(id).then((found) => { setRanges(found); setSheet(found.sheets[0]?.name ?? ""); }, fail);
  }
  const offered = [
    ...(ranges?.names ?? []).filter((entry) => entry.sheet && entry.range).map((entry) => ({ key: `name:${entry.id}`, label: t("sites.bound.namedRange", { name: entry.name, range: entry.range! }), title: entry.name, sheet: entry.sheet!, pick: { name: entry.id } })),
    ...(ranges?.tables ?? []).map((entry) => ({ key: `table:${entry.id}`, label: t("sites.bound.table", { name: entry.name, range: entry.range }), title: entry.name, sheet: entry.sheet, pick: { table: entry.id } })),
  ];
  const chosen = offered.find((entry) => entry.key === target);
  /** Reads the target's first row, which is its headers, as this person may read the spreadsheet. */
  function readColumns(of: Parameters<typeof readHeaders>[1], called: string) {
    setFailure("");
    void readHeaders(book, of).then((headers) => {
      setColumns(headers.map((header) => ({ header, visible: true, type: "text", role: "visitor" })));
      if (!name) setName(nameFrom(called));
      if (!headers.length) setFailure(t("sites.bound.noHeaders"));
    }, fail);
  }
  function chooseTarget(key: string) {
    setTarget(key);
    setColumns([]);
    const found = offered.find((entry) => entry.key === key);
    if (found) readColumns({ sheet: found.sheet, ...found.pick }, found.title);
  }
  const change = (header: string, part: Partial<Column>) => setColumns(columns.map((column) => column.header === header ? { ...column, ...part } : column));

  const worksheet = ranges?.sheets.find((entry) => entry.name === sheet);
  const cellTarget = target === "cell";
  const ready = cellTarget ? Boolean(worksheet && BINDING_NAME.test(name) && CELL_ADDRESS.test(range)) : Boolean(book && columns.length && BINDING_NAME.test(name) && (list || form) && (target === RANGE ? range.trim() : chosen)
    && (!list || columns.some((column) => column.visible)) && (!form || columns.some((column) => column.role === "visitor" || column.role === "required")));
  async function bind() {
    setBusy(true);
    setFailure("");
    try {
      if (cellTarget && worksheet) {
        const editable = cellMode !== "output";
        const made = await createBinding({ site: project.id, baseVersion: project.version, binding: {
          name, source: book, sheet: worksheet.id, target: { cell: range }, direction: editable ? "readwrite" : "read",
        } });
        const ref = cellReference(book, worksheet.id, range);
        onBound(editable ? `<label>${name} <input type="${cellMode}" data-univer-cell-model="${ref}"></label>`
          : `<p>${name} <output data-univer-cell-text="${ref}"></output></p>`, made.version);
        return;
      }
      const made = await createBinding({ site: project.id, baseVersion: project.version, binding: {
        name, source: book, ...(chosen ? { sheet: chosen.sheet, target: chosen.pick } : { target: { range: range.trim(), sheet } }),
        operations: [...(list ? ["list"] : []), ...(form ? ["append"] : [])], allow: { download: list && download },
        fields: columns.filter((column) => column.visible || (form && column.role !== "none")).map((column) => ({
          header: column.header, type: column.type, visible: column.visible,
          ...(form && (column.role === "submitter" || column.role === "time") ? { filledBy: column.role } : { writable: form && (column.role === "visitor" || column.role === "required"), required: form && column.role === "required" }),
        })),
      } });
      const pieces = [
        ...(list ? [`<section><div data-workspace-list="${name}"></div>${download ? `\n<p><button type="button" data-workspace-download="${name}"></button></p>` : ""}</section>`] : []),
        ...(form ? [`<section><form data-workspace-form="${name}"></form></section>`] : []),
      ];
      onBound(pieces.join("\n"), made.version);
    } catch (error) { fail(error); } finally { setBusy(false); }
  }

  return <Modal className="ss-bind" labelledBy={title} onClose={onClose}>
    <div className="ss-dialog-head"><Table size={24}/><h2 id={title}>{t("sites.bound.title")}</h2></div>
    <p className="ss-note">{t("sites.bound.readersNote")}</p>
    {failure && <p className="ss-error" role="alert">{failure}</p>}
    <label className="ss-label" htmlFor={`${title}-book`}>{t("sites.bound.spreadsheet")}</label>
    <select id={`${title}-book`} className="ss-input" value={book} onChange={(event) => chooseBook(event.target.value)}>
      <option value="">{t("sites.bound.selectSpreadsheet")}</option>
      {books.map((file) => <option key={file.id} value={file.id}>{file.name}</option>)}
    </select>
    {!loading && !books.length && <p className="ss-note">{t("sites.bound.noSpreadsheets")}</p>}
    {ranges && <>
      <label className="ss-label" htmlFor={`${title}-target`}>{t("sites.bound.target")}</label>
      <select id={`${title}-target`} className="ss-input" value={target} onChange={(event) => chooseTarget(event.target.value)}>
        <option value="">{t("sites.bound.selectTarget")}</option>
        {offered.map((entry) => <option key={entry.key} value={entry.key}>{entry.label}</option>)}
        <option value={RANGE}>{t("sites.bound.pickRange")}</option>
        <option value="cell">{t("sites.bound.cell")}</option>
      </select>
    </>}
    {ranges && (target === RANGE || cellTarget) && <div className="ss-bind-range">
      <label>{t("sites.bound.worksheet")}
        <select className="ss-input" value={sheet} onChange={(event) => { setSheet(event.target.value); setColumns([]); }}>
          {ranges.sheets.map((entry) => <option key={entry.id} value={entry.name}>{entry.name}</option>)}
        </select></label>
      <label>{t(cellTarget ? "sites.bound.cell" : "sites.bound.range")}
        <input className="ss-input" value={range} placeholder={cellTarget ? "B2" : EXAMPLE_RANGE} onChange={(event) => { setRange(event.target.value.toUpperCase()); setColumns([]); }}/></label>
      {cellTarget ? <>
        <label>{t("sites.bound.name")}<input className="ss-input" value={name} onChange={(event) => setName(event.target.value.toLowerCase())}/></label>
        <label>{t("sites.bound.cellMode")}<select className="ss-input" value={cellMode} onChange={(event) => setCellMode(event.target.value)}>
          {["output", "text", "number", "checkbox"].map((mode) => <option key={mode} value={mode}>{t(`sites.bound.cellMode.${mode}`)}</option>)}
        </select></label>
      </> : <><button type="button" className="text-button" disabled={!range.trim()} onClick={() => readColumns({ sheetName: sheet, range: range.trim() }, sheet)}>{t("sites.bound.readColumns")}</button>
      <small className="ss-note">{t("sites.bound.rangeHint")}</small></>}
    </div>}
    {columns.length > 0 && <>
      <label className="ss-label" htmlFor={`${title}-name`}>{t("sites.bound.name")}</label>
      <input id={`${title}-name`} className="ss-input" value={name} aria-invalid={!BINDING_NAME.test(name)} onChange={(event) => setName(event.target.value.toLowerCase())}/>
      <small className="ss-note">{t("sites.bound.nameHint")}</small>
      <label className="ss-check"><input type="checkbox" checked={list} onChange={(event) => setList(event.target.checked)}/>{t("sites.bound.asList")}</label>
      <label className="ss-check"><input type="checkbox" checked={list && download} disabled={!list} onChange={(event) => setDownload(event.target.checked)}/>{t("sites.bound.allowDownload")}</label>
      <label className="ss-check"><input type="checkbox" checked={form} onChange={(event) => setForm(event.target.checked)}/>{t("sites.bound.asForm")}</label>
      <table className="ss-bind-fields" aria-label={t("sites.bound.fields")}>
        <thead><tr><th scope="col">{t("sites.bound.column")}</th><th scope="col">{t("sites.bound.show")}</th><th scope="col">{t("sites.bound.type")}</th>{form && <th scope="col">{t("sites.bound.inForm")}</th>}</tr></thead>
        <tbody>{columns.map((column) => <tr key={column.header}>
          <th scope="row">{column.header}</th>
          <td><input type="checkbox" checked={column.visible} aria-label={t("sites.bound.showColumn", { column: column.header })} onChange={(event) => change(column.header, { visible: event.target.checked })}/></td>
          <td><select value={column.type} aria-label={t("sites.bound.typeOf", { column: column.header })} onChange={(event) => change(column.header, { type: event.target.value as BindingFieldType })}>
            {types.map((type) => <option key={type} value={type}>{t(`sites.bound.type.${type}`)}</option>)}
          </select></td>
          {form && <td><select value={column.role} aria-label={t("sites.bound.roleOf", { column: column.header })} onChange={(event) => change(column.header, { role: event.target.value as Role })}>
            {roles.map((role) => <option key={role} value={role}>{t(`sites.bound.role.${role}`)}</option>)}
          </select></td>}
        </tr>)}</tbody>
      </table>
    </>}
    <div className="dialog-actions">
      <button type="button" className="text-button" onClick={onClose}>{t("sites.cancel")}</button>
      <button type="button" className="primary" disabled={!ready || busy} onClick={() => void bind()}>{t("sites.bound.bind")}</button>
    </div>
  </Modal>;
}

/** The Site's bindings, each with whether it still resolves, and the way to take one off the draft. */
export function BindingsPanel({ project, page, files, onAdd, onClose, onChanged }: { project: Project; page: string; files: WorkspaceFile[]; onAdd: () => void; onClose: () => void; onChanged: () => void }) {
  const t = useT();
  const title = useId();
  const [bindings, setBindings] = useState<DataBinding[]>();
  const [states, setStates] = useState<BindingState[]>([]);
  const [version, setVersion] = useState(project.version);
  const [failure, setFailure] = useState("");
  const load = () => {
    void listBindings(project.id).then((found) => { setBindings(found.bindings); setVersion(found.version); }, (error: unknown) => setFailure(errorText(error)));
    void validateBindings(project.id).then((found) => setStates(found.bindings), () => undefined);
  };
  useEffect(load, [project.id, project.version]);
  const remove = (binding: DataBinding) => {
    setFailure("");
    void removeBinding({ site: project.id, baseVersion: version, binding: binding.id }).then(() => { load(); onChanged(); }, (error: unknown) => setFailure(errorText(error)));
  };
  return <Modal className="ss-history" labelledBy={title} onClose={onClose}>
    <div className="ss-dialog-head"><Table size={24}/><h2 id={title}>{t("sites.bound.manage")}</h2></div>
    <p className="ss-note">{t("sites.bound.readersNote")}</p>
    {failure && <p className="ss-error" role="alert">{failure}</p>}
    <ul className="ss-versions" aria-label={t("sites.bound.manage")}>
      {bindings?.length === 0 && <li className="ss-note">{t("sites.bound.none")}</li>}
      {(bindings ?? []).map((binding) => {
        const state = states.find((entry) => entry.binding === binding.id);
        const source = files.find(file => file.id === binding.source.id && file.kind === "sheet" && !file.trashedAt);
        const canOpen = source && (state?.state === "ready" || state?.state === "repair");
        const does = [...binding.operations.map((operation) => operation === "cell" ? t(binding.direction === "readwrite" ? "sites.bound.cellInput" : "sites.bound.cellMode.output") : t(`sites.bound.does.${operation}`)), ...(binding.allow.download ? [t("sites.bound.does.download")] : [])];
        return <li key={binding.id}>
          <span className="ss-who"><strong>{canOpen ? <a className="ss-source-link" href={`#${withReturn(documentRoute(source.id), { route: page === "index.html" ? documentRoute(project.id) : `${documentRoute(project.id)}?page=${encodeURIComponent(page)}`, label: "site" })}`}>
              <Table size={18}/>{source.name}</a> : t("sites.bound.sourceUnavailable")}</strong>
            <small>{t("sites.bound.bindingName", { name: binding.name })}</small>
            <small>{does.join(" · ")} · {"cell" in binding.target ? binding.target.cell : binding.fields.map((field) => field.header).join(", ")}</small>
            {state?.state === "repair" && <small className="ss-error">{t(`sites.bound.problem.${state.problem ?? "name"}`)}</small>}</span>
          {state && <span className={state.state === "repair" ? "ss-error" : "ss-fixed"}>{t(`sites.bound.state.${state.state}`)}</span>}
          <button type="button" className="ss-icon" disabled={!project.access.canEdit} aria-label={t("sites.bound.removeName", { name: binding.name })} title={t("sites.bound.removeName", { name: binding.name })}
            onClick={() => remove(binding)}><Trash2 size={20}/></button>
        </li>;
      })}
    </ul>
    <div className="dialog-actions">{project.access.canEdit && <button type="button" className="text-button" onClick={onAdd}>{t("sites.bound.addSource")}</button>}<button type="button" className="primary" onClick={onClose}>{t("sites.done")}</button></div>
  </Modal>;
}

/** The bindings of a draft version that need repair, named for whoever previews it (SITE-14). */
export function RepairNotice({ site, version }: { site: string; version: number }) {
  const t = useT();
  const [repair, setRepair] = useState<BindingState[]>([]);
  useEffect(() => {
    let open = true;
    void validateBindings(site, version).then((found) => { if (open) setRepair(found.bindings.filter((binding) => binding.state === "repair")); }, () => undefined);
    return () => { open = false; };
  }, [site, version]);
  if (!repair.length) return null;
  return <div className="ss-repair" role="alert">
    <strong>{t("sites.bound.previewRepair")}</strong>
    <ul>{repair.map((binding) => <li key={binding.binding}>{binding.name}: {t(`sites.bound.problem.${binding.problem ?? "name"}`)}</li>)}</ul>
  </div>;
}
