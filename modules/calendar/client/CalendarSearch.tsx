import { useEffect, useRef, useState, type CSSProperties, type FormEvent } from "react";
import { PeoplePicker, useDirectoryEntries } from "@open-workspace/client-core/people/PeoplePicker";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ChevronDown, Search, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { addDays, createTimeService, dateOf, isPlainDate } from "@open-workspace/intl/time";
import { calendarApi, type CalendarView, type Occurrence } from "./api";
import { dateText, timeText } from "./format";

const time = createTimeService();
const fields = ["search", "calendar", "person", "location", "without", "from", "to"] as const;
export const hasSearchFilters = (params: URLSearchParams) => fields.some(key => params.get(key)?.trim());

export function CalendarSearchForm({ query, calendars, submit, close }: {
  query: string; calendars: CalendarView[]; submit: (params: URLSearchParams) => void; close: () => void;
}) {
  const t = useT();
  const params = new URLSearchParams(query);
  const [person, setPerson] = useState(params.get("person") ?? "");
  const [personText, setPersonText] = useState<string>();
  const [matched] = useDirectoryEntries(person && personText === undefined ? [person] : []);
  const [words, setWords] = useState(params.get("search") ?? "");
  const [options, setOptions] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    if (!options) return;
    const outside = (event: PointerEvent) => { if (!form.current?.contains(event.target as Node)) setOptions(false); };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [options]);
  function run(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const next = new URLSearchParams({ search: words.trim() });
    for (const key of fields.slice(1)) {
      const value = String(data.get(key) ?? "").trim();
      if (value) next.set(key, value);
    }
    setOptions(false);
    submit(next);
    input.current?.focus();
  }
  return <form ref={form} role="search" className="cal-find-form" onSubmit={run} onKeyDown={event => {
    if (event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (options) { setOptions(false); input.current?.focus(); } else close();
    }
  }}>
    <button className="cal-round" type="submit" aria-label={t("workspace.search")}><Search size={24}/></button>
    <input ref={input} type="search" value={words} maxLength={500} placeholder={t("workspace.search")} aria-label={t("workspace.search")} onChange={e => setWords(e.target.value)}/>
    {words && <button type="button" className="cal-round small" aria-label={t("workspace.clearSearch")} onClick={() => { setWords(""); input.current?.focus(); }}><X size={16}/></button>}
    <button type="button" className="cal-round" aria-label={t("calendar.find.options")} aria-expanded={options} onClick={() => setOptions(!options)}><ChevronDown size={24}/></button>
    <div className="cal-find-options" hidden={!options}>
      <label>{t("calendar.find.calendar")}<SelectControl name="calendar" defaultValue={params.get("calendar") ?? ""}><option value="">{t("calendar.find.active")}</option>{calendars.filter(c => c.access !== "freeBusy").map(c => <option key={c.id} value={c.id}>{c.name}</option>)}</SelectControl></label>
      <label>{t("calendar.find.who")}<PeoplePicker label={t("calendar.find.who")} placeholder={t("calendar.find.anyone")} kinds={["person"]} searchOnFocus={false}
        value={personText ?? matched?.name ?? person} onValueChange={text => { setPerson(""); setPersonText(text); }}
        onPick={entry => { setPerson(entry.id); setPersonText(entry.name); }}/></label>
      <input type="hidden" name="person" value={person}/>
      <label>{t("calendar.find.where")}<input name="location" maxLength={500} defaultValue={params.get("location") ?? ""}/></label>
      <label>{t("calendar.find.without")}<input name="without" maxLength={500} defaultValue={params.get("without") ?? ""}/></label>
      <label>{t("calendar.find.from")}<input name="from" type="date" defaultValue={params.get("from") ?? ""}/></label>
      <label>{t("calendar.find.to")}<input name="to" type="date" defaultValue={params.get("to") ?? ""}/></label>
      <button type="submit" className="cal-filled">{t("workspace.search")}</button>
    </div>
  </form>;
}

export function CalendarSearchResults({ query, revision, date, zone, locale, unchecked, onOpen }: {
  query: string; revision: number; date: PlainDate; zone: TimeZoneId; locale: string; unchecked: Set<string>;
  onOpen: (occurrence: Occurrence, anchor: HTMLButtonElement) => void;
}) {
  const t = useT();
  const [results, setResults] = useState<Occurrence[]>();
  const [error, setError] = useState("");
  const [limit, setLimit] = useState(100);
  useEffect(() => {
    let active = true;
    const params = new URLSearchParams(query);
    const calendar = params.get("calendar");
    const fromDate = params.get("from");
    const toDate = params.get("to");
    const year = Number(date.slice(0, 4));
    const firstYear = toDate ? Number(toDate.slice(0, 4)) - 10 : year - 5;
    const lastYear = fromDate ? Number(fromDate.slice(0, 4)) + 10 : year + 5;
    const start = fromDate || `${firstYear}-01-01`;
    const end = toDate || `${lastYear}-12-31`;
    if (!isPlainDate(start) || !isPlainDate(end) || start > end || Date.parse(end) - Date.parse(start) >= 4019 * 86400000) {
      setError(t("calendar.find.range"));
      return;
    }
    void calendarApi.events({
      from: time.dayBounds(start, zone).start, to: time.dayBounds(addDays(end, 1), zone).start, timeZone: zone,
      calendars: calendar ? [calendar] : undefined,
      search: {
        words: params.get("search") ?? "", location: params.get("location") ?? "",
        without: params.get("without") ?? "", person: params.get("person") ?? "",
      },
    }).then(found => {
      if (!active) return;
      setError("");
      setResults(found.filter(occ => calendar || occ.invited || !unchecked.has(occ.calendar)));
    }, (failure: Error) => { if (active) setError(failure.message); });
    return () => { active = false; };
  }, [query, revision, date, zone, unchecked, t]);
  if (error) return <p className="cal-problem" role="alert">{error}</p>;
  if (!results?.length) return results ? <p className="cal-find-empty" role="status">{t("calendar.find.empty")}</p> : <LoadingBar label={t("calendar.find.loading")}/>;
  let previous = "";
  return <div className="cal-find-results">
    <h2 className="cal-visually-hidden" role="status">{t("calendar.find.results", { count: results.length })}</h2>
    {results.slice(0, limit).map(occ => {
      const day = dateOf(time.toLocal(occ.start, zone));
      const first = previous !== day;
      previous = day;
      return <div className="cal-find-row" key={occ.id}>
        <span className="cal-find-day">{first && <><strong>{dateText(day, locale, { day: "numeric" })}</strong><span>{dateText(day, locale, { month: "short", year: "numeric" })}, {dateText(day, locale, { weekday: "short" })}</span></>}</span>
        <button type="button" className="cal-schedule-row" onClick={e => onOpen(occ, e.currentTarget)}>
          <span className="cal-dot" style={{ "--event": occ.color } as CSSProperties}/>
          <span className="cal-schedule-time">{occ.time.kind === "allDay" ? t("calendar.allDay") : `${timeText(occ.start, zone, locale)} – ${timeText(occ.end, zone, locale)}`}</span>
          <span className="cal-schedule-title">{occ.title || t("calendar.noTitle")}</span>
          {occ.location && <span className="cal-schedule-loc">{occ.location}</span>}
        </button>
      </div>;
    })}
    {results.length > limit && <button className="cal-text-button" onClick={() => setLimit(limit + 100)}>{t("calendar.find.more")}</button>}
  </div>;
}
