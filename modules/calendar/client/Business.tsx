import { useEffect, useMemo, useState } from "react";
import type { AdminPageProps } from "@open-workspace/client-core/admin";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { WeekDay } from "@open-workspace/core/localization";
import type { BusinessCalendar, BusinessDay, DeadlineEffect, WorkingDayDeadline } from "@open-workspace/core/time";
import { formatDate } from "./format";
import { time } from "./time";
import "./business.css";

/*
 * Admin › Apps › Business calendars (G4; GLB-033, GAT-17): the organization's working days and hours, holidays and
 * shifted working days, each change a new version. A deadline worked out here names the version it used, and a new
 * version says what it would make of it, without changing it.
 */

/** A Monday in the ISO calendar, to name the days of the week in the reader's language. */
const MONDAY = "2026-11-16";
const days: WeekDay[] = [1, 2, 3, 4, 5, 6, 7];
type Draft = Omit<BusinessCalendar, "version" | "changedAt" | "changedBy"> & { expectedVersion: number };
const blank = (zone: string): Draft => ({ id: "", name: "", timeZone: zone, weekdays: [1, 2, 3, 4, 5], hours: [{ start: "09:00", end: "18:00" }], holidays: [], workdays: [], source: { provider: "manual" }, expectedVersion: 0 });

