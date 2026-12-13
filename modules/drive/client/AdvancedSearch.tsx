import { useId, useState, type FormEvent, type ReactNode } from "react";
import { emptyFileQuery, formatFileQuery, splitSearchWords, type FileLocation, type FileQuery } from "@open-workspace/core/file-query";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { Select } from "@open-workspace/client-core/ui/Select";
import { TextField } from "@open-workspace/client-core/ui/TextField";
import { plainDate, presetOf, presetRange } from "./search";

/*
 * Advanced search (DS1), the reference product's dialog with what the workspace has: type, owner, the words of the
 * file, the words of its name, its place, Trash and the star, the days it changed and its label. It writes the same
 * query as the chips, so what it finds is what drive.file.search finds for a program.
 */

type Choice = { id: string; label: string };
const dateChoices = ["any", "today", "yesterday", "week", "month", "quarter", "custom"] as const;
type DateChoice = (typeof dateChoices)[number];

/** Shifts a plain date `YYYY-MM-DD` by whole calendar days, so a custom `[after, before)` range cannot be empty. */
function shiftDay(date: string, delta: number): string {
  const [year, month, day] = date.split("-").map(Number);
  return plainDate(new Date(year, month - 1, day + delta));
}

function rangeOf(choice: DateChoice, now = new Date()): Pick<FileQuery, "after" | "before"> {
  const day = (back: number) => plainDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - back));
  if (choice === "today") return presetRange("today", now);
  if (choice === "yesterday") return { after: day(1), before: day(0) };
  if (choice === "week") return presetRange("week", now);
  if (choice === "month") return presetRange("month", now);
  if (choice === "quarter") return { after: day(90) };
  return {};
}

function choiceOf(query: FileQuery): DateChoice {
  if (!query.after && !query.before) return "any";
  const preset = presetOf(query);
  if (preset === "today" || preset === "week" || preset === "month") return preset;
  for (const choice of ["yesterday", "quarter"] as const) {
    const range = rangeOf(choice);
    if (range.after === query.after && range.before === query.before) return choice;
  }
  return "custom";
}

export interface AdvancedSearchProps {
  initial: FileQuery;
  types: Choice[];
  owners: Choice[];
  labels: Choice[];
  onSearch(query: FileQuery): void;
  onClose(): void;
}

