import { useEffect, useId, useRef, useState } from "react";
import { isExpression, piecesOf, valueOf } from "@open-workspace/automation-contracts/expression";
import type { Variable } from "@open-workspace/automation-contracts/tree";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { useT } from "@open-workspace/client-core/i18n";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { listFiles } from "@open-workspace/client-core/storage";
import { Folder, Link, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { isContainer, trashedIds } from "@open-workspace/core/files";
import { acceptsTarget, driveId, driveTargets, type DriveTarget } from "./drive-fields";
import { Chip, typesOf, VariablePicker } from "./Variables";
import { useLoaded } from "./api";

async function availableFiles() {
  const files = await listFiles();
  const trashed = trashedIds(files);
  return new Map(files.filter(file => !trashed.has(file.id)).map(file => [file.id, file]));
}

interface Props {
  target: DriveTarget;
  label: string;
  hint?: string;
  required?: boolean;
  problem?: string;
  value: unknown;
  multiple?: boolean;
  limit?: number;
  variables?: Variable[];
  onChange(value: string | string[] | undefined): void;
}

/** Each literal is a Drive id. An expression stays an expression until the flow runs as its owner. */
export function DriveField({ target, label, hint, required, problem, value, multiple, limit, variables, onChange }: Props) {
  const t = useT();
  const id = useId();
  const [picking, setPicking] = useState(false);
  const [replacing, setReplacing] = useState(false);
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const [opening, setOpening] = useState(false);
  const request = useRef(0);
  const wholeList = multiple && isExpression(value);
  const selected: string[] = Array.isArray(value) ? value : typeof value === "string" && value ? [value] : [];
  const literals = selected.filter(entry => !isExpression(entry));
  const selection = JSON.stringify(selected);
  const files = useLoaded(() => literals.length || target === "folder" ? availableFiles() : Promise.resolve(undefined), [selection, target]);
  const drives = target === "folder" && files.value ? [...files.value.values()].filter(file => file.kind === "project") : [];
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => {
    setReplacing(false);
    setText("");
    setError("");
    setOpening(false);
    return () => { request.current++; };
  }, [selection]);

  const add = (ids: string[]) => {
    request.current++;
    setOpening(false);
    setReplacing(false);
    setText("");
    setError("");
    latest.current(multiple ? [...selected, ...ids] : ids[0]);
  };
  const remove = (index: number) => {
    const remaining = selected.filter((_, i) => i !== index);
    onChange(remaining.length ? remaining : undefined);
  };
  async function open() {
    const fileId = driveId(text, window.location.origin);
    if (!fileId) return setError(t("flows.drive.invalidLink"));
    if (selected.includes(fileId)) return setError(t("flows.drive.duplicate"));
    const current = ++request.current;
    setOpening(true);
    try {
      const file = (await availableFiles()).get(fileId);
      if (request.current !== current) return;
      if (!file) return setError(t("flows.drive.unavailable"));
      if (!acceptsTarget(target, file)) return setError(t("flows.drive.wrongKind"));
      add([file.id]);
    } catch {
      if (request.current === current) setError(t("flows.drive.failed"));
    } finally {
      if (request.current === current) setOpening(false);
    }
  }
  const choices = (variables ?? []).filter(variable => {
    const types = typesOf(variable.schema);
    return !types.length || types.includes("string") || (multiple && !selected.length && types.includes("array")
      && (variable.schema.items as { type?: string } | undefined)?.type === "string");
  });
  const canAdd = multiple ? !wholeList && (limit === undefined || selected.length < limit) : !selected.length;
  const choose = t(target === "folder" ? "flows.drive.chooseFolder" : "flows.drive.choose");
  return <div className={`fl-field fl-drive-field ${problem || error ? "invalid" : ""}`} data-target={target}>
    <span className="fl-drive-label">{label}{required && " *"}</span>
    {hint && <p className="fl-field-hint">{hint}</p>}
    {selected.map((entry, index) => {
      const pieces = isExpression(entry) ? piecesOf(entry) : undefined;
      const reference = pieces?.length === 1 ? pieces[0] : undefined;
      if (reference && typeof reference !== "string") return <Chip key={index} reference={reference} onRemove={() => remove(index)}/>;
      const file = files.value?.get(entry);
      const title = file?.name ?? (isExpression(entry) ? entry : t("flows.drive.reference"));
      return <div className="fl-drive-picked" key={index}>
        {file && (isContainer(file.kind) ? <Folder size={20}/> : <ProductIcon kind={file.kind} size={20}/>)}
        <bdi title={title}>{title}</bdi>
        <button type="button" className="fl-icon-button" onClick={() => remove(index)} aria-label={t("flows.drive.remove", { name: title })}><X size={18}/></button>
      </div>;
    })}
    {literals.length > 0 && (Boolean(files.error) || files.value && literals.some(key => !files.value?.has(key))) && <p className="fl-field-problem" role="note">{t("flows.drive.unavailable")}</p>}
    {(canAdd || replacing) && <div className="fl-drive-link">
      <input id={id} aria-label={label} value={text} placeholder={t("flows.drive.paste")}
        onChange={event => { request.current++; setOpening(false); setError(""); setText(event.target.value); }}
        onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void open(); } }}/>
      <button type="button" className="fl-text-button" disabled={!text.trim() || opening} onClick={() => void open()}>{t("flows.table.open")}</button>
    </div>}
    {error && <p className="fl-field-problem" role="alert">{error}</p>}
    {canAdd && drives.length > 0 && <SelectControl aria-label={t("flows.folder.container")} value="" onChange={event => add([event.target.value])}>
      <option value="" disabled>{t("flows.folder.container")}</option>
      {drives.map(drive => <option key={drive.id} value={drive.id}>{drive.name}</option>)}
    </SelectControl>}
    <div className="fl-drive-actions">
      {(canAdd || !multiple) && <button type="button" className="fl-text-button" onClick={() => setPicking(true)}>
        <Folder size={18}/>{!canAdd ? t(target === "folder" ? "flows.drive.changeFolder" : "flows.drive.change") : choose}
      </button>}
      {!multiple && !canAdd && !replacing && <button type="button" className="fl-text-button" onClick={() => setReplacing(true)}>
        <Link size={18}/>{t("flows.drive.link")}
      </button>}
      {(canAdd || !multiple) && choices.length > 0 && <VariablePicker variables={choices} onPick={reference => {
        const expression = valueOf([reference]);
        if (multiple && choices.find(option => option.reference === reference)?.schema.type === "array") onChange(expression);
        else add([expression]);
      }}/>}
    </div>
    {problem && <p className="fl-field-problem" role="note">{problem}</p>}
    {picking && <FilePicker {...driveTargets[target]} title={choose} protectedFiles multiple={multiple}
      acceptsFile={file => acceptsTarget(target, file)} initialTab={target === "folder" ? "mine" : "recent"}
      already={multiple ? selected : undefined} limit={limit} onClose={() => setPicking(false)}
      onPick={({ files }) => { setPicking(false); add(files.map(file => file.id)); }}/>}
  </div>;
}
