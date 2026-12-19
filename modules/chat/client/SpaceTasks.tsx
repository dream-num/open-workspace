import type { ChatPerson, ConversationView, SpaceTodoBoardItem, SpaceTodoBoardView } from "@open-workspace/chat-contracts";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { Check, CircleCheck, EllipsisVertical, MessageSquare, Trash2, ChevronDown, ChevronRight, Clock3, Link as LinkIcon, Lock, Users, X } from "@open-workspace/client-core/ui/icons";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ConfirmDialog } from "./Dialogs";
import { Avatar, personCardOf } from "./Message";
import { chatApi } from "./api";
import { conversationHref, useHomePane } from "./home-pane";

/*
 * A space's shared task board inside Chat (CA4; requirements-agent-host, AGH-230 to AGH-234). Every member sees the
 * confirmed open and completed items with who owns each, when it is due, and which thread it came from; members add
 * their own items by hand without needing any agent. Pending commitment proposals appear only in a private section
 * for their owner until confirmed, and only a to-do's owner may mark it done. Live events keep the board in sync with
 * Calendar's Tasks view and with check-mark reactions.
 */

function sourceHref(item: SpaceTodoBoardItem, conversation: string, inHome: boolean): string | undefined {
  if (!item.source?.available || item.source.type !== "chat.conversation" || item.source.id !== conversation) return undefined;
  const anchor = item.source.anchor;
  if (!anchor || anchor.kind !== "message") return undefined;
  return conversationHref({ conversation, thread: anchor.thread, message: anchor.id }, inHome);
}

