import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { translateParts, useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayDate } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Banner } from "@open-workspace/client-core/ui/Banner";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Chip } from "@open-workspace/client-core/ui/Chip";
import { ArrowLeft, Check, CircleCheck, Lock, MessageSquare, Plus, Reply, Search, Send, Smile, X } from "@open-workspace/client-core/ui/icons";
import { composing } from "@open-workspace/client-core/text";
import { EmojiPicker } from "@open-workspace/client-core/ui/EmojiPicker";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import {
  groupTopicStatuses, type GroupDetail, type GroupPost, type GroupTopic,
} from "@open-workspace/core/groups";
import { Favorite, GroupEmpty, GroupError } from "./GroupActions";
import { InboxControls, TopicStatus, type InboxDraft } from "./GroupInbox";
import { GroupPerson, useGroupPictures } from "./GroupRoster";
import { FormDialog, useAnswer } from "./shared";

type Thread = { topic: GroupTopic; posts: GroupPost[] };
type Access = { manages: boolean; canPost: boolean; canRead: boolean };

export function matchesTopic(topic: GroupTopic, search: string) {
  return [topic.subject, topic.authorName, topic.assigneeName, topic.resolutionNote].join(" ").toLowerCase().includes(search.trim().toLowerCase());
}

function MessageTime({ time }: { time: number }) {
  const locale = useLocale();
  return <time className="grp-meta">{displayDate(time, locale, { dateStyle: "medium", timeStyle: "short" })}</time>;
}

function Compose({ group, close, posted }: {
  group: GroupDetail; close: () => void; posted: (topic: GroupTopic, notice: string) => void;
}) {
  const t = useT();
  const title = useId();
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [discard, setDiscard] = useState(false);
  const cancel = () => {
    if (busy) return;
    if (subject.trim() || body.trim()) setDiscard(true);
    else close();
  };

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !subject.trim() || !body.trim()) return;
    setBusy(true);
    setError("");
    try {
      const { topic, deliveredTo } = await callCapability<{ topic: GroupTopic; deliveredTo: string[] }>("organization.group.topic.create", {
        groupId: group.id, subject: subject.trim(), body: body.trim(),
      });
      posted(topic, topic.moderationState === "pending"
        ? t("organization.groups.app.pendingModerationNotice")
        : deliveredTo.length
          ? t("organization.groups.app.postedAndDistributed", { count: deliveredTo.length })
          : t("organization.groups.app.postedNotice"));
    } catch (cause) {
      setError(errorText(cause));
      setBusy(false);
    }
  }

  return <Modal className="og-dialog grp-write" labelledBy={title} onClose={cancel}>
    <h2 id={title}>{t("organization.groups.app.newTopic")}</h2>
    <form onSubmit={event => void submit(event)} aria-busy={busy}>
      <div className="grp-recipient"><MessageSquare size={18}/>{group.name}{group.email && <span className="grp-meta">{group.email}</span>}</div>
      <label className="grp-field">{t("organization.groups.app.subject")}
        <input value={subject} autoFocus required disabled={busy} maxLength={300} onChange={event => setSubject(event.target.value)}/>
      </label>
      <label className="grp-field">{t("organization.groups.app.message")}
        <textarea rows={8} value={body} required disabled={busy} maxLength={20000} onChange={event => setBody(event.target.value)}/>
      </label>
      <GroupError message={error}/>
      <div className="grp-row-end">
        <Button disabled={busy} onClick={cancel}>{t("organization.cancel")}</Button>
        <Button type="submit" icon={Send} variant="filled" disabled={busy || !subject.trim() || !body.trim()}>{t("organization.groups.app.postTopic")}</Button>
      </div>
    </form>
    {discard && <FormDialog title={t("organization.groups.discardTitle")} action={t("organization.groups.discard")}
      destructive onSubmit={async () => close()} onClose={() => setDiscard(false)}>
      <p>{t("organization.groups.discardMessage")}</p>
    </FormDialog>}
  </Modal>;
}

