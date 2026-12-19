import { useCallback, useEffect, useId, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { X } from "@open-workspace/client-core/ui/icons";
import { calendarApi, type CalendarView } from "./api";

export function DiscoverCalendarsDialog({ onClose, onChanged }: {
  onClose: () => void;
  onChanged: () => void;
}) {
  const t = useT();
  const heading = useId();
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<CalendarView[]>([]);
  const [loading, setLoading] = useState(true);
  const [problem, setProblem] = useState<string>();

  const load = useCallback(async (q: string) => {
    setLoading(true);
    setProblem(undefined);
    try {
      setItems(await calendarApi.discoverCalendars(q.trim() ? { query: q.trim() } : {}));
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(query); }, [load, query]);

  const toggleSub = async (cal: CalendarView) => {
    setProblem(undefined);
    try {
      if (cal.subscribed) await calendarApi.unsubscribeCalendar(cal.id);
      else await calendarApi.subscribeCalendar(cal.id);
      await load(query);
      onChanged();
    } catch (failure) {
      setProblem(failure instanceof Error ? failure.message : String(failure));
    }
  };

  return <Modal className="cal-bp34-modal" labelledBy={heading} onClose={onClose}>
    <header className="cal-bp34-head">
      <h2 id={heading}>{t("calendar.team.browseTitle")}</h2>
      <button type="button" className="cal-round" aria-label={t("calendar.close")} onClick={onClose}><X size={20}/></button>
    </header>
    <div className="cal-bp34-body">
      <input type="search" className="cal-search-input" aria-label={t("calendar.team.searchPlaceholder")} placeholder={t("calendar.team.searchPlaceholder")}
        value={query} onChange={(e) => setQuery(e.target.value)}/>
      {problem && <p className="cal-problem" role="alert">{problem}</p>}
      {loading ? <LoadingBar label={t("calendar.team.loading")}/> : items.length === 0 ? (
        <p className="cal-muted">{t("calendar.team.empty")}</p>
      ) : (
        <ul className="cal-discover-list" aria-label={t("calendar.team.browseTitle")}>
          {items.map((cal) => (
            <li key={cal.id} className="cal-discover-item">
              <div className="cal-discover-info">
                <div className="cal-discover-title">
                  <span className="cal-swatch-mini" style={{ background: cal.color }} aria-hidden/>
                  <strong>{cal.name}</strong>
                  {cal.kind === "team" && <span className="cal-pill">{t("calendar.team.badge")}</span>}
                </div>
                <span className="cal-muted">
                  {[cal.owner.name ?? cal.owner.id, t(`calendar.level.${cal.access}`)].join(" · ")}
                </span>
              </div>
              <button type="button" className={cal.subscribed ? "cal-text-button" : "cal-filled"} onClick={() => void toggleSub(cal)}>
                {cal.subscribed ? t("calendar.team.unsubscribe") : t("calendar.team.subscribe")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
    <div className="cal-dialog-actions">
      <button type="button" className="cal-text-button" onClick={onClose}>{t("calendar.done")}</button>
    </div>
  </Modal>;
}
