import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type DragEvent, type KeyboardEvent } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useSidebarHeaderAction } from "@open-workspace/client-core/interface";
import { composing } from "@open-workspace/client-core/text";
import { useLiveEvents } from "@open-workspace/client-core/live";
import {
  AlignLeft, CalendarDays, Check, ChevronDown, ChevronRight, Clock3,
  EllipsisVertical, Flag, GripVertical, ListChecks, Pencil, Plus, Repeat, Star, StarFilled, Trash2, X,
} from "@open-workspace/client-core/ui/icons";
import { knowledgeCapabilities, type KnowledgePassage } from "@open-workspace/core/knowledge";
import type { PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { spaceIdOfTodoList } from "@open-workspace/core/space-todos";
import { addDays, createTimeService, dateOf } from "@open-workspace/intl/time";
import { dateText, timeRangeText, timeText } from "./format";
import { PersonalTaskRules } from "./PersonalTaskRules";
import { positionBetween } from "./tasks-layout";
import { TodoSourceLink } from "./TodoSourceLink";
import { TodoPanel, type TodoDraft } from "./TodoPanel";
import { dueInput, todosApi, type Todo, type TodoList, type TodoView } from "./todos";

/*
 * Tasks, aligned 1:1 with Google Tasks (docs/ui/calendar.md, "Tasks"): a 256px sidebar with Create (116x56),
 * All tasks, Starred, smart filters, collapsible Lists with checkboxes/counts and "+ Create new list"; a board
 * with a centered 680px card when one list is shown and horizontal side-by-side list cards when multiple lists
 * are checked; List options (⋮) menu for sorting, renaming, deleting lists and clearing completed tasks;
 * inline "+ Add a task" composer with Details and Today/Tomorrow/date-time chips; and inline-expanded task
 * editing on click with hover drag handle, options menu, star toggle, and Undo snackbar.
 */

const time = createTimeService();
const primaryFilters: TodoView[] = ["all", "starred"];
const smartFilters: TodoView[] = ["pending", "overdue", "today", "upcoming", "undated", "assigned", "shared", "done"];
const hiddenListsKey = (me: string) => `ow.calendar.tasks.hidden.${me}`;
const sortKey = (me: string, listId: string) => `ow.calendar.tasks.sort.${me}.${listId}`;

type SortMode = "order" | "date" | "starred" | "title";
interface SnackState { text: string; undo?: () => void }

// Keep the board data and filter in Calendar while only the active view contributes page regions.
export function useTasksView({ active, me, zone, item, list, anchor, passage, onOpenItem }: {
  active: boolean; me: string; zone: TimeZoneId; item?: string; list?: string; anchor?: boolean; passage?: string; onOpenItem: (id?: string) => void;
}) {
  const t = useT();
  const headerAction = useSidebarHeaderAction();
  const [loadedLists, setLists] = useState<TodoList[]>();
  const [todos, setTodos] = useState<Todo[]>([]);
  const [view, setView] = useState<TodoView>("all");
  const [listsOpen, setListsOpen] = useState(true);
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(hiddenListsKey(me)) ?? "[]") as string[]));
  const [panel, setPanel] = useState<{ todo?: Todo; draft?: TodoDraft; highlighted?: boolean }>();
  const [highlightedTask, setHighlightedTask] = useState<{ taskId: string; listId: string; moved: boolean }>();
  const [anchorNotice, setAnchorNotice] = useState<string>();
  const [anchorUnavailable, setAnchorUnavailable] = useState(false);
  const [newList, setNewList] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const [snack, setSnack] = useState<SnackState>();
  const boardRef = useRef<HTMLElement>(null);
  const boardScroll = useRef({ top: 0, left: 0 });
  useLayoutEffect(() => {
    if (active) boardRef.current?.scrollTo(boardScroll.current);
  }, [active]);
  const requested = useRef(0);
  const load = useCallback(() => {
    if (!active) return;
    const request = ++requested.current;
    void Promise.all([todosApi.lists(), todosApi.items({ timeZone: zone })]).then(([foundLists, found]) => {
      if (request !== requested.current) return;
      setLists(foundLists);
      setTodos(found);
      setProblem(undefined);
    }, (failure: Error) => { if (request === requested.current) setProblem(failure.message); });
  }, [active, zone]);
  useEffect(load, [load]);
  const soon = useRef<number>(undefined);
  useLiveEvents(active ? ["todos.*"] : [], () => {
    if (soon.current !== undefined) return;
    soon.current = window.setTimeout(() => { soon.current = undefined; load(); }, 150);
  }, load);
  useEffect(() => () => {
    window.clearTimeout(soon.current);
    soon.current = undefined;
  }, [active]);
  useEffect(() => {
    if (!snack) return;
    const timer = window.setTimeout(() => setSnack(undefined), 5000);
    return () => window.clearTimeout(timer);
  }, [snack]);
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
            localStorage.setItem(hiddenListsKey(me), JSON.stringify([...next]));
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
  }, [active, item, list, anchor, passage, me, t]);
  useEffect(() => {
    if (!highlightedTask) return;
    const row = boardRef.current?.querySelector<HTMLElement>('li[data-anchor-highlight="true"]');
    if (row && typeof row.scrollIntoView === "function") row.scrollIntoView({ block: "center" });
  }, [highlightedTask, loadedLists, todos]);

  if (!active) return;
  const lists = loadedLists ?? [];
  const today = time.today(zone);
  const top = todos.filter((todo) => !todo.parent);
  const stepsOf = (todo: Todo) => todos.filter((step) => step.parent === todo.id).sort((left, right) => left.position - right.position);
  const pending = top.filter((todo) => todo.state === "pending" && (todo.assignedTo ? todo.assignedTo.id === me : todo.owner.id === me));
  const starredCount = top.filter((todo) => todo.state === "open" && todo.starred).length;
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
  // My Tasks also shows the caller's space work. Both rows act on the same record.
  const inList = (todo: Todo, list: TodoList) => todo.list === list.id
    || (list.primary && list.owner.id === me && (todo.owner.id === me || todo.following === true) && Boolean(spaceIdOfTodoList(todo.list)));
  const counts = (list: TodoList) => top.filter((todo) => inList(todo, list) && todo.state === "open").length;
  const toggle = (id: string) => {
    const next = new Set(hidden);
    if (next.has(id)) next.delete(id); else next.add(id);
    setHidden(next);
    localStorage.setItem(hiddenListsKey(me), JSON.stringify([...next]));
  };
  const changed = (message: string, options?: boolean | { keepOpen?: boolean; undo?: () => void }) => {
    const keepOpen = typeof options === "boolean" ? options : options?.keepOpen;
    const undo = typeof options === "object" ? options?.undo : undefined;
    if (!keepOpen) { setPanel(undefined); onOpenItem(undefined); }
    setSnack({ text: message, undo });
    load();
  };
  const fail = (failure: unknown) => setProblem(failure instanceof Error ? failure.message : String(failure));
  const listName = (list: TodoList) => list.primary && list.title === "My tasks" ? t("calendar.tasks.myTasks") : list.title;
  const shownLists = lists.filter((list) => !hidden.has(list.id));
  const shownTop = top.filter(matches);
  const filtered = [...shownTop, ...todos.filter((todo) => todo.parent && view !== "pending" && matches(todo) && !shownTop.some((parent) => parent.id === todo.parent))];
  const multiColumn = view === "all" && shownLists.length > 1;

  const sidebar = (
    <aside className="cal-side cal-tasks-side" aria-label={t("calendar.tasks.sidePanel")}>
      {!headerAction && <button type="button" className="cal-create cal-tasks-create" onClick={() => setPanel({ draft: {} })}><Plus size={24}/>{t("calendar.create")}</button>}
      <nav aria-label={t("calendar.tasks.filters")}>
        <ul className="cal-tasks-filters">
          {primaryFilters.map((filter) => <li key={filter}>
            <button type="button" aria-current={view === filter ? "page" : undefined} className={view === filter ? "chosen" : ""} onClick={() => setView(filter)}>
              <span className="cal-filter-label">
                {filter === "all" ? <ListChecks size={18} filled={view === filter} aria-hidden/> : <Star size={18} filled={view === filter} aria-hidden/>}
                <span>{t(`calendar.tasks.view.${filter}`)}</span>
              </span>
              {filter === "starred" && starredCount > 0 && <span className="cal-count" aria-hidden>{starredCount}</span>}
            </button>
          </li>)}
        </ul>
        <div className="cal-side-divider" role="separator"/>
        <ul className="cal-tasks-filters cal-tasks-smart">
          {smartFilters.map((filter) => <li key={filter}>
            <button type="button" aria-current={view === filter ? "page" : undefined} className={view === filter ? "chosen" : ""} onClick={() => setView(filter)}>
              <span>{t(`calendar.tasks.view.${filter}`)}</span>
              {filter === "pending" && pending.length > 0 && <span className="cal-count">{pending.length}</span>}
            </button>
          </li>)}
        </ul>
      </nav>
      <section className="cal-list" aria-label={t("calendar.tasks.lists")}>
        <h2>
          <button type="button" className="cal-list-collapse" aria-expanded={listsOpen} onClick={() => setListsOpen(!listsOpen)}>
            <span>{t("calendar.tasks.lists")}</span>
            {listsOpen ? <ChevronDown size={16} aria-hidden/> : <ChevronRight size={16} aria-hidden/>}
          </button>
        </h2>
        {listsOpen && <>
          <ul>{lists.map((list) => <li key={list.id}>
            <label><Checkbox checked={!hidden.has(list.id)} onChange={() => toggle(list.id)}/><span>{listName(list)}</span></label>
            <span className="cal-count">{counts(list)}</span>
          </li>)}</ul>
          {newList === undefined
            ? <button type="button" className="cal-text-button cal-new-list" onClick={() => setNewList("")}>{t("calendar.tasks.createList")}</button>
            : <input className="cal-new-list-field" aria-label={t("calendar.tasks.listName")} placeholder={t("calendar.tasks.listName")} autoFocus value={newList}
              onChange={(change) => setNewList(change.target.value)} onBlur={() => setNewList(undefined)}
              onKeyDown={(key) => {
                if (composing(key)) return;
                if (key.key === "Escape") setNewList(undefined);
                if (key.key === "Enter" && newList.trim()) { const title = newList.trim(); setNewList(undefined); void todosApi.createList(title).then(() => load(), fail); }
              }}/>}
        </>}
      </section>
      <PersonalTaskRules/>
    </aside>
  );

  const sidebarAction = headerAction ? <IconButton icon={Plus} size="sm" label={t("calendar.create")} onClick={() => setPanel({ draft: {} })}/> : undefined;
  const content = <>
    <main ref={boardRef} className={`cal-board ${multiColumn ? "multi-column" : ""}`} aria-label={t("calendar.tasks.title")}
      onScroll={({ currentTarget }) => {
        // Calendar can reuse this element before the parent layout effect cleans up.
        boardScroll.current = { top: currentTarget.scrollTop, left: currentTarget.scrollLeft };
      }}>
      {problem && <p className="cal-problem" role="alert" data-anchor-status={anchorUnavailable ? "unavailable" : undefined}>{problem}</p>}
      {anchorNotice && <p className="cal-anchor-notice" role="status" data-anchor-status="moved">{anchorNotice}</p>}
      {!loadedLists && !problem && <LoadingBar label={t("calendar.tasksPanel.loading")}/>}
      {view === "all" && pending.length > 0 && <section className="cal-card cal-pending" aria-label={t("calendar.tasks.pendingCount", { count: pending.length })}>
        <h2>{t("calendar.tasks.pendingCount", { count: pending.length })}</h2>
        <ul>{pending.map((todo) => <li key={todo.id} className="cal-todo-row" data-task-id={todo.id} data-anchor-highlight={highlightedTask?.taskId === todo.id ? "true" : undefined}>
          <span className="cal-todo-main">
            <button type="button" className="cal-todo-open" onClick={() => onOpenItem(todo.id)}>{todo.title}</button>
            <TodoChips todo={todo} zone={zone} today={today} me={me} spaceName={lists.find((entry) => entry.id === todo.list)?.title}/>
            {todo.sourceChanged && <span>{t("calendar.tasks.minutesChanged")}</span>}
          </span>
          <button type="button" className="cal-text-button" onClick={() => void todosApi.dismiss(todo.id).then(() => changed(t("calendar.tasks.dismissed")), fail)}>{t("calendar.tasks.dismiss")}</button>
          <button type="button" className="cal-tonal" onClick={() => void todosApi.confirm(todo.id, { expectedVersion: todo.version }).then(() => changed(t("calendar.tasks.confirmed")), fail)}>{t("calendar.tasks.confirm")}</button>
        </li>)}</ul>
      </section>}
      {loadedLists && <div className={`cal-board-cards ${multiColumn ? "multi-column" : ""}`}>
        {view === "all"
          ? shownLists.map((list) => <ListCard key={list.id} list={list} allLists={lists} listNameOf={listName} name={listName(list)}
            todos={top.filter((todo) => inList(todo, list) && matches(todo))} stepsOf={stepsOf}
            highlightedTaskId={highlightedTask?.taskId} highlightedListId={highlightedTask?.listId}
            zone={zone} today={today} me={me} onOpen={(todo) => onOpenItem(todo.id)} onChanged={changed} onFail={fail}/>)
          : <ListCard allLists={lists} listNameOf={listName} name={t(`calendar.tasks.view.${view}`)} todos={filtered} stepsOf={stepsOf}
            highlightedTaskId={highlightedTask?.taskId} highlightedListId={highlightedTask?.listId}
            zone={zone} today={today} me={me} onOpen={(todo) => onOpenItem(todo.id)} onChanged={changed} onFail={fail}/>}
      </div>}
    </main>
    {panel && <TodoPanel key={panel.todo?.id ?? "new"} todo={panel.todo} draft={panel.draft} highlighted={panel.highlighted} lists={lists} zone={zone} me={me}
      onClose={() => { setPanel(undefined); onOpenItem(undefined); }} onChanged={(message, keepOpen) => changed(message, keepOpen)}/>}
    {snack && <div className="cal-snackbar" role="status">
      <span>{snack.text}</span>
      <span className="cal-snackbar-actions">
        {snack.undo && <button type="button" className="cal-snackbar-undo" onClick={() => { const fn = snack.undo; setSnack(undefined); fn?.(); }}>{t("calendar.undo")}</button>}
        <button type="button" className="cal-round tiny" aria-label={t("calendar.close")} onClick={() => setSnack(undefined)}><X size={16}/></button>
      </span>
    </div>}
  </>;
  return { sidebar, sidebarAction, content };
}

