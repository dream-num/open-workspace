import type { ConversationView } from "@open-workspace/chat-contracts";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { Popover } from "@open-workspace/client-core/shell";
import { Check, ChevronDown, ChevronRight, EllipsisVertical, MarkChatUnread, Minus } from "@open-workspace/client-core/ui/icons";
import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import { nameOf } from "./conversation-name";
import type { ChatStorage, SectionDisplay } from "./local";

const defaultRows = 5;
const sectionMime = "application/x-ow-chat-section";

interface Props {
  id: string; name: string; storage: ChatStorage; me: string; current?: string;
  items: ConversationView[]; collapsed: boolean; highlight: boolean; empty: string;
  toggle(): void; row(item: ConversationView): ReactNode; badges(items: ConversationView[]): ReactNode;
  onDragOver(event: DragEvent<HTMLElement>): void; onDragLeave(event: DragEvent<HTMLElement>): void;
  onDrop(event: DragEvent<HTMLElement>): void; move(source: string): void;
  actions?: ReactNode;
}

// Keep the feed order for active conversations and explicit pins. Activity must never reorder ignored rows.
function ignoredLast(a: ConversationView, b: ConversationView) {
  const left = a.muted && !a.pinned && a.kind !== "self";
  const right = b.muted && !b.pinned && b.kind !== "self";
  if (left !== right) return left ? 1 : -1;
  if (!left) return 0;
  return b.createdAt - a.createdAt || (a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
}

export function DrawerSection({ id, name, storage, me, current, items, collapsed, highlight, empty, toggle, row, badges,
  onDragOver, onDragLeave, onDrop, move, actions }: Props) {
  const t = useT();
  const locale = useLocale();
  const [display, setDisplay] = useState(() => storage.sections.get(id));
  const [list, setList] = useState<{ top: number; left: number; width: number; height: number }>();
  const [moving, setMoving] = useState(false);
  const section = useRef<HTMLElement>(null);
  const drag = useRef<{ y: number; count: number } | null>(null);
  const update = (next: Partial<SectionDisplay>) => {
    const merged = { ...display, ...next };
    setDisplay(merged);
    storage.sections.set(id, merged);
  };
  useEffect(() => {
    if (!list) return;
    const close = () => setList(undefined);
    const outside = (event: Event) => { if (!section.current?.contains(event.target as Node)) close(); };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !section.current?.querySelector(".popover.open")) {
        close();
        section.current?.querySelector<HTMLButtonElement>(".ch-section-toggle")?.focus();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape, true);
      window.removeEventListener("resize", close);
    };
  }, [list]);
  function show() {
    if (!section.current || list) { setList(undefined); return; }
    const { top, left, width, height } = section.current.getBoundingClientRect();
    const space = Math.min(window.innerHeight - 24, (items.length + 2) * 36 + 24);
    setList({ top: Math.max(12, Math.min(top, window.innerHeight - space - 12)), left, width, height });
  }
  const filtered = display.unread ? items.filter(view => view.mentions || (!view.muted && (view.unread || view.threadUnread))) : items;
  const sorted = display.alpha ? [...filtered].sort((a, b) => nameOf(a, me, t).localeCompare(nameOf(b, me, t), locale))
    : filtered.some(view => view.muted) ? [...filtered].sort(ignoredLast) : filtered;
  const limit = display.rows === "all" ? sorted.length : display.rows ?? (id === "direct" ? defaultRows : sorted.length);
  // Keep the active chat and personal pins reachable even with a short preview.
  const keep = new Set(sorted.filter(view => view.kind === "self" || view.pinned || view.id === current));
  for (const view of sorted) {
    if (keep.size >= limit) break;
    keep.add(view);
  }
  const hidden = sorted.filter(view => !keep.has(view));
  const shown = list ? sorted : sorted.filter(view => keep.has(view));
  function resize(rows: number) {
    update({ rows: Math.max(1, Math.min(Math.max(1, sorted.length), rows)) });
  }
  return <section ref={section} data-section={id} aria-label={name} style={list ? { height: list.height } : undefined}
    className={`ch-section ${actions ? "ch-section-custom" : ""} ${highlight || moving ? "drop-target" : ""}`}
    onDragOver={event => {
      if (event.dataTransfer.types.includes(sectionMime)) { event.preventDefault(); setMoving(true); }
      else onDragOver(event);
    }}
    onDragLeave={event => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setMoving(false);
      onDragLeave(event);
    }}
    onDrop={event => {
      setMoving(false);
      const source = event.dataTransfer.getData(sectionMime);
      if (source) { event.preventDefault(); move(source); }
      else onDrop(event);
    }}>
    <div className={list ? "ch-section-list floating" : "ch-section-list"}
      style={list ? { top: list.top, left: list.left, width: list.width } : undefined}
      onClick={event => { if ((event.target as HTMLElement).closest("a")) setList(undefined); }}>
      <div className="ch-section-head">
        <h2 className="ch-section-heading" aria-label={name} draggable onDragStart={event => {
          event.dataTransfer.setData(sectionMime, id);
          event.dataTransfer.effectAllowed = "move";
        }}>
          <button type="button" className="ch-section-toggle" aria-label={name} aria-expanded={!!list || !collapsed}
            onClick={() => list ? setList(undefined) : toggle()}>
            {list ? <Minus size={16}/> : collapsed ? <ChevronRight size={16}/> : <ChevronDown size={16}/>}
          </button>
          <button type="button" className="ch-section-title" aria-label={t("chat.sections.show", { name })} aria-expanded={!!list} onClick={show}>{name}</button>
          {collapsed && !list && badges(items)}
        </h2>
        <button type="button" className="ch-section-unread" role="switch" aria-label={t("chat.sections.onlyUnread", { name })}
          title={t("chat.unreadOnly")} aria-checked={!!display.unread} onClick={() => update({ unread: !display.unread })}>
          {display.unread ? <Check size={14}/> : <MarkChatUnread size={14}/>}
        </button>
        <Popover className="ch-section-menu" label={t("chat.sections.options", { name })} icon={<EllipsisVertical size={16}/>}>
          <button type="button" onClick={() => update({ alpha: !display.alpha })}>{t(display.alpha ? "chat.sections.recent" : "chat.sections.alpha")}</button>
          <button type="button" onClick={() => { update({ rows: "all" }); setList(undefined); }}>{t("chat.sections.all")}</button>
          <button type="button" onClick={() => update({ rows: undefined })}>{t("chat.sections.reset")}</button>
          {actions}
        </Popover>
      </div>
      {(list || !collapsed) && <>
        {shown.map(row)}
        {!shown.length && <p className="ch-nav-empty">{display.unread ? t("chat.sections.noUnread") : empty}</p>}
        {id === "spaces" && list && <a className="ch-direct-toggle" href="#/chat/browse">{t("chat.browseSpaces")}</a>}
        {(list || hidden.length > 0) && <button type="button" className="ch-direct-toggle" aria-expanded={!!list} onClick={show}>
          <span>{list ? t("chat.directLess") : t("chat.directMore", { count: hidden.length })}</span>
          {!list && badges(hidden)}
        </button>}
        {!list && sorted.length > 0 && <div className="ch-section-resize" role="slider" tabIndex={0} aria-label={t("chat.sections.height", { name })}
          aria-valuemin={1} aria-valuemax={sorted.length} aria-valuenow={shown.length} aria-orientation="vertical"
          onKeyDown={event => {
            if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
            event.preventDefault();
            resize(shown.length + (event.key === "ArrowDown" ? 1 : -1));
          }}
          onPointerDown={event => {
            drag.current = { y: event.clientY, count: shown.length };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={event => {
            if (!drag.current) return;
            const height = section.current?.querySelector(".ch-nav-row")?.getBoundingClientRect().height || 32;
            const next = drag.current.count + Math.round((event.clientY - drag.current.y) / height);
            if (next !== shown.length) resize(next);
          }}
          onLostPointerCapture={() => { drag.current = null; }}/>}
      </>}
    </div>
  </section>;
}