type TopicDraft = InboxDraft & { reply?: string; sending?: boolean; error?: string; notice?: string };
type Edit = TopicDraft | ((previous: TopicDraft) => TopicDraft);

/** A topic may be closed or the inbox unmounted while a save is in flight. Keep edits with this group. */
export function useConversationDrafts(initial?: string) {
  const [selected, setSelected] = useState(initial);
  const [drafts, setDrafts] = useState<Record<string, TopicDraft>>({});
  const [revision, setRevision] = useState(0);
  const edit = (id: string, patch: Edit) => setDrafts(current => {
    const previous = current[id] ?? {};
    const changes = typeof patch === "function" ? patch(previous) : patch;
    return { ...current, [id]: { ...previous, ...changes } };
  });
  return { selected, setSelected, drafts, edit, revision, reload: () => setRevision(value => value + 1) };
}

type ConversationProps = Access & {
  group: GroupDetail; conversations: ReturnType<typeof useConversationDrafts>; search: string; clearSearch: () => void;
  star: (id: string, active: boolean) => void; saving: boolean; onChanged: () => void;
};

export function ConversationsTab({ group, conversations, search, clearSearch, star, saving, onChanged, canRead, canPost, manages }: ConversationProps) {
  const t = useT();
  const user = useSession()?.principal?.user.id;
  const [status, setStatus] = useState("all");
  const { selected, setSelected, drafts, edit, revision, reload } = conversations;
  const opener = useRef<HTMLButtonElement>(null);
  const [composing, setComposing] = useState(false);
  const [notice, setNotice] = useState("");
  const topics = useAnswer<GroupTopic[]>(canRead ? "organization.group.topic.list" : undefined, { groupId: group.id }, revision);
  const pictures = useGroupPictures((topics.answer ?? []).flatMap(topic => topic.assigneeId ? [topic.authorId, topic.assigneeId] : [topic.authorId]));
  const visible = topics.answer?.filter(topic => {
    if (!matchesTopic(topic, search)) return false;
    if (status === "mine") return topic.assigneeId === user;
    if (status === "unassigned") return !topic.assigneeId;
    return status === "all" || status === topic.status;
  });
  const active = visible?.find(topic => topic.id === selected);
  const filtered = status !== "all" || Boolean(search.trim());
  const reset = () => { setStatus("all"); clearSearch(); };
  const inbox = group.settings.collaborativeInbox;
  const open = (id?: string) => { setSelected(id); setNotice(""); };
  const post = (topic: GroupTopic, message: string) => {
    setComposing(false);
    reset();
    setSelected(topic.id);
    setNotice(message);
    if (canRead) topics.reload();
    onChanged();
  };

  return <section className="grp-panel grp-conversations">
    <div className="grp-conv-bar">
      {canRead && inbox ? <div className="grp-filters" role="group" aria-label={t("organization.groups.filterTopics")}>
        {["all", "mine", "unassigned", ...groupTopicStatuses].map(value =>
          <Chip key={value} selected={status === value}
            onClick={() => { setStatus(value); open(); }}>
            {value === "all" ? t("organization.groups.app.statusAll") : t(`organization.groups.status.${value}`)}
          </Chip>)}
      </div> : <h2>{t("organization.groups.app.tabConversations")}</h2>}
      {canPost && <Button variant="filled" icon={Plus} onClick={() => setComposing(true)}>{t("organization.groups.app.newTopic")}</Button>}
    </div>
    {composing && <Compose group={group} close={() => setComposing(false)} posted={post}/>}
    {notice && <Banner tone="success">{notice}</Banner>}
    {!canPost && canRead && <p className="grp-meta grp-readonly"><Lock size={16}/>{t("organization.groups.readOnly")}</p>}
    {!canRead ? <GroupEmpty icon={<Lock size={48}/>} title={t("organization.groups.privateArchive")}>
      <span>{t(`organization.groups.archiveVisibility.${group.settings.archiveVisibility}`)}</span>
    </GroupEmpty> : topics.failure ? <GroupError message={topics.failure} retry={topics.reload}/>
      : !visible ? <LoadingBar label={t("organization.loading")}/>
      : !visible.length ? <GroupEmpty icon={filtered ? <Search size={48}/> : <MessageSquare size={48}/>}
        title={t(filtered ? "organization.groups.noMatchingTopics" : "organization.groups.app.noTopics")}>
        {filtered && <Button onClick={reset}>{t("organization.groups.resetFilters")}</Button>}
      </GroupEmpty>
      : <div className="grp-split" data-reading={Boolean(active) || undefined}>
        <div className="grp-topics">
          {visible.map(topic => {
            const starred = group.preference?.starred?.includes(topic.id);
            return <div key={topic.id} className="grp-thread-row" data-selected={selected === topic.id || undefined}>
              <Favorite topic active={starred} disabled={saving} select={() => star(topic.id, !starred)}/>
              <div>
                <button type="button" className="grp-topic-item" aria-pressed={selected === topic.id}
                  ref={selected === topic.id ? opener : undefined} onClick={() => open(topic.id)}>
                  <strong>{topic.subject}</strong>
                  {topic.moderationState !== "approved" && <span className="grp-badge warning">{t(`organization.groups.moderation.${topic.moderationState}`)}</span>}
                  {inbox && <TopicStatus value={topic.status}/>}
                </button>
                <div className="grp-card-title">
                  <GroupPerson id={topic.authorId} name={topic.authorName} picture={pictures.get(topic.authorId)} size={24}/>
                  <span className="grp-meta">{t("organization.groups.app.postCount", { count: topic.postCount })}</span>
                </div>
                {topic.assigneeName && <span className="grp-meta">{translateParts("organization.groups.app.assignedTo", {
                  name: topic.assigneeId
                    ? <GroupPerson key={topic.assigneeId} id={topic.assigneeId} name={topic.assigneeName} picture={pictures.get(topic.assigneeId)} size={24}/>
                    : topic.assigneeName,
                })}</span>}
                <MessageTime time={topic.lastPostAt}/>
              </div>
            </div>;
          })}
        </div>
        {active ? <Conversation key={active.id} summary={active} group={group} manages={manages} canPost={canPost}
          draft={drafts[active.id] ?? {}} edit={patch => edit(active.id, patch)} revision={revision}
          back={() => {
            const button = opener.current;
            open();
            requestAnimationFrame(() => button?.focus());
          }} reload={reload}/> : <div className="grp-placeholder">
          <MessageSquare size={48}/>{t("organization.groups.app.selectTopic")}
        </div>}
      </div>}
  </section>;
}

