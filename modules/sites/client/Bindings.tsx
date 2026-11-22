import { useEffect, useId, useState } from "react";
import { fieldTypes, type BindingField, type BindingState, type DataBinding } from "@open-workspace/sites-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { CircleAlert, CircleCheck, Table } from "@open-workspace/client-core/ui/icons";

/*
 * Binding a Site to a sheet from the editor (S2): Insert › Sheets picks a spreadsheet, a worksheet and either a range by
 * its address, which the workspace keeps as a named range of the workbook, or a named range or table it has; then the
 * fields, each a column by its header, with what a list shows and a form writes; then the list or the form goes into
 * the page. Everything is the capabilities programs call, under the same checks of the person's own access.
 */

export type Bound = DataBinding & BindingState;
interface Parts { sheets: { id: string; name: string }[]; names: { id: string; name: string; sheet: string; range: string }[]; tables: { id: string; name: string; sheet: string; range: string }[] }

export const listBindings = (site: string) => callCapability<Bound[]>("sites.binding.list", { site });

/** The piece of HTML that shows a binding on a page. */
export const componentOf = (binding: DataBinding) => binding.operations.includes("append") && !binding.operations.includes("list")
  ? `<section><form data-ow-form="${binding.name}"></form></section>` : `<section><div data-ow-list="${binding.name}"></div></section>`;

/** A binding's state as a line for the editor. */
export function BindingLine({ binding, onOpen }: { binding: Bound; onOpen: () => void }) {
  const t = useT();
  return <li className={`ss-binding ${binding.state}`}>
    <button type="button" onClick={onOpen}>
      {binding.state === "ok" ? <CircleCheck size={18}/> : <CircleAlert size={18}/>}
      <span className="ss-who"><strong>{binding.name}</strong>
        <small>{binding.state === "ok" ? binding.where : binding.state === "broken" ? t("sites.bind.needsRepair", { reason: binding.reason ?? "" }) : t("sites.bind.unreadable")}</small></span>
    </button>
  </li>;
}

