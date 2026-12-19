import { useEffect, useState } from "react";
import type { CommonConversations } from "@open-workspace/chat-contracts";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { UserText } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { conversationRoute } from "@open-workspace/core/navigation";
import type { DirectoryCard } from "@open-workspace/core/people";
import { ConversationAvatar } from "./GroupAvatar";

export default function CommonChats({ card }: { card: DirectoryCard }) {
  const t = useT();
  const [page, setPage] = useState<CommonConversations>();
  const [after, setAfter] = useState<CommonConversations["next"]>();
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setStatus("loading");
    void callCapability<CommonConversations>("chat.conversation.common", { user: card.id, after }, { signal }).then(result => {
      if (signal.aborted) return;
      setPage(previous => after && previous ? { ...result, items: [...previous.items, ...result.items] } : result);
      setStatus("ready");
    }, () => { if (!signal.aborted) setStatus("error"); });
    return () => controller.abort();
  }, [card.id, after, attempt]);

  return <>
    {page?.items.map(room => <a className="pc-item" key={room.id} href={`#${conversationRoute(room.id)}`}>
      <ConversationAvatar conversation={room} size={32}/>
      <UserText>{room.name || t("chat.adminGroup")}</UserText>
    </a>)}
    {status === "loading" && <LoadingBar label={t("chat.loading")}/>}
    {status === "error" && <>
      <span role="alert" className="pc-line">{t("chat.common.error")}</span>
      <Button size="sm" className="pc-link" onClick={() => setAttempt(value => value + 1)}>{t("chat.retry")}</Button>
    </>}
    {status === "ready" && !page?.items.length && <span className="pc-line">{t("chat.common.empty")}</span>}
    {status === "ready" && page?.next && <Button size="sm" className="pc-link" onClick={() => setAfter(page.next)}>{t("chat.common.more")}</Button>}
  </>;
}
