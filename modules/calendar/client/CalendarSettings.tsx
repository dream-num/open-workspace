import { useEffect, useMemo, useState } from "react";
import { sharedAccessLevels, type CalendarShare, type CalendarSummary, type OrganizationAccess, type SharedAccess } from "@open-workspace/calendar-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { download, Modal } from "@open-workspace/client-core/shell";
import { X } from "@open-workspace/client-core/ui/icons";
import * as api from "./api";
import { PeopleSearch } from "./Side";
import { time } from "./time";

/*
 * Settings and sharing of one calendar, after Google Calendar's page of the same name: its name, description and
 * zone; what the organization sees of it; the people and groups it is shared with, at free and busy, every detail,
 * making changes, or managing sharing (COM-07); importing and exporting iCalendar; deleting it.
 */
export default function CalendarSettings({ id, calendars, onClose }: { id: string; calendars: CalendarSummary[]; onClose: () => void }) {
  const t = useT();
  const calendar = calendars.find((entry) => entry.id === id);
  const [name, setName] = useState(calendar?.name ?? "");
  const [description, setDescription] = useState(calendar?.description ?? "");
  const [zone, setZone] = useState(calendar?.timeZone ?? "UTC");
  const [organization, setOrganization] = useState<OrganizationAccess>(calendar?.organizationAccess ?? "freeBusy");
  const [shares, setShares] = useState<CalendarShare[]>([]);
  const [adding, setAdding] = useState<SharedAccess>("details");
  const [note, setNote] = useState("");
  const [failure, setFailure] = useState("");
  const zones = useMemo(() => time.zones(), []);
  useEffect(() => { if (calendar) { setName(calendar.name); setDescription(calendar.description ?? ""); setZone(calendar.timeZone); setOrganization(calendar.organizationAccess); } }, [calendar?.version]); // the stored values, when they arrive
  useEffect(() => { if (calendar && (calendar.access === "owner" || calendar.access === "manage")) void api.shares(id).then(setShares, () => setShares([])); }, [id, calendar?.access]);
  const run = async (work: () => Promise<unknown>, done?: string) => {
    setFailure("");
    try { await work(); if (done) setNote(done); } catch (error) { setFailure(error instanceof Error ? error.message : String(error)); }
  };
  if (!calendar) return null;
  const manages = calendar.access === "owner" || calendar.access === "manage";
  return <Modal labelledBy="cal-settings-title" onClose={onClose} className="cal-dialog cal-settings">
    <div className="cal-settings-head">
      <h2 id="cal-settings-title">{t("calendar.settingsFor", { name: calendar.name })}</h2>
      <button type="button" className="cal-icon" aria-label={t("calendar.close")} title={t("calendar.close")} onClick={onClose}><X size={20}/></button>
    </div>
    {failure && <p className="error" role="alert">{failure}</p>}
    {note && <p className="cal-settings-note" role="status">{note}</p>}
    <section aria-labelledby="cal-settings-general">
      <h3 id="cal-settings-general">{t("calendar.calendarSettings")}</h3>
      <label>{t("calendar.calendarName")}<input value={name} disabled={!manages} onChange={(event) => setName(event.target.value)}/></label>
      <label>{t("calendar.calendarDescription")}<input value={description} disabled={!manages} onChange={(event) => setDescription(event.target.value)}/></label>
      <label>{t("calendar.timeZone")}<select value={zone} disabled={!manages} onChange={(event) => setZone(event.target.value)}>
        {!zones.includes(zone) && <option value={zone}>{zone}</option>}
        {zones.map((entry) => <option key={entry} value={entry}>{entry}</option>)}
      </select></label>
      {manages && <div className="dialog-actions"><button type="button" className="cal-filled" onClick={() => void run(() => api.updateCalendar(id, { name, description, timeZone: zone }), t("calendar.saved"))}>{t("calendar.save")}</button></div>}
    </section>
    {manages && <section aria-labelledby="cal-settings-access">
      <h3 id="cal-settings-access">{t("calendar.accessPermissions")}</h3>
      <label>{t("calendar.organizationAccess")}<select value={organization} onChange={(event) => {
        const next = event.target.value as OrganizationAccess;
        setOrganization(next);
        void run(() => api.updateCalendar(id, { organizationAccess: next }), t("calendar.saved"));
      }}>
        {(["none", "freeBusy", "details"] as const).map((level) => <option key={level} value={level}>{t(`calendar.organization.${level}`)}</option>)}
      </select></label>
    </section>}
    {manages && <section aria-labelledby="cal-settings-share">
      <h3 id="cal-settings-share">{t("calendar.sharePeople")}</h3>
      <ul className="cal-shares">{shares.map((entry) => <li key={`${entry.subject.kind}:${entry.subject.id}`}>
        <span>{entry.subject.name ?? entry.subject.id}</span>
        <select aria-label={t("calendar.accessOf", { name: entry.subject.name ?? entry.subject.id })} value={entry.access}
          onChange={(event) => void run(async () => setShares(await api.share(id, entry.subject as { kind: "user" | "group"; id: string }, event.target.value as SharedAccess)))}>
          {sharedAccessLevels.map((level) => <option key={level} value={level}>{t(`calendar.access.${level}`)}</option>)}
        </select>
        <button type="button" className="cal-icon cal-small" aria-label={t("calendar.removeAccess", { name: entry.subject.name ?? entry.subject.id })} title={t("calendar.removeAccess", { name: entry.subject.name ?? entry.subject.id })}
          onClick={() => void run(async () => setShares(await api.share(id, entry.subject as { kind: "user" | "group"; id: string }, "none")))}><X size={16}/></button>
      </li>)}</ul>
      <div className="cal-share-add">
        <PeopleSearch t={t} label={t("calendar.addPeople")} onPick={(person) => run(async () => setShares(await api.share(id, { kind: "user", id: person }, adding)))}/>
        <select aria-label={t("calendar.accessToGive")} value={adding} onChange={(event) => setAdding(event.target.value as SharedAccess)}>
          {sharedAccessLevels.map((level) => <option key={level} value={level}>{t(`calendar.access.${level}`)}</option>)}
        </select>
      </div>
    </section>}
    <section aria-labelledby="cal-settings-exchange">
      <h3 id="cal-settings-exchange">{t("calendar.importExport")}</h3>
      {(calendar.access === "owner" || calendar.access === "manage" || calendar.access === "edit") && <label className="cal-file">{t("calendar.importFile")}
        <input type="file" accept=".ics,text/calendar" onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file) return;
          await run(async () => {
            const result = await api.importIcs(id, await file.text());
            setNote(t("calendar.imported", { created: result.created.length, updated: result.updated.length, lost: result.lost.length, skipped: result.skipped.length }));
          });
        }}/>
      </label>}
      <button type="button" className="cal-tonal" onClick={() => void run(async () => {
        const { name: title, ics } = await api.exportIcs(id);
        download(new Blob([ics], { type: "text/calendar" }), `${title}.ics`);
      })}>{t("calendar.exportFile")}</button>
    </section>
    {calendar.access === "owner" && !calendar.primary && <section aria-labelledby="cal-settings-remove">
      <h3 id="cal-settings-remove">{t("calendar.removeCalendar")}</h3>
      <button type="button" className="cal-danger" onClick={() => void run(async () => { await api.deleteCalendar(id); onClose(); })}>{t("calendar.deleteCalendar")}</button>
    </section>}
  </Modal>;
}
