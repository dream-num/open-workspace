import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { deviceTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { AttendanceReport } from "@open-workspace/core/call-attendance";
import type { CallView } from "@open-workspace/core/call";

function useReport(meeting: string, call: string) {
  const [report, setReport] = useState<AttendanceReport>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let active = true;
    void callCapability<AttendanceReport>("meet.attendance.get", { meeting, call }).then(answer => {
      if (active) setReport(answer);
    }, err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [meeting, call]);
  return { report, setReport, error, setError };
}

export function AttendanceControl({ meeting, call }: { meeting: string; call: string }) {
  const t = useT();
  const { report, setReport, error, setError } = useReport(meeting, call);
  const [busy, setBusy] = useState(false);
  async function change(enabled: boolean) {
    if (!report) return;
    setBusy(true);
    setError(undefined);
    try { setReport(await callCapability<AttendanceReport>("meet.attendance.set", { meeting, call, enabled, expectedVersion: report.version })); }
    catch (err) {
      setError(errorText(err));
      try { setReport(await callCapability<AttendanceReport>("meet.attendance.get", { meeting, call })); }
      catch { setReport(undefined); }
    } finally { setBusy(false); }
  }
  return <>
    <label className="mhc-row">{t("meet.attendance.track")}<input type="checkbox" role="switch" disabled={!report || busy}
      checked={report?.enabled ?? false} onChange={event => void change(event.target.checked)}/></label>
    {error && <p role="alert">{error}</p>}
  </>;
}

export function AttendanceReports({ meeting }: { meeting: string }) {
  const t = useT(), locale = useLocale(), zone = useLocalizationPreferences()?.context.timeZone ?? deviceTimeZone();
  const [open, setOpen] = useState(false);
  const [calls, setCalls] = useState<CallView[]>();
  const [selected, setSelected] = useState("");
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!open) return;
    let active = true;
    setCalls(undefined); setError(undefined); setSelected("");
    void callCapability<{ calls: CallView[] }>("meet.session.list", { meeting, limit: 100 }).then(answer => {
      if (active) { setCalls(answer.calls); setSelected(answer.calls[0]?.id ?? ""); }
    }, err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [meeting, open]);
  const timestamp = (ms: number) => new Intl.DateTimeFormat(locale, { timeZone: zone, dateStyle: "medium", timeStyle: "medium" }).format(ms);
  return <>
    <button type="button" className="mh-pill mh-report" onClick={() => setOpen(true)}>{t("meet.attendance.reports")}</button>
    {open && <Dialog className="mh-report-dialog" title={t("meet.attendance.reports")} onClose={() => setOpen(false)}>
      {error && <p role="alert">{error}</p>}
      {calls && (calls.length ? <label>{t("meet.attendance.occurrence")} <SelectControl value={selected} onChange={event => setSelected(event.target.value)}>
        {calls.map(c => <option key={c.id} value={c.id}>{timestamp(c.startedAt ?? c.createdAt)}</option>)}</SelectControl></label> : <p>{t("meet.attendance.noCalls")}</p>)}
      {selected && <Report key={selected} call={selected} meeting={meeting} timestamp={timestamp}/>}
      <button type="button" className="text-button" onClick={() => setOpen(false)}>{t("meet.close")}</button>
    </Dialog>}
  </>;
}

function Report({ meeting, call, timestamp }: { meeting: string; call: string; timestamp: (value: number) => string }) {
  const t = useT(), locale = useLocale();
  const seconds = new Intl.NumberFormat(locale, { maximumFractionDigits: 3 });
  const { report, error, setError } = useReport(meeting, call);
  async function download() {
    try {
      const { csv } = await callCapability<{ csv: string }>("meet.attendance.export", { meeting, call });
      const url = URL.createObjectURL(new Blob([csv], { type: "text/csv;charset=utf-8" }));
      const link = document.createElement("a");
      link.href = url; link.download = `attendance-${call}.csv`; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    } catch (err) { setError(errorText(err)); }
  }
  return <>
    {error && <p role="alert">{error}</p>}
    {report && (report.state === "ready" ? <>
      <table><thead><tr>{["name", "joined", "left", "duration"].map(key => <th key={key} scope="col">{t(`meet.attendance.${key}`)}</th>)}</tr></thead>
        <tbody>{report.attendees.map(row => <tr key={row.user}><td>{row.name}</td><td data-label={t("meet.attendance.joined")}>{timestamp(row.firstJoinedAt)}</td>
          <td data-label={t("meet.attendance.left")}>{timestamp(row.lastLeftAt)}</td><td data-label={t("meet.attendance.duration")}>{t("meet.attendance.seconds", { count: seconds.format(row.durationMs / 1000) })}</td></tr>)}</tbody></table>
      <button type="button" className="text-button" onClick={() => void download()}>{t("meet.attendance.export")}</button>
    </> : <p>{t(`meet.attendance.${report.state}`)}</p>)}
  </>;
}
