import { DEFAULT_NOTIFICATION_PAUSE_MINUTES } from "@open-workspace/chat-contracts";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayNumber, displayTimeZone } from "@open-workspace/client-core/localization";
import { errorText } from "@open-workspace/client-core/shell";
import { ChevronRight, Moon } from "@open-workspace/client-core/ui/icons";
import { createTimeService, epochMilliseconds } from "@open-workspace/intl/time";
import { useEffect, useId, useReducer, useState, type FormEvent } from "react";
import { chatApi } from "./api";
import { Dialog } from "./Dialogs";
import { notificationResumeTime } from "./useNotificationPause";

const time = createTimeService();
const minute = 60_000;

function customDeadline(end: string, zone: string) {
  try {
    const result = time.resolve(end, zone);
    return result.kind === "exact" ? epochMilliseconds(result.instant) : undefined;
  } catch {
    // An incomplete date or a zone offset beyond the supported instant range has no deadline.
    return undefined;
  }
}

// Only the open menu or dialog needs minute ticks. Chat itself listens for the actual expiry.
function useMinuteClock() {
  const [, tick] = useReducer(value => value + 1, 0);
  useEffect(() => {
    const timer = window.setInterval(tick, minute);
    window.addEventListener("focus", tick);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", tick); };
  }, []);
  return Date.now();
}

function Remaining({ until }: { until: number }) {
  const t = useT();
  const now = useMinuteClock();
  const total = Math.ceil((until - now) / minute);
  if (total <= 0) return null;
  const hours = displayNumber(Math.floor(total / 60));
  const minutes = displayNumber(total % 60);
  if (total < 60) return t("chat.quiet.minutesLeft", { minutes });
  if (total % 60 === 0) return t("chat.quiet.hoursLeft", { hours });
  return t("chat.quiet.hoursMinutesLeft", { hours, minutes });
}

export function DoNotDisturbEntry({ until, onOpen }: { until: number | null; onOpen(): void }) {
  const t = useT();
  return <div className="account-card ch-quiet-menu">
    <button type="button" className="account-row" aria-haspopup="dialog" onClick={onOpen}>
      <Moon size={18} filled={!!until}/>
      <span className="account-row-label">{t(until ? "chat.doNotDisturbOn" : "chat.doNotDisturb")}</span>
      {until && <small><Remaining until={until}/></small>}
      <ChevronRight size={16} className="account-chevron"/>
    </button>
  </div>;
}

export function DoNotDisturbDialog({ until, durations = DEFAULT_NOTIFICATION_PAUSE_MINUTES, onClose, onSaved }: {
  until: number | null;
  durations?: readonly number[];
  onClose(): void;
  onSaved(until: number | null): void;
}) {
  const t = useT();
  const locale = useLocale();
  const zone = displayTimeZone();
  const now = useMinuteClock();
  const group = useId();
  const [duration, setDuration] = useState<number | "custom" | undefined>(until ? undefined : durations[0]);
  const [end, setEnd] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const resumeTime = (at: number) => notificationResumeTime(at, locale, now);

  async function save(pausedUntil: number | null) {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      const answer = await chatApi.preference({ pausedUntil });
      onSaved(answer.pausedUntil);
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (duration === undefined) return;
    const now = Date.now();
    const deadline = duration === "custom" ? customDeadline(end, zone) : now + duration * minute;
    if (deadline === undefined || deadline <= now) {
      setError(t("chat.quiet.invalid"));
      return;
    }
    void save(deadline);
  }

  return <Dialog className="ch-quiet-dialog" title={<><Moon size={24} filled={!!until}/>{t("chat.doNotDisturb")}</>} onClose={onClose}>
    <p>{until ? t("chat.quiet.active", { time: resumeTime(until) }) : t("chat.quiet.hint")}</p>
    <form onSubmit={submit} noValidate onChange={() => setError("")}>
      <fieldset disabled={busy} aria-label={t("chat.doNotDisturb")}>
        {durations.map(value => {
          const label = value % 60 === 0 ? t("chat.pauseDurationHours", { count: value / 60 }) : t("chat.pauseMinutes", { count: value });
          return <label key={value} className="ch-quiet-option">
            <input type="radio" name={group} checked={duration === value} onChange={() => setDuration(value)}/>
            <span>{label}</span>
            <small>{t("chat.quiet.until", { time: resumeTime(now + value * minute) })}</small>
          </label>;
        })}
        <label className="ch-quiet-option">
          <input type="radio" name={group} checked={duration === "custom"} onChange={() => setDuration("custom")}/>
          <span>{t("chat.quiet.custom")}</span>
        </label>
        {duration === "custom" && <label className="ch-quiet-end">
          {t("chat.quiet.end", { zone })}
          <input type="datetime-local" value={end} onChange={event => setEnd(event.target.value)}/>
        </label>}
      </fieldset>
      {error && <p role="alert" className="ch-error">{error}</p>}
      <div className="dialog-actions">
        {until && <button type="button" className="text-button ch-quiet-resume" disabled={busy} onClick={() => void save(null)}>{t("chat.resumeNotifications")}</button>}
        <button type="button" className="text-button" disabled={busy} onClick={onClose}>{t("chat.cancel")}</button>
        <button type="submit" className="text-button primary" disabled={busy || duration === undefined}>{t(until ? "chat.quiet.update" : "chat.quiet.start")}</button>
      </div>
    </form>
  </Dialog>;
}
