import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { Phone } from "@open-workspace/client-core/ui/icons";
import { deviceTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { addDays, createTimeService, icalendarDstPolicy } from "@open-workspace/intl/time";
import type { AgentCallingSettings, AgentConversation } from "@open-workspace/copilot-contracts";
import "./agent-call.css";

const time = createTimeService();
type CalendarEvent = { event: string; title: string; hidden?: boolean };

function SettingsForm() {
  const t = useT();
  const zone = useLocalizationPreferences()?.context.timeZone ?? deviceTimeZone();
  const [saved, setSaved] = useState<AgentCallingSettings>();
  const [enabled, setEnabled] = useState(false), [proposal, setProposal] = useState(false);
  const [at, setAt] = useState(""), [event, setEvent] = useState("");
  const [events, setEvents] = useState<CalendarEvent[]>([]);
  const [busy, setBusy] = useState(false), [problem, setProblem] = useState(""), [notice, setNotice] = useState("");
  function load(value: AgentCallingSettings) {
    setSaved(value); setEnabled(value.enabled); setProposal(value.onProposal);
    setAt(value.at ? time.toLocal(new Date(value.at).toISOString(), zone).slice(0, 16) : "");
    setEvent(value.calendarEvent ?? "");
  }
  useEffect(() => {
    let here = true;
    void callCapability<AgentConversation>("copilot.agent.conversation.get", { includeNotices: false }).then(result => { if (here) load(result.calling); },
      error => { if (here) setProblem(String(error)); });
    return () => { here = false; };
  }, [zone]);
  const day = enabled && at ? at.slice(0, 10) : "";
  useEffect(() => {
    let here = true;
    setEvents([]);
    if (day) {
      const from = time.toInstant(day + "T00:00:00", zone, icalendarDstPolicy).instant;
      const to = time.toInstant(addDays(day, 1) + "T00:00:00", zone, icalendarDstPolicy).instant;
      void callCapability<{ occurrences: CalendarEvent[] }>("calendar.event.list", { from, to, timeZone: zone })
        .then(({ occurrences }) => { if (here) setEvents([...new Map(occurrences.filter(item => !item.hidden).map(item => [item.event, item])).values()]); }, () => undefined);
    }
    return () => { here = false; };
  }, [day, zone]);
  async function save() {
    if (!saved || busy) return;
    setProblem(""); setNotice(""); setBusy(true);
    try {
      const instant = enabled && at ? time.toInstant(at + ":00", zone, { skipped: "reject", repeated: "reject" }).instant : undefined;
      const timestamp = instant ? Date.parse(instant) : undefined;
      if (enabled && at && (!timestamp || timestamp <= Date.now())) throw Error(t("copilot.call.future"));
      const next = await callCapability<AgentCallingSettings>("copilot.agent.call.configure", {
        enabled, onProposal: enabled && proposal, ...(timestamp ? { at: timestamp, ...(event ? { calendarEvent: event } : {}) } : {}), expectedVersion: saved.version,
      });
      load(next); setNotice(t("copilot.call.saved"));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
      // Another tab or a scheduled call may have consumed this version while the form was open.
      const latest = await callCapability<AgentConversation>("copilot.agent.conversation.get", { includeNotices: false }).catch(() => undefined);
      if (latest && latest.calling.version !== saved.version) load(latest.calling);
    } finally { setBusy(false); }
  }
  return <form className="cp-call-form" onSubmit={e => { e.preventDefault(); void save(); }} onChange={() => setNotice("")}>
    <fieldset disabled={!saved || busy}>
      <label><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)}/>{t("copilot.call.allow")}</label>
      {enabled && <>
        <label><input type="checkbox" checked={proposal} onChange={e => setProposal(e.target.checked)}/>{t("copilot.call.onProposal")}</label>
        <label>{t("copilot.call.at", { zone })}<input type="datetime-local" value={at} onChange={e => { setAt(e.target.value); setEvent(""); }}/></label>
        {at && <label>{t("copilot.call.event")}<SelectControl value={event} onChange={e => setEvent(e.target.value)}>
          <option value="">{t("copilot.call.noEvent")}</option>
          {event && !events.some(item => item.event === event) && <option value={event}>{t("copilot.call.selectedEvent")}</option>}
          {events.map(item => <option key={item.event} value={item.event}>{item.title}</option>)}
        </SelectControl></label>}
      </>}
      <button type="submit">{t("copilot.call.save")}</button>
    </fieldset>
    {notice && <p role="status">{notice}</p>}
    {problem && <p role="alert">{problem}</p>}
  </form>;
}

export default function AgentCallSettings() {
  const t = useT(), [open, setOpen] = useState(false);
  return <details className="cp-call-settings" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary><Phone size={16} aria-hidden="true"/><span>{t("copilot.call.settings")}</span></summary>{open && <SettingsForm/>}
  </details>;
}
