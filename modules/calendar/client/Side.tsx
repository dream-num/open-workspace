import { useEffect, useRef, useState, type ComponentType } from "react";
import { calendarColors, type CalendarSummary } from "@open-workspace/calendar-contracts";
import { Modal } from "@open-workspace/client-core/shell";
import { ArrowDropDown, Check, EllipsisVertical, Plus, Users, X } from "@open-workspace/client-core/ui/icons";
import type { PlainDate, WeekDay } from "@open-workspace/core/localization";
import * as api from "./api";
import type { MiniMonth as MiniMonthType } from "./MiniMonth";

type T = (id: string, params?: Record<string, string | number>) => string;

/** Closes a small menu on a click elsewhere or on Escape. */
export function useDismiss<E extends HTMLElement = HTMLDivElement>(open: boolean, close: () => void) {
  const holder = useRef<E>(null);
  useEffect(() => {
    if (!open) return;
    const away = (event: MouseEvent) => { if (!holder.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => { if (event.key === "Escape") close(); };
    document.addEventListener("mousedown", away);
    document.addEventListener("keydown", escape);
    return () => { document.removeEventListener("mousedown", away); document.removeEventListener("keydown", escape); };
  }, [open, close]);
  return holder;
}

/**
 * The side column, as Google Calendar's: Create with its menu, the small month, "Search for people" to see a
 * colleague's calendar beside one's own, My calendars and Other calendars with a checkbox in each one's color.
 */
export function Side({ t, locale, zone, firstDay, date, today, calendars, primary, onDate, onChanged, onCreate, MiniMonth }: {
  t: T; locale: string; zone: string; firstDay: WeekDay; date: PlainDate; today: PlainDate; calendars: CalendarSummary[]; primary?: CalendarSummary;
  onDate: (date: PlainDate) => void; onChanged: () => void; onCreate: (anchor: DOMRect) => void; MiniMonth: typeof MiniMonthType;
}) {
  const [creating, setCreating] = useState(false);
  const [adding, setAdding] = useState(false);
  const [newCalendar, setNewCalendar] = useState(false);
  const createButton = useRef<HTMLButtonElement>(null);
  const createMenu = useDismiss(creating, () => setCreating(false));
  const addMenu = useDismiss(adding, () => setAdding(false));
  const mine = calendars.filter((calendar) => calendar.access === "owner");
  const others = calendars.filter((calendar) => calendar.access !== "owner");
  const Month = MiniMonth as ComponentType<Parameters<typeof MiniMonthType>[0]>;
  return <aside className="cal-side" aria-label={t("calendar.side")}>
    <div className="cal-create-holder" ref={createMenu}>
      <button ref={createButton} type="button" className="cal-create" aria-haspopup="menu" aria-expanded={creating} onClick={() => setCreating(!creating)}>
        <Plus size={24}/><span>{t("calendar.create")}</span><ArrowDropDown size={20}/>
      </button>
      {creating && <div className="cal-menu cal-create-menu" role="menu">
        <button type="button" role="menuitem" onClick={() => { setCreating(false); onCreate(createButton.current!.getBoundingClientRect()); }}>{t("calendar.kind.event")}</button>
        <button type="button" role="menuitem" disabled title={t("calendar.kind.taskLater")}>{t("calendar.kind.task")}</button>
        <button type="button" role="menuitem" disabled title={t("calendar.kind.appointmentLater")}>{t("calendar.kind.appointment")}</button>
      </div>}
    </div>
    <Month t={t} locale={locale} zone={zone} firstDay={firstDay} date={date} today={today} onDate={onDate}/>
    <PeopleSearch t={t} onPick={async (person) => { await api.addToList({ person }); onChanged(); }}/>
    <section className="cal-list" aria-label={t("calendar.myCalendars")}>
      <h2>{t("calendar.myCalendars")}</h2>
      <ul>{mine.map((calendar) => <CalendarRow key={calendar.id} t={t} calendar={calendar} all={calendars} onChanged={onChanged}/>)}</ul>
    </section>
    <section className="cal-list" aria-label={t("calendar.otherCalendars")}>
      <div className="cal-list-head" ref={addMenu}>
        <h2>{t("calendar.otherCalendars")}</h2>
        <button type="button" className="cal-icon cal-small" aria-label={t("calendar.addOther")} title={t("calendar.addOther")} aria-haspopup="menu" aria-expanded={adding} onClick={() => setAdding(!adding)}><Plus size={20}/></button>
        {adding && <div className="cal-menu" role="menu">
          <button type="button" role="menuitem" onClick={() => { setAdding(false); setNewCalendar(true); }}>{t("calendar.newCalendar")}</button>
          <button type="button" role="menuitem" onClick={() => { setAdding(false); (document.querySelector(".cal-people input") as HTMLInputElement | null)?.focus(); }}>{t("calendar.browseCalendars")}</button>
          <button type="button" role="menuitem" onClick={() => { setAdding(false); if (primary) window.location.hash = `#/calendar/r/settings/calendar/${encodeURIComponent(primary.id)}`; }}>{t("calendar.importCalendar")}</button>
        </div>}
      </div>
      <ul>{others.map((calendar) => <CalendarRow key={calendar.id} t={t} calendar={calendar} all={calendars} onChanged={onChanged}/>)}</ul>
    </section>
    {newCalendar && <NewCalendar t={t} onClose={() => setNewCalendar(false)} onMade={() => { setNewCalendar(false); onChanged(); }}/>}
  </aside>;
}

function CalendarRow({ t, calendar, all, onChanged }: { t: T; calendar: CalendarSummary; all: CalendarSummary[]; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const menu = useDismiss<HTMLLIElement>(open, () => setOpen(false));
  const name = calendar.name;
  return <li className="cal-row" ref={menu}>
    <label title={name}>
      <input type="checkbox" checked={calendar.shown} style={{ accentColor: calendar.color }} onChange={async (event) => { await api.updateList(calendar.id, { shown: event.target.checked }); onChanged(); }}/>
      <span>{name}</span>
    </label>
    {calendar.access !== "owner" && <button type="button" className="cal-icon cal-small cal-row-remove" aria-label={t("calendar.unsubscribe", { name })} title={t("calendar.unsubscribe", { name })}
      onClick={async () => { await api.removeFromList(calendar.id); onChanged(); }}><X size={18}/></button>}
    <button type="button" className="cal-icon cal-small cal-row-more" aria-label={t("calendar.optionsFor", { name })} title={t("calendar.optionsFor", { name })} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}><EllipsisVertical size={18}/></button>
    {open && <div className="cal-menu cal-row-menu" role="menu" aria-label={t("calendar.optionsFor", { name })}>
      <button type="button" role="menuitem" onClick={async () => {
        setOpen(false);
        for (const other of all) if (other.shown !== (other.id === calendar.id)) await api.updateList(other.id, { shown: other.id === calendar.id });
        onChanged();
      }}>{t("calendar.displayOnly")}</button>
      {(calendar.access === "owner" || calendar.access === "manage") && <a role="menuitem" href={`#/calendar/r/settings/calendar/${encodeURIComponent(calendar.id)}`} onClick={() => setOpen(false)}>{t("calendar.settingsAndSharing")}</a>}
      <div className="cal-palette" role="group" aria-label={t("calendar.color")}>
        {calendarColors.map(([key, value]) => <button key={key} type="button" role="menuitemradio" aria-checked={calendar.color === value} aria-label={t(`calendar.color.${key}`)} title={t(`calendar.color.${key}`)}
          style={{ background: value }} onClick={async () => { setOpen(false); await api.updateList(calendar.id, { color: value }); onChanged(); }}>{calendar.color === value && <Check size={14}/>}</button>)}
      </div>
    </div>}
  </li>;
}

/** "Search for people": a member of the organization, whose calendar then shows beside one's own, as much as they let. */
export function PeopleSearch({ t, onPick, label }: { t: T; onPick: (person: string) => Promise<void> | void; label?: string }) {
  const [people, setPeople] = useState<api.Member[]>();
  const [text, setText] = useState("");
  const [failure, setFailure] = useState("");
  const load = () => { if (!people) void api.members().then(setPeople, () => setPeople([])); };
  const matches = (people ?? []).filter((person) => person.state === "active" && text.trim() && `${person.name} ${person.email ?? ""}`.toLowerCase().includes(text.trim().toLowerCase())).slice(0, 6);
  return <div className="cal-people">
    <Users size={20}/>
    <input type="search" aria-label={label ?? t("calendar.searchPeople")} placeholder={label ?? t("calendar.searchPeople")} value={text} onFocus={load}
      onChange={(event) => { setText(event.target.value); setFailure(""); }} role="combobox" aria-expanded={matches.length > 0} aria-autocomplete="list"/>
    {matches.length > 0 && <ul className="cal-suggestions" role="listbox">
      {matches.map((person) => <li key={person.userId} role="option" aria-selected="false" tabIndex={-1}
        onMouseDown={async (event) => {
          event.preventDefault();
          setText("");
          try { await onPick(person.userId); } catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
        }}>
        <span className="cal-avatar" aria-hidden="true">{person.name.slice(0, 1).toUpperCase()}</span><span>{person.name}</span>{person.email && <small>{person.email}</small>}
      </li>)}
    </ul>}
    {failure && <p className="cal-field-error" role="alert">{failure}</p>}
  </div>;
}

function NewCalendar({ t, onClose, onMade }: { t: T; onClose: () => void; onMade: () => void }) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [failure, setFailure] = useState("");
  return <Modal labelledBy="cal-new-calendar" onClose={onClose} className="cal-dialog">
    <form onSubmit={async (event) => {
      event.preventDefault();
      try { await api.createCalendar({ name, ...(description ? { description } : {}) }); onMade(); } catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
    }}>
      <h2 id="cal-new-calendar">{t("calendar.newCalendar")}</h2>
      <label>{t("calendar.calendarName")}<input value={name} onChange={(event) => setName(event.target.value)} required/></label>
      <label>{t("calendar.calendarDescription")}<input value={description} onChange={(event) => setDescription(event.target.value)}/></label>
      {failure && <p className="error" role="alert">{failure}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" onClick={onClose}>{t("calendar.cancel")}</button>
        <button type="submit" className="cal-filled" disabled={!name.trim()}>{t("calendar.createCalendar")}</button>
      </div>
    </form>
  </Modal>;
}
