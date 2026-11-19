import { Check, ChevronRight } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { translate, useLocale } from "../i18n";
import { isAvailable, reasonText, shortcutText, type MenuEntry, type MenuGroup } from "./menu";
import { menuIcon } from "./menuIcons";

type Run = (action: () => unknown) => void;

function menuItems(menu: HTMLElement | null) {
  return Array.from(menu?.querySelectorAll<HTMLElement>(":scope > .ow-menu-row > [role^=menuitem]") ?? []);
}

function Menu<C>({ entries, context, run, close, nested, autoFocus }: {
  entries: MenuEntry<C>[]; context: C; run: Run; nested?: boolean; autoFocus?: boolean;
  /** Close this menu only (`self`, used by a submenu) or the whole menu bar (`all`). */
  close: (scope: "self" | "all") => void;
}) {
  const locale = useLocale();
  const ref = useRef<HTMLDivElement>(null);
  const [child, setChild] = useState<{ id: string; keyboard: boolean }>();

  useEffect(() => { if (autoFocus) menuItems(ref.current)[0]?.focus(); }, [autoFocus]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const items = menuItems(ref.current);
    const index = items.indexOf(document.activeElement as HTMLElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      event.stopPropagation();
      items[(index + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (event.key === "ArrowLeft" && nested) {
      event.preventDefault();
      event.stopPropagation();
      close("self");
    }
  }

  return <div className="ow-menu" role="menu" ref={ref} onKeyDown={onKeyDown}>
    {entries.map((entry, index) => {
      if (entry === "separator") return <div key={`separator-${index}`} className="ow-menu-separator" role="separator"/>;
      const available = isAvailable(entry, context);
      const checked = entry.checked?.(context);
      const submenu = entry.children;
      const open = child?.id === entry.id;
      const Icon = entry.icon ?? menuIcon(entry.id);
      return <div key={entry.id} className="ow-menu-row"
        onMouseEnter={() => setChild(submenu && available ? { id: entry.id, keyboard: false } : undefined)}>
        <button type="button" className="ow-menu-item" tabIndex={-1} data-entry={entry.id}
          role={entry.checked ? "menuitemcheckbox" : "menuitem"} aria-checked={entry.checked ? Boolean(checked) : undefined}
          aria-disabled={!available || undefined} aria-haspopup={submenu ? "menu" : undefined} aria-expanded={submenu ? open : undefined}
          title={available ? undefined : reasonText(entry, locale, context)}
          onClick={(event) => {
            if (!available) return;
            // As in the Google editors, clicking an entry with a submenu opens it and never closes one opened by hovering.
            if (submenu) setChild({ id: entry.id, keyboard: event.detail === 0 });
            else { close("all"); run(() => entry.run!(context)); }
          }}
          onKeyDown={(event) => {
            if (submenu && available && event.key === "ArrowRight") {
              event.preventDefault();
              event.stopPropagation();
              setChild({ id: entry.id, keyboard: true });
            }
          }}>
          <span className="ow-menu-mark">{checked ? <Check size={18}/> : Icon ? <Icon size={18}/> : null}</span>
          <span className="ow-menu-label">{translate(entry.labelFor?.(context) ?? entry.label, locale)}</span>
          {entry.shortcut && <kbd>{shortcutText(entry.shortcut)}</kbd>}
          {submenu && <ChevronRight size={16} className="ow-menu-arrow" aria-hidden/>}
        </button>
        {submenu && open && <div className="ow-submenu">
          <Menu entries={submenu} context={context} run={run} nested autoFocus={child?.keyboard} close={(scope) => {
            setChild(undefined);
            if (scope === "all") close("all");
            else ref.current?.querySelector<HTMLElement>(`[data-entry="${entry.id}"]`)?.focus();
          }}/>
        </div>}
      </div>;
    })}
  </div>;
}

/** A menu bar in the Google editors' arrangement: click or arrow keys open, hover switches, Escape closes. */
export function MenuBar<C>({ groups, context, run, label }: { groups: MenuGroup<C>[]; context: C; run: Run; label: string }) {
  const locale = useLocale();
  const root = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<{ id: string; keyboard: boolean }>();

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) setOpen(undefined);
    }
    window.addEventListener("pointerdown", outside, true);
    return () => window.removeEventListener("pointerdown", outside, true);
  }, [open]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const tops = Array.from(root.current?.querySelectorAll<HTMLElement>("[data-group]") ?? []);
    const active = open?.id ?? (document.activeElement as HTMLElement | null)?.dataset.group;
    const index = tops.findIndex((top) => top.dataset.group === active);
    if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(undefined);
      tops[index]?.focus();
    } else if ((event.key === "ArrowRight" || event.key === "ArrowLeft") && index >= 0) {
      event.preventDefault();
      const next = tops[(index + (event.key === "ArrowRight" ? 1 : tops.length - 1)) % tops.length];
      next.focus();
      if (open) setOpen({ id: next.dataset.group!, keyboard: true });
    }
  }

  // Keeping focus where it is on mouse down preserves the selection in the editor canvas.
  return <div className="ow-menubar" role="menubar" aria-label={label} ref={root} onKeyDown={onKeyDown}
    onMouseDown={(event) => event.preventDefault()}>
    {groups.map((group) => {
      const isOpen = open?.id === group.id;
      return <div key={group.id} className="ow-menubar-item">
        <button type="button" role="menuitem" data-group={group.id} aria-haspopup="menu" aria-expanded={isOpen}
          className="ow-menubar-button"
          onClick={(event) => setOpen(isOpen ? undefined : { id: group.id, keyboard: event.detail === 0 })}
          onMouseEnter={() => { if (open && !isOpen) setOpen({ id: group.id, keyboard: false }); }}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setOpen({ id: group.id, keyboard: true });
            }
          }}>{translate(group.label, locale)}</button>
        {isOpen && <div className="ow-dropdown">
          <Menu entries={group.entries} context={context} run={run} autoFocus={open.keyboard} close={() => setOpen(undefined)}/>
        </div>}
      </div>;
    })}
  </div>;
}
