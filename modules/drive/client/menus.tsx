import { Menu } from "@base-ui/react/menu";
import { useEffect, useMemo, type ReactNode, type RefObject } from "react";
import { ArrowRight, Check } from "@open-workspace/client-core/ui/icons";

/*
 * Drive's menus: New, the menu of a file, and the filter and sort menus. One is open at a time, at a point:
 * under the button that opened it, or where the pointer was for a right click. Base UI keeps it inside the
 * window, moves through it with the arrow keys and by typing, opens submenus to whichever side has room,
 * and closes it on Escape or a click elsewhere. This file is a chunk of its own because Base UI is too large
 * for the first page.
 */

export interface MenuItem {
  id: string; label: string; icon?: ReactNode; shortcut?: string; checked?: boolean; disabled?: boolean; title?: string;
  run?: () => unknown; children?: MenuEntry[];
}
export type MenuEntry = MenuItem | "separator";
/** `wide` is the 320px menu of New and of a file; filter and sort menus take the width of their entries. */
export interface OpenMenu { x: number; y: number; entries: MenuEntry[]; label: string; wide?: boolean }

const face = (entry: MenuItem) => <>
  <span className="dr-menu-icon" aria-hidden>{entry.checked ? <Check size={20}/> : entry.icon}</span>
  <span className="dr-menu-label">{entry.label}</span>
  {entry.shortcut && <kbd aria-hidden>{entry.shortcut}</kbd>}
</>;

function Entries({ entries, container }: { entries: MenuEntry[]; container: RefObject<HTMLElement | null> }) {
  // Entries that can be checked are a choice of one: the type, the date range, the sort order.
  const choice = entries.some((entry) => entry !== "separator" && entry.checked !== undefined);
  const chosen = entries.find((entry) => entry !== "separator" && entry.checked);
  const list = entries.map((entry, index) => entry === "separator" ? <Menu.Separator key={index} className="dr-menu-separator"/>
    : entry.children ? <Menu.SubmenuRoot key={entry.id}>
      <Menu.SubmenuTrigger className="dr-menu-item" disabled={entry.disabled} title={entry.title}>
        {face(entry)}<ArrowRight size={20} className="dr-menu-arrow" aria-hidden/>
      </Menu.SubmenuTrigger>
      <Menu.Portal container={container}>
        <Menu.Positioner className="dr-menu-layer" alignOffset={-8} collisionPadding={8}>
          <Menu.Popup className="dr-menu" aria-label={entry.label}><Entries entries={entry.children} container={container}/></Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.SubmenuRoot>
    : entry.checked !== undefined ? <Menu.RadioItem key={entry.id} value={entry.id} className="dr-menu-item" disabled={entry.disabled}
      title={entry.title} closeOnClick onClick={() => void entry.run?.()}>{face(entry)}</Menu.RadioItem>
    : <Menu.Item key={entry.id} className="dr-menu-item" disabled={entry.disabled} title={entry.title} aria-keyshortcuts={entry.shortcut}
      onClick={() => void entry.run?.()}>{face(entry)}</Menu.Item>);
  return choice ? <Menu.RadioGroup value={chosen && chosen !== "separator" ? chosen.id : ""}>{list}</Menu.RadioGroup> : <>{list}</>;
}

/** `container` is Drive's own element: the menu is drawn inside it so that Drive's colors and type apply. */
export function FloatingMenu({ menu, container, onClose }: { menu: OpenMenu; container: RefObject<HTMLElement | null>; onClose: () => void }) {
  // The pointer's original coordinates can end up outside the viewport after a resize.
  useEffect(() => {
    window.addEventListener("resize", onClose);
    return () => window.removeEventListener("resize", onClose);
  }, [onClose]);
  const point = useMemo(() => ({ getBoundingClientRect: () => new DOMRect(menu.x, menu.y, 0, 0) }), [menu.x, menu.y]);
  return <Menu.Root open onOpenChange={(open) => { if (!open) onClose(); }}>
    <Menu.Portal container={container}>
      {/* A menu that does not fit below its point slides up until it does, rather than jumping to the other side. */}
      <Menu.Positioner className={`dr-menu-layer ${menu.wide ? "wide" : ""}`} anchor={point} side="bottom" align="start" collisionPadding={8}
        collisionAvoidance={{ side: "shift", align: "shift", fallbackAxisSide: "none" }}>
        <Menu.Popup className="dr-menu" aria-label={menu.label} onContextMenu={(event) => event.preventDefault()}>
          <Entries entries={menu.entries} container={container}/>
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>;
}
