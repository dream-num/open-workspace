import { Menu } from "@base-ui/react/menu";
import { NumberField } from "@base-ui/react/number-field";
import { Popover } from "@base-ui/react/popover";
import { Select } from "@base-ui/react/select";
import { Check, Minus, Plus, type LucideIcon } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { translate, useLocale } from "../i18n";
import { palette } from "./palette";

/*
 * The editing toolbar. Behavior comes from Base UI's unstyled parts (list boxes, menus, popovers, the number
 * field): positioning, keyboard handling and focus. The look is ours, measured on the Google editors (ui.css).
 */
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
    /** Width of the shown value in pixels. Google's are fixed, and a longer value is cut short. */
    width?: number;
  }
  | {
    /** A number with a button on each side, as the font size of the Google editors. */
    type: "stepper"; id: string; label: string; min: number; max: number;
    /** The labels of the two buttons, such as "Decrease font size". */
    decrease: string; increase: string;
    value: (context: C) => number | undefined;
    run: (context: C, value: number) => unknown;
  }
  | {
    /** A button that opens the color grid of the Google editors. */
    type: "color"; id: string; label: string; icon: LucideIcon;
    run: (context: C, color: string) => unknown;
    /** The entry above the grid that removes the color, such as "Reset" or "None". */
    reset?: { label: string; run: (context: C) => unknown };
  }
  | {
    /** A button that opens a short list of actions, such as the border choices. It shows an icon or, as Google's
     *  "123", a few characters; `arrow` adds the small triangle Google puts on the alignment buttons. */
    type: "menu"; id: string; label: string; icon?: LucideIcon; text?: string; arrow?: boolean;
    entries: readonly { id: string; label: string; icon?: LucideIcon; run: (context: C) => unknown }[];
  }
  | "separator";

type Entry<C> = Exclude<ToolEntry<C>, "separator">;
type Of<C, T extends Entry<C>["type"]> = Extract<Entry<C>, { type: T }>;
interface Shared<C> {
  context: C; run: (action: () => unknown) => void; t: (text: string) => string;
  /** Where focus goes when a popup closes: back into the editor, so typing carries on where it was. */
  back: () => HTMLElement | false;
}

/** The small filled triangle of the Google toolbars. */
const Caret = () => <svg className="ow-tool-caret" viewBox="0 0 10 5" width="10" height="5" aria-hidden="true"><path d="M0 0h10L5 5z"/></svg>;

export function Toolbar<C>({ entries, context, run, label }: {
  entries: ToolEntry<C>[]; context: C; run: (action: () => unknown) => void; label: string;
}) {
  const locale = useLocale();
  // What had focus before the toolbar was used: the editor's own input, or nothing, as in a sheet with no cell
  // being edited. A popup that closes puts focus back there.
  const editor = useRef<HTMLElement>(null);
  const shared: Shared<C> = {
    context, run, t: (text) => translate(text, locale), back: () => (editor.current?.isConnected ? editor.current : false),
  };
  function remember(event: { currentTarget: HTMLElement }) {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || active === document.body) editor.current = null;
    else if (!event.currentTarget.contains(active) && !active.closest(".ow-layer")) editor.current = active;
  }
  const groups = entries.reduce<Entry<C>[][]>((all, entry) => {
    if (entry === "separator") all.push([]);
    else all[all.length - 1].push(entry);
    return all;
  }, [[]]).filter((group) => group.length);

  return <div className="ow-toolbar" role="toolbar" aria-label={label} onPointerDownCapture={remember}>
    {groups.map((group, index) => <Fragment key={group[0].id}>
      {index > 0 && <span className="ow-toolbar-separator" role="separator"/>}
      {group.map((entry) => entry.type === "button" ? <Button key={entry.id} entry={entry} {...shared}/>
        : entry.type === "select" ? <Choice key={entry.id} entry={entry} {...shared}/>
        : entry.type === "stepper" ? <Stepper key={entry.id} entry={entry} {...shared}/>
        : entry.type === "color" ? <Color key={entry.id} entry={entry} {...shared}/>
        : <Actions key={entry.id} entry={entry} {...shared}/>)}
    </Fragment>)}
  </div>;
}

function Button<C>({ entry, context, run, t }: Shared<C> & { entry: Of<C, "button"> }) {
  const name = t(entry.label);
  // Mouse down must not move focus, or the editor would lose its selection.
  return <button type="button" className={`ow-tool ${entry.showLabel ? "labeled" : ""}`} title={name} aria-label={name}
    aria-pressed={entry.active ? Boolean(entry.active(context)) : undefined} disabled={!entry.run}
    onMouseDown={(event) => event.preventDefault()} onClick={() => run(() => entry.run!(context))}>
    {!entry.showLabel && <entry.icon size={18}/>}{entry.showLabel && name}
  </button>;
}

