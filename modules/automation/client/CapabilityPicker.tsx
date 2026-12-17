import { useMemo, useState } from "react";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { appOfModule } from "./FlowMarks";
import { useSession } from "@open-workspace/client-core/account";
import { useT } from "@open-workspace/client-core/i18n";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { Bell, Bolt, Clock3, GitBranch, Hand, Repeat, Search, ShieldCheck, Star } from "@open-workspace/client-core/ui/icons";
import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import type { FlowFunction, FlowStarter } from "@open-workspace/automation-contracts";
import { catalog, rank, types, type Entry } from "./discovery";
import { availabilityHint } from "./labels";

const icons = { checkIf: GitBranch, loop: Repeat, filter: GitBranch, wait: Clock3, listen: Bell, try: ShieldCheck, event: Bell };
const pageSize = 36;

/** Personal shortcuts only store opaque IDs. Always intersect with the current caller's catalog. */
export function useShortcuts(list: "flows" | "capabilities" | "recent") {
  const principal = useSession()?.principal;
  const key = JSON.stringify(["flows", principal?.workspace?.id, principal?.user.id, list]);
  const [saved, setSaved] = useState<{ key: string; ids: string[] }>();
  const ids = useMemo(() => {
    if (saved?.key === key) return saved.ids;
    try {
      const value: unknown = JSON.parse(localStorage.getItem(key) ?? "[]");
      if (Array.isArray(value)) return value.filter((id): id is string => typeof id === "string");
    } catch { /* Storage may be disabled. */ }
    return [];
  }, [key, saved]);
  const update = (id: string) => {
    const rest = ids.filter(value => value !== id);
    const next = list === "recent" ? [id, ...rest].slice(0, 20) : ids.includes(id) ? rest : [...ids, id];
    setSaved({ key, ids: next });
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* Keep shortcuts for this view. */ }
  };
  return { ids, update };
}

export function SearchField({ label, value, onChange, focus }: {
  label: string; value: string; onChange(value: string): void; focus?: boolean;
}) {
  return <label className="fl-add-search"><Search size={18}/><input autoFocus={focus} type="search" aria-label={label} placeholder={label}
    value={value} onChange={event => onChange(event.target.value)}/></label>;
}

export function Filter({ label, value, options, onChange }: {
  label: string; value: string; options: [string, string][]; onChange(value: string): void;
}) {
  return <SelectControl aria-label={label} value={value} onChange={event => onChange(event.target.value)}>
    <option value="">{label}</option>
    {options.map(([key, title]) => <option key={key} value={key}>{title}</option>)}
  </SelectControl>;
}

const noEvents: FlowStarter[] = [];

