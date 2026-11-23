import { chatRoute, describeHistory, type ChatMessage, type ChatPerson, type ConversationView, type FileCard, type Notice } from "@open-workspace/chat-contracts";
import { routes } from "@open-workspace/core/api";
import { withReturn } from "@open-workspace/core/navigation";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { errorText, ProductIcon } from "@open-workspace/client-core/shell";
import { File, Link as LinkIcon, Lock, Pencil, Reply, SmilePlus, Trash2, Video } from "@open-workspace/client-core/ui/icons";
import { uploadIcon, viewerFor } from "@open-workspace/client-core/uploads";
import { useState, type ReactNode } from "react";
import { EmojiPicker } from "./Emoji";
import { MessageText } from "./Text";

/*
 * One message as Google Chat draws it: the picture and name of who wrote it, the time, the text, the files as cards,
 * reactions, and under a message of the main timeline its thread: how many replies, who replied, how many are unread
 * by this reader (CHAT-021). A removed message leaves "Message removed" so that its thread stays readable (CHAT-012).
 */

export function Avatar({ person, size = 32 }: { person: ChatPerson; size?: number }) {
  return person.picture ? <img className="ch-avatar" src={person.picture} alt="" width={size} height={size}/>
    : <span className="ch-avatar" style={{ width: size, height: size, fontSize: Math.round(size * .45) }} aria-hidden>{(person.name.trim()[0] ?? "?").toUpperCase()}</span>;
}

export function External() {
  const t = useT();
  return <span className="ch-chip external" title={t("chat.externalMeans")}>{t("chat.external")}</span>;
}

/** The way back from a file to the message that sent it (CHAT-043). */
export function fileLink(message: ChatMessage, file: string) {
  const route = chatRoute({ conversation: message.conversation, ...(message.thread ? { thread: message.thread } : {}), message: message.id });
  return `#${withReturn(`/file/${encodeURIComponent(file)}`, { route, label: message.thread ? "thread" : "conversation" })}`;
}

export function Card({ card, message }: { card: FileCard; message: ChatMessage }) {
  const t = useT();
  if (card.state !== "ok") {
    // A reader without access learns nothing of the file, not even its name (CHAT-040, CAT-15).
    const text = card.state === "restricted" ? t("chat.fileRestricted") : card.state === "trashed" ? t("chat.fileTrashed", { name: card.name ?? "" }) : t("chat.fileDeleted");
    return <div className={`ch-card ${card.state}`} role="group" aria-label={text}><Lock size={20}/><span>{text}</span></div>;
  }
  const upload = card.kind === "upload";
  const Icon = upload ? uploadIcon({ name: card.name ?? "", mediaType: card.mediaType }) : File;
  const image = upload && viewerFor({ name: card.name ?? "", mediaType: card.mediaType }) === "image";
  return <div className="ch-card" role="group" aria-label={t("chat.fileCard", { name: card.name ?? "" })}>
    {image && <a className="ch-preview" href={fileLink(message, card.id)}><img src={routes.fileContent(card.id)} alt={card.name} loading="lazy"/></a>}
    <a className="ch-card-row" href={fileLink(message, card.id)}>
      {upload ? <Icon size={20} className="ch-card-icon"/> : <ProductIcon kind={card.kind ?? ""} size={20}/>}
      <span className="ch-card-name">{card.name}</span>
      <span className="ch-card-open">{t("chat.open")}</span>
    </a>
  </div>;
}

export function MeetingCardView({ meeting, ready }: { meeting: NonNullable<ChatMessage["meeting"]>; ready: boolean }) {
  const t = useT();
  return <div className="ch-card meeting" role="group" aria-label={t("chat.meeting")}>
    <Video size={20}/><span className="ch-card-name">{meeting.title || t("chat.meeting")}</span>
    {meeting.link && ready ? <a className="ch-card-open" href={meeting.link} target={meeting.link.startsWith("#") ? undefined : "_blank"} rel="noopener noreferrer">{t("chat.join")}</a>
      : <span className="ch-card-open disabled" title={t("chat.meetingWaits")}>{t("chat.join")}</span>}
  </div>;
}

export function noticeText(notice: Notice, names: (ids: string[]) => string, t: ReturnType<typeof useT>) {
  switch (notice.kind) {
    case "created": return t("chat.notice.created", { name: names([notice.by]) });
    case "added": return t("chat.notice.added", { people: names(notice.people), count: notice.people.length, history: t(`chat.history.${notice.history.mode}`, { count: notice.history.count ?? 0 }) });
    case "removed": return t("chat.notice.removed", { people: names(notice.people), by: names([notice.by]) });
    case "left": return t("chat.notice.left", { people: names(notice.people) });
    case "renamed": return t("chat.notice.renamed", { by: names([notice.by]), name: notice.name });
    case "space": return t("chat.notice.space", { by: names([notice.by]), name: notice.name });
    case "guests_off": return t("chat.notice.guestsOff", { by: names([notice.by]) });
  }
}
export { describeHistory };

export interface MessageActions {
  translate?(conversation: string, message: string, to: string): Promise<{ text: string }>;
  react(message: ChatMessage, emoji: string, on: boolean): void;
  reply?(message: ChatMessage): void;
  edit?(message: ChatMessage): void;
  remove?(message: ChatMessage): void;
  copyLink(message: ChatMessage): void;
}