/** The original Chat text and permalink stay in Details. Do not repeat either under the same title. */
function notesPreview(todo: Todo) {
  if (todo.source?.type !== "chat.conversation" || !todo.notes) return todo.notes;
  const first = todo.notes.split("\n\n", 1)[0].trim();
  const text = first.replace(/\s+/g, " ");
  if (/^(?:https?:\/\/[^/]+)?\/#\/chat\//.test(first) || text === todo.title || (todo.title.length === 120 && text.startsWith(todo.title))) return undefined;
  return first;
}

/** The chips under a to-do's title: when it is due (overdue in red), when it is planned, its repetition, its steps, its people and its source. */
export function TodoChips({ todo, zone, today, me, spaceName, onClearDue }: {
  spaceName?: string;
  todo: Todo; zone: TimeZoneId; today: PlainDate; me: string; onClearDue?: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const dayWord = (date: PlainDate) => date === today ? t("calendar.tasks.today") : date === addDays(today, 1) ? t("calendar.tasks.tomorrow") : date === addDays(today, -1) ? t("calendar.tasks.yesterday")
    : dateText(date, locale, { weekday: "short", month: "short", day: "numeric" });
  const due = todo.due && (todo.due.at
    ? t("calendar.tasks.dayAndTime", { day: dayWord(dateOf(time.toLocal(todo.due.at, zone))), time: timeText(todo.due.at, zone, locale) })
    : dayWord(todo.due.date));
  const planned = todo.planned && t("calendar.tasks.dayAndTime", {
    day: dayWord(dateOf(time.toLocal(todo.planned.startAt, zone))),
    time: timeRangeText(todo.planned.startAt, todo.planned.endAt, zone, locale),
  });
  return <span className="cal-chips">
    <TodoSourceLink todo={todo} spaceName={spaceName} me={me}/>
    {todo.acceptedInMeeting && <span className="cal-date-chip cal-accepted-chip" data-testid="accepted-in-meeting">{t("calendar.tasks.acceptedInMeeting")}</span>}
    {me && todo.owner.id !== me && todo.owner.name && <span className="cal-date-chip"><PersonChip id={todo.owner.id} name={todo.owner.name} size={22}/></span>}
    {due && <span className={`cal-date-chip ${todo.overdue ? "overdue" : ""}`} aria-label={t(todo.overdue ? "calendar.tasks.overdueOn" : "calendar.tasks.dueOn", { when: due })}>
      <Flag size={14} aria-hidden/>
      <span>{t("calendar.tasks.dueOn", { when: due })}</span>
      {onClearDue && <button type="button" className="cal-chip-clear" aria-label={t("calendar.tasks.clearDue")} title={t("calendar.tasks.clearDue")}
        onClick={(event) => { event.stopPropagation(); onClearDue(); }}><X size={14}/></button>}
    </span>}
    {planned && <span className={`cal-date-chip planned ${todo.planned?.afterDue ? "overdue" : ""}`} aria-label={t("calendar.tasks.plannedAt", { when: planned })}>
      <Clock3 size={14} aria-hidden/><span title={planned}>{planned}</span></span>}
    {todo.repeat && <span className="cal-chip-icon" title={t("calendar.repeats")} aria-label={t("calendar.repeats")}><Repeat size={14}/></span>}
    {todo.steps.total > 0 && <span className="cal-steps-count" aria-label={t("calendar.tasks.stepsDone", { done: todo.steps.done, total: todo.steps.total })}>{todo.steps.done}/{todo.steps.total}</span>}
    {todo.related.length > 0 && <span className="cal-faces" aria-label={t("calendar.tasks.relatedCount", { count: todo.related.length })}>
      {todo.related.slice(0, 3).map((person) => <PersonChip key={person.id} id={person.id} name={person.name} size={20} avatarOnly/>)}</span>}
  </span>;
}

function sortTodos(todos: Todo[], mode: SortMode, locale: string): Todo[] {
  const copy = [...todos];
  switch (mode) {
    case "date":
      return copy.sort((a, b) => {
        const da = a.due?.at ?? a.due?.date ?? "9999-12-31";
        const db = b.due?.at ?? b.due?.date ?? "9999-12-31";
        return da.localeCompare(db) || a.position - b.position;
      });
    case "starred":
      return copy.sort((a, b) => Number(b.starred) - Number(a.starred) || a.position - b.position);
    case "title":
      return copy.sort((a, b) => a.title.localeCompare(b.title, locale) || a.position - b.position);
    default:
      return copy.sort((a, b) => a.position - b.position);
  }
}

function ListCard({ list, allLists, listNameOf, name, todos, stepsOf, highlightedTaskId, highlightedListId, zone, today, me, onOpen, onChanged, onFail }: {
  list?: TodoList; allLists: TodoList[]; listNameOf: (list: TodoList) => string; name: string; todos: Todo[];
  stepsOf: (todo: Todo) => Todo[]; highlightedTaskId?: string; highlightedListId?: string; zone: TimeZoneId; today: PlainDate; me: string;
  onOpen: (todo: Todo) => void;
  onChanged: (message: string, options?: boolean | { keepOpen?: boolean; undo?: () => void }) => void;
  onFail: (failure: unknown) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const storageId = list?.id ?? name;
  const [sortMode, setSortMode] = useState<SortMode>(() => (localStorage.getItem(sortKey(me, storageId)) as SortMode | null) ?? "order");
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState<string>();
  const [adding, setAdding] = useState(false);
  const [addTitle, setAddTitle] = useState("");
  const [addNotes, setAddNotes] = useState("");
  const [addDueDate, setAddDueDate] = useState<PlainDate | "">("");
  const [addDueTime, setAddDueTime] = useState("");
  const [showAddPicker, setShowAddPicker] = useState(false);
  const [expandedId, setExpandedId] = useState<string>();
  const [taskMenuId, setTaskMenuId] = useState<string>();
  const [addingStepFor, setAddingStepFor] = useState<string>();
  const [stepDraft, setStepDraft] = useState("");
  const [showDone, setShowDone] = useState(!list);
  const [dragged, setDragged] = useState<string>();
  const addTitleRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen && !taskMenuId) return;
    const onPointerDown = (event: PointerEvent) => {
      if (menuRef.current?.contains(event.target as Node)) return;
      if ((event.target as HTMLElement)?.closest?.(".cal-task-menu-wrap")) return;
      setMenuOpen(false);
      setTaskMenuId(undefined);
    };
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") { setMenuOpen(false); setTaskMenuId(undefined); }
    };
    document.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("pointerdown", onPointerDown); window.removeEventListener("keydown", onKey); };
  }, [menuOpen, taskMenuId]);

  const active = todos.filter((todo) => todo.state !== "done");
  // Manual positions belong to a single list. Keep linked space rows outside that ordering.
  const local = list?.primary ? active.filter(todo => todo.list === list.id) : active;
  const open = sortMode === "order" && list?.primary
    ? [...sortTodos(local, sortMode, locale), ...active.filter(todo => todo.list !== list.id)]
    : sortTodos(active, sortMode, locale);
  const done = todos.filter((todo) => todo.state === "done");
  // Clearing a personal list must not delete completed work from a shared space.
  const completedInList = list?.primary ? done.filter(todo => todo.list === list.id) : done;
  useEffect(() => {
    if (highlightedTaskId && done.some((todo) => todo.id === highlightedTaskId)) setShowDone(true);
  }, [highlightedTaskId, done]);
  const writable = !list || list.access !== "read";
  const canManageList = Boolean(list && !list.primary && !spaceIdOfTodoList(list.id) && list.access === "manage");
  const tomorrow = addDays(today, 1);

  const changeSort = (mode: SortMode) => {
    setSortMode(mode);
    localStorage.setItem(sortKey(me, storageId), mode);
    setMenuOpen(false);
  };

  const finish = (todo: Todo) => {
    if (todo.state === "done") {
      void todosApi.reopen(todo.id).then(() => onChanged(t("calendar.tasks.reopened"), {
        undo: () => void todosApi.complete(todo.id).then(() => onChanged(t("calendar.tasks.completed")), onFail),
      }), onFail);
    } else {
      void todosApi.complete(todo.id).then(() => onChanged(t("calendar.tasks.completed"), {
        undo: () => void todosApi.reopen(todo.id).then(() => onChanged(t("calendar.tasks.reopened")), onFail),
      }), () => onOpen(todo));
    }
  };
  const toggleStar = (todo: Todo) => {
    const next = !todo.starred;
    void todosApi.update(todo.id, { starred: next }).then(() => onChanged(t(next ? "calendar.tasks.starred" : "calendar.tasks.unstarred")), onFail);
  };
  const place = (todo: Todo, index: number) => {
    if (!list || todo.list !== list.id) return;
    const others = open.filter((entry) => entry.list === list.id && entry.id !== todo.id);
    const position = positionBetween(others[index - 1]?.position, others[index]?.position);
    void todosApi.update(todo.id, { position }).then(() => onChanged(t("calendar.tasks.moved")), onFail);
  };
  const keys = (todo: Todo, index: number) => (key: KeyboardEvent) => {
    if (!key.altKey || (key.key !== "ArrowUp" && key.key !== "ArrowDown")) return;
    key.preventDefault();
    const target = index + (key.key === "ArrowUp" ? -1 : 1);
    if (target >= 0 && target < local.length) place(todo, target);
  };
  const drop = (index: number) => (event: DragEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const todo = open.find((entry) => entry.id === dragged);
    setDragged(undefined);
    if (todo) place(todo, index > open.indexOf(todo) ? index - 1 : index);
  };
  const submitNewTask = (keepOpen: boolean) => {
    const clean = addTitle.trim();
    if (!clean || !list) {
      if (!keepOpen) setAdding(false);
      return;
    }
    const notes = addNotes.trim() || undefined;
    const due = addDueDate ? dueInput(addDueDate, addDueTime || undefined) : undefined;
    setAddTitle("");
    setAddNotes("");
    setAddDueDate("");
    setAddDueTime("");
    setShowAddPicker(false);
    if (!keepOpen) setAdding(false);
    void todosApi.create({ title: clean, notes, list: list.id, ...(due ? { due, ...(due.includes("T") ? { dueTimeZone: zone } : {}) } : {}) })
      .then(() => {
        onChanged(t("calendar.tasks.created"), true);
        if (keepOpen) window.setTimeout(() => addTitleRef.current?.focus(), 0);
      }, onFail);
  };

  const submitRename = () => {
    if (!list || renaming === undefined) return;
    const clean = renaming.trim();
    setRenaming(undefined);
    if (!clean || clean === name) return;
    void todosApi.renameList(list.id, clean, list.version).then(() => onChanged(t("calendar.tasks.listRenamed")), onFail);
  };

  const deleteAllCompleted = () => {
    setMenuOpen(false);
    if (!completedInList.length) return;
    void Promise.all(completedInList.map((entry) => todosApi.remove(entry.id))).then(() => onChanged(t("calendar.tasks.completedDeleted")), onFail);
  };

  const submitSubtask = (parent: Todo) => {
    const clean = stepDraft.trim();
    setStepDraft("");
    if (!clean) { setAddingStepFor(undefined); return; }
    void todosApi.create({ title: clean, list: parent.list, parent: parent.id })
      .then(() => { setAddingStepFor(undefined); onChanged(t("calendar.tasks.created"), true); }, onFail);
  };

  const writableLists = allLists.filter((entry) => entry.access !== "read");

  const renderRow = (todo: Todo, index: number, step = false) => {
    const expanded = expandedId === todo.id && !step && todo.access !== "read" && todo.state !== "pending";
    const menuHere = taskMenuId === todo.id;
    const linked = list?.primary && todo.list !== list.id;
    const reorderable = !step && writable && todo.state !== "done" && !!list && !linked && sortMode === "order";
    const dueDay = todo.due?.date;
    const preview = notesPreview(todo);
    return <li key={todo.id}
      data-task-id={todo.id}
      data-anchor-highlight={!linked && highlightedTaskId === todo.id ? "true" : undefined}
      className={`cal-todo-row ${todo.state === "done" ? "done" : ""} ${step ? "step" : ""} ${expanded ? "expanded" : ""}`}
      draggable={reorderable && !expanded}
      onDragStart={() => setDragged(todo.id)}
      onDragOver={(event) => { if (dragged) event.preventDefault(); }}
      onDrop={reorderable ? drop(index) : undefined}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest("button, input, textarea, a, .cal-task-menu-wrap")) return;
        if (!step && todo.access !== "read" && todo.state !== "pending") setExpandedId(expanded ? undefined : todo.id);
      }}>
      {reorderable && (
        <span className="cal-todo-grip" title={t("calendar.tasks.dragToReorder")} aria-hidden><GripVertical size={16}/></span>
      )}
      <button type="button" className={`cal-ring ${todo.state === "done" ? "done" : ""}`} disabled={todo.access === "read" || todo.state === "pending"}
        aria-label={t(todo.state === "done" ? "calendar.tasks.markUncompletedNamed" : "calendar.tasks.markCompletedNamed", { title: todo.title })}
        onClick={() => finish(todo)}/>
      {expanded ? (
        <InlineTaskEditor
          todo={todo}
          zone={zone}
          today={today}
          tomorrow={tomorrow}
          onSave={(changes) => void todosApi.update(todo.id, { ...changes, expectedVersion: todo.version }).then(() => onChanged(t("calendar.tasks.saved"), true), onFail)}
          onOpenDetails={() => onOpen(todo)}
          onClose={() => setExpandedId(undefined)}
        />
      ) : (
        <span className="cal-todo-main">
          <button type="button" className="cal-todo-open" onClick={() => onOpen(todo)} onKeyDown={reorderable ? keys(todo, index) : undefined}
            aria-keyshortcuts={reorderable ? "Alt+ArrowUp Alt+ArrowDown" : undefined}>{todo.title}</button>
          {preview && <span className="cal-todo-notes-preview">{preview}</span>}
          <TodoChips todo={todo} zone={zone} today={today} me={me} spaceName={allLists.find((entry) => entry.id === todo.list)?.title}
            onClearDue={todo.access !== "read" && dueDay ? () => void todosApi.update(todo.id, { due: null, expectedVersion: todo.version }).then(() => onChanged(t("calendar.tasks.dueMoved"), true), onFail) : undefined}/>
        </span>
      )}
      <span className="cal-todo-actions">
        {todo.state !== "pending" && <span className="cal-task-menu-wrap">
          <button type="button" className="cal-round tiny cal-row-hover-btn" aria-haspopup="menu" aria-expanded={menuHere}
            aria-label={t("calendar.tasks.taskOptions")} title={t("calendar.tasks.taskOptions")}
            onClick={() => setTaskMenuId(menuHere ? undefined : todo.id)}>
            <EllipsisVertical size={16}/>
          </button>
          {menuHere && <div className="cal-context-menu" role="menu" aria-label={t("calendar.tasks.taskOptions")}>
            {!step && todo.access !== "read" && <button type="button" role="menuitem" onClick={() => { setTaskMenuId(undefined); setExpandedId(todo.id); }}>
              <Pencil size={16} aria-hidden/><span>{t("calendar.tasks.editInline")}</span>
            </button>}
            <button type="button" role="menuitem" onClick={() => { setTaskMenuId(undefined); onOpen(todo); }}>
              <CalendarDays size={16} aria-hidden/><span>{t("calendar.tasks.openDetails")}</span>
            </button>
            {!step && todo.access !== "read" && <button type="button" role="menuitem" onClick={() => { setTaskMenuId(undefined); setAddingStepFor(todo.id); setStepDraft(""); }}>
              <Plus size={16} aria-hidden/><span>{t("calendar.tasks.addStep")}</span>
            </button>}
            {!step && todo.access !== "read" && writableLists.length > 1 && <>
              <div className="cal-menu-sep" role="separator"/>
              <div className="cal-menu-heading">{t("calendar.tasks.moveToList")}</div>
              {writableLists.filter((entry) => entry.id !== todo.list).map((entry) => (
                <button key={entry.id} type="button" role="menuitem" onClick={() => {
                  setTaskMenuId(undefined);
                  void todosApi.update(todo.id, { list: entry.id, expectedVersion: todo.version }).then(() => onChanged(t("calendar.tasks.moved")), onFail);
                }}>
                  <span>{listNameOf(entry)}</span>
                </button>
              ))}
            </>}
            {linked && todo.following && todo.owner.id !== me && <button type="button" role="menuitem" onClick={() => {
              setTaskMenuId(undefined);
              void todosApi.unfollow(todo.id).then(() => onChanged(t("calendar.tasks.removedFromMine"), true), onFail);
            }}>
              <X size={16} aria-hidden/><span>{t("calendar.tasks.removeFromMine")}</span>
            </button>}
            {todo.access === "manage" && <>
              <div className="cal-menu-sep" role="separator"/>
              <button type="button" role="menuitem" className="destructive" onClick={() => {
                setTaskMenuId(undefined);
                void todosApi.remove(todo.id).then(() => onChanged(t("calendar.tasks.deleted")), onFail);
              }}>
                <Trash2 size={16} aria-hidden/><span>{t("calendar.tasks.delete")}</span>
              </button>
            </>}
          </div>}
        </span>}
        {todo.state !== "pending" && <button type="button" className={`cal-round tiny cal-star ${todo.starred ? "starred" : "cal-row-hover-btn"}`} disabled={todo.access === "read"}
          aria-pressed={todo.starred} aria-label={t(todo.starred ? "calendar.tasks.unstarNamed" : "calendar.tasks.starNamed", { title: todo.title })}
          title={t(todo.starred ? "calendar.tasks.unstar" : "calendar.tasks.star")} onClick={() => toggleStar(todo)}>
          {todo.starred ? <StarFilled size={18}/> : <Star size={18}/>}
        </button>}
      </span>
    </li>;
  };

  return <section className="cal-card" aria-label={name} data-list-id={list?.id} data-anchor-list={list && list.id === highlightedListId ? "true" : undefined}>
    <div className="cal-card-head">
      {renaming !== undefined ? (
        <input className="cal-list-rename-input" aria-label={t("calendar.tasks.renameList")} value={renaming} autoFocus
          onChange={(event) => setRenaming(event.target.value)}
          onBlur={submitRename}
          onKeyDown={(event) => {
            if (composing(event)) return;
            if (event.key === "Escape") setRenaming(undefined);
            if (event.key === "Enter") submitRename();
          }}/>
      ) : (
        <h2 onDoubleClick={() => { if (list && list.access === "manage") setRenaming(name); }}>{name}</h2>
      )}
      <div className="cal-list-menu-wrap" ref={menuRef}>
        <button type="button" className="cal-round small" aria-haspopup="menu" aria-expanded={menuOpen}
          aria-label={t("calendar.tasks.listOptions")} title={t("calendar.tasks.listOptions")}
          onClick={() => setMenuOpen(!menuOpen)}>
          <EllipsisVertical size={16}/>
        </button>
        {menuOpen && <div className="cal-context-menu cal-list-menu" role="menu" aria-label={t("calendar.tasks.listOptions")}>
          <div className="cal-menu-heading">{t("calendar.tasks.sortBy")}</div>
          {(["order", "date", "starred", "title"] as const).map((mode) => (
            <button key={mode} type="button" role="menuitemradio" aria-checked={sortMode === mode} onClick={() => changeSort(mode)}>
              <span className="cal-menu-check">{sortMode === mode && <Check size={16} aria-hidden/>}</span>
              <span>{t(`calendar.tasks.sort.${mode}`)}</span>
            </button>
          ))}
          {list && <>
            <div className="cal-menu-sep" role="separator"/>
            <button type="button" role="menuitem" disabled={list.access !== "manage"} onClick={() => { setMenuOpen(false); setRenaming(name); }}>
              <span>{t("calendar.tasks.renameList")}</span>
            </button>
            <button type="button" role="menuitem" disabled={!canManageList} className="cal-menu-stacked"
              aria-label={canManageList ? t("calendar.tasks.deleteList", { name }) : t("calendar.tasks.deleteListOption")}
              onClick={() => { setMenuOpen(false); void todosApi.deleteList(list.id).then(() => onChanged(t("calendar.tasks.listDeleted")), onFail); }}>
              <span>{t("calendar.tasks.deleteListOption")}</span>
              {list.primary && <small>{t("calendar.tasks.defaultListCannotDelete")}</small>}
            </button>
          </>}
          <div className="cal-menu-sep" role="separator"/>
          <button type="button" role="menuitem" disabled={completedInList.length === 0 || !writable} onClick={deleteAllCompleted}>
            <span>{t("calendar.tasks.deleteCompleted")}</span>
          </button>
        </div>}
      </div>
    </div>

    {list && writable && (
      <button type="button" className={`cal-add-task ${adding ? "active" : ""}`} onClick={() => { setAdding(true); window.setTimeout(() => addTitleRef.current?.focus(), 0); }}>
        <Plus size={20} aria-hidden/>{t("calendar.tasks.addTask")}
      </button>
    )}

    {list && writable && adding && (
      <div className="cal-inline-composer" onKeyDown={(event) => {
        if (event.key === "Escape" && !composing(event)) {
          setAdding(false); setAddTitle(""); setAddNotes(""); setAddDueDate(""); setAddDueTime(""); setShowAddPicker(false);
        }
      }}>
        <span className="cal-ring cal-ring-decorative" aria-hidden/>
        <div className="cal-inline-composer-body">
          <input ref={addTitleRef} className="cal-inline-title" aria-label={t("calendar.tasks.addTitle")} placeholder={t("calendar.tasks.addTitle")} autoFocus value={addTitle}
            onChange={(event) => setAddTitle(event.target.value)}
            onKeyDown={(event) => {
              if (composing(event)) return;
              if (event.key === "Enter") { event.preventDefault(); submitNewTask(true); }
            }}/>
          <div className="cal-inline-details-row">
            <AlignLeft size={14} aria-hidden/>
            <input className="cal-inline-details" aria-label={t("calendar.tasks.addDetails")} placeholder={t("calendar.tasks.details")} value={addNotes}
              onChange={(event) => setAddNotes(event.target.value)}
              onKeyDown={(event) => {
                if (composing(event)) return;
                if (event.key === "Enter") { event.preventDefault(); submitNewTask(true); }
              }}/>
          </div>
          <div className="cal-inline-chips">
            {addDueDate ? (
              <span className="cal-date-chip">
                <Clock3 size={14} aria-hidden/>
                <span>{addDueDate === today ? t("calendar.tasks.today") : addDueDate === tomorrow ? t("calendar.tasks.tomorrow") : dateText(addDueDate, locale, { month: "short", day: "numeric" })}{addDueTime ? `, ${addDueTime}` : ""}</span>
                <button type="button" className="cal-chip-clear" aria-label={t("calendar.tasks.clearDue")} onClick={() => { setAddDueDate(""); setAddDueTime(""); }}><X size={14}/></button>
              </span>
            ) : <>
              <button type="button" className="cal-quick-pill" onClick={() => setAddDueDate(today)}>{t("calendar.tasks.today")}</button>
              <button type="button" className="cal-quick-pill" onClick={() => setAddDueDate(tomorrow)}>{t("calendar.tasks.tomorrow")}</button>
            </>}
            <button type="button" className="cal-quick-pill icon" aria-label={t("calendar.tasks.addDateTime")} title={t("calendar.tasks.addDateTime")}
              onClick={() => setShowAddPicker(!showAddPicker)}>
              <Clock3 size={14}/>
            </button>
            {showAddPicker && <span className="cal-inline-pickers">
              <input type="date" aria-label={t("calendar.tasks.dueDate")} value={addDueDate} onChange={(event) => setAddDueDate(event.target.value as PlainDate | "")}/>
              <input type="time" aria-label={t("calendar.tasks.dueTime")} value={addDueTime} onChange={(event) => setAddDueTime(event.target.value)}/>
            </span>}
            <span className="cal-inline-composer-end">
              <button type="button" className="cal-text-button small" onClick={() => { setAdding(false); setAddTitle(""); setAddNotes(""); setAddDueDate(""); setAddDueTime(""); }}>{t("calendar.cancel")}</button>
              <button type="button" className="cal-filled small" disabled={!addTitle.trim()} onClick={() => submitNewTask(false)}>{t("calendar.save")}</button>
            </span>
          </div>
        </div>
      </div>
    )}
    <ul className="cal-todos" onDragOver={(event) => { if (dragged) event.preventDefault(); }} onDrop={drop(local.length)}>
      {open.map((todo, index) => [
        renderRow(todo, index),
        ...stepsOf(todo).map((step) => renderRow(step, index, true)),
        addingStepFor === todo.id && (
          <li key={`step-add:${todo.id}`} className="cal-todo-row step cal-inline-step-row">
            <span className="cal-ring cal-ring-decorative" aria-hidden/>
            <input className="cal-inline-title" aria-label={t("calendar.tasks.addStep")} placeholder={t("calendar.tasks.addStep")} autoFocus value={stepDraft}
              onChange={(event) => setStepDraft(event.target.value)}
              onBlur={() => submitSubtask(todo)}
              onKeyDown={(event) => {
                if (composing(event)) return;
                if (event.key === "Escape") { setAddingStepFor(undefined); setStepDraft(""); }
                if (event.key === "Enter") { event.preventDefault(); submitSubtask(todo); }
              }}/>
          </li>
        ),
      ])}
    </ul>
    {open.length === 0 && done.length === 0 && !adding && <p className="cal-muted cal-empty">{t("calendar.tasks.empty")}</p>}
    {done.length > 0 && <>
      <button type="button" className="cal-done-toggle" aria-expanded={showDone} onClick={() => setShowDone(!showDone)}>
        {showDone ? <ChevronDown size={18}/> : <ChevronRight size={18}/>}{t("calendar.tasks.completedCount", { count: done.length })}</button>
      {showDone && <ul className="cal-todos">{done.map((todo, index) => renderRow(todo, index))}</ul>}
    </>}
  </section>;
}

