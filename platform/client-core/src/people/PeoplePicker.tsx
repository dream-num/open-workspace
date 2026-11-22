import { useId, useState, type KeyboardEvent } from "react";
import type { DirectoryEntry } from "@open-workspace/core/people";
import { useT } from "../i18n/index.ts";
import { usePeopleSearch, type PeopleQuery } from "./directory.ts";
import { listKeys, PeopleList } from "./PeopleList.tsx";

/*
 * The picker where people are chosen without writing text (PEO-003): the To of a mail, the guests of an event, the
 * members of a space or a group, the people a file is shared with. A field that is a combobox, with the directory's
 * suggestions under it as the reader types, driven from the keyboard. Whoever uses it keeps what was picked.
 */
export function PeoplePicker({ label, placeholder, onPick, exclude = [], disabled, autoFocus, className, ...query }: PeopleQuery & {
  label: string; placeholder?: string; onPick: (entry: DirectoryEntry) => void;
  /** `<kind>:<id>` of entries not to offer: those picked or there already. */
  exclude?: string[]; disabled?: boolean; autoFocus?: boolean; className?: string;
}) {
  const t = useT();
  const id = useId();
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const { entries, loading } = usePeopleSearch(open && text.trim() ? text.trim() : undefined, query);
  const shown = entries.filter((entry) => !exclude.includes(`${entry.kind}:${entry.id}`));
  const pick = (entry: DirectoryEntry | undefined) => {
    if (!entry) return;
    onPick(entry);
    setText("");
    setActive(0);
  };
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (!open || !shown.length) return;
    if (listKeys(event.key, shown.length, active, setActive, () => pick(shown[active]), () => setOpen(false))) event.preventDefault();
  };
  return <div className={`pp-picker ${className ?? ""}`}>
    <input value={text} disabled={disabled} autoFocus={autoFocus} placeholder={placeholder} aria-label={label} autoComplete="off"
      role="combobox" aria-expanded={open && shown.length > 0} aria-controls={id} aria-autocomplete="list"
      aria-activedescendant={open && shown.length ? `${id}-${active}` : undefined}
      onChange={(event) => { setText(event.target.value); setOpen(true); setActive(0); }}
      onFocus={() => setOpen(true)} onBlur={() => setOpen(false)} onKeyDown={keys}/>
    {open && text.trim() && (shown.length > 0
      ? <PeopleList id={id} entries={shown} active={Math.min(active, shown.length - 1)} onPick={pick} onActive={setActive} label={t("workspace.people.suggestions")}/>
      : !loading && <p className="pp-none" role="status">{t("workspace.people.noMatch")}</p>)}
  </div>;
}
