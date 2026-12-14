import { displayDate } from "@open-workspace/client-core/model";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { ResourceCardBodyProps } from "@open-workspace/client-core/resource-card-slot";
import { Button } from "@open-workspace/client-core/ui/Button";
import { CalendarDays } from "@open-workspace/client-core/ui/icons";
import { MeetingAttachment } from "./MeetingAttachment";

export function ScheduleCard({ card, href, onOpen }: ResourceCardBodyProps) {
  const t = useT();
  const locale = useLocale();
  if (card.state !== "ok") return null;
  const details = card.details;
  const at = details?.firstAt;
  const meetingId = details?.meetingId;
  return <>
    {typeof at === "number" && Number.isFinite(at) && <time className="ow-rc-activity" dateTime={new Date(at).toISOString()}>{details?.allDay ? new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(at) : displayDate(at, locale, { dateStyle: "medium", timeStyle: "short" })}</time>}
    <div className="ow-rc-actions">
      <Button variant="outlined" icon={CalendarDays} href={href} onClick={onOpen}>{t("calendar.card.open")}</Button>
      {typeof meetingId === "string" && <MeetingAttachment id={meetingId} compact/>}
    </div>
  </>;
}
