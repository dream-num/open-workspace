import type { ChatMessage, ConversationView, PinView } from "@open-workspace/chat-contracts";
import { hasLinks } from "@open-workspace/chat-contracts/text";
import { FilePicker } from "@open-workspace/client-core/files/FilePicker";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { displayDate } from "@open-workspace/client-core/model";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { errorText } from "@open-workspace/client-core/shell";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { ChevronDown, FolderOpen, Link, Pin, Plus, Users, X } from "@open-workspace/client-core/ui/icons";
import { useEffect, useState } from "react";
import { chatApi, type Member } from "./api";
import { ConversationFileAccess, MemberSources } from "./Dialogs";
import { conversationHref, useHomePane } from "./home-pane";
import { messageId } from "./local";
import { AuthorName, Avatar, Card, External, personCardOf } from "./Message";
import { MessageText } from "./Text";

const membershipEvents = ["conversation.changed", "member.added", "member.removed", "member.changed"].map(name => "chat." + name);

export function MemberPanel({ conversation, onAdd, addReason, onManage, onClose }: {
  conversation: ConversationView; onAdd(): void; addReason?: string; onManage(): void; onClose(): void;
}) {
  const t = useT();
  const [members, setMembers] = useState<Member[]>();
  const [version, setVersion] = useState(0);
  const refresh = () => setVersion(value => value + 1);
  useLiveEvents(membershipEvents, event => {
    if ((event.data as { conversation?: string }).conversation === conversation.id) refresh();
  }, refresh);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    void chatApi.members(conversation.id).then(rows => { if (live) { setError(""); setMembers(rows); } }, failure => { if (live) setError(errorText(failure)); });
    return () => { live = false; };
  }, [conversation.id, conversation.memberCount, conversation.role, version]);
  return <aside className="ch-side" aria-label={t("chat.people")}>
    <header><h2>{t("chat.members", { count: members?.length ?? conversation.memberCount })}</h2>
      <IconButton icon={X} label={t("chat.close")} onClick={onClose}/></header>
    <div className="ch-member-actions">
      <Button icon={Plus} disabled={!conversation.may.addMembers.allowed} title={addReason} onClick={onAdd}>{t("chat.addPeople")}</Button>
      <Button icon={Users} onClick={onManage}>{t("chat.panel.manage")}</Button>
    </div>
    {error && <p role="alert" className="ch-error">{error}</p>}
    <ul>{members?.map(member => <li className="ch-person" key={member.id}>
      <PersonName fitViewport defer id={member.id} entry={member} fallbackCard={personCardOf(member)} className="ch-person-card">
        <Avatar plain person={member} size={32}/>
        <span className="ch-side-info">
          <strong>{member.name}{member.external && <External/>}</strong>
          <small>{member.email}</small>
          <MemberSources sources={member.sources}/>
        </span>
        {member.isOwner ? <small>{t("chat.owner")}</small> : member.role === "manager" && <small>{t("chat.manager")}</small>}
      </PersonName>
    </li>)}</ul>
  </aside>;
}

const events = ["message.created", "message.pinned", "message.unpinned", "message.removed", "message.edited"].map(name => "chat." + name);
type SharedFile = Awaited<ReturnType<typeof chatApi.files>>[number];