function InlineTaskEditor({ todo, zone, today, tomorrow, onSave, onOpenDetails, onClose }: {
  todo: Todo; zone: TimeZoneId; today: PlainDate; tomorrow: PlainDate;
  onSave: (changes: { title?: string; notes?: string; due?: string | null; dueTimeZone?: TimeZoneId }) => void;
  onOpenDetails: () => void; onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [title, setTitle] = useState(todo.title);
  const [notes, setNotes] = useState(todo.notes ?? "");
  const [showPicker, setShowPicker] = useState(false);
  const [dueDate, setDueDate] = useState<PlainDate | "">(todo.due?.date ?? "");
  const [dueTime, setDueTime] = useState(todo.due?.time ?? "");

  const commitText = () => {
    const cleanTitle = title.trim();
    const cleanNotes = notes.trim();
    if (!cleanTitle) { setTitle(todo.title); return; }
    if (cleanTitle !== todo.title || cleanNotes !== (todo.notes ?? "")) {
      onSave({ title: cleanTitle, notes: cleanNotes });
    }
  };

  const applyDue = (nextDate: PlainDate | "", nextTime: string) => {
    setDueDate(nextDate);
    setDueTime(nextTime);
    const nextDue = nextDate ? dueInput(nextDate, nextTime || undefined) : null;
    onSave({ due: nextDue, ...(nextDue && nextDue.includes("T") ? { dueTimeZone: zone } : {}) });
  };

  return <div className="cal-inline-composer-body" onKeyDown={(event) => { if (event.key === "Escape" && !composing(event)) { commitText(); onClose(); } }}>
    <input className="cal-inline-title" aria-label={t("calendar.tasks.addTitle")} value={title} autoFocus
      onChange={(event) => setTitle(event.target.value)}
      onBlur={commitText}
      onKeyDown={(event) => { if (event.key === "Enter" && !composing(event)) { event.preventDefault(); commitText(); onClose(); } }}/>
    <div className="cal-inline-details-row">
      <AlignLeft size={14} aria-hidden/>
      <textarea className="cal-inline-details" rows={1} aria-label={t("calendar.tasks.details")} placeholder={t("calendar.tasks.addDetails")} value={notes}
        onChange={(event) => setNotes(event.target.value)}
        onBlur={commitText}/>
    </div>
    <div className="cal-inline-chips">
      {dueDate ? (
        <span className={`cal-date-chip ${todo.overdue ? "overdue" : ""}`}>
          <Clock3 size={14} aria-hidden/>
          <span>{dueDate === today ? t("calendar.tasks.today") : dueDate === tomorrow ? t("calendar.tasks.tomorrow") : dateText(dueDate, locale, { month: "short", day: "numeric" })}{dueTime ? `, ${dueTime}` : ""}</span>
          <button type="button" className="cal-chip-clear" aria-label={t("calendar.tasks.clearDue")} onClick={() => applyDue("", "")}><X size={14}/></button>
        </span>
      ) : <>
        <button type="button" className="cal-quick-pill" onClick={() => applyDue(today, "")}>{t("calendar.tasks.today")}</button>
        <button type="button" className="cal-quick-pill" onClick={() => applyDue(tomorrow, "")}>{t("calendar.tasks.tomorrow")}</button>
      </>}
      <button type="button" className="cal-quick-pill icon" aria-label={t("calendar.tasks.addDateTime")} title={t("calendar.tasks.addDateTime")}
        onClick={() => setShowPicker(!showPicker)}>
        <Clock3 size={14}/>
      </button>
      {showPicker && <span className="cal-inline-pickers">
        <input type="date" aria-label={t("calendar.tasks.dueDate")} value={dueDate} onChange={(event) => applyDue(event.target.value as PlainDate | "", dueTime)}/>
        <input type="time" aria-label={t("calendar.tasks.dueTime")} value={dueTime} onChange={(event) => applyDue(dueDate || today, event.target.value)}/>
      </span>}
      <span className="cal-inline-composer-end">
        <button type="button" className="cal-text-button small" onClick={onOpenDetails}>{t("calendar.tasks.openDetails")}</button>
        <button type="button" className="cal-filled small" onClick={() => { commitText(); onClose(); }}>{t("calendar.save")}</button>
      </span>
    </div>
  </div>;
}
