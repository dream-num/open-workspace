import { useT } from "@open-workspace/client-core/i18n";
import { ProgressActivity } from "@open-workspace/client-core/ui/icons";

export function ChatLoading() {
  const t = useT();
  return <div className="ch-wait" role="status">
    <ProgressActivity className="ch-spin" size={28} aria-hidden/>
    <span>{t("chat.loading")}</span>
  </div>;
}