export default function AdvancedSearch({ initial, types, owners, labels, onSearch, onClose }: AdvancedSearchProps) {
  const t = useT();
  const id = useId();
  const [type, setType] = useState(initial.type ?? "");
  const [owner, setOwner] = useState(initial.owner ? `${initial.notOwner ? "-" : ""}${initial.owner}` : "");
  const [words, setWords] = useState(formatFileQuery({ ...emptyFileQuery(), words: initial.words }));
  const [name, setName] = useState(formatFileQuery({ ...emptyFileQuery(), words: initial.title }));
  const [location, setLocation] = useState<FileLocation | "">(initial.location ?? "");
  const [trashed, setTrashed] = useState(Boolean(initial.trashed));
  const [starred, setStarred] = useState(Boolean(initial.starred));
  const [date, setDate] = useState<DateChoice>(choiceOf(initial));
  const [after, setAfter] = useState(initial.after ?? "");
  const [before, setBefore] = useState(initial.before ?? "");
  const [label, setLabel] = useState(initial.label ?? "");

  function reset() {
    setType(""); setOwner(""); setWords(""); setName(""); setLocation(""); setTrashed(false); setStarred(false); setDate("any"); setAfter(""); setBefore(""); setLabel("");
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    if (date === "custom" && after && before && after >= before) return;
    const range = date === "custom" ? { after: after || undefined, before: before || undefined } : rangeOf(date);
    onSearch({
      words: splitSearchWords(words), title: splitSearchWords(name),
      ...(type ? { type } : {}),
      ...(owner ? { owner: owner.replace(/^-/, ""), ...(owner.startsWith("-") ? { notOwner: true } : {}) } : {}),
      ...(location ? { location } : {}), ...(trashed ? { trashed } : {}), ...(starred ? { starred } : {}),
      ...(range.after ? { after: range.after } : {}), ...(range.before ? { before: range.before } : {}),
      ...(label ? { label } : {}),
    });
  }
  const invalidRange = date === "custom" && Boolean(after && before && after >= before);
  const extraType = type && !types.some((choice) => choice.id === type) ? type : undefined;
  const extraOwner = owner && owner !== "me" && owner !== "-me" && !owners.some((choice) => choice.id === owner) ? owner : undefined;
  const extraOwnerLabel = extraOwner
    ? (extraOwner.startsWith("-")
      ? t("drive.search.notOwnedBy", { name: owners.find((entry) => entry.id === extraOwner.slice(1))?.label ?? extraOwner.slice(1) })
      : extraOwner)
    : undefined;
  const extraLabel = label && !labels.some((choice) => choice.id === label) ? label : undefined;
  const field = (key: string, title: string, control: ReactNode) => <div className="dr-advanced-row">
    <label htmlFor={`${id}-${key}`}>{title}</label><div>{control}</div>
  </div>;

  return <Dialog title={t("drive.search.advanced")} className="dr-advanced" onClose={onClose}>
    <form onSubmit={submit} data-testid="drive-advanced-search">
      <div className="dr-advanced-fields">
        {field("type", t("drive.type"), <Select id={`${id}-type`} value={type} onChange={(event) => setType(event.target.value)}>
          <option value="">{t("drive.search.any")}</option>
          {types.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          {extraType && <option value={extraType}>{extraType}</option>}
        </Select>)}
        {field("owner", t("drive.search.owner"), <Select id={`${id}-owner`} value={owner} onChange={(event) => setOwner(event.target.value)}>
          <option value="">{t("drive.search.anyone")}</option>
          <option value="me">{t("drive.search.ownedByMe")}</option>
          <option value="-me">{t("drive.search.notOwnedByMe")}</option>
          {owners.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          {extraOwner && <option value={extraOwner}>{extraOwnerLabel}</option>}
        </Select>)}
        {field("words", t("drive.search.hasTheWords"), <TextField id={`${id}-words`} type="text" value={words} placeholder={t("drive.search.hasTheWordsHint")}
          onChange={(event) => setWords(event.target.value)}/>)}
        {field("name", t("drive.search.itemName"), <TextField id={`${id}-name`} type="text" value={name} placeholder={t("drive.search.itemNameHint")}
          onChange={(event) => setName(event.target.value)}/>)}
        {field("location", t("drive.search.location"), <>
          <Select id={`${id}-location`} value={location} onChange={(event) => setLocation(event.target.value as FileLocation | "")}>
            <option value="">{t("drive.search.anywhere")}</option>
            <option value="my-files">{t("drive.myFiles")}</option>
            <option value="shared-with-me">{t("drive.page.shared")}</option>
            <option value="shared-drives">{t("drive.page.projects")}</option>
          </Select>
          <span className="dr-advanced-checks">
            <label><input type="checkbox" checked={trashed} onChange={(event) => setTrashed(event.target.checked)}/>{t("drive.search.inTrash")}</label>
            <label><input type="checkbox" checked={starred} onChange={(event) => setStarred(event.target.checked)}/>{t("drive.starred")}</label>
          </span>
        </>)}
        {field("date", t("drive.search.dateModified"), <>
          <Select id={`${id}-date`} value={date} onChange={(event) => setDate(event.target.value as DateChoice)}>
            {dateChoices.map((choice) => <option key={choice} value={choice}>{t(`drive.search.date.${choice}`)}</option>)}
          </Select>
          {date === "custom" && <span className="dr-advanced-dates">
            <label>{t("drive.search.after")}<input type="date" value={after} max={before ? shiftDay(before, -1) : undefined} onChange={(event) => setAfter(event.target.value)}/></label>
            <label>{t("drive.search.before")}<input type="date" value={before} min={after ? shiftDay(after, 1) : undefined} onChange={(event) => setBefore(event.target.value)}/></label>
          </span>}
        </>)}
        {(labels.length > 0 || extraLabel) && field("label", t("drive.labels.filter"), <Select id={`${id}-label`} value={label} onChange={(event) => setLabel(event.target.value)}>
          <option value="">{t("drive.search.any")}</option>
          {labels.map((choice) => <option key={choice.id} value={choice.id}>{choice.label}</option>)}
          {extraLabel && <option value={extraLabel}>{extraLabel}</option>}
        </Select>)}
      </div>
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={reset}>{t("drive.search.reset")}</button>
        <button type="submit" className="primary" disabled={invalidRange}>{t("drive.search")}</button>
      </div>
    </form>
  </Dialog>;
}

/** The Modified filter's custom range: changed on or after one day, and before another. */
export function DateRangeDialog({ initial, onApply, onClose }: { initial: FileQuery; onApply(range: Pick<FileQuery, "after" | "before">): void; onClose(): void }) {
  const t = useT();
  const [after, setAfter] = useState(initial.after ?? "");
  const [before, setBefore] = useState(initial.before ?? "");
  const invalidRange = Boolean(after && before && after >= before);
  return <Dialog title={t("drive.search.customRange")} className="dr-advanced dr-date-range" onClose={onClose}>
    <form onSubmit={(event) => { event.preventDefault(); if (!invalidRange) onApply({ after: after || undefined, before: before || undefined }); }}>
      <span className="dr-advanced-dates">
        <label>{t("drive.search.after")}<input type="date" value={after} max={before ? shiftDay(before, -1) : undefined} onChange={(event) => setAfter(event.target.value)}/></label>
        <label>{t("drive.search.before")}<input type="date" value={before} min={after ? shiftDay(after, 1) : undefined} onChange={(event) => setBefore(event.target.value)}/></label>
      </span>
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={() => { setAfter(""); setBefore(""); }}>{t("drive.search.clearAll")}</button>
        <button type="button" className="secondary" onClick={onClose}>{t("workspace.cancel")}</button>
        <button type="submit" className="primary" disabled={(!after && !before) || invalidRange}>{t("drive.search.apply")}</button>
      </div>
    </form>
  </Dialog>;
}