export function CapabilityPicker({ functions, starters = noEvents, library, suggestions, mode, onChoose }: {
  functions?: FlowFunction[]; starters?: FlowStarter[]; library?: boolean; suggestions?: Map<string, string>; mode?: "goal" | "results"; onChoose(entry: Entry): void;
}) {
  const t = useT();
  const entries = useMemo(() => catalog(functions, starters, t), [functions, starters, t]);
  const favorites = useShortcuts("capabilities");
  const recent = useShortcuts("recent");
  const [query, setQuery] = useState("");
  const [app, setApp] = useState("");
  const [type, setType] = useState("");
  const [view, setView] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const reset = () => { setQuery(""); setApp(""); setType(""); setView(""); setLimit(pageSize); };
  const words = query.trim().toLowerCase();
  const apps = useMemo(() => {
    const counts = new Map<string, { product?: string; events: number; steps: number }>();
    for (const { app, choice } of entries) {
      if (!app) continue;
      if (!counts.has(app)) {
        const module = choice.kind === "event" ? choice.starter.module : choice.kind === "call" ? choice.fn.id.split(".")[0] : "";
        counts.set(app, { product: appOfModule(module)?.id, events: 0, steps: 0 });
      }
      const count = counts.get(app)!;
      if (choice.kind === "event") count.events++;
      else count.steps++;
    }
    return [...counts].sort(([, a], [, b]) => b.events + b.steps - a.events - a.steps);
  }, [entries]);
  const [expanded, setExpanded] = useState(false);
  const promoted = useMemo(() => {
    if (!suggestions?.size || words || app || type || view) return [];
    const ready = new Set(entries.filter(({ choice }) => choice.kind !== "call" || choice.fn.availability.state === "ready").map(entry => entry.id));
    return [...suggestions.keys()].filter(id => ready.has(id)).slice(0, 3);
  }, [suggestions, entries, words, app, type, view]);
  const results = useMemo(() => {
    const matches: { entry: Entry; score: number }[] = [];
    const logic = t(types.logic);
    for (const entry of entries) {
      if (app && entry.app !== app) continue;
      if (type && entry.type !== type) continue;
      if (view === "common" && !entry.common) continue;
      if (view === "favorites" && !favorites.ids.includes(entry.id)) continue;
      const position = recent.ids.indexOf(entry.id);
      if (view === "recent" && position < 0) continue;
      const score = rank(entry, words);
      if (score < 0) continue;
      let order = score;
      if (!words) {
        const suggested = promoted.indexOf(entry.id);
        if (suggested >= 0) order = suggested - promoted.length;
        else if (view === "recent") order = position;
        else if (entry.type === "ai" || entry.group === logic) order = 0;
        else order = entry.common ? 1 : 2;
      }
      matches.push({ entry, score: order });
    }
    return matches.sort((a, b) => a.score - b.score);
  }, [entries, words, type, app, view, favorites.ids, recent.ids, promoted, t]);
  const groups = new Map<string, Entry[]>();
  const flat = Boolean(words) || view === "recent";
  for (const { entry } of results.slice(0, limit)) {
    const group = promoted.includes(entry.id) ? t(mode === "results" ? "flows.suggest.results" : "flows.suggest.title") : flat ? "" : entry.group;
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group)!.push(entry);
  }
  const search = library ? "flows.catalog.search" : functions ? "flows.add.search" : "flows.catalog.searchEvents";
  return <>
    {!mode && <>
      <SearchField label={t(search)} value={query} onChange={value => { setQuery(value); setLimit(pageSize); }} focus={!library}/>
      <div className="fl-filters fl-catalog-filters">
        <Filter label={t("flows.catalog.apps")} value={app} options={apps.map(([name]) => [name, name])} onChange={value => { setApp(value); setLimit(pageSize); }}/>
        {functions && <Filter label={t("flows.catalog.types")} value={type} options={Object.entries(types)
          .filter(([key]) => library || key !== "event").map(([key, label]) => [key, t(label)])} onChange={value => { setType(value); setLimit(pageSize); }}/>}
        <Filter label={t("flows.catalog.all")} value={view} options={[["common", t("flows.catalog.common")], ["recent", t("flows.catalog.recent")], ["favorites", t("flows.catalog.favorites")]]}
          onChange={value => { setView(value); setLimit(pageSize); }}/>
      </div>
    </>}
    {library && !words && !app && !type && !view && <section className="fl-catalog-apps" aria-label={t("flows.catalog.apps")}>
      {apps.slice(0, expanded ? apps.length : 6).map(([name, { product, events, steps }]) =>
        <button key={name} type="button" className="fl-app-choice" onClick={() => { setApp(name); setLimit(pageSize); }}>
          <span className="fl-option-title">{product && <ProductIcon kind={product} size={20}/>}{name}</span>
          <span className="fl-option-line">{t("flows.catalog.counts", { events, steps })}</span>
        </button>)}
      {apps.length > 6 && <button type="button" className="fl-text-button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {t(expanded ? "flows.catalog.lessApps" : "flows.catalog.moreApps")}
      </button>}
    </section>}
    <div className="fl-catalog-count">
      <span role="status">{results.length ? t("flows.catalog.results", { count: results.length }) : t(search === "flows.add.search" ? "flows.add.noMatches" : "flows.catalog.empty")}</span>
      {(app || type || view || query) && <button type="button" className="fl-text-button" onClick={reset}>{t("flows.activity.clearFilters")}</button>}
    </div>
    <div className="fl-add-list" key={JSON.stringify([app, type, words, view, mode])}>
      {[...groups].map(([group, items]) => <section key={group} aria-label={group || undefined}>
        {group && <h3>{group}</h3>}
        {items.map(entry => {
          const { choice, id, label, hint } = entry;
          const fn = choice.kind === "call" ? choice.fn : undefined;
          const reason = promoted.includes(id) ? suggestions?.get(id) : undefined;
          const line = fn ? availabilityHint(fn, t, hint) : hint;
          const Icon = choice.kind !== "call" ? icons[choice.kind] : entry.type === "ai" ? AgentEntryMark
            : entry.type === "human" ? Hand : entry.type === "wait" ? Clock3 : Bolt;
          const marked = favorites.ids.includes(id);
          const category = t(types[entry.type]);
          const meta = [(flat || reason) && entry.app, fn && (reason || entry.group !== category) && category].filter(Boolean).join(" · ");
          return <div className="fl-choice" key={id}>
            <button type="button" className="fl-option" title={line} disabled={!library && fn && fn.availability.state !== "ready"}
              onClick={() => { if (!library) recent.update(id); onChoose(entry); }}>
              <span className="fl-option-title"><Icon size={18}/>{label}</span>
              <span className="fl-option-line">{reason ?? line.split(". ")[0]}</span>
              {meta && <span className="fl-option-meta">{meta}</span>}
            </button>
            <IconButton size="sm" icon={Star} active={marked} aria-pressed={marked} label={t("flows.catalog.favorite", { name: label })} onClick={() => favorites.update(id)}/>
          </div>;
        })}
      </section>)}
      {results.length > limit && <button type="button" className="fl-text-button" onClick={() => setLimit(limit + pageSize)}>{t("flows.catalog.more")}</button>}
    </div>
  </>;
}
