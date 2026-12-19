import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useRef, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowUp, ChevronRight, MessagesSquare } from "@open-workspace/client-core/ui/icons";
import { conversationRoute } from "@open-workspace/core/navigation";
import type { ProjectItem } from "./project-sources";

interface Message {
  id: string;
  text: string;
  sentAt: number;
  sender: { id: string; name: string; picture?: string; kind: string };
  removed?: unknown;
  expiresAt?: number;
  ephemeral?: unknown;
  unavailable?: boolean;
  notice?: unknown;
}

export function ProjectChat({ room, workspace, active, restricted, manage }: {
  room?: ProjectItem; workspace: string; active: boolean; restricted: boolean; manage?(): void;
}) {
  const t = useT();
  const locale = useLocale();
  const me = useSession()?.principal?.user.id;
  const conversation = room?.id;
  const [messages, setMessages] = useState<Message[] | null>();
  const [revision, setRevision] = useState(0);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const retry = useRef<{ text: string; id: string } | undefined>(undefined);
  function refresh() { setRevision(value => value + 1); }
  useLiveEvents(conversation ? ["chat.*"] : [], event => {
    const data = event.data as { conversation?: string };
    if (data?.conversation === conversation || event.type.endsWith(".policy.changed")) refresh();
  }, reason => { if (reason !== "subscribed") refresh(); });
  useEffect(() => {
    if (!conversation) return;
    const controller = new AbortController();
    const { signal } = controller;
    // Re-read as the viewer. Never persist a timeline in the project or acknowledge reads here.
    void callCapability<{ messages: Message[] }>("chat.message.list", { conversation, limit: 12, deferCards: true }, { signal })
      .then(page => {
        if (!signal.aborted) setMessages(page.messages.filter(message => !message.removed && !message.unavailable &&
          !message.notice && !message.ephemeral && message.expiresAt === undefined).slice(-4));
      }, () => { if (!signal.aborted) setMessages(null); });
    return () => controller.abort();
  }, [conversation, revision, room]);
  if (!room?.space && !manage && !restricted) return null;
  if (!room?.space) return <section className="po-card po-chat">
    <div className="po-heading"><h2>{t("projects.summary.chat")}</h2></div>
    <p>{t(restricted ? "projects.panel.unavailable" : "projects.summary.chatEmpty")}</p>
    {manage && <button type="button" className="po-line" onClick={manage}><MessagesSquare size={18}/>{t("projects.panel.add.conversation")}<ChevronRight size={16}/></button>}
  </section>;

  async function send() {
    const text = draft.trim();
    if (!text || !conversation || !me || sending) return;
    if (retry.current?.text !== text) retry.current = { text, id: "m-" + crypto.randomUUID() };
    setSending(true);
    setError("");
    try {
      await callCapability("chat.message.send", { conversation, ...retry.current, expectedWorkspace: workspace, expectedUser: me });
      retry.current = undefined;
      setDraft("");
      refresh();
    } catch (reason) { setError(errorText(reason)); }
    finally { setSending(false); }
  }

  const label = t("projects.summary.reply", { name: room.title });
  return <section className="po-card po-chat" aria-label={t("projects.summary.chat")}>
    <div className="po-heading">
      <h2><a href={room.href}><bdi>{room.title}</bdi><ChevronRight size={16}/></a></h2>
      <span className="po-chat-people">{room.space.people.slice(0, 4).map(person =>
        <PersonChip key={person.id} id={person.id} name={person.name} picture={person.picture} size={26} avatarOnly defer/>)}</span>
    </div>
    {!messages ? messages === null ? <p role="status">{t("projects.panel.unavailable")}</p> : <LoadingBar label={t("projects.loading")}/>
      : !messages.length ? <p>{t("projects.summary.noMessages")}</p>
      : messages.map(message => {
        const mine = message.sender.id === me && message.sender.kind === "person";
        return <div key={message.id} className={"po-message" + (mine ? " po-mine" : "")}>
          <div><small><PersonChip id={message.sender.kind === "person" ? message.sender.id : undefined}
            name={message.sender.name} picture={message.sender.picture} size={24} defer/> · {formatWhen(message.sentAt, locale)}</small>
            <a dir="auto" href={"#" + conversationRoute(room.id, undefined, message.id)}>{message.text || t("projects.summary.inChat")}</a></div>
        </div>;
      })}
    {active && me && room.space.mayPost && messages && <form onSubmit={event => { event.preventDefault(); void send(); }}>
      <input aria-label={label} placeholder={label} value={draft} maxLength={4096} disabled={sending} onChange={event => setDraft(event.target.value)}/>
      <button type="submit" aria-label={t("projects.summary.send")} disabled={!draft.trim() || sending}><ArrowUp size={16}/></button>
    </form>}
    {error && <p role="alert">{error}</p>}
  </section>;
}
