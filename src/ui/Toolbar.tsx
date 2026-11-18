import type { LucideIcon } from "lucide-react";
import { Fragment } from "react";
import { translate, useLocale } from "../i18n";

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
  | "separator";

export function Toolbar<C>({ entries, context, run, label }: {
  entries: ToolEntry<C>[]; context: C; run: (action: () => unknown) => void; label: string;
}) {
  const locale = useLocale();
  const groups = entries.reduce<Exclude<ToolEntry<C>, "separator">[][]>((all, entry) => {
    if (entry === "separator") all.push([]);
    else all[all.length - 1].push(entry);
    return all;
  }, [[]]).filter((group) => group.length);

  return <div className="ow-toolbar" role="toolbar" aria-label={label}>
    {groups.map((group, index) => <Fragment key={group[0].id}>
      {index > 0 && <span className="ow-toolbar-separator" role="separator"/>}
      {group.map((entry) => {
        const name = translate(entry.label, locale);
        if (entry.type === "button") {
          const Icon = entry.icon;
          const active = entry.active?.(context);
          // Mouse down must not move focus, or the editor would lose its selection.
          return <button key={entry.id} type="button" className={`ow-tool ${entry.showLabel ? "labeled" : ""}`}
            title={name} aria-label={name} aria-pressed={entry.active ? Boolean(active) : undefined} disabled={!entry.run}
            onMouseDown={(event) => event.preventDefault()} onClick={() => run(() => entry.run!(context))}>
            <Icon size={17}/>{entry.showLabel && name}
          </button>;
        }
        const current = entry.value?.(context);
        const known = entry.options.some((option) => option.value === current);
        return <select key={entry.id} className="ow-tool-select" aria-label={name} title={name} value={known ? current : ""}
          onChange={(event) => { const value = event.target.value; run(() => entry.run(context, value)); }}>
          <option value="" disabled hidden={known}>{translate(entry.placeholder ?? entry.label, locale)}</option>
          {entry.options.map((option) => <option key={option.value} value={option.value}>{translate(option.label, locale)}</option>)}
        </select>;
      })}
    </Fragment>)}
  </div>;
}
