import { Menu, type MenuRootActions } from "@base-ui/react/menu";
import { NumberField } from "@base-ui/react/number-field";
import { Popover } from "@base-ui/react/popover";
import { Select } from "@base-ui/react/select";
import type { IconComponent } from "./symbol";
import { Check, ChevronDown, ChevronUp, Eye, MessageSquareDiff, Minus, Pencil, Plus, Search } from "./icons";
import { Fragment, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { translate, translateText, useLocale, type Locale } from "../i18n";
import { consumeEditorFocusClaim, useEditorFocus } from "./focus";
import { entryLabel, groupLabel, isAvailable, reasonFor, reasonText, shortcutText, type MenuAction, type MenuGroup, type UnavailableReason } from "./menu";
import { PresetPreview } from "./MenuBar";
import { menuIcon } from "./menuIcons";
import { palette } from "./palette";
import { composing } from "../text";

/*
 * The editing toolbar. Behavior comes from Base UI's unstyled parts (list boxes, menus, popovers, the number
 * field): positioning, keyboard handling and focus. The look is ours, measured on the Google editors (ui.css).
 */
export interface ToolMenuAction<C> {
  id: string;
  label: string;
  literal?: boolean;
  labelFor?: (context: C) => { key: string; label: string };
  shortcut?: string;
  icon?: IconComponent;
  /** Three-level miniature markers drawn in a 3-column preset grid instead of text. */
  preview?: readonly [string, string, string];
  checked?: (context: C) => boolean;
  /** Returns a reason while the current state rules this item out (such as offline or no matching selection). */
  blocked?: (context: C) => UnavailableReason | false | undefined;
  run: (context: C) => unknown;
}

export type ToolMenuEntry<C> = ToolMenuAction<C> | "separator";

export type ToolEntry<C> =
  | {
    type: "button"; id: string; label: string; icon: IconComponent; showLabel?: boolean;
    /** Display form such as "Mod+B", appended to the tooltip as in Google Docs. */
    shortcut?: string;
    /** Absent when the tool cannot act in the current product. */
    run?: (context: C) => unknown;
    reason?: UnavailableReason;
    /** Returns a reason while the current state rules the tool out (for example when no text box is selected). */
    blocked?: (context: C) => UnavailableReason | false | undefined;
    /** Reflects the format at the selection. Omit for plain actions. */
    active?: (context: C) => boolean;
  }
  | {
    type: "select"; id: string; label: string; placeholder?: string;
    /** `literal` options show their label as it is, as font names and sizes are, rather than a message. */
    options: readonly { value: string; label: string; literal?: boolean; style?: CSSProperties }[];
    /** Current value at the selection. Unknown values show the placeholder. */
    value?: (context: C) => string | undefined;
    blocked?: (context: C) => UnavailableReason | false | undefined;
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
    type: "color"; id: string; label: string; icon: IconComponent;
    /** Current color at the selection, drawn as the indicator bar under the icon and highlighted in the palette. */
    value?: (context: C) => string | undefined;
    blocked?: (context: C) => UnavailableReason | false | undefined;
    run: (context: C, color: string) => unknown;
    /** The entry above the grid that removes the color, such as "Reset" or "None". */
    reset?: { label: string; run: (context: C) => unknown };
  }
  | {
    /** A button that opens a short list of actions, such as the border choices. It shows an icon or, as Google's
     *  "123", a few characters; `arrow` adds the small triangle Google puts on the alignment buttons. */
    type: "menu"; id: string; label: string; icon?: IconComponent; iconFor?: (context: C) => IconComponent; text?: string; arrow?: boolean;
    shortcut?: string;
    blocked?: (context: C) => UnavailableReason | false | undefined;
    /** Reflects whether this tool's format is active at the selection. */
    active?: (context: C) => boolean;
    /** Layout of the popup: vertical list (default), 3-column visual preset grid (lists), or compact horizontal icon strip (alignment). */
    layout?: "list" | "grid" | "row";
    /** With this, the icon is a button of its own and a narrow arrow beside it opens the list, as Google's list
     *  and merge controls: the button does the usual thing, the list offers the variants. */
    primary?: (context: C) => unknown;
    entries?: readonly ToolMenuEntry<C>[];
    /** Custom interactive panel shown as the dropdown popup (for example, a categorized shape gallery). */
    panel?: (context: C, close: () => void) => ReactNode;
  }
  | "separator";

type Entry<C> = Exclude<ToolEntry<C>, "separator">;

/** Every text a toolbar can show, as message ids with their English, including those of its lists (see `menuTexts`). */
export function toolTexts<C>(namespace: string, entries: readonly ToolEntry<C>[], context?: C): [string, string][] {
  const found: [string, string][] = [];
  const add = (key: string, english: string) => found.push([`${namespace}.menu.${key}`, english]);
  for (const entry of entries) {
    if (entry === "separator") continue;
    add(entry.id, entry.label);
    if (entry.type === "select") {
      if (entry.placeholder) add(`${entry.id}.placeholder`, entry.placeholder);
      for (const option of entry.options) if (!option.literal) add(`${entry.id}.${option.value}`, option.label);
    }
    if (entry.type === "stepper") { add(`${entry.id}.decrease`, entry.decrease); add(`${entry.id}.increase`, entry.increase); }
    if (entry.type === "color" && entry.reset) add(`${entry.id}.reset`, entry.reset.label);
    if (entry.type === "menu" && entry.entries) {
      for (const item of entry.entries) {
        if (item === "separator" || item.literal) continue;
        const variant = context ? item.labelFor?.(context) : undefined;
        if (variant) add(`${item.id}.${variant.key}`, variant.label);
        else add(item.id, item.label);
      }
    }
  }
  return found;
}
type Of<C, T extends Entry<C>["type"]> = Extract<Entry<C>, { type: T }>;
interface Shared<C> {
  context: C; run: (action: () => unknown) => void; locale: Locale; messages: string;
  /** The workspace's own messages, by id. */
  t: (id: string) => string;
  /** A label of the app's toolbar under `<namespace>.menu.<key>`, with its English source. */
  tl: (key: string, english: string) => string;
  /** Where focus goes when a popup closes: back into the editor, so typing carries on where it was. */
  back: () => HTMLElement | false;
}

/** The small filled triangle of the Google toolbars. */
const Caret = () => <svg className="ow-tool-caret" viewBox="0 0 10 5" width="10" height="5" aria-hidden="true"><path d="M0 0h10L5 5z"/></svg>;

export function Toolbar<C>({ entries, menus, context, run, label, messages, modes, collapsed, onCollapse }: {
  entries: ToolEntry<C>[]; menus: MenuGroup<C>[]; context: C; run: (action: () => unknown) => void; label: string;
  /** The namespace of the app's messages, under which the labels are translated. */
  messages: string;
  /** Docs has an editing mode at the right end of its toolbar; Sheets and Slides do not. */
  modes?: boolean;
  /** Whether the title and the menu bar above the toolbar are hidden, and the control that hides them. */
  collapsed: boolean; onCollapse: (collapsed: boolean) => void;
}) {
  const locale = useLocale();
  const { remember, back } = useEditorFocus();
  const shared: Shared<C> = {
    context, run, locale, messages, back,
    t: (id) => translate(id, locale),
    tl: (key, english) => translateText(`${messages}.menu.${key}`, english, locale),
  };
  const groups = entries.reduce<Entry<C>[][]>((all, entry) => {
    if (entry === "separator") all.push([]);
    else all[all.length - 1].push(entry);
    return all;
  }, [[]]).filter((group) => group.length);
  const hide = shared.t(collapsed ? "workspace.showTheMenus" : "workspace.hideTheMenus");

  return <div className="ow-toolbar-bar" onPointerDownCapture={remember} onFocusCapture={remember}>
    <MenuSearch menus={menus} {...shared}/>
    <div className="ow-toolbar" role="toolbar" aria-label={label}>
      {groups.map((group, index) => <Fragment key={group[0].id}>
        {index > 0 && <span className="ow-toolbar-separator" role="separator"/>}
        {group.map((entry) => entry.type === "button" ? <Button key={entry.id} entry={entry} {...shared}/>
          : entry.type === "select" ? <Choice key={entry.id} entry={entry} {...shared}/>
          : entry.type === "stepper" ? <Stepper key={entry.id} entry={entry} {...shared}/>
          : entry.type === "color" ? <Color key={entry.id} entry={entry} {...shared}/>
          : <Actions key={entry.id} entry={entry} {...shared}/>)}
      </Fragment>)}
    </div>
    <div className="ow-toolbar-side">
      {modes && <><Modes {...shared}/><span className="ow-toolbar-separator" role="separator"/></>}
      <button type="button" className="ow-tool" aria-label={hide} data-tooltip={`${hide} (Ctrl+Shift+F)`} aria-pressed={collapsed}
        onMouseDown={(event) => event.preventDefault()} onClick={() => onCollapse(!collapsed)}>
        {collapsed ? <ChevronDown size={20}/> : <ChevronUp size={20}/>}
      </button>
    </div>
  </div>;
}

interface Found<C> { action: MenuAction<C>; label: string; path: string }

/** Every entry of the menus that runs something, with the menus it sits under. */
function flatten<C>(menus: MenuGroup<C>[], context: C, messages: string, locale: Locale) {
  const found: Found<C>[] = [];
  const walk = (entries: MenuGroup<C>["entries"], path: string) => {
    for (const entry of entries) {
      if (entry === "separator") continue;
      const label = entryLabel(messages, entry, locale, context);
      if (entry.children) {
        if (entry.run) found.push({ action: entry, label, path });
        walk(entry.children, `${path} › ${label}`);
      } else if (entry.panel && !entry.run) {
        continue;
      } else {
        found.push({ action: entry, label, path });
      }
    }
  };
  for (const group of menus) walk(group.entries, groupLabel(messages, group, locale));
  return found;
}

/** The "Menus" box at the left end of Google's toolbars: type a few letters and run the entry (Alt+/). */
function MenuSearch<C>({ menus, locale, messages, context, run, t, back }: Shared<C> & { menus: MenuGroup<C>[] }) {
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [focused, setFocused] = useState(false);
  const words = query.trim().toLowerCase();
  const results = words ? flatten(menus, context, messages, locale).filter((entry) => entry.label.toLowerCase().includes(words)).slice(0, 8) : [];
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (event.altKey && event.code === "Slash" && !composing(event)) { event.preventDefault(); input.current?.focus(); }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  function leave() {
    setQuery("");
    const target = back();
    if (target) target.focus();
    else input.current?.blur();
  }
  function choose(entry: Found<C> | undefined) {
    if (!entry || !isAvailable(entry.action, context)) return;
    setQuery("");
    run(() => entry.action.run!(context));
    const claimed = consumeEditorFocusClaim();
    if (claimed) { claimed.focus(); return; }
    const active = document.activeElement;
    if (!active || active === document.body || active === input.current) {
      const target = back();
      if (target) target.focus();
      else input.current?.blur();
    }
  }
  return <div className={`ow-search ${focused ? "open" : ""}`}>
    <Search size={18} aria-hidden/>
    <input ref={input} type="text" role="combobox" aria-label={t("workspace.searchTheMenus")} aria-expanded={results.length > 0} aria-controls="ow-search-results"
      aria-autocomplete="list" placeholder={focused ? t("workspace.searchTheMenus") : t("workspace.menus")} data-tooltip={`${t("workspace.searchTheMenus")} (Alt+/)`} value={query}
      onFocus={() => setFocused(true)} onBlur={() => { setFocused(false); setQuery(""); }}
      onChange={(event) => { setQuery(event.target.value); setActive(0); }}
      onKeyDown={(event) => {
        // While an input method composes, the arrows, Enter and Escape choose and confirm its candidates.
        if (composing(event)) return;
        if (event.key === "ArrowDown") { event.preventDefault(); setActive((index) => Math.min(index + 1, results.length - 1)); }
        else if (event.key === "ArrowUp") { event.preventDefault(); setActive((index) => Math.max(index - 1, 0)); }
        else if (event.key === "Enter") choose(results[active]);
        else if (event.key === "Escape") leave();
      }}/>
    {/* The list must not take focus from the field: a blur would close it before the click lands. */}
    {results.length > 0 && <div id="ow-search-results" role="listbox" className="ow-popup ow-list ow-search-results" onMouseDown={(event) => event.preventDefault()}>
      {results.map((entry, index) => {
        const available = isAvailable(entry.action, context);
        const Icon = entry.action.icon ?? menuIcon(entry.action.id);
        return <div key={entry.action.id} role="option" aria-selected={index === active} aria-disabled={!available}
          className="ow-list-item" data-highlighted={index === active ? "" : undefined}
          title={available ? undefined : reasonText(entry.action, locale, context)}
          onMouseEnter={() => setActive(index)} onClick={() => choose(entry)}>
          <span className="ow-list-mark">{Icon && <Icon size={18}/>}</span>
          <span>{entry.label}</span><span className="ow-search-path">{entry.path}</span>
        </div>;
      })}
    </div>}
  </div>;
}

/** The editing mode of Google Docs. Only editing exists here: suggestions and a read-only view need more than the SDK has. */
function Modes<C>({ t, back }: Shared<C>) {
  const name = t("workspace.editingMode");
  const modes = [
    { id: "editing", label: "workspace.mode.editing", note: "workspace.mode.editing.note", icon: Pencil },
    { id: "suggesting", label: "workspace.mode.suggesting", note: "workspace.mode.suggesting.note", icon: MessageSquareDiff },
    { id: "viewing", label: "workspace.mode.viewing", note: "workspace.mode.viewing.note", icon: Eye },
  ];
  return <Menu.Root modal={false}>
    <Menu.Trigger className="ow-tool ow-mode" aria-label={name} data-tooltip={name}><Pencil size={18}/>{t("workspace.editing")}<Caret/></Menu.Trigger>
    <Menu.Portal>
      <Menu.Positioner className="ow-layer" side="bottom" align="end" sideOffset={2}>
        <Menu.Popup className="ow-popup ow-list" aria-label={name} finalFocus={back}>
          {modes.map((mode) => <Menu.Item key={mode.id} className="ow-list-item ow-mode-item" disabled={mode.id !== "editing"}
            title={mode.id === "editing" ? undefined : t("workspace.notSupportedByTheInstalledEditor")}>
            <span className="ow-list-mark"><mode.icon size={18}/></span>
            <span><b>{t(mode.label)}</b><small>{t(mode.note)}</small></span>
            {mode.id === "editing" && <Check size={18}/>}
          </Menu.Item>)}
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>;
}

function withShortcut(name: string, shortcut?: string) {
  return shortcut ? `${name} (${shortcutText(shortcut)})` : name;
}

function Button<C>({ entry, context, run, tl, locale }: Shared<C> & { entry: Of<C, "button"> }) {
  const name = tl(entry.id, entry.label);
  const tip = withShortcut(name, entry.shortcut);
  const blocked = entry.blocked?.(context);
  const disabled = !entry.run || Boolean(blocked);
  const reason = (entry.run && blocked) || entry.reason;
  const disabledReason = disabled && reason ? `${name}: ${reasonFor(reason, locale)}` : undefined;
  // Mouse down must not move focus, or the editor would lose its selection.
  return <button type="button" className={`ow-tool ${entry.showLabel ? "labeled" : ""}`}
    data-tooltip={!disabled && (!entry.showLabel || entry.shortcut) ? tip : undefined}
    title={disabled ? (disabledReason ?? name) : undefined} aria-label={name}
    aria-pressed={entry.active ? Boolean(entry.active(context)) : undefined} disabled={disabled}
    onMouseDown={(event) => event.preventDefault()} onClick={() => !disabled && run(() => entry.run!(context))}>
    {!entry.showLabel && <entry.icon size={20}/>}{entry.showLabel && name}
  </button>;
}

function Choice<C>({ entry, context, run, tl, back, locale }: Shared<C> & { entry: Of<C, "select"> }) {
  const name = tl(entry.id, entry.label);
  const blocked = entry.blocked?.(context);
  const disabled = Boolean(blocked);
  const items = entry.options.map((option) => ({
    value: option.value,
    label: option.literal ? option.label : tl(`${entry.id}.${option.value}`, option.label),
    style: option.style,
  }));
  const current = entry.value?.(context);
  return <Select.Root items={items} modal={false} disabled={disabled} value={items.some((item) => item.value === current) ? current! : null}
    onValueChange={(value) => { if (value !== null) run(() => entry.run(context, value)); }}>
    <Select.Trigger className="ow-tool-select" aria-label={name}
      data-tooltip={disabled ? undefined : name}
      title={blocked ? `${name}: ${reasonFor(blocked, locale)}` : undefined}>
      <span className="ow-tool-value" style={{ width: entry.width }}><Select.Value placeholder={entry.placeholder ? tl(`${entry.id}.placeholder`, entry.placeholder) : name}/></span>
      <Select.Icon className="ow-tool-arrow"><Caret/></Select.Icon>
    </Select.Trigger>
    <Select.Portal>
      <Select.Positioner className="ow-layer" side="bottom" align="start" sideOffset={2} alignItemWithTrigger={false}>
        <Select.Popup className="ow-popup ow-list" aria-label={name} finalFocus={back}>
          <Select.List>
            {items.map((item) => <Select.Item key={item.value} value={item.value} className={item.style ? "ow-list-item ow-style-option" : "ow-list-item"}>
              <span className="ow-list-mark"><Select.ItemIndicator><Check size={18}/></Select.ItemIndicator></span>
              <Select.ItemText style={item.style}>{item.label}</Select.ItemText>
            </Select.Item>)}
          </Select.List>
        </Select.Popup>
      </Select.Positioner>
    </Select.Portal>
  </Select.Root>;
}

function Stepper<C>({ entry, context, run, tl, back }: Shared<C> & { entry: Of<C, "stepper"> }) {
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
      <NumberField.Decrement className="ow-step" aria-label={tl(`${entry.id}.decrease`, entry.decrease)} data-tooltip={tl(`${entry.id}.decrease`, entry.decrease)}><Minus size={16}/></NumberField.Decrement>
      <NumberField.Input className="ow-step-value" aria-label={tl(entry.id, entry.label)} data-tooltip={tl(entry.id, entry.label)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || composing(event)) return;
          // Leaving the field commits the number; focus goes back to the editor.
          const target = back();
          if (target) target.focus();
          else event.currentTarget.blur();
        }}/>
      <NumberField.Increment className="ow-step" aria-label={tl(`${entry.id}.increase`, entry.increase)} data-tooltip={tl(`${entry.id}.increase`, entry.increase)}><Plus size={16}/></NumberField.Increment>
    </NumberField.Group>
  </NumberField.Root>;
}

