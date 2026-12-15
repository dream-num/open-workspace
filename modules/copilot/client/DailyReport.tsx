import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { RecipientPicker } from "@open-workspace/client-core/people/RecipientPicker";
import { Button } from "@open-workspace/client-core/ui/Button";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { dailyReportFrequencies, dailyReportSources, type DailyReportFrequency, type DailyReportSource, type DailyReportView } from "@open-workspace/copilot-contracts";

export function DailyReport() {
  const t = useT();
  const [current, setCurrent] = useState<DailyReportView>();
  const [mode, setMode] = useState<"view" | "edit" | "review">("view");
  const [recipient, setRecipient] = useState<{ id: string; name: string }>();
  const [source, setSource] = useState<DailyReportSource>("completedTasks"), [time, setTime] = useState("18:00");
  const [frequency, setFrequency] = useState<DailyReportFrequency>("daily");
  const [zone, setZone] = useState(Intl.DateTimeFormat().resolvedOptions().timeZone), [through, setThrough] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => { void callCapability<DailyReportView>("copilot.dailyreport.get").then(setCurrent, () => {}); }, []);
  if (!current) return null;
  const rule = current.rule;
  const sourceName = (value: DailyReportSource) => t(value === "calendar" ? "copilot.daily.calendar" : "copilot.daily.completedTasks");
  const frequencyName = (value?: DailyReportFrequency) => t(value === "workingDays" ? "copilot.daily.workingDays" : "copilot.daily.everyDay");
  function edit() {
    setRecipient(rule ? { id: rule.recipient, name: rule.recipientName } : undefined);
    setFrequency(rule?.frequency ?? "daily"); setSource(rule?.source ?? "completedTasks"); setTime(rule?.time ?? "18:00");
    setZone(rule?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone); setThrough(rule?.through ?? "");
    setError(""); setMode("edit");
  }
  async function submit(revoke = false) {
    if (!current || !revoke && !recipient) return;
    setBusy(true); setError("");
    try {
      const next = revoke
        ? await callCapability<DailyReportView>("copilot.dailyreport.revoke", { expectedVersion: current.version })
        : await callCapability<DailyReportView>("copilot.dailyreport.confirm", { expectedVersion: current.version, recipient: recipient!.id, source, frequency, time, timeZone: zone, through });
      setCurrent(next); setMode("view");
    } catch (problem) { setError(problem instanceof Error ? problem.message : String(problem)); }
    finally { setBusy(false); }
  }
  return <fieldset className="ag-approvals ag-daily"><legend>{t("copilot.daily.title")}</legend>
    {mode === "view" ? <>
      {rule && <p>{current.expired && <strong>{t("copilot.daily.expired")} </strong>}{t("copilot.daily.summary", { person: rule.recipientName, source: sourceName(rule.source), frequency: frequencyName(rule.frequency), time: rule.time, zone: rule.timeZone, date: rule.through })}</p>}
      <Button onClick={edit}>{t(rule ? "copilot.daily.edit" : "copilot.daily.set")}</Button>
      {rule && <Button disabled={busy} onClick={() => void submit(true)}>{t("copilot.daily.stop")}</Button>}
    </> : mode === "edit" ? <form onSubmit={event => { event.preventDefault(); if (recipient) setMode("review"); }}>
      <RecipientPicker label={t("copilot.daily.recipient")} placeholder={t("copilot.daily.recipient")} kinds={["member"]}
        onPick={person => { if (person.id && !person.external) setRecipient({ id: person.id, name: person.name }); }}/>
      {recipient && <p>{recipient.name}</p>}
      <label>{t("copilot.daily.source")} <SelectControl value={source} onChange={event => setSource(event.target.value as DailyReportSource)}>{dailyReportSources.map(value => <option key={value} value={value}>{sourceName(value)}</option>)}</SelectControl></label>
      <label>{t("copilot.daily.frequency")} <SelectControl value={frequency} onChange={event => setFrequency(event.target.value as DailyReportFrequency)}>{dailyReportFrequencies.map(value => <option key={value} value={value}>{frequencyName(value)}</option>)}</SelectControl></label>
      <label>{t("copilot.daily.time")} <input type="time" value={time} onChange={event => setTime(event.target.value)} required/></label>
      <label>{t("copilot.daily.zone")} <input value={zone} onChange={event => setZone(event.target.value)} required/></label>
      <label>{t("copilot.daily.through")} <input type="date" value={through} onChange={event => setThrough(event.target.value)} required/></label>
      <Button variant="filled" type="submit" disabled={!recipient}>{t("copilot.daily.review")}</Button>
      <Button onClick={() => setMode("view")}>{t("copilot.daily.cancel")}</Button>
    </form> : <div>
      <p>{t("copilot.daily.summary", { person: recipient!.name, source: sourceName(source), frequency: frequencyName(frequency), time, zone, date: through })}</p>
      <Button variant="filled" disabled={busy} onClick={() => void submit()}>{t("copilot.daily.confirm")}</Button>
      <Button disabled={busy} onClick={() => setMode("edit")}>{t("copilot.daily.edit")}</Button>
    </div>}
    {error && <p role="alert" className="cp-error">{error}</p>}
  </fieldset>;
}
