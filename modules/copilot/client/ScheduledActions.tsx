import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { translate, useLocale, useT } from "@open-workspace/client-core/i18n";
import { formatWhen } from "@open-workspace/client-core/model";
import { UserText } from "@open-workspace/client-core/text";
import { Clock3, ExternalLink, Play, Plus, StopCircle, Trash2 } from "@open-workspace/client-core/ui/icons";
import type { ScheduledActionList, ScheduledActionView } from "@open-workspace/copilot-contracts";
import type { DstPolicy } from "@open-workspace/core/localization";

type Preset = "daily" | "weekdays" | "weekly" | "monthly" | "custom";
const PRESETS: Preset[] = ["daily", "weekdays", "weekly", "monthly", "custom"];
const WEEKDAYS = ["1", "2", "3", "4", "5", "6", "0"] as const;
const MONTH_DAYS = Array.from({ length: 28 }, (_, index) => String(index + 1));

const WORKSPACE_TOOLS = [
  { id: ["drive", "file", "list"].join("."), key: "drive" },
  { id: ["chat", "message", "list"].join("."), key: "chat" },
  { id: ["calendar", "event", "list"].join("."), key: "calendar" },
  { id: ["todos", "item", "list"].join("."), key: "todos" },
] as const;

function defaultZone(): string {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; }
}
function fallbackZones(): string[] {
  try {
    const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf?.("timeZone");
    if (supported?.length) return supported;
  } catch { /* fall through */ }
  return ["UTC", "America/New_York", "America/Los_Angeles", "Europe/London", "Asia/Tokyo", "Asia/Shanghai"];
}
function cronFor(preset: Exclude<Preset, "custom">, time: string, weekday: string, monthDay: string): string {
  const [rawHour = "9", rawMinute = "0"] = time.split(":");
  const hour = Math.max(0, Math.min(23, Number(rawHour) || 0));
  const minute = Math.max(0, Math.min(59, Number(rawMinute) || 0));
  if (preset === "daily") return `${minute} ${hour} * * *`;
  if (preset === "weekdays") return `${minute} ${hour} * * 1-5`;
  if (preset === "weekly") return `${minute} ${hour} * * ${weekday}`;
  return `${minute} ${hour} ${monthDay} * *`;
}

interface PreviewResponse {
  timeZone: string;
  occurrences: { occurrence: string; at?: string; applied: string; shownAs?: string }[];
}

