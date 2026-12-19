import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { fileAsNow } from "@open-workspace/client-core/storage";
import { FileText, Lock, Mail, MessageSquare, Users, Video } from "@open-workspace/client-core/ui/icons";
import { spaceIdOfTodoList } from "@open-workspace/core/space-todos";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { useEffect, useRef, useState } from "react";
import { MAILBOX_SOURCE_TYPE, sourceLink, type Todo } from "./todos";

type Source = NonNullable<Todo["source"]>;
type Label = { name?: string; group?: boolean };

/** Ask as the current reader. Never put another app's title in the saved task. */
async function readLabel(type: string, id: string, message: string | undefined, me: string, locale: string): Promise<Label | null> {
  if (type === FILE_RESOURCE) {
    const file = await fileAsNow(id);
    return file && { name: file.name };
  }
  if (type === MAILBOX_SOURCE_TYPE && message) {
    const thread = await callCapability<{ messages: { id: string; subject: string }[] }>("mail.thread.get", { mailbox: id, message });
    const original = thread.messages.find(entry => entry.id === message);
    return original ? { name: original.subject } : null;
  }
  if (type === "chat.conversation") {
    const chat = await callCapability<{ kind: string; name: string; people: { id: string; name: string; state?: string }[] }>(
      "chat.conversation.get", { conversation: id, omitPreview: true });
    const people = chat.people.filter(person => (chat.kind === "self" || person.id !== me) && person.state !== "erased");
    return { name: chat.name || new Intl.ListFormat(locale, { type: "unit" }).format(people.map(person => person.name)),
      group: chat.kind === "space" || chat.kind === "group" };
  }
  return {};
}

function Unavailable({ elsewhere = false }: { elsewhere?: boolean }) {
  const t = useT();
  return <span className="cal-source cal-source-muted"><Lock size={16} aria-hidden/>
    <span>{t(elsewhere ? "calendar.tasks.sourceElsewhere" : "calendar.tasks.sourceUnavailable")}</span></span>;
}

function SourceChip({ source, href, spaceName, me, detail }: {
  source: Source; href: string; spaceName?: string; me: string; detail?: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const link = useRef<HTMLAnchorElement>(null);
  const [label, setLabel] = useState<Label | null>({});
  const { type, id, anchor } = source;
  const message = anchor?.kind === "message" ? anchor.id : undefined;
  useEffect(() => {
    if (!link.current || spaceName || !id || type === "minutes.summary") return;
    // Long boards can contain hundreds of messages. Only open metadata for visible rows.
    let active = true;
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      void readLabel(type, id, message, me, locale).then(value => {
        if (active) setLabel(value);
      }, error => {
        if (active && error instanceof CapabilityRefusal && (error.code === "not_found" || error.code === "forbidden")) setLabel(null);
      });
    });
    observer.observe(link.current);
    return () => { active = false; observer.disconnect(); };
  }, [type, id, message, me, locale, spaceName]);

  if (!label) return <Unavailable/>;
  const chat = type === "chat.conversation";
  const mail = type === MAILBOX_SOURCE_TYPE;
  const file = type === FILE_RESOURCE;
  const Icon = chat ? (spaceName || label.group ? Users : MessageSquare) : mail ? Mail : file ? FileText : Video;
  const kind = t(chat ? "calendar.tasks.chatSource" : mail ? "calendar.tasks.mailSource" : file ? "calendar.tasks.fileSource" : "calendar.tasks.minutesSource");
  const name = spaceName || label.name || (mail && !message ? id : undefined) || kind;
  return <a ref={link} href={href} draggable={false} className="cal-source" data-source={type} title={name}
    aria-label={detail ? t("calendar.tasks.openNamedSource", { name }) : name} aria-description={kind}>
    <Icon size={16} aria-hidden/><span dir="auto">{name}</span>
  </a>;
}

export function TodoSourceLink({ todo, spaceName, me, detail }: { todo: Todo; spaceName?: string; me: string; detail?: boolean }) {
  const space = spaceIdOfTodoList(todo.list);
  const source = todo.source ?? (space ? { type: "chat.conversation", id: space, available: true } : undefined);
  if (!source) return null;
  const href = sourceLink(source);
  if (!href) return <Unavailable elsewhere={source.available}/>;
  return <SourceChip key={href} source={source} href={href} me={me} detail={detail}
    spaceName={source.type === "chat.conversation" && space === source.id ? spaceName : undefined}/>;
}