function Choice<C>({ entry, context, run, t, back }: Shared<C> & { entry: Of<C, "select"> }) {
  const name = t(entry.label);
  const items = entry.options.map((option) => ({ value: option.value, label: t(option.label) }));
  const current = entry.value?.(context);
  return <Select.Root items={items} modal={false} value={items.some((item) => item.value === current) ? current! : null}
    onValueChange={(value) => { if (value !== null) run(() => entry.run(context, value)); }}>
    <Select.Trigger className="ow-tool-select" aria-label={name} title={name}>
      <span className="ow-tool-value" style={{ width: entry.width }}><Select.Value placeholder={t(entry.placeholder ?? entry.label)}/></span>
      <Select.Icon className="ow-tool-arrow"><Caret/></Select.Icon>
    </Select.Trigger>
    <Select.Portal>
      <Select.Positioner className="ow-layer" side="bottom" align="start" sideOffset={2} alignItemWithTrigger={false}>
        <Select.Popup className="ow-popup ow-list" aria-label={name} finalFocus={back}>
          <Select.List>
            {items.map((item) => <Select.Item key={item.value} value={item.value} className="ow-list-item">
              <span className="ow-list-mark"><Select.ItemIndicator><Check size={18}/></Select.ItemIndicator></span>
              <Select.ItemText>{item.label}</Select.ItemText>
            </Select.Item>)}
          </Select.List>
        </Select.Popup>
      </Select.Positioner>
    </Select.Portal>
  </Select.Root>;
}

function Stepper<C>({ entry, context, run, t, back }: Shared<C> & { entry: Of<C, "stepper"> }) {
  const current = entry.value(context) ?? null;
  // The field holds what is being typed; the editor gets the number once it is committed.
  const [draft, setDraft] = useState(current);
  useEffect(() => setDraft(current), [current]);
  const commit = (value: number | null) => {
    if (value === null) setDraft(current);
    else if (value !== current) run(() => entry.run(context, value));
  };
  // Without a value there is nothing to step from: no text is selected.
  return <NumberField.Root className="ow-stepper" value={draft} min={entry.min} max={entry.max} disabled={current === null}
    onValueChange={setDraft} onValueCommitted={commit}>
    <NumberField.Group className="ow-stepper-group">
      <NumberField.Decrement className="ow-step" aria-label={t(entry.decrease)} title={t(entry.decrease)}><Minus size={16}/></NumberField.Decrement>
      <NumberField.Input className="ow-step-value" aria-label={t(entry.label)} title={t(entry.label)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          // Leaving the field commits the number; focus goes back to the editor.
          const target = back();
          if (target) target.focus();
          else event.currentTarget.blur();
        }}/>
      <NumberField.Increment className="ow-step" aria-label={t(entry.increase)} title={t(entry.increase)}><Plus size={16}/></NumberField.Increment>
    </NumberField.Group>
  </NumberField.Root>;
}

function Color<C>({ entry, context, run, t, back }: Shared<C> & { entry: Of<C, "color"> }) {
  const name = t(entry.label);
  const [open, setOpen] = useState(false);
  const choose = (action: () => unknown) => { setOpen(false); run(action); };
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger className="ow-tool" aria-label={name} title={name}><entry.icon size={18}/></Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="ow-layer" side="bottom" align="start" sideOffset={4}>
        <Popover.Popup className="ow-popup ow-colors" aria-label={name} finalFocus={back}>
          {entry.reset && <button type="button" className="ow-popover-reset" onClick={() => choose(() => entry.reset!.run(context))}>
            {t(entry.reset.label)}
          </button>}
          <div className="ow-swatches">
            {palette.flat().map((color) => <button key={color} type="button" className="ow-swatch" title={color} aria-label={color}
              style={{ background: color }} onClick={() => choose(() => entry.run(context, color))}/>)}
          </div>
          {/* As in the Google editors, any other color comes from the system picker. It reports once, when the picker closes. */}
          <label className="ow-popover-custom">
            {t("Custom")}
            <input type="color" aria-label={t("Custom")} ref={(input) => {
              if (input) input.onchange = () => choose(() => entry.run(context, input.value));
            }}/>
          </label>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}

function Actions<C>({ entry, context, run, t, back }: Shared<C> & { entry: Of<C, "menu"> }) {
  const name = t(entry.label);
  return <Menu.Root modal={false}>
    <Menu.Trigger className={`ow-tool ${entry.arrow ? "with-arrow" : ""} ${entry.text ? "with-text" : ""}`} aria-label={name} title={name}>
      {entry.text ?? (entry.icon && <entry.icon size={18}/>)}{entry.arrow && <Caret/>}
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Positioner className="ow-layer" side="bottom" align="start" sideOffset={2}>
        <Menu.Popup className="ow-popup ow-list" aria-label={name} finalFocus={back}>
          {entry.entries.map((item) => <Menu.Item key={item.id} className="ow-list-item" onClick={() => run(() => item.run(context))}>
            <span className="ow-list-mark">{item.icon && <item.icon size={18}/>}</span>
            {t(item.label)}
          </Menu.Item>)}
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>;
}
