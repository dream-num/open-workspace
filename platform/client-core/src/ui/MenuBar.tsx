import { Menu, type MenuRootActions } from "@base-ui/react/menu";
import { Menubar } from "@base-ui/react/menubar";
import { ArrowRight, Check } from "./icons";
import { useRef } from "react";
import { useLocale, type Locale } from "../i18n";
import { consumeEditorFocusClaim, useEditorFocus } from "./focus";
import { entryLabel, groupLabel, isAvailable, reasonText, shortcutText, type MenuEntry, type MenuGroup } from "./menu";
import { menuIcon } from "./menuIcons";

type Run = (action: () => unknown) => void;

/** Miniature 3-level stair-stepped list preview rendered in Google Docs bullet and numbering preset grids. */
export function PresetPreview({ markers }: { markers: readonly [string, string, string] }) {
  return <span className="ow-preset-preview" aria-hidden="true">
    {markers.map((marker, level) => <span key={level} className="ow-preset-row">
      <span className="ow-preset-marker">{marker}</span>
      <span className="ow-preset-line"/>
    </span>)}
  </span>;
}

/** The entries of one menu or submenu. Base UI supplies the roles, the keyboard and the submenu timing. */
function Entries<C>({ entries, context, run, close, locale, messages }: {
  entries: MenuEntry<C>[]; context: C; run: Run; close: () => void; locale: Locale; messages: string;
}) {
  return entries.map((entry, index) => {
    if (entry === "separator") return <Menu.Separator key={`separator-${index}`} className="ow-menu-separator"/>;
    const available = isAvailable(entry, context);
    const checked = entry.checked?.(context);
    const label = entryLabel(messages, entry, locale, context);
    const Icon = entry.icon ?? menuIcon(entry.id);
    if (entry.preview) {
      const tileProps = {
        className: "ow-preset-tile", "data-entry": entry.id, disabled: !available,
        "aria-label": label,
        "data-tooltip": available ? label : undefined,
        title: available ? undefined : reasonText(entry, locale, context),
      };
      const act = () => run(() => entry.run!(context));
      return entry.checked
        ? <Menu.CheckboxItem key={entry.id} {...tileProps} checked={Boolean(checked)} closeOnClick onCheckedChange={act}>
          <PresetPreview markers={entry.preview}/>
        </Menu.CheckboxItem>
        : <Menu.Item key={entry.id} {...tileProps} onClick={act}>
          <PresetPreview markers={entry.preview}/>
        </Menu.Item>;
    }
    const hasSubmenu = Boolean(entry.children || entry.panel);
    const shared = {
      className: "ow-menu-item", "data-entry": entry.id, disabled: !available,
      title: available ? undefined : reasonText(entry, locale, context),
    };
    const content = <>
      <span className="ow-menu-mark">{checked ? <Check size={18}/> : Icon ? <Icon size={18}/> : null}</span>
      <span className="ow-menu-label">{label}</span>
      {entry.shortcut && <kbd aria-hidden>{shortcutText(entry.shortcut)}</kbd>}
      {hasSubmenu && <ArrowRight size={20} className="ow-menu-arrow" aria-hidden/>}
    </>;
    if (entry.children || entry.panel) return <Menu.SubmenuRoot key={entry.id} disabled={!available}>
      <Menu.SubmenuTrigger {...shared}>{content}</Menu.SubmenuTrigger>
      <Menu.Portal>
        <Menu.Positioner className="ow-layer" sideOffset={0} alignOffset={-6}>
          {entry.panel
            ? <Menu.Popup className="ow-menu nested ow-menu-panel">{entry.panel(context, close)}</Menu.Popup>
            : <Menu.Popup className={entry.layout === "grid" ? "ow-menu nested ow-preset-grid" : "ow-menu nested"}>
              <Entries entries={entry.children!} context={context} run={run} close={close} locale={locale} messages={messages}/>
            </Menu.Popup>}
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.SubmenuRoot>;
    const act = () => run(() => entry.run!(context));
    // An entry with a state, such as "Show ruler", is a checkbox; choosing it closes the menu like any other.
    return entry.checked
      ? <Menu.CheckboxItem key={entry.id} {...shared} checked={Boolean(checked)} closeOnClick onCheckedChange={act}
        aria-keyshortcuts={entry.shortcut}>{content}</Menu.CheckboxItem>
      : <Menu.Item key={entry.id} {...shared} onClick={act} aria-keyshortcuts={entry.shortcut}>{content}</Menu.Item>;
  });
}

function MenuBarGroup<C>({ group, context, run, locale, messages, done, onGroupOpenChange }: {
  group: MenuGroup<C>; context: C; run: Run; locale: Locale; messages: string;
  done: () => HTMLElement | boolean;
  onGroupOpenChange: (open: boolean, reason: string) => void;
}) {
  const actions = useRef<MenuRootActions | null>(null);
  const close = () => actions.current?.close();
  return <Menu.Root actionsRef={actions} onOpenChange={(open, details) => onGroupOpenChange(open, details.reason)}>
    <Menu.Trigger className="ow-menubar-button" data-group={group.id}>{groupLabel(messages, group, locale)}</Menu.Trigger>
    <Menu.Portal>
      <Menu.Positioner className="ow-layer" side="bottom" align="start" sideOffset={0}>
        <Menu.Popup className="ow-menu" finalFocus={done}>
          <Entries entries={group.entries} context={context} run={run} close={close} locale={locale} messages={messages}/>
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  </Menu.Root>;
}

/** A menu bar in the Google editors' arrangement: click or arrow keys open, hover switches, Escape closes. */
export function MenuBar<C>({ groups, context, run, label, messages, onActive }: {
  groups: MenuGroup<C>[]; context: C; run: Run; label: string;
  /** The namespace of the app's messages, under which the labels are translated. */
  messages: string;
  /** Told when the first menu opens and when the last one has closed. */
  onActive?: (active: boolean) => void;
}) {
  const locale = useLocale();
  const { remember, back } = useEditorFocus();
  // Why the last menu closed. Moving along the bar closes one menu to open the next, and focus must stay in the bar
  // for that; an entry that ran, Escape or a click elsewhere ends the visit, and focus goes back to the editor unless
  // the action already moved focus to a target of its own (such as File › Rename focusing the file name input).
  const closed = useRef("");
  const opened = useRef(0);
  function done() {
    const reason = closed.current;
    if (reason === "item-press" || reason === "imperative-action") {
      const target = consumeEditorFocusClaim();
      if (target) return target;
      const active = document.activeElement;
      if (active instanceof HTMLElement && active !== document.body && !active.closest(".ow-menubar, .ow-layer")) return false;
      return back();
    }
    consumeEditorFocusClaim();
    if (reason === "escape-key" || reason === "outside-press") return back();
    // Base UI moves focus itself when the next menu takes over.
    return reason === "sibling-open" || reason === "list-navigation" || reason === "trigger-hover" ? false : true;
  }
  function onGroupOpenChange(open: boolean, reason: string) {
    if (!open) closed.current = reason;
    // Moving along the bar opens the next menu before the last one reports closed, so the count never dips to zero.
    opened.current += open ? 1 : -1;
    onActive?.(opened.current > 0);
  }
  return <Menubar className="ow-menubar" modal={false} aria-label={label} onPointerDownCapture={remember} onFocusCapture={remember}>
    {groups.map((group) => <MenuBarGroup key={group.id} group={group} context={context} run={run} locale={locale}
      messages={messages} done={done} onGroupOpenChange={onGroupOpenChange}/>)}
  </Menubar>;
}
