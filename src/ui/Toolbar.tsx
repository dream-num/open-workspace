import type { LucideIcon } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { translate, useLocale } from "../i18n";
import { palette } from "./palette";

export type ToolEntry<C> =
  | {
    type: "button"; id: string; label: string; icon: LucideIcon; showLabel?: boolean;
    /** Absent when the tool cannot act in the current product. */
    run?: (context: C) => unknown;
    /** Reflects the format at the selection. Omit for plain actions. */
    active?: (context: C) => boolean;
  }
  | {
    type: "select"; id: string; label: string; placeholder?: string;
    options: readonly { value: string; label: string }[];
    /** Current value at the selection. Unknown values show the placeholder. */
    value?: (context: C) => string | undefined;
    run: (context: C, value: string) => unknown;
  }
  | {
    /** A button that opens the color grid of the Google editors. */
    type: "color"; id: string; label: string; icon: LucideIcon;
    run: (context: C, color: string) => unknown;
    /** The entry above the grid that removes the color, such as "Reset" or "None". */
    reset?: { label: string; run: (context: C) => unknown };
  }
  | {
    /** A button that opens a short list of actions, such as the border choices. */
    type: "menu"; id: string; label: string; icon: LucideIcon;
    entries: readonly { id: string; label: string; icon?: LucideIcon; run: (context: C) => unknown }[];
  }
  | "separator";

type Entry<C> = Exclude<ToolEntry<C>, "separator">;

export function Toolbar<C>({ entries, context, run, label }: {
  entries: ToolEntry<C>[]; context: C; run: (action: () => unknown) => void; label: string;
}) {
  const locale = useLocale();
  const t = (text: string) => translate(text, locale);
  const root = useRef<HTMLDivElement>(null);
  // The toolbar scrolls sideways, so its popovers are positioned against the viewport to avoid being clipped.
  const [open, setOpen] = useState<{ id: string; left: number; top: number }>();
  const groups = entries.reduce<Entry<C>[][]>((all, entry) => {
    if (entry === "separator") all.push([]);
    else all[all.length - 1].push(entry);
    return all;
  }, [[]]).filter((group) => group.length);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(undefined);
    function outside(event: PointerEvent) {
      if (!root.current?.contains(event.target as Node)) close();
    }
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape") close();
    }
    window.addEventListener("pointerdown", outside, true);
    window.addEventListener("keydown", escape);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("pointerdown", outside, true);
      window.removeEventListener("keydown", escape);
      window.removeEventListener("resize", close);
    };
  }, [open]);

  function choose(action: () => unknown) {
    setOpen(undefined);
    run(action);
  }
  const opened = open && groups.flat().find((entry) => entry.id === open.id);

  // Mouse down must not move focus, or the editor would lose its selection.
  return <div className="ow-toolbar" role="toolbar" aria-label={label} ref={root} onScroll={() => setOpen(undefined)}>
    {groups.map((group, index) => <Fragment key={group[0].id}>
      {index > 0 && <span className="ow-toolbar-separator" role="separator"/>}
      {group.map((entry) => {
        const name = t(entry.label);
        if (entry.type === "select") {
          const current = entry.value?.(context);
          const known = entry.options.some((option) => option.value === current);
          return <select key={entry.id} className="ow-tool-select" aria-label={name} title={name} value={known ? current : ""}
            onChange={(event) => { const value = event.target.value; run(() => entry.run(context, value)); }}>
            <option value="" disabled hidden={known}>{t(entry.placeholder ?? entry.label)}</option>
            {entry.options.map((option) => <option key={option.value} value={option.value}>{t(option.label)}</option>)}
          </select>;
        }
        const Icon = entry.icon;
        if (entry.type === "button") {
          const active = entry.active?.(context);
          return <button key={entry.id} type="button" className={`ow-tool ${entry.showLabel ? "labeled" : ""}`}
            title={name} aria-label={name} aria-pressed={entry.active ? Boolean(active) : undefined} disabled={!entry.run}
            onMouseDown={(event) => event.preventDefault()} onClick={() => run(() => entry.run!(context))}>
            <Icon size={17}/>{entry.showLabel && name}
          </button>;
        }
        const isOpen = open?.id === entry.id;
        return <button key={entry.id} type="button" className="ow-tool" title={name} aria-label={name}
          aria-haspopup={entry.type === "menu" ? "menu" : "dialog"} aria-expanded={isOpen}
          onMouseDown={(event) => event.preventDefault()}
          onClick={(event) => {
            const box = event.currentTarget.getBoundingClientRect();
            setOpen(isOpen ? undefined : { id: entry.id, left: box.left, top: box.bottom + 4 });
          }}><Icon size={17}/></button>;
      })}
    </Fragment>)}
    {open && opened?.type === "color" && <div className="ow-popover" role="dialog" aria-label={t(opened.label)}
      style={{ left: open.left, top: open.top }} onMouseDown={(event) => event.preventDefault()}>
      {opened.reset && <button type="button" className="ow-popover-reset" onClick={() => choose(() => opened.reset!.run(context))}>
        {t(opened.reset.label)}
      </button>}
      <div className="ow-swatches">
        {palette.flat().map((color) => <button key={color} type="button" className="ow-swatch" title={color} aria-label={color}
          style={{ background: color }} onClick={() => choose(() => opened.run(context, color))}/>)}
      </div>
      {/* As in the Google editors, any other color comes from the system picker. It reports once, when the picker closes. */}
      <label className="ow-popover-custom">
        {t("Custom")}
        <input type="color" aria-label={t("Custom")} ref={(input) => {
          if (input) input.onchange = () => choose(() => opened.run(context, input.value));
        }}/>
      </label>
    </div>}
    {open && opened?.type === "menu" && <div className="ow-popover ow-popover-menu" role="menu" aria-label={t(opened.label)}
      style={{ left: open.left, top: open.top }} onMouseDown={(event) => event.preventDefault()}>
      {opened.entries.map((item) => {
        const ItemIcon = item.icon;
        return <button key={item.id} type="button" role="menuitem" className="ow-menu-item" onClick={() => choose(() => item.run(context))}>
          <span className="ow-menu-mark">{ItemIcon && <ItemIcon size={16}/>}</span>
          <span className="ow-menu-label">{t(item.label)}</span>
        </button>;
      })}
    </div>}
  </div>;
}
