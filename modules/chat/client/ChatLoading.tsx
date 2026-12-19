import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";

export function ChatLoading() {
  const t = useT();
  return <LoadingBar placement="list" label={t("chat.loading")}/>;
}
