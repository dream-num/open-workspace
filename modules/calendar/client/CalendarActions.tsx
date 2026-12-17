import { EVENT_RESOURCE_TYPE } from "@open-workspace/calendar-contracts/event";
import { useEffect, useState } from "react";
import { Button } from "@open-workspace/client-core/ui/Button";
import { useT } from "@open-workspace/client-core/i18n";
import { useSession } from "@open-workspace/client-core/account";
import type { NotificationView } from "@open-workspace/core/notification";
import { safeAttentionHref } from "@open-workspace/core/attention";
import { calendarApi, type EventView, type Response } from "./api";

export default function CalendarActions({ entry, onRead }: { entry: NotificationView; onRead(): void }) {
  const t = useT();
  const me = useSession()?.principal?.user.id;
  const [event, setEvent] = useState<EventView>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const id = entry.resource?.type === EVENT_RESOURCE_TYPE ? entry.resource.id : undefined;
  useEffect(() => {
    if (!id) return;
    let live = true;
    void calendarApi.event(id).then(item => { if (live) setEvent(item); }, () => setEvent(undefined));
    return () => { live = false; };
  }, [id]);
  if (!id || !event || event.hidden) return null;
  async function respond(response: Response) {
    if (!id || busy) return;
    setBusy(true);
    setFailed(false);
    try {
      await calendarApi.respond({ event: id, response });
      setEvent(await calendarApi.event(id));
      onRead();
    } catch { setFailed(true); }
    finally { setBusy(false); }
  }
  const join = safeAttentionHref(event.conferenceUrl);
  const answer = event.responses?.find(item => item.person === me && !item.recurrenceId)?.response;
  // A recurring invitation needs Calendar's occurrence/series dialog.
  return <div className="nt-stream-actions">
    {event.invited && !event.recurrence && entry.category === "invitation" &&
      ([
        ["accepted", t("calendar.feed.accepted")],
        ["tentative", t("calendar.feed.tentative")],
        ["declined", t("calendar.feed.declined")],
      ] as const).map(([choice, label]) =>
        <Button size="sm" key={choice} active={answer === choice} aria-pressed={answer === choice}
          disabled={busy || answer === choice} onClick={() => void respond(choice)}>{label}</Button>)}
    {join && <Button size="sm" variant="tonal" href={join} onClick={onRead} target="_blank" rel="noopener noreferrer">{t("calendar.feed.join")}</Button>}
    {failed && <p role="alert">{t("calendar.feed.error")}</p>}
  </div>;
}
