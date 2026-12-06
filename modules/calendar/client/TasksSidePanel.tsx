import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import type { SidePanelProps } from "@open-workspace/client-core/apps";
import { useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { errorText } from "@open-workspace/client-core/shell";
import { describeSurface, watchSurface, type SurfaceDescription } from "@open-workspace/client-core/surface";
import { Check, ExternalLink, Link, ListChecks, Plus, Star, StarFilled, X } from "@open-workspace/client-core/ui/icons";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { MAILBOX_SOURCE_TYPE, sourceLink, todosApi, type Todo, type TodoSourceInput, type TodoView } from "./todos";
import "./calendar.css";

/*
 * Part T: Persistent, toggleable Tasks side panel accessible from Drive, Office editors,
 * Chat, Mail, and Calendar without adding a separate Tasks app in the launcher.
 * Lists the person's tasks, toggles done/star/due date, and creates a task directly from
 * the current document, selection, conversation, or mailbox context while preserving `source`.
 */

type PanelFilter = Extract<TodoView, "open" | "today" | "starred" | "done">;

interface DetectedContext {
  source: TodoSourceInput;
  labelKey: string;
  detail?: string;
}

function extractSelectionAnchor(selection: unknown): string | undefined {
  if (!selection) return undefined;
  if (typeof selection === "string" && selection.trim()) return selection.trim().slice(0, 120);
  if (typeof selection === "object") {
    const rec = selection as Record<string, unknown>;
    if (typeof rec.range === "string" && rec.range.trim()) return rec.range.trim().slice(0, 120);
    if (typeof rec.a1 === "string" && rec.a1.trim()) return rec.a1.trim().slice(0, 120);
    if (typeof rec.text === "string" && rec.text.trim()) return rec.text.trim().slice(0, 80);
    if (typeof rec.slideId === "string" && rec.slideId.trim()) return `slide:${rec.slideId.trim()}`;
  }
  return undefined;
}

function detectContext(surface: SurfaceDescription): DetectedContext | undefined {
  const fileRes = surface.resources.find((r) => r.type === FILE_RESOURCE);
  if (fileRes) {
    const selectionAnchor = extractSelectionAnchor(surface.selection);
    const view = surface.viewState as { file?: { name?: string }; pdf?: { name?: string }; folder?: { name?: string } } | undefined;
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
  const chatRes = surface.resources.find((r) => r.type === "chat.conversation");
  if (chatRes) {
    return {
      source: { type: "chat.conversation", id: chatRes.id },
      labelKey: "calendar.tasksPanel.contextChat",
    };
  }
  const mailRes = surface.resources.find((r) => r.type === MAILBOX_SOURCE_TYPE);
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
  const [filter, setFilter] = useState<PanelFilter>("open");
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
      const next = await todosApi.items({ view: filter });
      setItems(next.filter((entry) => !entry.parent));
    } catch (failure) {
      setError(errorText(failure));
    }
  }, [filter]);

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
        ...(due ? { due } : {}),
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
      await todosApi.update(todo.id, { due: nextDue || null, expectedVersion: todo.version });
      await load();
    } catch (failure) {
      setError(errorText(failure));
    }
  }

  return <div className="cal-tp" data-testid="tasks-side-panel">
    <header className="cal-tp-head">
      <div className="cal-tp-title">
        <ListChecks size={20}/>
        <h2>{t("calendar.tasks.title")}</h2>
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
        <input type="checkbox" checked={linkContext} onChange={(event) => setLinkContext(event.target.checked)} data-testid="tasks-panel-link-context"/>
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
          return <li key={todo.id} className={`cal-tp-item ${todo.state === "done" ? "done" : ""}`} data-testid={`tasks-panel-item-${todo.id}`}>
            <button
              type="button"
              className="cal-tp-check"
              aria-label={todo.state === "done" ? t("calendar.tasks.markUncompletedNamed", { title: todo.title }) : t("calendar.tasks.markCompletedNamed", { title: todo.title })}
              onClick={() => void toggleDone(todo)}
            >
              {todo.state === "done" && <Check size={14}/>}
            </button>
            <div className="cal-tp-item-main">
              <div className="cal-tp-item-title">{todo.title}</div>
              <div className="cal-tp-item-meta">
                <input
                  type="date"
                  className={`cal-tp-inline-date ${todo.overdue ? "overdue" : ""}`}
                  aria-label={t("calendar.tasksPanel.dueDate")}
                  value={todo.due?.date ?? ""}
                  onChange={(event) => void changeDue(todo, event.target.value)}
                />
                {href && <a className="cal-tp-source" href={href} title={t("calendar.tasks.openSource")}>
                  <Link size={12}/>
                  {todo.source?.anchor?.kind === "selection" ? todo.source.anchor.id : t("calendar.tasksPanel.sourceLink")}
                </a>}
              </div>
            </div>
            <button
              type="button"
              className="cal-tp-icon-btn"
              aria-label={todo.starred ? t("calendar.tasks.unstarNamed", { title: todo.title }) : t("calendar.tasks.starNamed", { title: todo.title })}
              onClick={() => void toggleStar(todo)}
            >
              {todo.starred ? <StarFilled size={16}/> : <Star size={16}/>}
            </button>
          </li>;
        })}
      </ul>}
    </div>
  </div>;
}