export function ScheduledActions() {
  const t = useT();
  const locale = useLocale();
  const id = useId();
  const [data, setData] = useState<ScheduledActionList>();
  const [zonesList, setZonesList] = useState<string[]>();
  const [creating, setCreating] = useState(false);
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState("");

  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [preset, setPreset] = useState<Preset>("weekdays");
  const [time, setTime] = useState("09:00");
  const [weekday, setWeekday] = useState("1");
  const [monthDay, setMonthDay] = useState("1");
  const [cron, setCron] = useState("0 9 * * 1-5");
  const [timeZone, setTimeZone] = useState(defaultZone);
  const [dstSkipped, setDstSkipped] = useState<DstPolicy["skipped"]>("skip");
  const [dstRepeated, setDstRepeated] = useState<DstPolicy["repeated"]>("earlier");
  const [expired, setExpired] = useState<"cancel" | "keep">("cancel");
  const [tools, setTools] = useState<string[]>([]);
  const [preview, setPreview] = useState<PreviewResponse>();
  const [previewError, setPreviewError] = useState("");

  const load = useCallback(async () => {
    try {
      setData(await callCapability<ScheduledActionList>("copilot.schedule.list"));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    void load();
    void callCapability<{ zones: string[] }>("calendar.timezone.list")
      .then((result) => setZonesList(result.zones), () => undefined);
  }, [load]);

  const zones = useMemo(() => {
    const set = new Set<string>([defaultZone(), ...(zonesList?.length ? zonesList : fallbackZones())]);
    if (timeZone) set.add(timeZone);
    return [...set].sort();
  }, [zonesList, timeZone]);

  useEffect(() => {
    if (!creating || !cron.trim()) return;
    let active = true;
    setPreviewError("");
    void callCapability<PreviewResponse>("automation.schedule.preview", {
      cron: cron.trim(),
      timeZone,
      dst: { skipped: dstSkipped, repeated: dstRepeated },
      count: 3,
    }).then((result) => {
      if (active) setPreview(result);
    }, (error: unknown) => {
      if (active) { setPreview(undefined); setPreviewError(error instanceof Error ? error.message : String(error)); }
    });
    return () => { active = false; };
  }, [creating, cron, timeZone, dstSkipped, dstRepeated]);

  const ready = data?.availability.state === "ready";
  const atLimit = Boolean(data && data.activeCount >= data.limit);

  const changePreset = (next: Preset) => {
    setPreset(next);
    if (next !== "custom") setCron(cronFor(next, time, weekday, monthDay));
  };
  const changeTime = (next: string) => {
    setTime(next);
    if (preset !== "custom" && next) setCron(cronFor(preset, next, weekday, monthDay));
  };
  const changeWeekday = (next: string) => {
    setWeekday(next);
    if (preset === "weekly") setCron(cronFor("weekly", time, next, monthDay));
  };
  const changeMonthDay = (next: string) => {
    setMonthDay(next);
    if (preset === "monthly") setCron(cronFor("monthly", time, weekday, next));
  };
  const toggleTool = (toolId: string) => {
    setTools((current) => current.includes(toolId) ? current.filter((item) => item !== toolId) : [...current, toolId]);
  };

  const submit = async () => {
    if (!name.trim() || !prompt.trim() || !cron.trim()) return;
    setBusy("create");
    setProblem("");
    try {
      await callCapability<ScheduledActionView>("copilot.schedule.create", {
        name: name.trim(),
        prompt: prompt.trim(),
        cron: cron.trim(),
        timeZone,
        dst: { skipped: dstSkipped, repeated: dstRepeated },
        expired,
        tools,
        enabled: true,
      });
      setName("");
      setPrompt("");
      setTools([]);
      setCreating(false);
      await load();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy("");
    }
  };

  const toggle = async (action: ScheduledActionView) => {
    setBusy(action.id);
    setProblem("");
    try {
      if (action.enabled) await callCapability("automation.flow.turnoff", { id: action.id });
      else await callCapability("automation.flow.turnon", { id: action.id, revision: action.activeRevision ?? action.draftRevision });
      await load();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy("");
    }
  };

  const remove = async (action: ScheduledActionView) => {
    setBusy(action.id);
    setProblem("");
    try {
      await callCapability("automation.flow.delete", { id: action.id });
      await load();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy("");
    }
  };

  const notice = ["copilot.scheduled.featureOff", "copilot.scheduled.noModel"].find(key => data?.availability.reason === translate(key, "en-US"));
  return <section className="ag-section ag-scheduled" aria-labelledby="ag-scheduled-heading">
    <div className="ag-scheduled-head">
      <div>
        <h2 id="ag-scheduled-heading"><Clock3 size={18}/>{t("copilot.scheduled.title")}</h2>
        <p className="ag-detail">{t("copilot.scheduled.lead")}</p>
      </div>
      <div className="ag-scheduled-controls">
        {data && <span className="ag-chip" role="status">{t("copilot.scheduled.quota", { active: String(data.activeCount), limit: String(data.limit) })}</span>}
        <button type="button" className="primary" disabled={!ready || creating || busy !== ""} onClick={() => { setCreating(true); setProblem(""); }}>
          <Plus size={18}/>{t("copilot.scheduled.new")}
        </button>
      </div>
    </div>

    {data && !ready && <p className="ag-scheduled-disabled" role="status">
      {notice ? t(notice) : data.availability.reason ?? t("copilot.scheduled.unavailable")}
    </p>}
    {atLimit && ready && <p className="ag-detail" role="note">{t("copilot.scheduled.limitReached", { limit: String(data!.limit) })}</p>}
    {problem && <p className="cp-error" role="alert">{problem}</p>}

    {creating && ready && <form className="ag-scheduled-form" aria-label={t("copilot.scheduled.formTitle")} onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div className="ag-scheduled-field">
        <label htmlFor={`${id}-name`}>{t("copilot.scheduled.name")}</label>
        <input id={`${id}-name`} value={name} maxLength={120} required placeholder={t("copilot.scheduled.namePlaceholder")} onChange={(event) => setName(event.target.value)}/>
      </div>
      <div className="ag-scheduled-field">
        <label htmlFor={`${id}-prompt`}>{t("copilot.scheduled.prompt")}</label>
        <textarea id={`${id}-prompt`} rows={3} value={prompt} maxLength={4000} required placeholder={t("copilot.scheduled.promptPlaceholder")} onChange={(event) => setPrompt(event.target.value)}/>
      </div>
      <div className="ag-scheduled-grid">
        <div className="ag-scheduled-field">
          <label htmlFor={`${id}-preset`}>{t("copilot.scheduled.recurrence")}</label>
          <select id={`${id}-preset`} value={preset} onChange={(event) => changePreset(event.target.value as Preset)}>
            {PRESETS.map((entry) => <option key={entry} value={entry}>{t(`copilot.scheduled.preset.${entry}`)}</option>)}
          </select>
        </div>
        {preset !== "custom" && <div className="ag-scheduled-field">
          <label htmlFor={`${id}-time`}>{t("copilot.scheduled.time")}</label>
          <input id={`${id}-time`} type="time" value={time} onChange={(event) => changeTime(event.target.value)}/>
        </div>}
        {preset === "weekly" && <div className="ag-scheduled-field">
          <label htmlFor={`${id}-weekday`}>{t("copilot.scheduled.weekday")}</label>
          <select id={`${id}-weekday`} value={weekday} onChange={(event) => changeWeekday(event.target.value)}>
            {WEEKDAYS.map((day) => <option key={day} value={day}>{t(`copilot.scheduled.day.${day}`)}</option>)}
          </select>
        </div>}
        {preset === "monthly" && <div className="ag-scheduled-field">
          <label htmlFor={`${id}-monthday`}>{t("copilot.scheduled.dayOfMonth")}</label>
          <select id={`${id}-monthday`} value={monthDay} onChange={(event) => changeMonthDay(event.target.value)}>
            {MONTH_DAYS.map((day) => <option key={day} value={day}>{day}</option>)}
          </select>
        </div>}
        <div className="ag-scheduled-field">
          <label htmlFor={`${id}-cron`}>{t("copilot.scheduled.cron")}</label>
          <input id={`${id}-cron`} value={cron} required onChange={(event) => { setPreset("custom"); setCron(event.target.value); }}/>
        </div>
        <div className="ag-scheduled-field">
          <label htmlFor={`${id}-zone`}>{t("copilot.scheduled.timeZone")}</label>
          <select id={`${id}-zone`} value={timeZone} onChange={(event) => setTimeZone(event.target.value)}>
            {zones.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
          </select>
        </div>
        <div className="ag-scheduled-field">
          <label htmlFor={`${id}-dst-skipped`}>{t("copilot.scheduled.dstSkipped")}</label>
          <select id={`${id}-dst-skipped`} value={dstSkipped} onChange={(event) => setDstSkipped(event.target.value as DstPolicy["skipped"])}>
            <option value="skip">{t("copilot.scheduled.dstSkipped.skip")}</option>
            <option value="shiftForward">{t("copilot.scheduled.dstSkipped.shiftForward")}</option>
          </select>
        </div>
        <div className="ag-scheduled-field">
          <label htmlFor={`${id}-dst-repeated`}>{t("copilot.scheduled.dstRepeated")}</label>
          <select id={`${id}-dst-repeated`} value={dstRepeated} onChange={(event) => setDstRepeated(event.target.value as DstPolicy["repeated"])}>
            <option value="earlier">{t("copilot.scheduled.dstRepeated.earlier")}</option>
            <option value="later">{t("copilot.scheduled.dstRepeated.later")}</option>
          </select>
        </div>
        <div className="ag-scheduled-field">
          <label htmlFor={`${id}-expired`}>{t("copilot.scheduled.expired")}</label>
          <select id={`${id}-expired`} value={expired} onChange={(event) => setExpired(event.target.value as "cancel" | "keep")}>
            <option value="cancel">{t("copilot.scheduled.expired.cancel")}</option>
            <option value="keep">{t("copilot.scheduled.expired.keep")}</option>
          </select>
        </div>
      </div>
      <fieldset className="ag-scheduled-tools">
        <legend>{t("copilot.scheduled.tools")}</legend>
        <div className="ag-scheduled-tool-list">
          {WORKSPACE_TOOLS.map((entry) => <label key={entry.id} className="ag-check">
            <input type="checkbox" checked={tools.includes(entry.id)} onChange={() => toggleTool(entry.id)}/>
            {t(`copilot.scheduled.tool.${entry.key}`)}
          </label>)}
        </div>
      </fieldset>
      {preview && preview.occurrences.length > 0 && <div className="ag-scheduled-preview" aria-label={t("copilot.scheduled.preview")}>
        <strong>{t("copilot.scheduled.preview")}</strong> ({preview.timeZone})
        <ul>
          {preview.occurrences.slice(0, 3).map((item, index) => <li key={index}>
            {item.shownAs ?? item.occurrence}{item.at ? ` · ${formatWhen(Date.parse(item.at), locale)}` : ""}
          </li>)}
        </ul>
      </div>}
      {previewError && <p className="cp-error" role="alert">{previewError}</p>}
      <div className="ag-buttons">
        <button type="submit" className="primary" disabled={busy === "create" || !name.trim() || !prompt.trim() || !cron.trim() || atLimit}>
          {busy === "create" ? t("copilot.scheduled.saving") : t("copilot.scheduled.create")}
        </button>
        <button type="button" className="secondary" onClick={() => setCreating(false)}>{t("copilot.scheduled.cancel")}</button>
      </div>
    </form>}

    {data && !data.actions.length && !creating && <p className="ag-empty">{t("copilot.scheduled.empty")}</p>}
    {data && data.actions.length > 0 && <ul className="ag-list">
      {data.actions.map((action) => <li key={action.id} className="ag-row ag-scheduled-row">
        <div className="ag-text">
          <div className="ag-scheduled-title">
            <strong><UserText>{action.name}</UserText></strong>
            <span className="ag-chip" data-state={action.enabled ? "on" : "off"}>{t(action.enabled ? "copilot.scheduled.on" : "copilot.scheduled.off")}</span>
          </div>
          <span className="ag-detail"><UserText>{action.prompt}</UserText></span>
          <span className="ag-detail">
            {t("copilot.scheduled.rule", { rule: action.cron ?? action.every ?? action.after ?? "", zone: action.timeZone ?? "UTC" })}
            {action.enabled && action.next && ` · ${t("copilot.scheduled.nextRun", { local: action.next.occurrence })}`}
          </span>
          {action.paused && <span className="ag-detail">{t("copilot.scheduled.paused", { reason: action.paused.reason })}</span>}
          <div className="ag-scheduled-links">
            <a className="ag-link" href={`#/flows/f/${encodeURIComponent(action.id)}`}><ExternalLink size={16}/>{t("copilot.scheduled.openFlow")}</a>
            {action.lastRun && <a className="ag-link" href={`#/flows/r/${encodeURIComponent(action.lastRun.id)}`}><ExternalLink size={16}/>{t("copilot.scheduled.lastRun", { state: action.lastRun.state, when: formatWhen(action.lastRun.at, locale) })}</a>}
          </div>
        </div>
        <div className="ag-buttons">
          <button type="button" className="secondary" disabled={busy === action.id || (!action.enabled && (!ready || atLimit))} onClick={() => void toggle(action)}>
            {action.enabled ? <><StopCircle size={16}/>{t("copilot.scheduled.pause")}</> : <><Play size={16}/>{t("copilot.scheduled.resume")}</>}
          </button>
          <button type="button" className="secondary" aria-label={t("copilot.scheduled.deleteNamed", { name: action.name })} disabled={busy === action.id} onClick={() => void remove(action)}>
            <Trash2 size={16}/>{t("copilot.scheduled.delete")}
          </button>
        </div>
      </li>)}
    </ul>}
  </section>;
}
