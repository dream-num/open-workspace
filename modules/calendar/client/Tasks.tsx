import { useCallback, useEffect, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { composing } from "@open-workspace/client-core/text";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { ChevronDown, ChevronRight, Clock3, Link, ListChecks, Plus, Repeat, Star, StarFilled, Trash2 } from "@open-workspace/client-core/ui/icons";
import { knowledgeCapabilities, type KnowledgePassage } from "@open-workspace/core/knowledge";
import type { PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { spaceIdOfTodoList } from "@open-workspace/core/space-todos";
import { addDays, createTimeService, dateOf } from "@open-workspace/intl/time";
import { dateText, timeText } from "./format";
import { PersonalTaskRules } from "./PersonalTaskRules";
import { positionBetween } from "./tasks-layout";
import { TodoPanel, type TodoDraft } from "./TodoPanel";
import { todosApi, type Todo, type TodoList, type TodoView } from "./todos";

/*
 * Tasks, the to-dos' view behind Open Calendar's switch (CAL-001, CAL-004), after Google Tasks as Calendar shows it
 * (docs/ui/calendar.md, "Tasks"): a 256px column with Create 116×56, the filters as 240×32 rows (the chosen one
 * #c2e7ff, radius 100px) and the lists with their counts; a board of 680px cards, one per list shown, each with "Add a
 * task" and its to-dos: an 18px ring that finishes it, the title, and a date chip 24px high. The filters are the
 * requirements': pending, overdue, today, upcoming, without a date, assigned to me, shared with me and done. What is
 * pending waits at the top with its count, apart from the person's own to-dos (CAL-010).
 */

const time = createTimeService();
const filters: TodoView[] = ["all", "starred", "pending", "overdue", "today", "upcoming", "undated", "assigned", "shared", "done"];
const hiddenLists = (me: string) => `ow.calendar.tasks.hidden.${me}`;

export function Tasks({ me, zone, item, list, anchor, passage, onOpenItem }: {
  me: string; zone: TimeZoneId; item?: string; list?: string; anchor?: boolean; passage?: string; onOpenItem: (id?: string) => void;
}) {
  const t = useT();
  const [lists, setLists] = useState<TodoList[]>([]);
  const [todos, setTodos] = useState<Todo[]>([]);
  const [view, setView] = useState<TodoView>("all");
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(hiddenLists(me)) ?? "[]") as string[]));
  const [panel, setPanel] = useState<{ todo?: Todo; draft?: TodoDraft; highlighted?: boolean }>();
  const [highlightedTask, setHighlightedTask] = useState<{ taskId: string; listId: string; moved: boolean }>();
  const [anchorNotice, setAnchorNotice] = useState<string>();
  const [anchorUnavailable, setAnchorUnavailable] = useState(false);
  const [newList, setNewList] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [snack, setSnack] = useState<string>();
  const boardRef = useRef<HTMLElement>(null);
  const load = useCallback(() => {
    void Promise.all([todosApi.lists(), todosApi.items({ timeZone: zone })]).then(([foundLists, found]) => { setLists(foundLists); setTodos(found); setProblem(undefined); },
      (failure: Error) => setProblem(failure.message));
  }, [zone]);
  useEffect(load, [load]);
  const soon = useRef<number>(undefined);
  // Done in one view is done in the other, on every device (CAL-030).
  useLiveEvents(["todos.*"], () => {
    if (soon.current !== undefined) return;
    soon.current = window.setTimeout(() => { soon.current = undefined; load(); }, 150);
  }, load);
  useEffect(() => () => window.clearTimeout(soon.current), []);
  useEffect(() => { if (!snack) return; const timer = window.setTimeout(() => setSnack(undefined), 4000); return () => window.clearTimeout(timer); }, [snack]);
  // A to-do named in the address or cited via a `task` anchor opens its list & panel under live rights.
  useEffect(() => {
    if (!item && !passage) {
      setPanel(undefined);
      setHighlightedTask(undefined);
      setAnchorNotice(undefined);
      setAnchorUnavailable((was) => {
        if (was) setProblem(undefined);
        return false;
      });
      return;
    }
    let current = true;
    void (async () => {
      let targetTaskId = item;
      let requestedList = list;
      if (passage) {
        try {
          const hit = await callCapability<KnowledgePassage>(knowledgeCapabilities.get.id, { id: passage });
          if (!current) return;
          if (hit.anchor.kind !== "task") {
            setPanel(undefined);
            setHighlightedTask(undefined);
            setAnchorNotice(undefined);
            setAnchorUnavailable(true);
            setProblem(t("calendar.tasks.anchorUnavailable"));
            return;
          }
          targetTaskId = hit.anchor.taskId;
          requestedList = hit.anchor.listId;
        } catch {
          if (!current) return;
          setPanel(undefined);
          setHighlightedTask(undefined);
          setAnchorNotice(undefined);
          setAnchorUnavailable(true);
          setProblem(t("calendar.tasks.anchorUnavailable"));
          return;
        }
      }
      if (!targetTaskId) return;
      try {
        const todo = await todosApi.get(targetTaskId);
        if (!current) return;
        if (todo.state === "dismissed") {
          setPanel(undefined);
          setHighlightedTask(undefined);
          setAnchorNotice(undefined);
          setAnchorUnavailable(Boolean(anchor));
          setProblem(t("calendar.tasks.anchorUnavailable"));
          return;
        }
        setAnchorUnavailable(false);
        setProblem(undefined);
        if (anchor) {
          setView(todo.state === "pending" ? "pending" : "all");
          setHidden((previous) => {
            if (!previous.has(todo.list)) return previous;
            const next = new Set(previous);
            next.delete(todo.list);
            localStorage.setItem(hiddenLists(me), JSON.stringify([...next]));
            return next;
          });
          const moved = Boolean(requestedList && requestedList !== todo.list);
          setHighlightedTask({ taskId: todo.id, listId: todo.list, moved });
          setAnchorNotice(moved ? t("calendar.tasks.anchorMoved") : undefined);
        } else {
          setHighlightedTask(undefined);
          setAnchorNotice(undefined);
        }
        setPanel({ todo, highlighted: Boolean(anchor) });
      } catch (failure) {
        if (!current) return;
        setPanel(undefined);
        setHighlightedTask(undefined);
        setAnchorNotice(undefined);
        setAnchorUnavailable(Boolean(anchor));
        setProblem(anchor ? t("calendar.tasks.anchorUnavailable") : (failure instanceof Error ? failure.message : String(failure)));
      }
    })();
    return () => { current = false; };
  }, [item, list, anchor, passage, me, t]);
  useEffect(() => {
    if (!highlightedTask) return;
    const row = boardRef.current?.querySelector<HTMLElement>(`li[data-task-id="${CSS.escape(highlightedTask.taskId)}"]`);
    if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "center" });
  }, [highlightedTask, lists, todos]);

  const today = time.today(zone);
  const top = todos.filter((todo) => !todo.parent);
  const stepsOf = (todo: Todo) => todos.filter((step) => step.parent === todo.id).sort((left, right) => left.position - right.position);
  const pending = top.filter((todo) => todo.state === "pending" && (todo.assignedTo ? todo.assignedTo.id === me : todo.owner.id === me));
  const dayOf = (todo: Todo) => todo.due?.at ? dateOf(time.toLocal(todo.due.at, zone)) : todo.due?.date;
  const matches = (todo: Todo): boolean => {
    switch (view) {
      case "all": return todo.state === "open" || todo.state === "done";
      case "pending": return pending.includes(todo);
      case "overdue": return todo.overdue;
      case "today": return todo.state === "open" && dayOf(todo) === today;
      case "upcoming": return todo.state === "open" && (dayOf(todo) ?? "") > today;
      case "undated": return todo.state === "open" && !todo.due;
      case "assigned": return todo.assignedTo?.id === me || (todo.owner.id === me && Boolean(todo.assignedBy) && todo.assignedBy?.id !== me);
      case "shared": return todo.owner.id !== me && todo.related.some((person) => person.id === me);
      case "starred": return todo.state === "open" && todo.starred;
      case "done": return todo.state === "done";
      default: return false;
    }
  };
  const counts = (list: string) => top.filter((todo) => todo.list === list && todo.state === "open").length;
  const toggle = (id: string) => {
    const next = new Set(hidden);
    if (next.has(id)) next.delete(id); else next.add(id);
    setHidden(next);
    localStorage.setItem(hiddenLists(me), JSON.stringify([...next]));
  };
  const changed = (message: string, keepOpen?: boolean) => { if (!keepOpen) { setPanel(undefined); onOpenItem(undefined); } setSnack(message); load(); };
  const fail = (failure: unknown) => setProblem(failure instanceof Error ? failure.message : String(failure));
  const listName = (list: TodoList) => list.primary && list.title === "My tasks" ? t("calendar.tasks.myTasks") : list.title;
  const shownLists = lists.filter((list) => !hidden.has(list.id));
  // A filter shows the to-dos that match it, and a step that matches when its parent does not, as one of its own.
  const shownTop = top.filter(matches);
  const filtered = [...shownTop, ...todos.filter((todo) => todo.parent && view !== "pending" && matches(todo) && !shownTop.some((parent) => parent.id === todo.parent))];

  return <div className="cal-body cal-tasks">
    <aside className="cal-side cal-tasks-side" aria-label={t("calendar.tasks.sidePanel")}>
      <button type="button" className="cal-create cal-tasks-create" onClick={() => setPanel({ draft: {} })}><Plus size={24}/>{t("calendar.create")}</button>
      <nav aria-label={t("calendar.tasks.filters")}>
        <ul className="cal-tasks-filters">{filters.map((filter) => <li key={filter}>
          <button type="button" aria-current={view === filter ? "page" : undefined} className={view === filter ? "chosen" : ""} onClick={() => setView(filter)}>
            <span>{t(`calendar.tasks.view.${filter}`)}</span>{filter === "pending" && pending.length > 0 && <span className="cal-count">{pending.length}</span>}
          </button>
        </li>)}</ul>
      </nav>
      <section className="cal-list" aria-label={t("calendar.tasks.lists")}>
        <h2>{t("calendar.tasks.lists")}</h2>
        <ul>{lists.map((list) => <li key={list.id}>
          <label><input type="checkbox" checked={!hidden.has(list.id)} onChange={() => toggle(list.id)}/><span>{listName(list)}</span></label>
          <span className="cal-count">{counts(list.id)}</span>
        </li>)}</ul>
        {newList === undefined
          ? <button type="button" className="cal-text-button cal-new-list" onClick={() => setNewList("")}><Plus size={18}/>{t("calendar.tasks.createList")}</button>
          : <input className="cal-new-list-field" aria-label={t("calendar.tasks.listName")} placeholder={t("calendar.tasks.listName")} autoFocus value={newList}
            onChange={(change) => setNewList(change.target.value)} onBlur={() => setNewList(undefined)}
            onKeyDown={(key) => {
              if (composing(key)) return;
              if (key.key === "Escape") setNewList(undefined);
              if (key.key === "Enter" && newList.trim()) { const title = newList.trim(); setNewList(undefined); void todosApi.createList(title).then(() => load(), fail); }
            }}/>}
      </section>
      <PersonalTaskRules/>
    </aside>
    <main ref={boardRef} className="cal-board" aria-label={t("calendar.tasks.title")}>
      {problem && <p className="cal-problem" role="alert" data-anchor-status={anchorUnavailable ? "unavailable" : undefined}>{problem}</p>}
      {anchorNotice && <p className="cal-anchor-notice" role="status" data-anchor-status="moved">{anchorNotice}</p>}
      {view === "all" && pending.length > 0 && <section className="cal-card cal-pending" aria-label={t("calendar.tasks.pendingCount", { count: pending.length })}>
        <h2>{t("calendar.tasks.pendingCount", { count: pending.length })}</h2>
        <ul>{pending.map((todo) => <li key={todo.id} className="cal-todo-row" data-task-id={todo.id} data-anchor-highlight={highlightedTask?.taskId === todo.id ? "true" : undefined}>
          <span className="cal-todo-main">
            <button type="button" className="cal-todo-open" onClick={() => onOpenItem(todo.id)}>{todo.title}</button>
            <TodoChips todo={todo} zone={zone} today={today} me={me}/>
            {todo.sourceChanged && <span>{t("calendar.tasks.minutesChanged")}</span>}
          </span>
          <button type="button" className="cal-text-button" onClick={() => void todosApi.dismiss(todo.id).then(() => changed(t("calendar.tasks.dismissed")), fail)}>{t("calendar.tasks.dismiss")}</button>
          <button type="button" className="cal-tonal" onClick={() => void todosApi.confirm(todo.id, { expectedVersion: todo.version }).then(() => changed(t("calendar.tasks.confirmed")), fail)}>{t("calendar.tasks.confirm")}</button>
        </li>)}</ul>
      </section>}
      {view === "all"
        ? shownLists.map((list) => <ListCard key={list.id} list={list} name={listName(list)} todos={top.filter((todo) => todo.list === list.id && matches(todo))} stepsOf={stepsOf}
          highlightedTaskId={highlightedTask?.taskId} highlightedListId={highlightedTask?.listId}
          zone={zone} today={today} me={me} onOpen={(todo) => onOpenItem(todo.id)} onChanged={changed} onFail={fail}/>)
        : <ListCard name={t(`calendar.tasks.view.${view}`)} todos={filtered} stepsOf={stepsOf}
          highlightedTaskId={highlightedTask?.taskId} highlightedListId={highlightedTask?.listId}
          zone={zone} today={today} me={me} onOpen={(todo) => onOpenItem(todo.id)} onChanged={changed} onFail={fail}/>}
    </main>
    {panel && <TodoPanel key={panel.todo?.id ?? "new"} todo={panel.todo} draft={panel.draft} highlighted={panel.highlighted} lists={lists} zone={zone} me={me}
      onClose={() => { setPanel(undefined); onOpenItem(undefined); }} onChanged={changed}/>}
    {snack && <div className="cal-snackbar" role="status">{snack}</div>}
  </div>;
}

