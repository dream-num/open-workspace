import { displayDate } from "@open-workspace/client-core/model";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { ResourceCardBodyProps } from "@open-workspace/client-core/resource-card-slot";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Video } from "@open-workspace/client-core/ui/icons";

export function ScheduleCard({ card, href, onOpen }: ResourceCardBodyProps) {
  const t = useT();
  const locale = useLocale();
  if (card.state !== "ok") return null;
  const details = card.details;
  const at = details?.start;
  return <>
    {typeof at === "number" && Number.isFinite(at) && <time className="ow-rc-activity" dateTime={new Date(at).toISOString()}>{displayDate(at, locale, { dateStyle: "medium", timeStyle: "short" })}</time>}
    <div className="ow-rc-actions">
      <Button variant="tonal" icon={Video} href={href} onClick={onOpen}>{t("meet.home.join")}</Button>
    </div>
  </>;
}