function Color<C>({ entry, context, run, t, tl, back, locale }: Shared<C> & { entry: Of<C, "color"> }) {
  const name = tl(entry.id, entry.label);
  const blocked = entry.blocked?.(context);
  const disabled = Boolean(blocked);
  const current = entry.value?.(context);
  const normalized = current?.toLowerCase();
  const [open, setOpen] = useState(false);
  const choose = (action: () => unknown) => { setOpen(false); run(action); };
  return <Popover.Root open={!disabled && open} onOpenChange={(next) => { if (!disabled) setOpen(next); }}>
    <Popover.Trigger className={current ? "ow-tool ow-color-button" : "ow-tool"} aria-label={name} disabled={disabled}
      data-tooltip={disabled ? undefined : name}
      title={blocked ? `${name}: ${reasonFor(blocked, locale)}` : undefined}>
      <entry.icon size={20}/>
      {current && <span className="ow-color-bar" style={{ background: current }} aria-hidden="true"/>}
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="ow-layer" side="bottom" align="start" sideOffset={4}>
        <Popover.Popup className="ow-popup ow-colors" aria-label={name} finalFocus={back}>
          {entry.reset && <button type="button" className="ow-popover-reset" onClick={() => choose(() => entry.reset!.run(context))}>
            {tl(`${entry.id}.reset`, entry.reset.label)}
          </button>}
          <div className="ow-swatches">
            {palette.flat().map((color) => <button key={color} type="button" className="ow-swatch" data-tooltip={color} aria-label={color}
              aria-pressed={normalized === color.toLowerCase()}
              style={{ background: color }} onClick={() => choose(() => entry.run(context, color))}/>)}
          </div>
          {/* As in the Google editors, any other color comes from the system picker. It reports once, when the picker closes. */}
          <label className="ow-popover-custom">
            {t("workspace.custom")}
            <input type="color" aria-label={t("workspace.custom")} ref={(input) => {
              if (input) input.onchange = () => choose(() => entry.run(context, input.value));
            }}/>
          </label>
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}

