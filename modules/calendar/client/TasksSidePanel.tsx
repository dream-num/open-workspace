import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import type { SidePanelProps } from "@open-workspace/client-core/apps";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { deviceTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { errorText } from "@open-workspace/client-core/shell";
import { describeSurface, watchSurface, type SurfaceDescription } from "@open-workspace/client-core/surface";
import { Check, ExternalLink, Link, ListChecks, Plus, Star, StarFilled, Trash2, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { addDays, createTimeService } from "@open-workspace/intl/time";
import { extractSelectionAnchor } from "./tasks-layout";
import { MAILBOX_SOURCE_TYPE, sourceLink, todosApi, type Todo, type TodoList, type TodoSourceInput, type TodoView } from "./todos";
import "./calendar.css";

/*
 * Part T: Persistent, toggleable Tasks side panel accessible from the Apps menu (and pinnable to the top bar).
 * Lists the person's tasks by list/filter, supports quick Today/Tomorrow scheduling, toggles done/star/due date,
 * and creates tasks directly from the current document, selection, conversation, or mailbox context.
 */

type PanelFilter = Extract<TodoView, "open" | "today" | "starred" | "done">;
const clock = createTimeService();

interface DetectedContext {
  source: TodoSourceInput;
  labelKey: string;
  detail?: string;
}

export { extractSelectionAnchor };

function detectContext(surface: SurfaceDescription | undefined): DetectedContext | undefined {
  const resources = Array.isArray(surface?.resources) ? surface.resources : [];
  const fileRes = resources.find((r) => r.type === FILE_RESOURCE);
  if (fileRes) {
    const selectionAnchor = extractSelectionAnchor(surface?.selection);
    const view = surface?.viewState as { file?: { name?: string }; pdf?: { name?: string }; folder?: { name?: string } } | undefined;
    const name = view?.file?.name ?? view?.pdf?.name ?? view?.folder?.name;
    return {
      source: {
        type: FILE_RESOURCE,
        id: fileRes.id,
        ...(selectionAnchor ? { anchor: { kind: "selection", id: selectionAnchor } } : {}),
      },
      labelKey: selectionAnchor ? "calendar.tasksPanel.contextSelection" : "calendar.tasksPanel.contextDocument",
      detail: selectionAnchor ?? name,
    };
  }
  const chatRes = resources.find((r) => r.type === "chat.conversation");
  if (chatRes) {
    return {
      source: { type: "chat.conversation", id: chatRes.id },
      labelKey: "calendar.tasksPanel.contextChat",
    };
  }
  const mailRes = resources.find((r) => r.type === MAILBOX_SOURCE_TYPE);
  if (mailRes) {
    return {
      source: { type: MAILBOX_SOURCE_TYPE, id: mailRes.id },
      labelKey: "calendar.tasksPanel.contextMail",
      detail: mailRes.id,
    };
  }
  return undefined;
}

export default function TasksSidePanel({ close }: SidePanelProps) {
  const t = useT();
  const preferences = useLocalizationPreferences();
  const zone = preferences?.context.timeZone ?? deviceTimeZone();
  const today = clock.today(zone);
  const tomorrow = addDays(today, 1);
  const [filter, setFilter] = useState<PanelFilter>("open");
  const [lists, setLists] = useState<TodoList[]>([]);
  const [listId, setListId] = useState<string>("");
  const [items, setItems] = useState<Todo[]>();
  const [title, setTitle] = useState("");
  const [due, setDue] = useState("");
  const [linkContext, setLinkContext] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [surface, setSurface] = useState<SurfaceDescription>(() => describeSurface());

  useEffect(() => {
    const sync = () => setSurface(describeSurface());
    const stopWatch = watchSurface(sync);
    window.addEventListener("hashchange", sync);
    return () => {
      stopWatch();
      window.removeEventListener("hashchange", sync);
    };
  }, []);

  const detected = useMemo(() => detectContext(surface), [surface]);

  const load = useCallback(async () => {
    setError("");
    try {
      const [foundLists, next] = await Promise.all([
        todosApi.lists().catch(() => [] as TodoList[]),
        todosApi.items({ view: filter, ...(listId ? { list: listId } : {}) }),
      ]);
      setLists(foundLists);
      setItems((Array.isArray(next) ? next : []).filter((entry) => entry && !entry.parent));
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [filter, listId]);

  useEffect(() => { void load(); }, [load]);
  useLiveEvents(["todos.*"], () => { void load(); });

  async function onCreate(event: FormEvent) {
    event.preventDefault();
    const clean = title.trim();
    if (!clean || busy) return;
    setBusy(true);
    setError("");
    try {
      await todosApi.create({
        title: clean,
        ...(listId ? { list: listId } : {}),
        ...(due ? { due, ...(due.includes("T") ? { dueTimeZone: zone } : {}) } : {}),
        ...(linkContext && detected ? { source: detected.source } : {}),
      });
      setTitle("");
      setDue("");
      await load();
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setBusy(false);
    }
  }

  async function toggleDone(todo: Todo) {
    setError("");
    try {
      if (todo.state === "done") await todosApi.reopen(todo.id);
      else await todosApi.complete(todo.id, { steps: "complete" });
      await load();
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  async function toggleStar(todo: Todo) {
    setError("");
    try {
      await todosApi.update(todo.id, { starred: !todo.starred, expectedVersion: todo.version });
      await load();
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  async function changeDue(todo: Todo, nextDue: string) {
    setError("");
    try {
      await todosApi.update(todo.id, { due: nextDue || null, dueTimeZone: zone, expectedVersion: todo.version });
      await load();
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  async function removeTask(todo: Todo) {
    setError("");
    try {
      await todosApi.remove(todo.id);
      await load();
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  const listLabel = (list: TodoList) => list.primary && list.title === "My tasks" ? t("calendar.tasks.myTasks") : list.title;

  return <div className="cal-tp" data-testid="tasks-side-panel">
    <header className="cal-tp-head">
      <div className="cal-tp-title">
        <ListChecks size={20}/>
        <div>
          <h2>{t("calendar.tasks.title")}</h2>
          {lists.length > 0 && <SelectControl className="cal-tp-list-select" aria-label={t("calendar.tasks.list")} value={listId} onChange={(event) => setListId(event.target.value)}>
            <option value="">{t("calendar.tasks.allLists")}</option>
            {lists.map((entry) => <option key={entry.id} value={entry.id}>{listLabel(entry)}</option>)}
          </SelectControl>}
        </div>
      </div>
      <div className="cal-tp-head-actions">
        <a className="cal-tp-link" href="#/calendar/tasks" title={t("calendar.tasksPanel.openFull")}>
          <ExternalLink size={16}/>
        </a>
        <button type="button" className="cal-tp-icon-btn" aria-label={t("calendar.tasksPanel.close")} title={t("calendar.tasksPanel.close")} onClick={close}>
          <X size={18}/>
        </button>
      </div>
    </header>

    <form className="cal-tp-form" onSubmit={(event) => void onCreate(event)}>
      <input
        type="text"
        className="cal-tp-input"
        placeholder={t("calendar.tasksPanel.addPlaceholder")}
        aria-label={t("calendar.tasksPanel.addPlaceholder")}
        value={title}
        disabled={busy}
        data-testid="tasks-panel-title"
        onChange={(event) => setTitle(event.target.value)}
      />
      <div className="cal-tp-quick-dates">
        <button type="button" className={`cal-quick-pill ${due === today ? "active" : ""}`} onClick={() => setDue(due === today ? "" : today)}>{t("calendar.tasks.today")}</button>
        <button type="button" className={`cal-quick-pill ${due === tomorrow ? "active" : ""}`} onClick={() => setDue(due === tomorrow ? "" : tomorrow)}>{t("calendar.tasks.tomorrow")}</button>
      </div>
      <div className="cal-tp-form-row">
        <input
          type="date"
          className="cal-tp-date"
          aria-label={t("calendar.tasksPanel.dueDate")}
          value={due}
          disabled={busy}
          data-testid="tasks-panel-due"
          onChange={(event) => setDue(event.target.value)}
        />
        <button type="submit" className="cal-tp-add-btn" disabled={busy || !title.trim()} data-testid="tasks-panel-submit">
          <Plus size={16}/> {t("calendar.tasksPanel.add")}
        </button>
      </div>
      {detected && <label className="cal-tp-context">
        <Checkbox checked={linkContext} onChange={(event) => setLinkContext(event.target.checked)} data-testid="tasks-panel-link-context"/>
        <Link size={14}/>
        <span>
          {t(detected.labelKey)}
          {detected.detail ? ` (${detected.detail})` : ""}
        </span>
      </label>}
    </form>

    <div className="cal-tp-tabs" role="tablist" aria-label={t("calendar.tasks.filters")}>
      {(["open", "today", "starred", "done"] as const).map((tab) => <button
        key={tab}
        type="button"
        role="tab"
        aria-selected={filter === tab}
        className={filter === tab ? "cal-tp-tab active" : "cal-tp-tab"}
        onClick={() => setFilter(tab)}
      >
        {t(`calendar.tasksPanel.filter.${tab}`)}
      </button>)}
    </div>

    {error && <p className="cal-tp-error" role="alert">{error}</p>}

    <div className="cal-tp-body">
      {!items && !error && <p className="cal-tp-empty" role="status">{t("calendar.tasksPanel.loading")}</p>}
      {items && items.length === 0 && <p className="cal-tp-empty">{t("calendar.tasks.empty")}</p>}
      {items && items.length > 0 && <ul className="cal-tp-list" aria-label={t("calendar.tasks.title")}>
        {items.map((todo) => {
          const href = sourceLink(todo.source);
          const taskTitle = todo.title ?? "";
          const checkLabel = todo.state === "done"
            ? t("calendar.tasks.markUncompletedNamed", { title: taskTitle })
            : t("calendar.tasks.markCompletedNamed", { title: taskTitle });
          const starLabel = todo.starred
            ? t("calendar.tasks.unstarNamed", { title: taskTitle })
            : t("calendar.tasks.starNamed", { title: taskTitle });
          const dueDate = todo.due && typeof todo.due === "object" ? (todo.due.date ?? "") : "";
          return <li key={todo.id} className={`cal-tp-item ${todo.state === "done" ? "done" : ""}`} data-testid={`tasks-panel-item-${todo.id}`}>
            <button
              type="button"
              className="cal-tp-check"
              aria-label={checkLabel}
              title={checkLabel}
              onClick={() => void toggleDone(todo)}
            >
              {todo.state === "done" && <Check size={14}/>}
            </button>
            <div className="cal-tp-item-main">
              <a className="cal-tp-item-title" href={`#/calendar/tasks/item/${encodeURIComponent(todo.id)}`}>{taskTitle}</a>
              {todo.notes && <span className="cal-tp-item-notes">{todo.notes}</span>}
              <div className="cal-tp-item-meta">
                <input
                  type="date"
                  className={`cal-tp-inline-date ${todo.overdue ? "overdue" : ""}`}
                  aria-label={t("calendar.tasksPanel.dueDate")}
                  value={dueDate}
                  onChange={(event) => void changeDue(todo, event.target.value)}
                />
                {href && <a className="cal-tp-source" href={href} title={t("calendar.tasks.openSource")}>
                  <Link size={12}/>
                  {todo.source?.anchor?.kind === "selection" ? todo.source.anchor.id : t("calendar.tasksPanel.sourceLink")}
                </a>}
              </div>
            </div>
            <div className="cal-tp-item-actions">
              <button
                type="button"
                className={`cal-tp-icon-btn ${todo.starred ? "starred" : ""}`}
                aria-label={starLabel}
                title={starLabel}
                onClick={() => void toggleStar(todo)}
              >
                {todo.starred ? <StarFilled size={16}/> : <Star size={16}/>}
              </button>
              {todo.access === "manage" && <button
                type="button"
                className="cal-tp-icon-btn cal-tp-del"
                aria-label={t("calendar.tasks.delete")}
                title={t("calendar.tasks.delete")}
                onClick={() => void removeTask(todo)}
              >
                <Trash2 size={16}/>
              </button>}
            </div>
          </li>;
        })}
      </ul>}
    </div>
  </div>;
}