function Conversation({ group, summary, manages, canPost, draft, edit, revision, back, reload }: {
  draft: TopicDraft; edit: (patch: Edit) => void; revision: number;
  group: GroupDetail; summary: GroupTopic; manages: boolean; canPost: boolean; back: () => void; reload: () => void;
}) {
  const t = useT();
  const topicId = summary.id;
  const thread = useAnswer<Thread>("organization.group.topic.get", { groupId: group.id, topicId }, revision);
  const pictures = useGroupPictures((thread.answer?.posts ?? []).map(post => post.authorId));
  const editor = useRef<HTMLTextAreaElement>(null);
  const backButton = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // Editing the search can bring the selected topic back without opening it again.
    if (document.activeElement?.matches('input[type="search"]')) return;
    // The desktop reader can start above the viewport when a topic far down the list opens.
    if (backButton.current?.getClientRects().length) backButton.current.focus();
    else heading.current?.focus();
  }, []);
  const trigger = useRef<HTMLButtonElement>(null);
  const [emoji, setEmoji] = useState(false);
  const { reply = "", sending: busy, error = "", notice } = draft;
  const setReply = (value: string) => edit({ reply: value, notice: "", error: "" });

  async function send(event: FormEvent) {
    event.preventDefault();
    if (!reply.trim() || busy) return;
    edit({ sending: true, error: "", notice: "" });
    try {
      const { post } = await callCapability<{ post: GroupPost }>("organization.group.post.create", {
        groupId: group.id, topicId, body: reply.trim(),
      });
      edit(previous => ({
        reply: previous.reply === reply ? "" : previous.reply,
        sending: false,
        notice: t(post.moderationState === "pending" ? "organization.groups.app.pendingModerationNotice" : "organization.groups.replySent"),
      }));
      reload();
    } catch (cause) {
      edit({ sending: false, error: errorText(cause) });
    }
  }

  const topic = thread.answer?.topic;
  return <div className="grp-thread">
    <Button ref={backButton} className="grp-thread-back" icon={ArrowLeft} onClick={back}>{t("organization.groups.backToTopics")}</Button>
    <div className="grp-thread-title">
      <h2 ref={heading} tabIndex={-1}>{summary.subject}</h2>
      <span className="grp-meta"><MessageSquare size={16}/>{t("organization.groups.app.postCount", { count: (topic ?? summary).postCount })}</span>
    </div>
    {thread.failure ? <GroupError message={thread.failure} retry={thread.reload}/> : !topic ? <LoadingBar label={t("organization.loading")}/> : <>
      {group.settings.collaborativeInbox && topic.moderationState === "approved" &&
        <InboxControls topic={topic} manages={manages} draft={draft} edit={edit} changed={reload}/>}
      <div className="grp-posts">
        {thread.answer?.posts.map(post => <article key={post.id} className="grp-post">
          <div className="grp-card-title">
            <GroupPerson id={post.authorId} name={post.authorName} picture={pictures.get(post.authorId)} size={40}/>
            <MessageTime time={post.createdAt}/>
            {post.source === "email" && <span className="grp-badge">{t("organization.email")}</span>}
            {post.moderationState !== "approved" && <span className="grp-badge warning">{t(`organization.groups.moderation.${post.moderationState}`)}</span>}
          </div>
          <p className="grp-post-body">{post.body}</p>
          {manages && topic.moderationState === "approved" && post.moderationState === "pending" &&
            <Moderate groupId={group.id} kind="post" id={post.id} author={post.authorName} changed={reload}/>}
        </article>)}
      </div>
      {notice && <Banner tone="success">{notice}</Banner>}
      {canPost && topic.moderationState === "approved" && <form onSubmit={event => void send(event)} className="grp-reply">
        <div className="grp-reply-heading"><Reply size={18}/>{t("organization.groups.replyTo", { name: group.name })}</div>
        <textarea ref={editor} rows={2} maxLength={20000} value={reply} disabled={busy} required
          aria-label={t("organization.groups.app.reply")} placeholder={t("organization.groups.replyPlaceholder")}
          onChange={event => setReply(event.target.value)} onKeyDown={event => {
            if (event.key !== "Enter" || composing(event) || !(event.ctrlKey || event.metaKey)) return;
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }}/>
        <GroupError message={error}/>
        <div className="grp-reply-tools">
          <Button type="submit" icon={Send} variant="filled" disabled={busy || !reply.trim()}>{t("organization.groups.app.sendReply")}</Button>
          <IconButton ref={trigger} icon={Smile} active={emoji} disabled={busy} label={t("organization.groups.insertEmoji")}
            aria-expanded={emoji} onClick={() => setEmoji(!emoji)}/>
          {emoji && <EmojiPicker trigger={trigger} unicodeOnly onClose={() => setEmoji(false)} onPick={value => {
            const field = editor.current;
            if (!field) return;
            const next = reply.slice(0, field.selectionStart) + value + reply.slice(field.selectionEnd);
            if (next.length > field.maxLength) return;
            const caret = field.selectionStart + value.length;
            setReply(next);
            setEmoji(false);
            field.focus();
            requestAnimationFrame(() => field.setSelectionRange(caret, caret));
          }}/>}
        </div>
      </form>}
    </>}
  </div>;
}

