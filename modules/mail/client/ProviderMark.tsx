import { artworkIcon } from "@open-workspace/client-core/ui/symbol";
import { MAIL_BRAND_IDS, type MailBrandId } from "./provider-brands";
import sprite from "./provider-marks.svg?no-inline";

const marks = new Map(MAIL_BRAND_IDS.map((id) => [id, artworkIcon(sprite, `mail-${id}`)]));

/** Renders a local open-source brand mark for a well-known email provider (zero external CDN requests). */
export function MailProviderMark({
  brand,
  size = 20,
  className = "",
}: {
  brand?: MailBrandId;
  size?: number;
  className?: string;
}) {
  const Mark = brand ? marks.get(brand) : undefined;
  return Mark ? <Mark className={className ? `ml-provider-mark ${className}` : "ml-provider-mark"} size={size}/> : null;
}
