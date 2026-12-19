import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useCallback, useEffect, useId, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ChartColumn, X } from "@open-workspace/client-core/ui/icons";
import type { Instant, TimeZoneId } from "@open-workspace/core/localization";
import { calendarApi, type TimeInsightsView } from "./api";

function formatHours(minutes: number): string {
  const hours = Math.round((minutes / 60) * 10) / 10;
  return `${hours}h`;
}

export function TimeInsightsDialog({ from, to, zone, onClose }: {
  from: Instant; to: Instant; zone: TimeZoneId; onClose: () => void;
}) {
  const t = useT();
  const heading = useId();
  const [targetInput, setTargetInput] = useState("15");
  const [data, setData] = useState<TimeInsightsView>();
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string>();

  const load = useCallback(async (targetVal: string) => {
    setLoading(true);
    setProblem(undefined);
    try {
      const parsed = targetVal.trim() ? Number(targetVal) : undefined;
      const result = await calendarApi.insights({
        from, to, timeZone: zone,
        ...(parsed !== undefined && Number.isFinite(parsed) && parsed >= 0 ? { targetMeetingHoursPerWeek: parsed } : {}),
      });
      setData(result);
    } catch (failure) {
      setData(undefined);
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoading(false);
    }
  }, [from, to, zone]);

  useEffect(() => { void load(targetInput); }, [load, targetInput]);

  const totalCategory = data
    ? Math.max(1, data.breakdown.oneOnOneMinutes + data.breakdown.groupMeetingMinutes + data.breakdown.focusTimeMinutes + data.breakdown.soloMinutes + data.breakdown.outOfOfficeMinutes)
    : 1;

  return <Modal className="cal-bp34-modal cal-insights-modal" labelledBy={heading} onClose={onClose}>
    <header className="cal-bp34-head">
      <h2 id={heading}><ChartColumn size={20} aria-hidden/> {t("calendar.insights.title")}</h2>
      <button type="button" className="cal-round" aria-label={t("calendar.close")} onClick={onClose}><X size={20}/></button>
    </header>
    <div className="cal-bp34-body">
      <label className="cal-field cal-insights-target">
        <span>{t("calendar.insights.weeklyTarget")}</span>
        <input type="number" min={0} max={168} step={0.5} value={targetInput} onChange={(e) => setTargetInput(e.target.value)}/>
      </label>

      {loading && <LoadingBar label={t("calendar.insights.loading")}/>}
      {problem && <p className="cal-problem" role="alert">{problem}</p>}

      {data && !loading && (
        <div className="cal-insights-content" data-testid="time-insights-summary">
          <div className="cal-insights-kpis">
            <div className="cal-kpi">
              <span className="cal-muted">{t("calendar.insights.totalMeetings")}</span>
              <strong>{formatHours(data.totalMeetingMinutes)}</strong>
              <span className="cal-muted">{t("calendar.insights.shareOfWork", { percent: data.meetingSharePercent })}</span>
            </div>
            <div className="cal-kpi">
              <span className="cal-muted">{t("calendar.insights.busiestDay")}</span>
              <strong>{data.busiestDay ? data.busiestDay.date : "—"}</strong>
              <span className="cal-muted">{data.busiestDay ? formatHours(data.busiestDay.meetingMinutes) : t("calendar.insights.noMeetings")}</span>
            </div>
            {data.target && (
              <div className="cal-kpi">
                <span className="cal-muted">{t("calendar.insights.targetStatus")}</span>
                <strong>{t(`calendar.insights.status.${data.target.status}`)}</strong>
                <span className="cal-muted">{t("calendar.insights.actualVsTarget", { actual: data.target.actualWeeklyHours, target: data.target.weeklyHours })}</span>
              </div>
            )}
          </div>

          <section aria-label={t("calendar.insights.breakdown")}>
            <h3>{t("calendar.insights.breakdown")}</h3>
            <div className="cal-insights-bar" role="img" aria-label={t("calendar.insights.breakdown")}>
              <span className="cal-seg-1on1" style={{ width: `${(data.breakdown.oneOnOneMinutes / totalCategory) * 100}%` }}/>
              <span className="cal-seg-group" style={{ width: `${(data.breakdown.groupMeetingMinutes / totalCategory) * 100}%` }}/>
              <span className="cal-seg-focus" style={{ width: `${(data.breakdown.focusTimeMinutes / totalCategory) * 100}%` }}/>
              <span className="cal-seg-solo" style={{ width: `${(data.breakdown.soloMinutes / totalCategory) * 100}%` }}/>
              <span className="cal-seg-ooo" style={{ width: `${(data.breakdown.outOfOfficeMinutes / totalCategory) * 100}%` }}/>
            </div>
            <ul className="cal-insights-legend">
              <li><span className="cal-dot cal-seg-1on1"/> {t("calendar.insights.oneOnOne")}: <strong>{formatHours(data.breakdown.oneOnOneMinutes)}</strong></li>
              <li><span className="cal-dot cal-seg-group"/> {t("calendar.insights.groupMeetings")}: <strong>{formatHours(data.breakdown.groupMeetingMinutes)}</strong></li>
              <li><span className="cal-dot cal-seg-focus"/> {t("calendar.insights.focusTime")}: <strong>{formatHours(data.breakdown.focusTimeMinutes)}</strong></li>
              <li><span className="cal-dot cal-seg-solo"/> {t("calendar.insights.soloTime")}: <strong>{formatHours(data.breakdown.soloMinutes)}</strong></li>
              <li><span className="cal-dot cal-seg-ooo"/> {t("calendar.insights.outOfOffice")}: <strong>{formatHours(data.breakdown.outOfOfficeMinutes)}</strong></li>
            </ul>
          </section>

          <section aria-label={t("calendar.insights.topCollaborators")}>
            <h3>{t("calendar.insights.topCollaborators")}</h3>
            {data.topCollaborators.length === 0 ? (
              <p className="cal-muted">{t("calendar.insights.noCollaborators")}</p>
            ) : (
              <ul className="cal-collab-list">
                {data.topCollaborators.map((person) => (
                  <li key={person.id}>
                    <span><PersonChip id={person.id} name={person.name} size={22}/></span>
                    <span className="cal-muted">{formatHours(person.minutes)} · {t("calendar.insights.meetingCount", { count: person.eventCount })}</span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      )}
    </div>
    <div className="cal-dialog-actions">
      <button type="button" className="cal-text-button" onClick={onClose}>{t("calendar.done")}</button>
    </div>
  </Modal>;
}
