import { useId, useState, type ReactNode } from "react";
import { isExpression, valueOf } from "@open-workspace/automation-contracts/expression";
import type { Variable } from "@open-workspace/automation-contracts/tree";
import { useT } from "@open-workspace/client-core/i18n";
import { readFile } from "@open-workspace/client-core/storage";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { api, useLoaded } from "./api";
import { sheetFields, withFields, type StepInput } from "@open-workspace/automation-contracts/action-inputs";
import { VariablePicker } from "./Variables";

interface Props {
  action: string;
  input: StepInput;
  keys: string[];
  variables: Variable[];
  render(key: string): ReactNode;
  change(next: StepInput): void;
}

/** Mounted per workbook. Never show a late reply for a different step or resolve a runtime expression as a file. */
export function SheetFields({ action, input, keys, variables, render, change }: Props) {
  const t = useT();
  const id = useId();
  const { record, removal, mixed, byId, file, creates, needsSheet } = sheetFields(action)!;
  const workbook = input[file];
  const dynamic = isExpression(workbook);
  const [manual, setManual] = useState(false);
  const { value, error } = useLoaded(async () => {
    if (!workbook || typeof workbook !== "string" || dynamic) return;
    if (mixed && (await readFile(workbook))?.kind !== "sheet") return null;
    return api.tables(workbook);
  }, [workbook]);
  const text = (key: string) => typeof input[key] === "string" ? input[key] : "";
  const custom = dynamic || keys.some(key => isExpression(input[key]) && (record || removal || key === "sheet" || key === "sheetId"));
  if (!custom && workbook && value === undefined && !error) return <LoadingBar label={t("flows.drive.loading")}/>;
  if ((!workbook || value === null) && !creates && !keys.some(key => input[key] !== undefined)) return null;
  if (custom || !value || manual) return <>
    {dynamic && <p className="fl-field-hint">{t("flows.drive.dynamicSheet")}</p>}
    {Boolean(error) && <p className="fl-field-problem" role="note">{t("flows.table.unreadable")}</p>}
    {keys.map(render)}
    {manual && value && <button type="button" className="fl-text-button" onClick={() => setManual(false)}>{t("flows.drive.fromWorkbook")}</button>}
  </>;

  const savedId = record ? text("sheet") : text("sheetId");
  const savedName = record ? "" : text("sheet");
  const selected = value.sheets.find(sheet => savedId ? savedId === sheet.id : savedName === sheet.name);
  const current = savedId || savedName ? selected : value.sheets[0];
  const sheetKey = byId ? "sheetId" : "sheet";
  const chooseSheet = (sheetId: string) => {
    const sheet = value.sheets.find(entry => entry.id === sheetId);
    const next = record || byId ? sheet?.id : sheet?.name;
    change(withFields(input, { [sheetKey]: next }, keys));
  };
  const options = [
    ...value.names.filter(entry => entry.sheet).map(entry => ({ ...entry, field: "name" })),
    ...value.tables.map(entry => ({ ...entry, field: "table" })),
  ];
  const manualButton = <button type="button" className="fl-text-button" onClick={() => setManual(true)}>{t("flows.drive.manual")}</button>;
  const sheetChoice = !removal && <div className="fl-field">
    <label htmlFor={id}>{t("flows.range.worksheet")}{needsSheet && " *"}</label>
    <SelectControl id={id} value={selected?.id ?? savedId ?? ""} onChange={event => chooseSheet(event.target.value)}>
      <option value="">{t("flows.panel.choose")}</option>
      {!selected && savedId && <option value={savedId}>{t("flows.drive.missingSheet")}</option>}
      {value.sheets.map(sheet => <option key={sheet.id} value={sheet.id}>{sheet.name}</option>)}
    </SelectControl>
    {!selected && savedName && <p className="fl-field-hint">{savedName}</p>}
    {!record && <VariablePicker variables={variables} schema={{ type: "string" }} onPick={ref => change(withFields(input, { [sheetKey]: valueOf([ref]) }, keys))}/>}
  </div>;
  if (record || removal) {
    const list = options.filter(option => removal ? option.field === "name" : !savedId || option.sheet === savedId);
    const chosen = text("table") ? "table:" + text("table") : text("name") ? "name:" + text("name") : "";
    return <>
      {sheetChoice}
      <div className="fl-field">
        <label htmlFor={id + "-range"}>{t(removal ? "flows.drive.namedRange" : "flows.table.table")} *</label>
        <SelectControl id={id + "-range"} value={chosen} onChange={event => {
          const option = list.find(entry => entry.field + ":" + entry.id === event.target.value);
          const next = option ? { [option.field]: option.id, ...(!removal && { sheet: option.sheet }) } : {};
          change(withFields(input, next, removal ? ["name"] : ["name", "table"]));
        }}>
          <option value="">{t("flows.panel.choose")}</option>
          {chosen && !list.some(entry => entry.field + ":" + entry.id === chosen) && <option value={chosen}>{t("flows.drive.missingRange")}</option>}
          {list.map(entry => <option key={entry.field + entry.id} value={entry.field + ":" + entry.id}>
            {entry.name} · {value.sheets.find(sheet => sheet.id === entry.sheet)?.name} {entry.range}
          </option>)}
        </SelectControl>
        {!list.length && <p className="fl-field-hint">{t("flows.table.none")}</p>}
        {manualButton}
      </div>
    </>;
  }

  const addresses = options.filter(entry => entry.sheet === current?.id && entry.range);
  return <>
    {sheetChoice}
    {manualButton}
    {keys.filter(key => key !== "sheet" && key !== "sheetId").map(key => <div key={key} className="fl-field fl-address">
      {render(key)}
      {addresses.length > 0 && <SelectControl aria-label={t(key === "cell" ? "flows.drive.startCell" : key === "contextRange" ? "flows.drive.context" : "flows.drive.address")}
        value="" onChange={event => {
          const address = event.target.value;
          if (address) change(withFields(input, { [key]: key === "cell" ? address.split(":")[0] : address }));
        }}>
        <option value="">{t(key === "cell" ? "flows.drive.startCell" : key === "contextRange" ? "flows.drive.context" : "flows.drive.address")}</option>
        {addresses.map(entry => <option key={entry.field + entry.id} value={entry.range!}>{entry.name} · {entry.range}</option>)}
      </SelectControl>}
    </div>)}
  </>;
}
