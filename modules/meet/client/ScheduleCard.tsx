import { useLocale, useT } from "@open-workspace/client-core/i18n";
import type { ResourceCardBodyProps } from "@open-workspace/client-core/resource-card-slot";
import { MaterialButton } from "@open-workspace/client-core/ui/MaterialButton";
import { Video } from "@open-workspace/client-core/ui/icons";

export function ScheduleCard({ card, href, onOpen }: ResourceCardBodyProps) {
  const t = useT();
  const locale = useLocale();
  if (card.state !== "ok") return null;
  const details = card.details;
  const at = details?.start;
  const options: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" };
  return <>
    {typeof at === "number" && Number.isFinite(at) && <time className="ow-rc-activity" dateTime={new Date(at).toISOString()}>{new Intl.DateTimeFormat(locale, options).format(at)}</time>}
    <div className="ow-rc-actions">
      <MaterialButton variant="filled-tonal" icon={Video} href={href} onClick={onOpen}>{t("meet.home.join")}</MaterialButton>
    </div>
  </>;
}