function Actions<C>({ entry, context, run, t, tl, back, locale }: Shared<C> & { entry: Of<C, "menu"> }) {
  const actions = useRef<MenuRootActions | null>(null);
  const close = () => actions.current?.close();
  const name = tl(entry.id, entry.label);
  const blocked = entry.blocked?.(context);
  const disabled = Boolean(blocked);
  const blockedTip = blocked ? `${name}: ${reasonFor(blocked, locale)}` : undefined;
  const options = entry.primary ? `${name}: ${t("workspace.moreOptions2")}` : withShortcut(name, entry.shortcut);
  const active = entry.active ? Boolean(entry.active(context)) : undefined;
  const Icon = entry.iconFor?.(context) ?? entry.icon;
  const layout = entry.layout ?? "list";
  const popupClass = entry.panel ? "ow-popup ow-menu-panel"
    : layout === "grid" ? "ow-popup ow-preset-grid"
    : layout === "row" ? "ow-popup ow-tool-row"
    : "ow-popup ow-list";
  const itemText = (item: ToolMenuAction<C>) => {
    const variant = item.labelFor?.(context);
    if (item.literal) return variant?.label ?? item.label;
    return variant ? tl(`${item.id}.${variant.key}`, variant.label) : tl(item.id, item.label);
  };
  return <Menu.Root modal={false} actionsRef={actions}>
    {entry.primary && <button type="button" className="ow-tool ow-split" disabled={disabled}
      data-tooltip={disabled ? undefined : withShortcut(name, entry.shortcut)} title={blockedTip} aria-label={name}
      aria-pressed={active}
      onMouseDown={(event) => event.preventDefault()} onClick={() => !disabled && run(() => entry.primary!(context))}>
      {Icon && <Icon size={20}/>}
    </button>}
    <Menu.Trigger className={entry.primary ? "ow-tool ow-split-arrow" : `ow-tool ${entry.arrow ? "with-arrow" : ""} ${entry.text ? "with-text" : ""}`}
      disabled={disabled} aria-label={options} data-tooltip={disabled ? undefined : options} title={blockedTip}
      aria-pressed={!entry.primary ? active : undefined}>
      {!entry.primary && (entry.text ?? (Icon && <Icon size={20}/>))}{(entry.arrow || entry.primary) && <Caret/>}
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Positioner className="ow-layer" side="bottom" align="start" sideOffset={2}>
        <Menu.Popup className={popupClass} aria-label={name} finalFocus={back}>
          {entry.panel ? entry.panel(context, close) : (entry.entries ?? []).map((item, index) => {
            if (item === "separator") return <Menu.Separator key={`separator-${index}`} className="ow-menu-separator"/>;
            const label = itemText(item);
            const checked = item.checked?.(context);
            const itemBlocked = item.blocked?.(context);
            const itemDisabled = Boolean(itemBlocked);
            const itemTitle = itemBlocked ? reasonFor(itemBlocked, locale) : undefined;
            const act = () => !itemDisabled && run(() => item.run(context));
            if (layout === "grid" && item.preview) {
              return item.checked
                ? <Menu.CheckboxItem key={item.id} className="ow-preset-tile" disabled={itemDisabled} aria-label={label}
                  data-tooltip={itemDisabled ? undefined : label} title={itemTitle}
                  checked={Boolean(checked)} closeOnClick onCheckedChange={act}>
                  <PresetPreview markers={item.preview}/>
                </Menu.CheckboxItem>
                : <Menu.Item key={item.id} className="ow-preset-tile" disabled={itemDisabled} aria-label={label}
                  data-tooltip={itemDisabled ? undefined : label} title={itemTitle} onClick={act}>
                  <PresetPreview markers={item.preview}/>
                </Menu.Item>;
            }
            if (layout === "row" && item.icon) {
              const tip = withShortcut(label, item.shortcut);
              return item.checked
                ? <Menu.CheckboxItem key={item.id} className="ow-row-item" disabled={itemDisabled} aria-label={label}
                  data-tooltip={itemDisabled ? undefined : tip} title={itemTitle}
                  checked={Boolean(checked)} closeOnClick onCheckedChange={act}>
                  <item.icon size={18}/>
                </Menu.CheckboxItem>
                : <Menu.Item key={item.id} className="ow-row-item" disabled={itemDisabled} aria-label={label}
                  data-tooltip={itemDisabled ? undefined : tip} title={itemTitle} onClick={act}>
                  <item.icon size={18}/>
                </Menu.Item>;
            }
            const content = <>
              <span className="ow-list-mark">{checked ? <Check size={18}/> : item.icon ? <item.icon size={18}/> : null}</span>
              <span>{label}</span>
              {item.shortcut && <kbd className="ow-list-shortcut" aria-hidden>{shortcutText(item.shortcut)}</kbd>}
            </>;
            return item.checked
              ? <Menu.CheckboxItem key={item.id} className="ow-list-item" disabled={itemDisabled} title={itemTitle} checked={Boolean(checked)} closeOnClick onCheckedChange={act}>{content}</Menu.CheckboxItem>
              : <Menu.Item key={item.id} className="ow-list-item" disabled={itemDisabled} title={itemTitle} onClick={act}>{content}</Menu.Item>;
          })}
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>;
}
