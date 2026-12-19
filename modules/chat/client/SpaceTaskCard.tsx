import type { ChatMessage, ChatPerson, SpaceTodoBoardItem } from "@open-workspace/chat-contracts";
import { ResourceCard } from "@open-workspace/client-core/ResourceCard";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { Check, CircleCheck, Clock3, X } from "@open-workspace/client-core/ui/icons";
import type { ResolvedCard } from "@open-workspace/core/resource-links";
import { spaceTodoListId } from "@open-workspace/core/space-todos";
import { useEffect, useRef, useState } from "react";
import { chatApi } from "./api";
import { MessageText } from "./Text";

export function SpaceTaskCard({ card, message, people, me }: {
  card: ResolvedCard; message: ChatMessage; people: Map<string, ChatPerson>; me: string;
}) {
  const t = useT();
  const locale = useLocale();
  const [live, setLive] = useState(card);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const generation = useRef(0);
  useEffect(() => { generation.current++; setLive(card); setUnavailable(false); }, [card]);

  // Resolve for this reader again when the task changes, including a private hand-off becoming public.
  async function refresh() {
    const request = ++generation.current;
    const fresh = await chatApi.message(message.conversation, message.id).catch(() => undefined);
    if (request !== generation.current) return;
    const updated = fresh?.links?.find(link => link.ref.id === card.ref.id && link.ref.type === card.ref.type);
    setUnavailable(!updated);
    if (updated) setLive(updated);
  }
  useLiveEvents(["todos.item.*"], event => {
    if ((event.data as { item?: string }).item === card.ref.id) void refresh();
  }, refresh);

  const mention = <MessageText text={message.text} mentions={message.mentions} everyone={false} people={people} me={me}/>;
  if (unavailable) return <ResourceCard card={live} error onRetry={refresh}/>;
  if (live.state !== "ok" || live.kind !== "task" || !live.url || live.details?.listId !== spaceTodoListId(message.conversation)
    || typeof live.details.version !== "number") {
    return <div className="ch-rc-wrap">{mention}<ResourceCard card={live}/></div>;
  }
  const { state, following, canConfirm, version, assignedTo } = live.details;
  const due = live.details.due as SpaceTodoBoardItem["due"];
  const assignee = typeof assignedTo === "string" ? assignedTo : live.owner.id;
  const assigneeName = people.get(assignee)?.name ?? (assignee === live.owner.id ? live.owner.name : assignee);
  const waiting = state === "pending";
  const mine = !waiting && (live.owner.isCaller || following === true);
  const canAdd = waiting ? canConfirm === true : !mine && live.details.canFollow === true;
  const id = live.ref.id;
  async function change() {
    setBusy(true);
    setError(false);
    try {
      if (canConfirm === true) await chatApi.confirmTodo(id, version, message.id);
      else await chatApi.followTodo(id, !following, message.id);
    } catch {
      setError(true);
    } finally {
      await refresh();
      setBusy(false);
    }
  }

  return <section className="ch-card ch-async-card ch-task-card" aria-label={t("chat.tasks.card", { title: live.name })} data-todo={id}>
    <header className="ch-async-head">
      <CircleCheck size={20} aria-hidden/>
      <div className="ch-async-title">
        <strong>{live.name}</strong>
        <div className="ch-task-meta">
          {mention}
          {assignee !== message.mentions[0].ref.id && <span>
            {t("chat.tasks.assignee")} <PersonChip id={assignee} name={assigneeName} picture={people.get(assignee)?.picture} size={16} defer/>
          </span>}
          {due && <time dateTime={due.date} className="ch-task-due">
            <Clock3 size={16} aria-hidden/>
            {new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: "UTC" }).format(Date.parse(due.date))}
            {due.time && <span>{due.time} {due.timeZone}</span>}
          </time>}
        </div>
      </div>
      <span className="ch-chip">{t(waiting ? "chat.tasks.awaiting" : state === "done" ? "chat.tasks.done" : "chat.tasks.openBadge")}</span>
    </header>
    {canConfirm === true && <small className="ch-note">{t("chat.tasks.acceptHint")}</small>}
    {error && <p role="alert" className="ch-error">{t("chat.tasks.cardError")}</p>}
    <footer className="ch-async-foot">
      <Button href={live.url} size="sm">{t("chat.task.open")}</Button>
      {canAdd && <Button variant="filled" size="sm" disabled={busy} onClick={() => void change()}>{t("chat.tasks.addToMine")}</Button>}
      {mine && <div className="ch-async-actions">
        <Check size={16} aria-hidden/><span role="status">{t("chat.tasks.inMine")}</span>
        {!live.owner.isCaller && <IconButton size="sm" icon={X} label={t("chat.tasks.removeFromMine")} disabled={busy} onClick={() => void change()}/>}
      </div>}
    </footer>
  </section>;
}
