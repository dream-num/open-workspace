import { chatRoute, type ConversationView, type SpaceTodoBoardItem, type SpaceTodoBoardView } from "@open-workspace/chat-contracts";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { Check, ChevronDown, ChevronRight, Clock3, Link as LinkIcon, Lock, Plus, X } from "@open-workspace/client-core/ui/icons";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { chatApi } from "./api";

/*
 * A space's shared task board inside Chat (CA4; requirements-agent-host, AGH-230 to AGH-234). Every member sees the
 * confirmed open and completed items with who owns each, when it is due, and which thread it came from; members add
 * their own items by hand without needing any agent. Pending commitment proposals appear only in a private section
 * for their owner until confirmed, and only a to-do's owner may mark it done. Live events keep the board in sync with
 * Calendar's Tasks view and with check-mark reactions.
 */

function sourceHref(item: SpaceTodoBoardItem, conversation: string): string | undefined {
  if (!item.source?.available || item.source.type !== "chat.conversation" || item.source.id !== conversation) return undefined;
  const anchor = item.source.anchor;
  if (!anchor || anchor.kind !== "message") return undefined;
  return "#" + chatRoute({ conversation, ...(anchor.thread ? { thread: anchor.thread } : {}), message: anchor.id });
}

export function SpaceTasksPanel({ conversation, me, onClose }: { conversation: ConversationView; me: string; onClose(): void }) {
  const t = useT();
  const [board, setBoard] = useState<SpaceTodoBoardView>();
  const [title, setTitle] = useState("");
  const [due, setDue] = useState("");
  const [showDone, setShowDone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const load = useCallback(() => {
    void chatApi.spaceTodos(conversation.id).then((found) => {
      if (mounted.current) { setBoard(found); setError(""); }
    }, (failure) => {
      if (mounted.current) setError(errorText(failure));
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

  async function act(work: () => Promise<unknown>) {
    setError("");
    setBusy(true);
    try { await work(); load(); }
    catch (failure) { setError(errorText(failure)); }
    finally { setBusy(false); }
  }

  async function add(event: FormEvent) {
    event.preventDefault();
    const clean = title.trim();
    if (!clean || !board) return;
    await act(async () => {
      await chatApi.createSpaceTodo({ list: board.list, title: clean, ...(due ? { due } : {}) });
      setTitle("");
      setDue("");
    });
  }

  const open = (board?.items ?? []).filter((item) => item.state === "open");
  const done = (board?.items ?? []).filter((item) => item.state === "done");
  const pending = board?.pending ?? [];

  return <aside className="ch-side ch-tasks" aria-label={t("chat.tasks.title")}>
    <header>
      <div>
        <h2>{t("chat.tasks.title")}</h2>
        <a className="ch-tasks-open-all" href="#/calendar/tasks">{t("chat.tasks.openInTasks")}</a>
      </div>
      <button type="button" className="ch-icon-button" aria-label={t("chat.close")} onClick={onClose}><X size={20}/></button>
    </header>
    {error && <p className="ch-error" role="alert">{error}</p>}
    {!board && !error && <p className="ch-note" role="status">{t("chat.loading")}</p>}
    {board && <div className="ch-tasks-body">
      <label className="ch-check ch-tasks-pref">
        <input type="checkbox" checked={board.remindInPrivate} disabled={busy}
          onChange={(event) => void act(() => chatApi.setSpaceTodoPreferences(conversation.id, event.target.checked))}/>
        <span>{t("chat.tasks.remindPrivate")}</span>
      </label>

      {pending.length > 0 && <section className="ch-tasks-pending" aria-label={t("chat.tasks.pendingTitle")}>
        <div className="ch-tasks-pending-head">
          <h3>{t("chat.tasks.pendingCount", { count: pending.length })}</h3>
          <span className="ch-tasks-private"><Lock size={12} aria-hidden/>{t("chat.tasks.onlyYou")}</span>
        </div>
        <ul>{pending.map((item) => {
          const href = sourceHref(item, conversation.id);
          return <li key={item.id} className="ch-task-pending-row">
            <div className="ch-task-info">
              <strong>{item.title}</strong>
              <span className="ch-task-meta">
                {item.due?.date && <span className="ch-task-due"><Clock3 size={12} aria-hidden/>{item.due.date}</span>}
                {href && <a className="ch-task-source" href={href}><LinkIcon size={12} aria-hidden/>{t("chat.tasks.sourceMessage")}</a>}
              </span>
            </div>
            <div className="ch-task-pending-actions">
              <button type="button" className="text-button" disabled={busy} onClick={() => void act(() => chatApi.dismissTodo(item.id))}>{t("chat.tasks.dismiss")}</button>
              <button type="button" className="text-button ch-task-confirm" disabled={busy} onClick={() => void act(() => chatApi.confirmTodo(item.id, item.version))}>{t("chat.tasks.confirm")}</button>
            </div>
          </li>;
        })}</ul>
      </section>}

      {board.canCreate && <form className="ch-tasks-form" onSubmit={(event) => void add(event)}>
        <input className="ch-tasks-input" value={title} maxLength={1024} disabled={busy}
          aria-label={t("chat.tasks.addPlaceholder")} placeholder={t("chat.tasks.addPlaceholder")}
          onChange={(event) => setTitle(event.target.value)}/>
        <div className="ch-tasks-form-row">
          <input type="date" className="ch-tasks-date" value={due} disabled={busy}
            aria-label={t("chat.tasks.dueDate")} onChange={(event) => setDue(event.target.value)}/>
          <button type="submit" className="text-button ch-tasks-add" disabled={busy || !title.trim()}>
            <Plus size={16} aria-hidden/>{t("chat.tasks.add")}
          </button>
        </div>
      </form>}

      <section className="ch-tasks-list" aria-label={t("chat.tasks.open")}>
        {open.length === 0 ? <p className="ch-empty">{t("chat.tasks.empty")}</p>
          : <ul>{open.map((item) => {
            const mine = item.owner.id === me && item.access === "manage";
            const href = sourceHref(item, conversation.id);
            return <li key={item.id} className="ch-task-row" data-todo={item.id} data-state={item.state}>
              <button type="button" className="ch-task-ring" disabled={busy || !mine}
                title={mine ? t("chat.tasks.markDone") : t("chat.tasks.ownerOnly")}
                aria-label={t("chat.tasks.markDoneNamed", { title: item.title })}
                onClick={() => void act(() => chatApi.completeTodo(item.id))}/>
              <div className="ch-task-info">
                <span className="ch-task-title">{item.title}</span>
                <span className="ch-task-meta">
                  <span className="ch-task-owner">{item.owner.name ?? item.owner.id}</span>
                  {item.due?.date && <span className={`ch-task-due ${item.overdue ? "overdue" : ""}`}>
                    <Clock3 size={12} aria-hidden/>{item.due.date}{item.overdue ? ` · ${t("chat.tasks.overdue")}` : ""}
                  </span>}
                  {href && <a className="ch-task-source" href={href}><LinkIcon size={12} aria-hidden/>{t("chat.tasks.thread")}</a>}
                </span>
              </div>
            </li>;
          })}</ul>}
      </section>

      {done.length > 0 && <section className="ch-tasks-done" aria-label={t("chat.tasks.completedCount", { count: done.length })}>
        <button type="button" className="ch-tasks-done-toggle" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>
          {showDone ? <ChevronDown size={16}/> : <ChevronRight size={16}/>}{t("chat.tasks.completedCount", { count: done.length })}
        </button>
        {showDone && <ul>{done.map((item) => {
          const mine = item.owner.id === me && item.access === "manage";
          return <li key={item.id} className="ch-task-row done" data-todo={item.id} data-state={item.state}>
            <button type="button" className="ch-task-ring done" disabled={busy || !mine}
              title={mine ? t("chat.tasks.reopen") : t("chat.tasks.ownerOnly")}
              aria-label={t("chat.tasks.reopenNamed", { title: item.title })}
              onClick={() => void act(() => chatApi.reopenTodo(item.id))}><Check size={12} aria-hidden/></button>
            <div className="ch-task-info">
              <span className="ch-task-title">{item.title}</span>
              <span className="ch-task-meta"><span className="ch-task-owner">{item.owner.name ?? item.owner.id}</span></span>
            </div>
          </li>;
        })}</ul>}
      </section>}
    </div>}
  </aside>;
}