function ReaderTranslation({ conversation, message, to, translate }: {
  conversation: string; message: string; to: string; translate: NonNullable<MessageActions["translate"]>;
}) {
  const t = useT();
  const [loading, setLoading] = useState(false);
  const [text, setText] = useState<string>();
  const [error, setError] = useState("");
  async function show() {
    setLoading(true);
    setError("");
    try { setText((await translate(conversation, message, to)).text); }
    catch (failure) { setError(errorText(failure)); }
    finally { setLoading(false); }
  }
  return <div className="ch-translation">
    <button type="button" disabled={loading} aria-expanded={text !== undefined}
      onClick={() => text === undefined ? void show() : setText(undefined)}>
      {t(text !== undefined ? "chat.hideTranslation" : loading ? "chat.translating" : "chat.translateMessage")}
    </button>
    {text !== undefined && <p lang={to} dir="auto" role="status">{text}</p>}
    {error && <p role="alert">{error}</p>}
  </div>;
}

export function MessageView({ message, time, conversation, me, people, actions, compact, highlighted, meetReady, children }: {
  message: ChatMessage; time: string; conversation: ConversationView; me: string; people: Map<string, ChatPerson>; actions: MessageActions;
  compact?: boolean; highlighted?: boolean; meetReady: boolean; children?: ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const [reacting, setReacting] = useState(false);
  const names = (ids: string[]) => ids.map((id) => people.get(id)?.name ?? t("chat.someone")).join(", ");
  if (message.notice) {
    return <div className="ch-notice" role="note" id={`message-${message.id}`}>{noticeText(message.notice, names, t)}</div>;
  }
  const mine = message.sender.id === me;
  const manager = conversation.kind === "space" && conversation.role === "manager";
  const removed = Boolean(message.removed);
  return <article className={`ch-message ${compact ? "compact" : ""} ${highlighted ? "highlighted" : ""} ${removed ? "removed" : ""}`} id={`message-${message.id}`}
    data-message={message.id} aria-label={t("chat.messageFrom", { name: message.sender.name, time })}>
    <div className="ch-gutter">{compact ? <span className="ch-hover-time">{time}</span> : <Avatar person={message.sender}/>}</div>
    <div className="ch-body">
      {!compact && <div className="ch-head">
        <span className="ch-name">{message.sender.name}</span>
        {message.sender.external && <External/>}
        <time dateTime={new Date(message.sentAt).toISOString()}>{time}</time>
      </div>}
      {removed ? <p className="ch-removed">{t("chat.messageRemoved")}</p> : <>
        {message.unavailable ? <p className="ch-removed">{t("chat.messageUnavailable")}</p>
          : message.text && <MessageText text={message.text} mentions={message.mentions} everyone={message.everyone} people={people} me={me}/>}
        {actions.translate && message.text && !message.unavailable && <ReaderTranslation
          key={JSON.stringify([me, message.conversation, message.id, message.edited, locale])} conversation={message.conversation}
          message={message.id} to={locale} translate={actions.translate}/>}
        {message.edited && <span className="ch-edited">{t("chat.edited")}</span>}
        {message.files.map((card) => <Card key={card.id} card={card} message={message}/>)}
        {message.meeting && <MeetingCardView meeting={message.meeting} ready={meetReady}/>}
        {message.reactions.length > 0 && <div className="ch-reactions">
          {message.reactions.map((reaction) => <button key={reaction.emoji} type="button" className={reaction.mine ? "mine" : ""} aria-pressed={reaction.mine}
            title={names(reaction.people)} aria-label={t("chat.reaction", { emoji: reaction.emoji, count: reaction.count })}
            onClick={() => actions.react(message, reaction.emoji, !reaction.mine)}>{reaction.emoji} <span>{reaction.count}</span></button>)}
        </div>}
      </>}
      {children}
    </div>
    {!removed && <div className="ch-actions" role="toolbar" aria-label={t("chat.messageActions")}>
      <button type="button" aria-label={t("chat.addReaction")} title={t("chat.addReaction")} onClick={() => setReacting(!reacting)}><SmilePlus size={18}/></button>
      {actions.reply && <button type="button" aria-label={t("chat.replyInThread")} title={t("chat.replyInThread")} onClick={() => actions.reply!(message)}><Reply size={18}/></button>}
      {mine && actions.edit && <button type="button" aria-label={t("chat.edit")} title={t("chat.edit")} onClick={() => actions.edit!(message)}><Pencil size={18}/></button>}
      {(mine || manager) && actions.remove && <button type="button" aria-label={t("chat.remove")} title={t("chat.remove")} onClick={() => actions.remove!(message)}><Trash2 size={18}/></button>}
      <button type="button" aria-label={t("chat.copyLink")} title={t("chat.copyLink")} onClick={() => actions.copyLink(message)}><LinkIcon size={18}/></button>
      {reacting && <EmojiPicker onPick={(emoji) => { setReacting(false); actions.react(message, emoji, true); }} onClose={() => setReacting(false)}/>}
    </div>}
  </article>;
}
