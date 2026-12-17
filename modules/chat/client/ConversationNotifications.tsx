import { DEFAULT_NOTIFICATION_PAUSE_MINUTES, notifyLevels, type ConversationView } from "@open-workspace/chat-contracts";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Bell, BellOff, Clock3 } from "@open-workspace/client-core/ui/icons";
import { useId, useState } from "react";
import { chatApi } from "./api";
import { notificationResumeTime, useNotificationPause } from "./useNotificationPause";

type Changes = Partial<Pick<ConversationView, "notify" | "muted" | "conversationPausedUntil">>;

/** Pausing and ignoring both preserve the delivery level. Only the conversation menus offer timed pauses. */
export function ConversationNotifications({ conversation, onSaved, menu, durations = DEFAULT_NOTIFICATION_PAUSE_MINUTES }: {
  menu?: boolean;
  durations?: readonly number[];
  conversation: ConversationView;
  onSaved(changes: Changes): void;
}) {
  const t = useT();
  const locale = useLocale();
  const group = useId();
  const [pending, setPending] = useState<Changes>();
  const [error, setError] = useState("");
  const { muted, notify, conversationPausedUntil: until } = { ...conversation, ...pending };
  const direct = conversation.kind === "direct" || conversation.kind === "ephemeral";
  // Older clients can store either enabled level for a direct chat. Both deliver every message.
  const levels = direct ? (["all", "none"] as const) : notifyLevels;
  const selected = direct && notify === "default" ? "all" : notify;
  const ignoreLabel = t(muted ? "chat.sections.unmute" : "chat.sections.mute");
  const paused = useNotificationPause(until);
  const resumeTime = paused && until && !muted ? notificationResumeTime(until, locale) : undefined;

  async function save(changes: Changes) {
    if (pending) return;
    setPending(changes);
    setError("");
    try {
      await chatApi.preference({
        conversation: conversation.id,
        ...changes,
        conversationPausedUntil: "conversationPausedUntil" in changes ? changes.conversationPausedUntil ?? null : undefined,
      });
      onSaved(changes);
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setPending(undefined);
    }
  }

  const settings = <div className="ch-notify" role="group" aria-label={t("chat.notifications")} aria-busy={!!pending}>
    <div className="ch-notify-line">
      {!menu && <><Bell size={18}/><span>{t("chat.notificationsShortcut")}</span></>}
      <div className="ch-notify-levels" role="radiogroup" aria-label={t("chat.notificationsShortcut")}>
        {levels.map(value =>
          <label key={value} title={t(`chat.notify.${value}Means`)}>
            <input type="radio" name={group} value={value} disabled={muted || !!pending} checked={selected === value} aria-description={t(`chat.notify.${value}Means`)}
              onChange={() => void save({ notify: value })}/>
            <span>{direct && value === "all" ? t("chat.notify.on") : t(`chat.notify.${value}`)}</span>
          </label>)}
      </div>
    </div>
    <small aria-live="polite">{muted ? t("chat.notify.ignoredHint") : t(`chat.notify.${selected}Means`)}</small>
    {resumeTime && !menu ? <div className="ch-notify-line ch-notify-pause">
      <Clock3 size={18}/>
      <span role="status">{t("chat.pausedThrough", { time: resumeTime })}</span>
      <button type="button" disabled={!!pending} onClick={event => {
        event.stopPropagation();
        void save({ conversationPausedUntil: undefined });
      }}>{t("chat.resumeNotifications")}</button>
    </div> : <button type="button" className="ch-notify-mute" aria-label={ignoreLabel} aria-description={muted ? undefined : t("chat.notify.ignoreHint")} disabled={!!pending} onClick={event => {
      event.stopPropagation();
      void save({ muted: !muted, conversationPausedUntil: undefined });
    }}>
      <BellOff size={18}/>
      <span>{ignoreLabel}
        {!muted && <small>{t("chat.notify.ignoreHint")}</small>}
      </span>
    </button>}
    {!menu && error && <p className="ch-error" role="alert">{error}</p>}
  </div>;
  if (!menu) return settings;
  return <>
    {resumeTime ? <Button icon={Bell} disabled={!!pending} onClick={event => {
      event.stopPropagation();
      void save({ conversationPausedUntil: undefined });
    }}><span>{t("chat.resumeNotifications")}<small>{t("chat.pausedThrough", { time: resumeTime })}</small></span></Button>
      : !muted && durations.length > 0 && <details>
        <summary><BellOff size={20}/><span>{t("chat.mute")}<small>{t("chat.pauseNotifications")}</small></span></summary>
        {durations.map(minutes => <Button key={minutes} disabled={!!pending} onClick={event => {
          event.stopPropagation();
          void save({ conversationPausedUntil: Date.now() + minutes * 60_000 });
        }}>{minutes % 60 === 0 ? t("chat.pauseDurationHours", { count: minutes / 60 }) : t("chat.pauseMinutes", { count: minutes })}</Button>)}
      </details>}
    <details>
      <summary><Bell size={20}/><span>{t("chat.notificationsShortcut")}
        <small>{muted ? t("chat.notify.ignored") : t(`chat.notify.${selected}`)}</small></span></summary>
      {settings}
    </details>
    {error && <p className="ch-error" role="alert">{error}</p>}
  </>;
}