/** The chips under a to-do's title: when it is due (overdue in red), when it is planned, its repetition, its steps, its people and its source. */
export function TodoChips({ todo, zone, today, me }: { todo: Todo; zone: TimeZoneId; today: PlainDate; me?: string }) {
  const t = useT();
  const locale = useLocale();
  const dayWord = (date: PlainDate) => date === today ? t("calendar.tasks.today") : date === addDays(today, 1) ? t("calendar.tasks.tomorrow") : date === addDays(today, -1) ? t("calendar.tasks.yesterday")
    : dateText(date, locale, { weekday: "short", month: "short", day: "numeric" });
  const due = todo.due && (todo.due.at
    ? t("calendar.tasks.dayAndTime", { day: dayWord(dateOf(time.toLocal(todo.due.at, zone))), time: timeText(todo.due.at, zone, locale) })
    : dayWord(todo.due.date));
  return <span className="cal-chips">
    {todo.acceptedInMeeting && <span className="cal-date-chip cal-accepted-chip" data-testid="accepted-in-meeting">{t("calendar.tasks.acceptedInMeeting")}</span>}
    {me && todo.owner.id !== me && todo.owner.name && <span className="cal-date-chip">{todo.owner.name}</span>}
    {due && <span className={`cal-date-chip ${todo.overdue ? "overdue" : ""}`} aria-label={t(todo.overdue ? "calendar.tasks.overdueOn" : "calendar.tasks.dueOn", { when: due })}><Clock3 size={14} aria-hidden/>{due}</span>}
    {todo.planned && <span className={`cal-date-chip planned ${todo.planned.afterDue ? "overdue" : ""}`} aria-label={t("calendar.tasks.plannedAt", { when: t("calendar.tasks.dayAndTime", { day: dayWord(dateOf(time.toLocal(todo.planned.startAt, zone))), time: timeText(todo.planned.startAt, zone, locale) }) })}>
      <ListChecks size={14} aria-hidden/>{t("calendar.tasks.dayAndTime", { day: dayWord(dateOf(time.toLocal(todo.planned.startAt, zone))), time: timeText(todo.planned.startAt, zone, locale) })}</span>}
    {todo.repeat && <span className="cal-chip-icon" title={t("calendar.repeats")} aria-label={t("calendar.repeats")}><Repeat size={14}/></span>}
    {todo.steps.total > 0 && <span className="cal-steps-count" aria-label={t("calendar.tasks.stepsDone", { done: todo.steps.done, total: todo.steps.total })}>{todo.steps.done}/{todo.steps.total}</span>}
    {todo.related.length > 0 && <span className="cal-faces" aria-label={t("calendar.tasks.relatedCount", { count: todo.related.length })}>
      {todo.related.slice(0, 3).map((person) => <span key={person.id} className="cal-face" aria-hidden>{[...(person.name ?? person.id)][0]?.toLocaleUpperCase()}</span>)}</span>}
    {todo.source && <span className="cal-chip-icon" aria-label={todo.source.available ? t("calendar.tasks.hasSource") : t("calendar.tasks.sourceUnavailable")}><Link size={14}/></span>}
  </span>;
}