export function SpaceTasksPanel({ conversation, me, adding, onAdding, onClose, onMention }: {
  conversation: ConversationView; me: string; adding: boolean; onAdding(value: boolean): void;
  onClose(): void; onMention?(person: ChatPerson, item: string): Promise<void>;
}) {
  const t = useT();
  const inHome = useHomePane();
  const locale = useLocale();
  // Due dates are calendar days and should never shift with the viewer's time zone.
  const dateFormat = useMemo(() => new Intl.DateTimeFormat(locale, {
    weekday: "short", month: "short", day: "numeric", timeZone: "UTC",
  }), [locale]);
  const [board, setBoard] = useState<SpaceTodoBoardView>();
  const [editing, setEditing] = useState<SpaceTodoBoardItem>();
  const [removing, setRemoving] = useState<SpaceTodoBoardItem>();
  const [options, setOptions] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [members, setMembers] = useState<ChatPerson[]>();
  const partial = conversation.people.length < conversation.memberCount;
  const people = partial && members ? members : conversation.people;
  useEffect(() => {
    if (!partial) return;
    let live = true;
    void chatApi.members(conversation.id).then(rows => {
      if (live) setMembers(rows);
    }, failure => { if (live) setError(errorText(failure)); });
    return () => { live = false; };
  }, [conversation.id, conversation.memberCount, conversation.role, partial]);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const generation = useRef(0);
  const load = useCallback(() => {
    const request = ++generation.current;
    void chatApi.spaceTodos(conversation.id).then((found) => {
      if (mounted.current && request === generation.current) setBoard(found);
    }, (failure) => {
      if (mounted.current && request === generation.current) setError(errorText(failure));
    });
  }, [conversation.id]);

  useEffect(load, [load]);
  const soon = useRef<number>(undefined);
  const scheduleLoad = useCallback(() => {
    if (soon.current !== undefined) return;
    soon.current = window.setTimeout(() => { soon.current = undefined; load(); }, 120);
  }, [load]);
  useLiveEvents(["todos.*", "chat.todos.*"], scheduleLoad, load);
  useEffect(() => () => window.clearTimeout(soon.current), []);

  async function act(work: () => Promise<unknown>, posting = false) {
    setError("");
    setBusy(true);
    try { await work(); }
    catch (failure) {
      setError(posting && failure instanceof CapabilityRefusal && failure.code === "not_enabled" ? t("chat.tasks.cardUnavailable") : errorText(failure));
    } finally {
      if (!posting) load();
      setBusy(false);
    }
  }

  function cancelEditor() {
    onAdding(false);
    setEditing(undefined);
  }
  const open = (board?.items ?? []).filter((item) => item.state !== "done");
  const done = (board?.items ?? []).filter((item) => item.state === "done");
  const pending = board?.pending ?? [];

  function taskRow(item: SpaceTodoBoardItem) {
    const mine = item.owner.id === me && item.access === "manage";
    const finished = item.state === "done";
    const waiting = item.state === "pending";
    const href = sourceHref(item, conversation.id, inHome);
    const owner = item.assignedTo ?? item.owner;
    const person = people.find((entry) => entry.id === owner.id);
    const name = person?.name ?? owner.name ?? owner.id;
    const assignee = person ?? { id: owner.id, name };
    const edit = () => { onAdding(false); setEditing(item); };
    return <li key={item.id} data-todo={item.id} data-state={item.state}>
      {editing?.id === item.id && !adding ? editor(editing) : <div className={finished ? "ch-task-row done" : "ch-task-row"}>
        <button type="button" className={finished ? "ch-task-ring done" : "ch-task-ring"} disabled={busy || !mine || waiting}
          title={mine ? t(finished ? "chat.tasks.reopen" : "chat.tasks.markDone") : t("chat.tasks.ownerOnly")}
          aria-label={t(finished ? "chat.tasks.reopenNamed" : "chat.tasks.markDoneNamed", { title: item.title })}
          onClick={() => void act(() => finished ? chatApi.reopenTodo(item.id) : chatApi.completeTodo(item.id))}>
          {finished && <Check size={14}/>}
        </button>
        <div className="ch-task-info">
          {mine && !finished && !waiting
            ? <button type="button" className="ch-task-title" title={t("chat.tasks.edit")} onClick={edit}>{item.title}</button>
            : <span className="ch-task-title">{item.title}</span>}
          {item.notes && <small>{item.notes}</small>}
          {waiting && <small>{t("chat.tasks.waiting", { name })}</small>}
          {href && <a className="ch-task-source" href={href} onClick={inHome ? onClose : undefined}><LinkIcon size={16}/>{t("chat.tasks.thread")}</a>}
        </div>
        <div className="ch-task-date">{item.due && <time dateTime={item.due.date} title={item.due.date} className={item.overdue ? "overdue" : ""}>
          {dateFormat.format(Date.parse(item.due.date))} {item.due.time}
        </time>}</div>
        <PersonName fitViewport defer id={owner.id} entry={{ name }} fallbackCard={personCardOf(assignee)} className="ch-task-person">
          <Avatar plain person={assignee} size={24}/>
          <span className="ch-task-person-name">{owner.id === me ? t("chat.tasks.mine") : name}</span>
        </PersonName>
        <div className="ch-task-actions">
          {onMention && person && <button type="button" disabled={busy} className="ch-icon-button" title={t("chat.tasks.discuss")} aria-label={t("chat.tasks.discuss")}
            onClick={() => void act(() => onMention(person, item.id), true)}><MessageSquare size={18}/></button>}
          {mine && <button type="button" disabled={busy} className="ch-icon-button" aria-label={t("chat.tasks.remove")} title={t("chat.tasks.remove")}
            onClick={() => setRemoving(item)}><Trash2 size={18}/></button>}
        </div>
      </div>}
    </li>;
  }

  function editor(item?: SpaceTodoBoardItem) {
    if (!board) return null;
    const list = board.list;
    return <TaskEditor item={item} people={people} me={me} busy={busy} cancel={cancelEditor}
      save={(title, notes, due, to) => void act(async () => {
        // Keep new assignments private while the second request is in flight and if it fails.
        const saved = item
          ? await chatApi.updateSpaceTodo(item.id, { title, notes, expectedVersion: item.version,
            ...(due !== (item.due?.date ?? "") && { due: due || null }) })
          : await chatApi.createTodo({ list, title, notes, ...(due && { due }), ...(to !== me && { proposed: true }) });
        cancelEditor();
        if (to !== me) await chatApi.assignTodo(saved.id, to);
      })}/>;
  }

  return <aside className="ch-side ch-tasks" aria-label={t("chat.tasks.title")}>
    <header>
      <h2>{t("chat.tasks.open")}</h2>
      <a className="ch-tasks-open-all" href="#/tasks">{t("chat.tasks.openInTasks")}</a>
      <button type="button" className="ch-icon-button" aria-label={t("chat.tasks.options")} aria-expanded={options} onClick={() => setOptions(!options)}><EllipsisVertical size={20}/></button>
      <button type="button" className="ch-icon-button" aria-label={t("chat.close")} onClick={onClose}><X size={20}/></button>
    </header>
    {options && board && (<label className="ch-check ch-tasks-pref">
        <input type="checkbox" checked={board.remindInPrivate} disabled={busy}
          onChange={(event) => void act(() => chatApi.setSpaceTodoPreferences(conversation.id, event.target.checked))}/>
        <span>{t("chat.tasks.remindPrivate")}</span>
      </label>)}
    {error && <p className="ch-error" role="alert">{error}</p>}
    {!board && !error && <LoadingBar label={t("chat.loading")}/>}
    {board && <div className="ch-tasks-body">
      {pending.length > 0 && <section className="ch-tasks-pending" aria-label={t("chat.tasks.pendingTitle")}>
        <div className="ch-tasks-pending-head">
          <h3>{t("chat.tasks.pendingCount", { count: pending.length })}</h3>
          {!pending.some(item => item.assignedTo) && <span className="ch-tasks-private"><Lock size={14} aria-hidden/>{t("chat.tasks.onlyYou")}</span>}
        </div>
        <ul>{pending.map((item) => {
          const href = sourceHref(item, conversation.id, inHome);
          return <li key={item.id} className="ch-task-pending-row">
            <div className="ch-task-info">
              <strong>{item.title}</strong>
              <span className="ch-task-meta">
                {item.due?.date && <span className="ch-task-due"><Clock3 size={16} aria-hidden/>{item.due.date}</span>}
                {href && <a className="ch-task-source" href={href} onClick={inHome ? onClose : undefined}><LinkIcon size={16} aria-hidden/>{t("chat.tasks.sourceMessage")}</a>}
              </span>
            </div>
            <div className="ch-task-pending-actions">
              <button type="button" className="text-button" disabled={busy} onClick={() => void act(() => chatApi.dismissTodo(item.id))}>{t("chat.tasks.dismiss")}</button>
              <button type="button" className="text-button ch-task-confirm" disabled={busy} onClick={() => void act(() => chatApi.confirmTodo(item.id, item.version))}>{t("chat.tasks.confirm")}</button>
            </div>
          </li>;
        })}</ul>
      </section>}

      <section className="ch-tasks-list" aria-label={t("chat.tasks.open")}>
        <div className="ch-task-headings" aria-hidden="true">
          <strong>{t("chat.tasks.column")}</strong><strong>{t("chat.tasks.date")}</strong><strong>{t("chat.tasks.assignee")}</strong>
        </div>
        {board.canCreate && (adding ? editor() : <button type="button" className="ch-task-new" onClick={() => { setEditing(undefined); onAdding(true); }}>
          <CircleCheck size={20}/>{t("chat.tasks.addPlaceholder")}
        </button>)}
        <ul>{open.map(taskRow)}</ul>
      </section>

      {done.length > 0 && <section className="ch-tasks-done" aria-label={t("chat.tasks.completedCount", { count: done.length })}>
        <button type="button" className="ch-tasks-done-toggle" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>
          {showDone ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}{t("chat.tasks.completedCount", { count: done.length })}
        </button>
        {showDone && <ul>{done.map(taskRow)}</ul>}
      </section>}
    </div>}
    {removing && <ConfirmDialog title={t("chat.tasks.remove")} action={t("chat.tasks.remove")}
      text={t("chat.tasks.removeText", { title: removing.title })} onClose={() => setRemoving(undefined)}
      onConfirm={async () => { await chatApi.deleteTodo(removing.id); load(); }}/>}
  </aside>;
}