function Moderate({ groupId, kind, id, author, changed }: {
  groupId: string; kind: "topic" | "post"; id: string; author: string; changed: () => void;
}) {
  const t = useT();
  const [rejecting, setRejecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const decide = (decision: "approve" | "reject") =>
    callCapability("organization.group.moderation.decide", { groupId, targetKind: kind, targetId: id, decision }).then(changed);
  const approve = async () => {
    setBusy(true);
    setFailure("");
    try { await decide("approve"); }
    catch (cause) { setFailure(errorText(cause)); }
    finally { setBusy(false); }
  };
  return <div className="grp-card-actions">
    <GroupError message={failure}/>
    <Button variant="filled" icon={Check} disabled={busy} onClick={() => void approve()}>{t("organization.groups.app.approve")}</Button>
    <Button variant="outlined" icon={X} disabled={busy} onClick={() => setRejecting(true)}>{t("organization.groups.app.reject")}</Button>
    {rejecting && <FormDialog title={t("organization.groups.rejectTitle", { name: author })} action={t("organization.groups.app.reject")}
      destructive onClose={() => setRejecting(false)} onSubmit={() => decide("reject")}>
      <p>{t("organization.groups.rejectImpact")}</p>
    </FormDialog>}
  </div>;
}

function PendingMessage({ topic }: { topic: GroupTopic }) {
  const t = useT();
  const message = useAnswer<Thread>("organization.group.topic.get", { groupId: topic.groupId, topicId: topic.id });
  if (message.failure) return <GroupError message={message.failure} retry={message.reload}/>;
  if (!message.answer) return <LoadingBar label={t("organization.loading")}/>;
  return <p className="grp-post-body">{message.answer.posts[0]?.body}</p>;
}

export function ModerationTab({ group, search, onChanged, clearSearch }: {
  group: GroupDetail; search: string; onChanged: () => void; clearSearch: () => void;
}) {
  const t = useT();
  const topics = useAnswer<GroupTopic[]>("organization.group.topic.list", { groupId: group.id, moderationState: "pending" });
  const pictures = useGroupPictures((topics.answer ?? []).map(topic => topic.authorId));
  const [reading, setReading] = useState<string>();
  const visible = topics.answer?.filter(topic => matchesTopic(topic, search));
  const changed = () => { topics.reload(); onChanged(); };
  return <section className="grp-panel">
    {topics.failure ? <GroupError message={topics.failure} retry={topics.reload}/> :
      !visible ? <LoadingBar label={t("organization.loading")}/> :
      !visible.length ? <GroupEmpty icon={search.trim() ? <Search size={48}/> : <CircleCheck size={48}/>}
        title={t(search.trim() ? "organization.groups.noMatchingTopics" : "organization.groups.app.noPendingModeration")}>
        {search.trim() && <Button onClick={clearSearch}>{t("organization.groups.resetFilters")}</Button>}
      </GroupEmpty> :
      visible.map(topic => <article key={topic.id} className="grp-card grp-review">
        <div className="grp-card-main">
          <button className="grp-topic-item" type="button" aria-expanded={reading === topic.id}
            onClick={() => setReading(reading === topic.id ? undefined : topic.id)}>
            <strong>{topic.subject}</strong>
            <span className="grp-meta">{t(reading === topic.id ? "organization.groups.collapse" : "organization.groups.readMessage")}</span>
          </button>
          <div className="grp-card-title">
            <GroupPerson id={topic.authorId} name={topic.authorName} picture={pictures.get(topic.authorId)} size={28}/>
            <MessageTime time={topic.createdAt}/>
          </div>
          {reading === topic.id && <PendingMessage topic={topic}/>}
        </div>
        <Moderate groupId={group.id} kind="topic" id={topic.id} author={topic.authorName} changed={changed}/>
      </article>)}
  </section>;
}
