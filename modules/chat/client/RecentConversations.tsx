import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useState } from "react";
import { chatRoute, type ConversationView } from "@open-workspace/chat-contracts";
import { useSession } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { chatApi } from "./api";
import { nameOf } from "./conversation-name";
import { ConversationAvatar } from "./GroupAvatar";

const LIMIT = 3;

export default function RecentConversations() {
  const t = useT();
  const who = useSession();
  const me = who?.principal?.user.id;
  const workspace = who?.principal?.workspace?.id;
  const [recent, setRecent] = useState<{ direct: ConversationView[]; groups: ConversationView[] }>();
  const [error, setError] = useState(false);

  useEffect(() => {
    if (!me || !workspace) return;
    let live = true;
    setRecent(undefined);
    setError(false);
    // A busy space must not push every one-to-one conversation out of the preview.
    void Promise.all([
      chatApi.conversations({ kind: "direct", limit: LIMIT }),
      chatApi.conversations({ kind: "group", limit: LIMIT }),
      chatApi.conversations({ kind: "space", limit: LIMIT }),
    ]).then(([direct, groups, spaces]) => {
      if (live) setRecent({
        direct,
        groups: groups.concat(spaces).sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, LIMIT),
      });
    }, () => { if (live) setError(true); });
    return () => { live = false; };
  }, [me, workspace]);

  if (error) return <p role="alert">{t("chat.recent.failed")}</p>;
  if (!recent || !me) return <LoadingBar label={t("chat.loading")}/>;
  const { direct, groups } = recent;
  if (!direct.length && !groups.length) return <p>{t("chat.recent.empty")}</p>;

  const shortcut = (chat: ConversationView) => {
    const title = nameOf(chat, me, t);
    const peer = chat.kind === "direct" && chat.people.find(person => person.id !== me);
    return <a key={chat.id} href={"#" + chatRoute({ conversation: chat.id })} title={title}>
      {peer ? <PersonChip id={peer.id} name={peer.name} picture={peer.picture} size={24} avatarOnly defer embedded/> : <ConversationAvatar conversation={chat} size={24}/>}
      <span>{title}</span>{chat.unread > 0 && <strong>{chat.unread}</strong>}
    </a>;
  };
  return <>
    {direct.length > 0 && <><h3>{t("chat.directMessages")}</h3>{direct.map(shortcut)}</>}
    {groups.length > 0 && <><h3>{t("chat.recent.groups")}</h3>{groups.map(shortcut)}</>}
  </>;
}