export function PersonalTaskPanel({ me, onClose, onCreated }: {
  me: string; onClose(): void; onCreated(): void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function save(title: string, notes: string, due: string) {
    setBusy(true);
    setError("");
    try {
      // Omitting the list selects the caller's primary list. No conversation content is copied or posted.
      await chatApi.createTodo({ title, notes, ...(due && { due }) });
      onCreated();
    } catch (failure) {
      setError(errorText(failure));
      setBusy(false);
    }
  }
  return <aside className="ch-side ch-tasks" aria-label={t("chat.tasks.new")}>
    <header>
      <h2>{t("chat.tasks.new")}</h2>
      <a className="ch-tasks-open-all" href="#/tasks">{t("chat.tasks.openInTasks")}</a>
      <IconButton icon={X} label={t("chat.close")} disabled={busy} onClick={onClose}/>
    </header>
    <div className="ch-tasks-body">
      {error && <p className="ch-error" role="alert">{error}</p>}
      <TaskEditor me={me} busy={busy} cancel={onClose} save={save}/>
    </div>
  </aside>;
}

function TaskEditor({ item, people, me, busy, cancel, save }: {
  item?: SpaceTodoBoardItem; people?: ChatPerson[]; me: string; busy: boolean;
  cancel(): void; save(title: string, notes: string, due: string, to: string): void;
}) {
  const t = useT();
  const [title, setTitle] = useState(item?.title ?? "");
  const [notes, setNotes] = useState(item?.notes ?? "");
  const [due, setDue] = useState(item?.due?.date ?? "");
  const [to, setTo] = useState(me);
  function submit(event: FormEvent) {
    event.preventDefault();
    if (title.trim() && !busy) save(title.trim(), notes.trim(), due, to);
  }
  return <form className="ch-tasks-form" onSubmit={submit}>
    {!item && <small className="ch-tasks-private" aria-live="polite">
      {people && to === me ? <Users size={16} aria-hidden/> : <Lock size={16} aria-hidden/>}
      {t(!people ? "chat.tasks.personalHint" : to === me ? "chat.tasks.spaceHint" : "chat.tasks.invitationHint")}
    </small>}
    <input className="ch-tasks-input" autoFocus required value={title} maxLength={1024} disabled={busy}
      aria-label={t(people ? "chat.tasks.addPlaceholder" : "chat.tasks.column")} placeholder={t("chat.tasks.column")} onChange={(event) => setTitle(event.target.value)}/>
    <textarea aria-label={t("chat.tasks.notes")} placeholder={t("chat.tasks.notes")} rows={2} value={notes} disabled={busy} onChange={event => setNotes(event.target.value)}/>
    <div className="ch-tasks-form-row">
      <label><span>{t("chat.tasks.dueDate")}</span>
        <input type="date" className="ch-tasks-date" value={due} disabled={busy} aria-label={t("chat.tasks.dueDate")} onChange={event => setDue(event.target.value)}/>
      </label>
      {people && <label><span>{t("chat.tasks.assignee")}</span>
        <SelectControl aria-label={t("chat.tasks.assign")} value={to} onChange={event => setTo(event.target.value)} disabled={busy}>
          <option value={me}>{t("chat.you")}</option>
          {people.filter(person => person.id !== me && !person.external).map(person =>
            <option key={person.id} value={person.id}>{person.name}</option>)}
        </SelectControl>
      </label>}
    </div>
    {item && to !== me && <small>{t("chat.tasks.assignHint")}</small>}
    <div className="dialog-actions">
      <Button disabled={busy} onClick={cancel}>{t("chat.cancel")}</Button>
      <Button variant="filled" type="submit" disabled={busy || !title.trim()}>{t(item ? "chat.save" : "chat.tasks.add")}</Button>
    </div>
  </form>;
}