export function Board({ conversation, workspace, me, onClose }: {
  conversation: ConversationView; workspace: string; me: string; onClose(): void;
}) {
  const { id } = conversation;
  const inHome = useHomePane();
  const canPin = !conversation.people.find(person => person.id === me)?.external;
  const t = useT();
  const locale = useLocale();
  const [pins, setPins] = useState<PinView[]>();
  const [files, setFiles] = useState<SharedFile[]>([]);
  const [links, setLinks] = useState<ChatMessage[]>([]);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [adding, setAdding] = useState(false);
  const [url, setUrl] = useState("");
  const [picking, setPicking] = useState(false);
  const [checking, setChecking] = useState<string[]>();
  const [retry, setRetry] = useState<string>();
  const refresh = () => setRevision(value => value + 1);
  useLiveEvents(events, event => {
    if ((event.data as { conversation?: string }).conversation === id) refresh();
  }, refresh);
  useEffect(() => {
    let live = true;
    const failed = (failure: unknown) => { if (live) setError(errorText(failure)); };
    void chatApi.pins(id).then(result => { if (live) setPins(result.pins); }, failed);
    void chatApi.files(id).then(result => { if (live) setFiles(result); }, failed);
    if (!conversation.encrypted) void chatApi.search({ conversation: id, type: "link", limit: 10 }).then(result => {
      if (live) setLinks(result.results);
    }, failed);
    return () => { live = false; };
  }, [id, revision, conversation.encrypted]);

  async function change(operation: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await operation(); refresh(); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  // Every resource points to a real message. The same history, recall and file access checks apply to both views.
  async function share(text: string, attachments?: string[]) {
    const sent = await chatApi.send(id, { text, files: attachments, id: messageId() }, workspace, me);
    setUrl("");
    setAdding(false);
    setRetry(sent.id);
    await chatApi.pin(id, sent.id);
    setRetry(undefined);
  }
  function addLink() {
    if (!URL.canParse(url) || !["http:", "https:"].includes(new URL(url).protocol)) {
      setError(t("chat.board.invalid"));
      return;
    }
    void change(() => share(new URL(url).href));
  }
  const people = new Map(conversation.people.map(person => [person.id, person]));
  const pinned = new Set(pins?.map(pin => pin.message));
  const resources = pins?.filter(pin => hasLinks(pin.text) || pin.files?.length) ?? [];
  const suggestions = new Map<string, string>();
  for (const entry of files) {
    if (!pinned.has(entry.message) && entry.file.state === "ok" && entry.file.name) suggestions.set(entry.message, entry.file.name);
  }
  for (const entry of links) {
    if (!pinned.has(entry.id) && entry.text && !suggestions.has(entry.id)) suggestions.set(entry.id, entry.text);
  }
  function row(pin: PinView) {
    return <li key={pin.message} className="ch-pin-row">
      <a href={conversationHref({ conversation: id, thread: pin.thread, message: pin.message }, inHome)} onClick={onClose}>
        <Avatar person={pin.sender} size={28}/>
        <span className="ch-side-info"><strong><AuthorName author={pin.sender}/></strong>
          <small>{pin.text.slice(0, 160) || pin.files?.[0].name || t("chat.attachment")}</small>
          {pin.note && <small>{pin.note}</small>}
          <small>{displayDate(pin.pinnedAt, locale, { month: "short", day: "numeric" })}{pin.byAgent ? ` · ${t("chat.pin.byAgent")}` : ""}</small>
        </span>
      </a>
      {(conversation.role === "manager" || pin.pinnedBy === me) && <Button disabled={busy}
        onClick={() => void change(() => chatApi.unpin(id, pin.message))}>{t("chat.pin.unpin")}</Button>}
    </li>;
  }
  return <aside className="ch-side ch-board" aria-label={t("chat.pins")}>
    <header><h2>{t("chat.board")}</h2><IconButton icon={X} label={t("chat.close")} onClick={onClose}/></header>
    <div className="ch-board-content" aria-busy={busy}>
      {error && <p className="ch-error" role="alert">{error}</p>}
      {retry && !busy && <Button onClick={() => void change(async () => {
        await chatApi.pin(id, retry);
        setRetry(undefined);
      })}>{t("chat.board.retry")}</Button>}
      <details open>
        <summary>{t("chat.pins")}<ChevronDown size={18}/></summary>
        {pins?.length === 0 && <div className="ch-board-empty"><Pin size={24} filled/><strong>{t("chat.noPins")}</strong>{t("chat.board.hint")}</div>}
        <ul>{pins?.map(row)}</ul>
      </details>
      <details open>
        <summary>{t("chat.board.resources")}<ChevronDown size={18}/></summary>
        {resources.map(pin => <div key={pin.message} className="ch-resource">
          {hasLinks(pin.text) && <MessageText text={pin.text} mentions={[]} everyone={false} people={people} me={me}/>}
          {pin.files?.map(file => <Card key={file.id} card={file}
            message={{ id: pin.message, conversation: id, thread: pin.thread } as ChatMessage}/>)}
        </div>)}
        {canPin && conversation.may.post.allowed && !conversation.encrypted && <Button icon={Plus} expanded={adding} onClick={() => setAdding(!adding)}>
          {t("chat.board.add")}</Button>}
        {adding && <form onSubmit={event => { event.preventDefault(); addLink(); }}>
          <small>{t("chat.board.disclose")}</small>
          <input aria-label={t("chat.board.link")} placeholder={t("chat.board.link")} value={url} onChange={event => setUrl(event.target.value)}/>
          <Button type="submit" icon={Link} size="sm" disabled={busy || !url.trim()}>{t("chat.board.post")}</Button>
          {conversation.may.shareFiles?.allowed !== false && <Button icon={FolderOpen} size="sm" disabled={busy} onClick={() => setPicking(true)}>
            {t("chat.addFromDrive")}</Button>}
        </form>}
        <h3>{t("chat.board.suggestions")}</h3>
        {!suggestions.size && <small>{t("chat.board.empty")}</small>}
        <ul>{[...suggestions].slice(0, 5).map(([message, label]) => <li key={message}>
          <button type="button" className="ch-suggestion" disabled={busy || !canPin} title={t("chat.board.pin")} onClick={() => void change(() => chatApi.pin(id, message))}>
            {files.some(entry => entry.message === message) ? <FolderOpen size={18}/> : <Link size={18}/>}<span>{label}</span><Plus size={18}/>
          </button>
        </li>)}</ul>
      </details>
    </div>
    {picking && <FilePicker title={t("chat.addFromDrive")} action={t("chat.board.post")} protectedFiles onClose={() => setPicking(false)}
      onPick={({ files }) => {
        setPicking(false);
        const ids = files.map(file => file.id);
        void change(async () => {
          const result = await chatApi.checkFiles(id, ids);
          if (result.external || result.files.some(file => file.cannotOpen.length)) setChecking(ids);
          else await share("", ids);
        });
      }}/>}
    {checking && <ConversationFileAccess conversation={conversation} files={checking} onClose={() => setChecking(undefined)}
      onSend={async () => { setChecking(undefined); await change(() => share("", checking)); }}/>}
  </aside>;
}