export function BindDialog({ site, files, editing, onClose, onInsert, onChanged }: {
  site: string; files: WorkspaceFile[]; editing?: Bound; onClose: () => void; onInsert: (piece: string) => void; onChanged: () => void;
}) {
  const t = useT();
  const title = useId();
  const sheets = files.filter((file) => file.kind === "sheet" && !file.trashedAt);
  const [name, setName] = useState(editing?.name ?? "Equipment");
  const [component, setComponent] = useState<"list" | "form">(editing?.operations.includes("append") ? "form" : "list");
  const [source, setSource] = useState(editing?.source ?? "");
  const [parts, setParts] = useState<Parts>();
  const [sheet, setSheet] = useState("");
  const [pick, setPick] = useState<"range" | "kept">("range");
  const [range, setRange] = useState("A1:C20");
  const [kept, setKept] = useState("");
  const [download, setDownload] = useState(editing?.allow.download ?? false);
  const [changes, setChanges] = useState(editing?.operations.includes("update") ?? false);
  const [binding, setBinding] = useState<DataBinding | undefined>(editing);
  const [fields, setFields] = useState<BindingField[]>(editing?.fields ?? []);
  const [failure, setFailure] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!source || binding) return;
    setParts(undefined);
    void callCapability<Parts>("sites.source.describe", { source }).then((found) => {
      setParts(found);
      setSheet(found.sheets[0]?.id ?? "");
    }, (error: unknown) => setFailure(errorText(error)));
  }, [source, binding]);
  const keptChoices = parts ? [...parts.names.map((entry) => ({ ...entry, kind: "name" })), ...parts.tables.map((entry) => ({ ...entry, kind: "table" }))].filter((entry) => entry.sheet === sheet) : [];

  async function act(work: () => Promise<void>) {
    setBusy(true);
    setFailure("");
    try { await work(); return true; } catch (error) { setFailure(errorText(error)); return false; } finally { setBusy(false); }
  }
  const create = () => act(async () => {
    const chosen = keptChoices.find((entry) => entry.id === kept);
    const made = await callCapability<DataBinding>("sites.binding.create", {
      site, name: name.trim(), source, sheet, ...(pick === "range" ? { range } : chosen ? { target: chosen.kind === "name" ? { name: { id: chosen.id } } : { table: { id: chosen.id } } } : {}),
      operations: component === "form" ? ["append"] : changes ? ["list", "update"] : ["list"], allowDownload: component === "list" && download,
    });
    setBinding(made);
    setFields(made.fields.map((field) => component === "form" ? { ...field, visible: false } : { ...field, writable: false }));
    onChanged();
  });
  const saveFields = () => act(async () => {
    const saved = await callCapability<DataBinding>("sites.binding.update", { site, binding: binding!.id, fields, allowDownload: component === "list" && download });
    setBinding(saved);
    onChanged();
  });
  const remove = () => act(async () => {
    await callCapability("sites.binding.delete", { site, binding: binding!.id });
    onChanged();
    onClose();
  });
  const setField = (index: number, change: Partial<BindingField>) => setFields(fields.map((field, at) => at === index ? { ...field, ...change } : field));

  return <Modal className="ss-bind" labelledBy={title} onClose={onClose}>
    <div className="ss-dialog-head"><Table size={24}/><h2 id={title}>{binding ? t("sites.bind.titleOf", { name: binding.name }) : t("sites.bind.title")}</h2></div>
    {failure && <p className="ss-error" role="alert">{failure}</p>}
    {!binding ? <>
      <label className="ss-label" htmlFor={`${title}-name`}>{t("sites.bind.name")}</label>
      <input id={`${title}-name`} className="ss-input" value={name} onChange={(event) => setName(event.target.value)}/>
      <div className="ss-tabs small" role="tablist" aria-label={t("sites.bind.component")}>
        <button type="button" role="tab" aria-selected={component === "list"} onClick={() => setComponent("list")}>{t("sites.bind.list")}</button>
        <button type="button" role="tab" aria-selected={component === "form"} onClick={() => setComponent("form")}>{t("sites.bind.form")}</button>
      </div>
      <label className="ss-label" htmlFor={`${title}-source`}>{t("sites.bind.spreadsheet")}</label>
      <select id={`${title}-source`} value={source} onChange={(event) => setSource(event.target.value)}>
        <option value="">{t("sites.bind.chooseSpreadsheet")}</option>
        {sheets.map((file) => <option key={file.id} value={file.id}>{file.name}</option>)}
      </select>
      {parts && <>
        <label className="ss-label" htmlFor={`${title}-sheet`}>{t("sites.bind.worksheet")}</label>
        <select id={`${title}-sheet`} value={sheet} onChange={(event) => setSheet(event.target.value)}>
          {parts.sheets.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
        </select>
        <fieldset className="ss-pick">
          <legend>{t("sites.bind.data")}</legend>
          <label className="ss-check"><input type="radio" checked={pick === "range"} onChange={() => setPick("range")}/>{t("sites.bind.byRange")}</label>
          {pick === "range" && <><input className="ss-input" value={range} aria-label={t("sites.bind.range")} onChange={(event) => setRange(event.target.value.toUpperCase())}/>
            <small className="ss-note">{t("sites.bind.rangeKept")}</small></>}
          <label className="ss-check"><input type="radio" checked={pick === "kept"} disabled={!keptChoices.length} onChange={() => setPick("kept")}/>{t("sites.bind.byName")}</label>
          {pick === "kept" && <select value={kept} aria-label={t("sites.bind.byName")} onChange={(event) => setKept(event.target.value)}>
            <option value="">{t("sites.bind.chooseName")}</option>
            {keptChoices.map((entry) => <option key={entry.id} value={entry.id}>{`${entry.name} (${entry.range})`}</option>)}
          </select>}
        </fieldset>
        {component === "list" && <label className="ss-check"><input type="checkbox" checked={download} onChange={(event) => setDownload(event.target.checked)}/>{t("sites.bind.allowDownload")}</label>}
        {component === "list" && <label className="ss-check"><input type="checkbox" checked={changes} onChange={(event) => setChanges(event.target.checked)}/>{t("sites.bind.allowUpdate")}</label>}
      </>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("sites.cancel")}</button>
        <button type="button" className="primary" disabled={busy || !source || !parts || (pick === "kept" && !kept) || !name.trim()} onClick={() => void create()}>{t("sites.bind.bind")}</button>
      </div>
    </> : <>
      <p className="ss-note">{t("sites.bind.fieldsHint")}</p>
      <table className="ss-fields">
        <thead><tr><th>{t("sites.bind.header")}</th><th>{t("sites.bind.type")}</th><th>{t("sites.bind.shown")}</th><th>{t("sites.bind.written")}</th><th>{t("sites.bind.required")}</th><th>{t("sites.bind.filledBy")}</th></tr></thead>
        <tbody>{fields.map((field, index) => <tr key={field.header}>
          <td>{field.header}</td>
          <td><select value={field.type} aria-label={t("sites.bind.typeOf", { header: field.header })} onChange={(event) => setField(index, { type: event.target.value as BindingField["type"] })}>
            {fieldTypes.map((type) => <option key={type} value={type}>{t(`sites.bind.fieldType.${type}`)}</option>)}</select>
            {field.type === "choice" && <input className="ss-choices" value={(field.choices ?? []).join(", ")} aria-label={t("sites.bind.choicesOf", { header: field.header })}
              onChange={(event) => setField(index, { choices: event.target.value.split(",").map((choice) => choice.trim()).filter(Boolean) })}/>}</td>
          <td><input type="checkbox" checked={field.visible} aria-label={t("sites.bind.shownOf", { header: field.header })} onChange={(event) => setField(index, { visible: event.target.checked })}/></td>
          <td><input type="checkbox" checked={field.writable} disabled={binding.direction !== "readwrite" || Boolean(field.filledBy)} aria-label={t("sites.bind.writtenOf", { header: field.header })} onChange={(event) => setField(index, { writable: event.target.checked })}/></td>
          <td><input type="checkbox" checked={field.required} disabled={binding.direction !== "readwrite" || Boolean(field.filledBy)} aria-label={t("sites.bind.requiredOf", { header: field.header })} onChange={(event) => setField(index, { required: event.target.checked })}/></td>
          <td><select value={field.filledBy ?? ""} disabled={binding.direction !== "readwrite"} aria-label={t("sites.bind.filledByOf", { header: field.header })}
            onChange={(event) => setField(index, event.target.value ? { filledBy: event.target.value as "submitter" | "time", writable: false, required: false } : { filledBy: undefined })}>
            <option value="">{t("sites.bind.filledByNobody")}</option><option value="submitter">{t("sites.bind.filledBySubmitter")}</option><option value="time">{t("sites.bind.filledByTime")}</option>
          </select></td>
        </tr>)}</tbody>
      </table>
      <div className="dialog-actions">
        <button type="button" className="text-button" disabled={busy} onClick={() => void remove()}>{t("sites.bind.remove")}</button>
        <button type="button" className="text-button" disabled={busy} onClick={() => void saveFields()}>{t("sites.bind.saveFields")}</button>
        <button type="button" className="primary" disabled={busy} onClick={() => void saveFields().then((done) => { if (done) onInsert(componentOf(binding)); })}>{t("sites.bind.insert")}</button>
      </div>
    </>}
  </Modal>;
}