function ListCard({ list, name, todos, stepsOf, highlightedTaskId, highlightedListId, zone, today, me, onOpen, onChanged, onFail }: {
  list?: TodoList; name: string; todos: Todo[]; stepsOf: (todo: Todo) => Todo[]; highlightedTaskId?: string; highlightedListId?: string; zone: TimeZoneId; today: PlainDate; me: string;
  onOpen: (todo: Todo) => void; onChanged: (message: string) => void; onFail: (failure: unknown) => void;
}) {
  const t = useT();
  const [adding, setAdding] = useState<string>();
  const [showDone, setShowDone] = useState(!list);
  const [dragged, setDragged] = useState<string>();
  const open = todos.filter((todo) => todo.state !== "done").sort((left, right) => left.position - right.position);
  const done = todos.filter((todo) => todo.state === "done");
  useEffect(() => {
    if (highlightedTaskId && done.some((todo) => todo.id === highlightedTaskId)) setShowDone(true);
  }, [highlightedTaskId, done]);
  const writable = !list || list.access !== "read";
  const finish = (todo: Todo) => todo.state === "done"
    ? void todosApi.reopen(todo.id).then(() => onChanged(t("calendar.tasks.reopened")), onFail)
    // With open steps, the panel asks what becomes of them.
    : void todosApi.complete(todo.id).then(() => onChanged(t("calendar.tasks.completed")), () => onOpen(todo));
  const toggleStar = (todo: Todo) => {
    const next = !todo.starred;
    void todosApi.update(todo.id, { starred: next }).then(() => onChanged(t(next ? "calendar.tasks.starred" : "calendar.tasks.unstarred")), onFail);
  };
  /** Puts a to-do at an index among the open ones: dragged there, or moved by the keyboard (CAL-004, CAL-052). */
  const place = (todo: Todo, index: number) => {
    const others = open.filter((entry) => entry.id !== todo.id);
    const position = positionBetween(others[index - 1]?.position, others[index]?.position);
    void todosApi.update(todo.id, { position }).then(() => onChanged(t("calendar.tasks.moved")), onFail);
  };
  const keys = (todo: Todo, index: number) => (key: KeyboardEvent) => {
    if (!key.altKey || (key.key !== "ArrowUp" && key.key !== "ArrowDown")) return;
    key.preventDefault();
    const target = index + (key.key === "ArrowUp" ? -1 : 1);
    if (target >= 0 && target < open.length) place(todo, target);
  };
  const drop = (index: number) => (event: DragEvent) => {
    event.preventDefault();
    const todo = open.find((entry) => entry.id === dragged);
    setDragged(undefined);
    if (todo) place(todo, index > open.indexOf(todo) ? index - 1 : index);
  };
  const row = (todo: Todo, index: number, step = false) => <li key={todo.id} className={`cal-todo-row ${todo.state === "done" ? "done" : ""} ${step ? "step" : ""}`}
    data-task-id={todo.id} data-anchor-highlight={highlightedTaskId === todo.id ? "true" : undefined}
    draggable={!step && writable && todo.state !== "done" && list !== undefined} onDragStart={() => setDragged(todo.id)} onDragOver={(event) => { if (dragged) event.preventDefault(); }}
    onDrop={step ? undefined : drop(index)}>
    <button type="button" className={`cal-ring ${todo.state === "done" ? "done" : ""}`} disabled={todo.access === "read" || todo.state === "pending"}
      aria-label={t(todo.state === "done" ? "calendar.tasks.markUncompletedNamed" : "calendar.tasks.markCompletedNamed", { title: todo.title })} onClick={() => finish(todo)}/>
    <span className="cal-todo-main">
      <button type="button" className="cal-todo-open" onClick={() => onOpen(todo)} onKeyDown={step ? undefined : keys(todo, index)}
        aria-keyshortcuts={step ? undefined : "Alt+ArrowUp Alt+ArrowDown"}>{todo.title}</button>
      <TodoChips todo={todo} zone={zone} today={today} me={me}/>
    </span>
    {todo.state !== "pending" && <button type="button" className={`cal-round tiny cal-star ${todo.starred ? "starred" : ""}`} disabled={todo.access === "read"}
      aria-pressed={todo.starred} aria-label={t(todo.starred ? "calendar.tasks.unstarNamed" : "calendar.tasks.starNamed", { title: todo.title })}
      title={t(todo.starred ? "calendar.tasks.unstar" : "calendar.tasks.star")} onClick={() => toggleStar(todo)}>
      {todo.starred ? <StarFilled size={18}/> : <Star size={18}/>}
    </button>}
  </li>;
  return <section className="cal-card" aria-label={name} data-list-id={list?.id} data-anchor-list={list && list.id === highlightedListId ? "true" : undefined}>
    <h2>{name}{list && !list.primary && !spaceIdOfTodoList(list.id) && list.access === "manage" && <button type="button" className="cal-round tiny" aria-label={t("calendar.tasks.deleteList", { name })}
      title={t("calendar.tasks.deleteList", { name })} onClick={() => void todosApi.deleteList(list.id).then(() => onChanged(t("calendar.tasks.listDeleted")), onFail)}><Trash2 size={16}/></button>}</h2>
    {list && writable && (adding === undefined
      ? <button type="button" className="cal-add-task" onClick={() => setAdding("")}><Plus size={20}/>{t("calendar.tasks.addTask")}</button>
      : <input className="cal-add-field" aria-label={t("calendar.tasks.addTitle")} placeholder={t("calendar.tasks.addTitle")} autoFocus value={adding}
        onChange={(change) => setAdding(change.target.value)} onBlur={() => { if (!adding?.trim()) setAdding(undefined); }}
        onKeyDown={(key) => {
          if (composing(key)) return;
          if (key.key === "Escape") setAdding(undefined);
          if (key.key === "Enter" && adding?.trim()) {
            const title = adding.trim();
            setAdding("");
            void todosApi.create({ title, list: list.id }).then(() => onChanged(t("calendar.tasks.created")), onFail);
          }
        }}/>)}
    <ul className="cal-todos" onDragOver={(event) => { if (dragged) event.preventDefault(); }} onDrop={drop(open.length)}>
      {open.map((todo, index) => [row(todo, index), ...stepsOf(todo).map((step) => row(step, index, true))])}
    </ul>
    {open.length === 0 && done.length === 0 && <p className="cal-muted cal-empty">{t("calendar.tasks.empty")}</p>}
    {done.length > 0 && <>
      <button type="button" className="cal-done-toggle" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>
        {showDone ? <ChevronDown size={18}/> : <ChevronRight size={18}/>}{t("calendar.tasks.completedCount", { count: done.length })}</button>
      {showDone && <ul className="cal-todos">{done.map((todo, index) => row(todo, index))}</ul>}
    </>}
  </section>;
}