export default function Business(_props: AdminPageProps) {
  const t = useT();
  const locale = useLocale();
  const [calendars, setCalendars] = useState<BusinessCalendar[]>();
  const [draft, setDraft] = useState<Draft>();
  const [failure, setFailure] = useState("");
  const [note, setNote] = useState("");
  const [deadline, setDeadline] = useState<WorkingDayDeadline>();
  const [effect, setEffect] = useState<DeadlineEffect>();
  const [from, setFrom] = useState(MONDAY);
  const [count, setCount] = useState(3);
  const zones = useMemo(() => time.zones(), []);
  const load = () => callCapability<BusinessCalendar[]>("calendar.business.list").then(setCalendars, (error: unknown) => setFailure(error instanceof Error ? error.message : String(error)));
  useEffect(() => { void load(); }, []);
  const run = async (work: () => Promise<void>) => { setFailure(""); setNote(""); try { await work(); } catch (error) { setFailure(error instanceof Error ? error.message : String(error)); } };
  const dayName = (day: WeekDay) => formatDate(locale, time.plainDate(`2026-11-${String(15 + day).padStart(2, "0")}`), { weekday: "long" });

  const save = () => run(async () => {
    if (!draft) return;
    const saved = await callCapability<BusinessCalendar>("calendar.business.save", draft);
    setNote(t("calendar.business.saved", { name: saved.name, version: saved.version }));
    setDraft({ ...draft, expectedVersion: saved.version });
    if (deadline && deadline.calendar.id === saved.id) {
      const [found] = await callCapability<DeadlineEffect[]>("calendar.workday.effects", { calendar: saved.id, deadlines: [deadline] });
      setEffect(found);
    }
    await load();
  });
  const days$ = (key: "holidays" | "workdays", list: BusinessDay[]) => <fieldset className="cal-business-days">
    <legend>{t(key === "holidays" ? "calendar.business.holidays" : "calendar.business.workdays")}</legend>
    {list.map((entry, index) => <div key={index} className="cal-business-day">
      <input type="date" aria-label={t("calendar.business.date")} value={entry.date} onChange={(event) => setDraft({ ...draft!, [key]: list.map((other, at) => at === index ? { ...other, date: event.target.value } : other) })}/>
      <input aria-label={t("calendar.business.dayName")} value={entry.name} onChange={(event) => setDraft({ ...draft!, [key]: list.map((other, at) => at === index ? { ...other, name: event.target.value } : other) })}/>
      <button type="button" className="ad-button" onClick={() => setDraft({ ...draft!, [key]: list.filter((_, at) => at !== index) })}>{t("calendar.business.remove")}</button>
    </div>)}
    <button type="button" className="ad-button" onClick={() => setDraft({ ...draft!, [key]: [...list, { date: MONDAY, name: "" }] })}>
      {t(key === "holidays" ? "calendar.business.addHoliday" : "calendar.business.addWorkday")}
    </button>
  </fieldset>;

  return <section className="cal-business">
    <h1>{t("calendar.business.title")}</h1>
    <p className="ad-lead">{t("calendar.business.lead")}</p>
    {failure && <p className="ad-error" role="alert">{failure}</p>}
    {note && <p className="ad-message" role="status">{note}</p>}
    <table className="ad-table" aria-label={t("calendar.business.title")}>
      <thead><tr><th>{t("calendar.business.name")}</th><th>{t("calendar.business.zone")}</th><th>{t("calendar.business.version")}</th><th/></tr></thead>
      <tbody>
        {calendars?.length === 0 && <tr><td colSpan={4}>{t("calendar.business.none")}</td></tr>}
        {calendars?.map((calendar) => <tr key={calendar.id}>
          <td>{calendar.name}</td><td>{calendar.timeZone}</td><td>{calendar.version}</td>
          <td><button type="button" className="ad-button" onClick={() => { const { version, changedAt: _at, changedBy: _by, ...rest } = calendar; setDraft({ ...rest, expectedVersion: version }); setEffect(undefined); }}>
            {t("calendar.business.edit", { name: calendar.name })}
          </button></td>
        </tr>)}
      </tbody>
    </table>
    <p><button type="button" className="ad-button" onClick={() => { setDraft(blank(zones.includes("UTC") ? "UTC" : zones[0])); setEffect(undefined); }}>{t("calendar.business.add")}</button></p>
    {draft && <form className="cal-business-form" aria-label={t("calendar.business.form")} onSubmit={(event) => { event.preventDefault(); void save(); }}>
      {draft.expectedVersion === 0 && <label>{t("calendar.business.id")}<input value={draft.id} onChange={(event) => setDraft({ ...draft, id: event.target.value })} required/></label>}
      <label>{t("calendar.business.name")}<input value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} required/></label>
      <label>{t("calendar.business.zone")}<select value={draft.timeZone} onChange={(event) => setDraft({ ...draft, timeZone: event.target.value })}>
        {zones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
      </select></label>
      <fieldset><legend>{t("calendar.business.weekdays")}</legend>
        {days.map((day) => <label key={day} className="cal-check"><input type="checkbox" checked={draft.weekdays.includes(day)}
          onChange={(event) => setDraft({ ...draft, weekdays: event.target.checked ? [...draft.weekdays, day].sort() : draft.weekdays.filter((other) => other !== day) })}/>{dayName(day)}</label>)}
      </fieldset>
      <fieldset><legend>{t("calendar.business.hours")}</legend>
        <input type="time" aria-label={t("calendar.business.hoursStart")} value={draft.hours[0]?.start ?? "09:00"} onChange={(event) => setDraft({ ...draft, hours: [{ start: event.target.value, end: draft.hours[0]?.end ?? "18:00" }] })}/>
        <input type="time" aria-label={t("calendar.business.hoursEnd")} value={draft.hours[0]?.end ?? "18:00"} onChange={(event) => setDraft({ ...draft, hours: [{ start: draft.hours[0]?.start ?? "09:00", end: event.target.value }] })}/>
      </fieldset>
      {days$("holidays", draft.holidays)}
      {days$("workdays", draft.workdays)}
      <button type="submit" className="ad-button primary">{t("calendar.business.save")}</button>
    </form>}
    {draft && draft.expectedVersion > 0 && <form className="cal-business-form" aria-label={t("calendar.business.deadline")} onSubmit={(event) => {
      event.preventDefault();
      void run(async () => { setEffect(undefined); setDeadline(await callCapability<WorkingDayDeadline>("calendar.workday.add", { from, days: count, calendar: draft.id })); });
    }}>
      <h2>{t("calendar.business.deadline")}</h2>
      <label>{t("calendar.business.from")}<input type="date" value={from} onChange={(event) => setFrom(event.target.value)}/></label>
      <label>{t("calendar.business.days")}<input type="number" value={count} min={-3660} max={3660} onChange={(event) => setCount(Number(event.target.value))}/></label>
      <button type="submit" className="ad-button">{t("calendar.business.work")}</button>
      {deadline && <p className="ad-message" role="status">{t("calendar.business.deadlineIs", { date: formatDate(locale, deadline.date, { dateStyle: "full" }), version: deadline.calendar.version })}</p>}
      {effect && <p className="ad-message" role="status">{t(effect.changed ? "calendar.business.effectChanged" : "calendar.business.effectSame", {
        before: formatDate(locale, effect.deadline.date, { dateStyle: "full" }), after: formatDate(locale, effect.recalculated.date, { dateStyle: "full" }), version: effect.recalculated.calendar.version,
      })}</p>}
    </form>}
  </section>;
}
