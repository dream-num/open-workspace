import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from "react";
import { hasFileFilters, matchesFileQuery, nameWordsOf, parseFileQuery, type FileQuery } from "@open-workspace/core/file-query";
import type { LocaleTag } from "@open-workspace/core/localization";
import { useT } from "@open-workspace/client-core/i18n";
import { formatWhen, type WorkspaceFile } from "@open-workspace/client-core/model";
import { nameFilter } from "@open-workspace/client-core/names";
import { composing, UserText } from "@open-workspace/client-core/text";
import { Button } from "@open-workspace/client-core/ui/Button";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { Layers, Search, SlidersHorizontal, X } from "@open-workspace/client-core/ui/icons";
import { SourceMenu, type useSearchSources } from "./SearchSources";
import { FileName } from "./FileName";
import { highlighted, recentSearches, relevance, startOfLocalDay, typedOver } from "./search";

/*
 * Drive's search box and what opens under it (DS1), as the reference product draws it: the Type, People and Modified
 * chips, the person's recent searches while nothing is typed, then up to five files whose names answer what is typed,
 * with the words in bold, the owner and the date; under them Advanced search and All results. A year typed offers
 * the year as a filter, and a name typed offers that person as the owner. Enter opens the results page.
 */

/** The most file suggestions shown, as in the reference product. */
const SUGGESTIONS = 5;

export type SearchChip = "type" | "people" | "modified";

export interface SearchBoxProps {
  value: string;
  onChange(value: string): void;
  inputRef: RefObject<HTMLInputElement | null>;
  /** The files that can be suggested: what the person sees, without Trash. */
  files: WorkspaceFile[];
  locale: LocaleTag;
  /** Who the recent searches are kept for. */
  scope: string;
  /** The search open on the results page, whose filters a new line keeps. */
  current?: FileQuery;
  /** Owners other than the person, to offer when a name is typed. */
  owners: { id: string; name: string }[];
  mark(file: WorkspaceFile): ReactNode;
  owner(file: WorkspaceFile): string;
  onSearch(query: FileQuery): void;
  onOpen(file: WorkspaceFile): void;
  openChip?: SearchChip;
  onChip(event: ReactMouseEvent, chip: SearchChip, base: FileQuery, close: () => void): void;
  sources: ReturnType<typeof useSearchSources>;
  onWorkspace(text: string): void;
  onAdvanced(base: FileQuery): void;
}

type Option = { id: string; run: () => void };

export function SearchBox(props: SearchBoxProps) {
  const { value, onChange, inputRef, files, locale, scope, current, owners, mark, owner, onSearch, onOpen, openChip, onChip, onAdvanced } = props;
  const t = useT();
  const id = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const prevChip = useRef<SearchChip | undefined>(undefined);
  // Base UI restores focus to the input when a chip menu closes; ignore that focus right after a menu pick or Escape.
  const suppressFocus = useRef(false);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const base = typedOver(value, current);
  const typed = useMemo(() => parseFileQuery(value), [value]);
  const words = nameWordsOf(typed);
  const [recent, setRecent] = useState<string[]>([]);
  const [menu, setMenu] = useState(false);
  const sourceButton = useRef<HTMLButtonElement>(null);
  const available = props.sources.available.includes("drive");
  useEffect(() => {
    if (!open || words.trim()) return;
    let live = true;
    void recentSearches(scope).then(items => { if (live) setRecent(items); });
    return () => { live = false; };
  }, [open, scope, words]);

  function remove(line?: string) {
    setActive(-1);
    void recentSearches(scope, items => line ? items.filter(item => item !== line) : []).then(setRecent);
  }

  function show() {
    setMenu(false);
    setOpen(true);
  }

  useEffect(() => { setActive(-1); }, [open, value]);
  // Close the card on a pointer press outside both the card and any chip menu opened from it.
  useEffect(() => {
    if (!open && !menu) return;
    const outside = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (wrap.current?.contains(target) || target?.closest?.(".dr-menu-layer")) return;
      close();
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [open, menu]);
  // When a chip menu opened from the card closes without closing the card (e.g. Escape), keep focus in the search box.
  useEffect(() => {
    if (prevChip.current && !openChip && open && !wrap.current?.contains(document.activeElement)) {
      inputRef.current?.focus();
    }
    prevChip.current = openChip;
  }, [openChip, open, inputRef]);

  const suggested = useMemo(() => {
    if (!words.trim()) return [];
    const matches = nameFilter(words, locale);
    const filtered = hasFileFilters(typed);
    return files.filter((file) => matches(file.name) && (!filtered || matchesFileQuery(file, typed, { trashed: false, startOfDay: startOfLocalDay })))
      .sort((left, right) => relevance(right.name, words, true, locale) - relevance(left.name, words, true, locale)
        || Math.max(right.openedAt ?? 0, right.modifiedAt) - Math.max(left.openedAt ?? 0, left.modifiedAt))
      .slice(0, SUGGESTIONS);
  }, [files, words, typed, locale]);

  // A year typed is offered as the days of that year, and a name typed as that person owning the file.
  const year = typed.words.find((word) => /^(19|20)\d{2}$/.test(word));
  const personMatch = typed.words.length ? (() => {
    for (const entry of owners) {
      const parts = entry.name.toLocaleLowerCase(locale).split(/\s+/);
      const matched = typed.words.filter((word) => word.length > 1 && parts.some((part) => part.startsWith(word.toLocaleLowerCase(locale))));
      if (matched.length) return { person: entry, matched: new Set(matched) };
    }
    return undefined;
  })() : undefined;
  const without = (word: string) => ({ ...base, words: base.words.filter((entry) => entry !== word) });

  function close() {
    setMenu(false); setOpen(false); setActive(-1);
  }
  function closeQuietly() {
    suppressFocus.current = true;
    close();
    window.setTimeout(() => { suppressFocus.current = false; }, 150);
  }
  function run(query: FileQuery) {
    close();
    onSearch(query);
  }
  const options: Option[] = words.trim()
    ? suggested.map((file) => ({ id: `${id}-file-${file.id}`, run: () => { setOpen(false); setActive(-1); onOpen(file); } }))
    : recent.map((line, index) => ({ id: `${id}-recent-${index}`, run: () => run(typedOver(line)) }));
  const hasOptions = open && options.length > 0;
  const activeOption = hasOptions && active >= 0 ? options[active] : undefined;

  function wrapKeys(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (composing(event)) return;
    if (event.key === "Escape" && menu) {
      event.preventDefault(); event.stopPropagation();
      close(); sourceButton.current?.focus();
    } else if (event.key === "Escape" && open) {
      event.preventDefault(); event.stopPropagation();
      closeQuietly();
      inputRef.current?.focus();
    }
  }

  function keys(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (composing(event)) { if (event.key === "Enter") event.preventDefault(); return; }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!options.length) return;
      event.preventDefault();
      setOpen(true);
      setActive((index) => event.key === "ArrowDown" ? (index + 1) % options.length : (index <= 0 ? options.length : index) - 1);
    }
  }

  const chip = (which: SearchChip, label: string) => <button type="button" className={`dr-chip-button ${openChip === which ? "open" : ""}`}
    aria-haspopup="menu" aria-expanded={openChip === which}
    onMouseDown={(event) => event.preventDefault()} onClick={(event) => { setActive(-1); onChip(event, which, base, closeQuietly); }}>
    {label}<svg className="dr-caret" width={18} height={18} viewBox="0 0 18 18" aria-hidden><path d="M5 7.5l4 4 4-4z"/></svg>
  </button>;
  const smart = (key: string, label: string, query: FileQuery) => <button key={key} type="button" className="dr-chip-button dr-smart-chip"
    onMouseDown={(event) => event.preventDefault()} onClick={() => run(query)}>{label}</button>;
  const thisYear = new Date().getFullYear();

  return <div ref={wrap} className={`dr-search-wrap ${open ? "open" : ""}`} onKeyDown={wrapKeys}
    onBlur={(event) => {
      if (openChip) return;
      const next = event.relatedTarget as HTMLElement | null;
      if (wrap.current?.contains(next) || next?.closest?.(".dr-menu-layer")) return;
      close();
    }}>
    <form className="dr-search" role="search" onSubmit={(event) => {
      event.preventDefault();
      if (activeOption) activeOption.run();
      else if (value.trim() || current) run(base);
    }}>
      <button type="submit" aria-label={t("drive.search")} title={t("drive.search")}><Search size={24}/></button>
      <input ref={inputRef} type="search" placeholder={t("drive.searchInDrive")} aria-label={t("drive.searchInDrive")} value={value}
        aria-controls={hasOptions ? `${id}-list` : undefined} aria-activedescendant={activeOption?.id} autoComplete="off"
        onFocus={() => { if (!suppressFocus.current) show(); }} onClick={show} onKeyDown={keys}
        onChange={(event) => { onChange(event.target.value); show(); setActive(-1); }}/>
      {value && <button type="button" aria-label={t("drive.clearSearch")} title={t("drive.clearSearch")}
        onClick={() => { onChange(""); inputRef.current?.focus(); }}><X size={24}/></button>}
      {available && <IconButton ref={sourceButton} icon={Layers} label={t("drive.find.overview")}
        aria-expanded={menu} onClick={() => { setOpen(false); setActive(-1); setMenu(!menu); }}/>}
      <button type="button" className="dr-search-tune" aria-label={t("drive.search.advanced")} title={t("drive.search.advanced")}
        onClick={() => { close(); onAdvanced(base); }}><SlidersHorizontal size={24}/></button>
    </form>
    {menu && <SourceMenu sources={props.sources}/>}
    {open && <div className="dr-suggest" data-testid="drive-search-suggestions">
      <div className="dr-suggest-chips" role="group" aria-label={t("drive.search.filters")}>
        {year || personMatch ? <>
          {year && smart("year", Number(year) === thisYear ? t("drive.thisYear", { year }) : year,
            { ...without(year), after: `${year}-01-01`, before: `${Number(year) + 1}-01-01` })}
          {personMatch && smart("person", t("drive.search.ownedBy", { name: personMatch.person.name }),
            { ...base, words: base.words.filter((word) => !personMatch.matched.has(word)), owner: personMatch.person.id, notOwner: undefined })}
        </> : <>
          {chip("type", t("drive.type"))}
          {chip("people", t("drive.search.people"))}
          {chip("modified", t("drive.modified"))}
        </>}
      </div>
      {hasOptions && <ul id={`${id}-list`} role="listbox" aria-label={t(words.trim() ? "drive.search.suggestions" : "drive.search.recent")} className="dr-suggest-list"
        onMouseMove={() => setActive(-1)}>
        {words.trim() ? suggested.map((file, index) => <li key={file.id} id={options[index].id} role="option" aria-selected={active === index}
          aria-label={file.name} aria-describedby={`${options[index].id}-owner ${options[index].id}-when`}
          className="dr-suggest-row" onMouseDown={(event) => event.preventDefault()} onClick={options[index].run}>
          <span className="dr-suggest-mark">{mark(file)}</span>
          <span className="dr-suggest-text">
            <span className="dr-suggest-name"><FileName file={file} highlight={name => highlighted(name, words, locale).map(([text, bold], at) => bold ? <b key={at}>{text}</b> : <span key={at}>{text}</span>)}/></span>
            <small id={`${options[index].id}-owner`}>{owner(file)}</small>
          </span>
          <span className="dr-suggest-when" id={`${options[index].id}-when`}>{formatWhen(file.modifiedAt, locale)}</span>
        </li>)
          : recent.map((line, index) => <li key={line} id={options[index].id} role="option" aria-selected={active === index}
            aria-label={line} className="dr-suggest-row dr-suggest-recent" onMouseDown={(event) => event.preventDefault()} onClick={options[index].run}>
            <span className="dr-suggest-mark"><Search size={18} aria-hidden/></span>
            <span className="dr-suggest-text"><span className="dr-suggest-name"><UserText>{line}</UserText></span></span>
            <IconButton className="dr-icon" size="sm" icon={X} label={t("drive.find.remove", { query: line })}
              onClick={event => { event.stopPropagation(); inputRef.current?.focus(); remove(line); }}/>
          </li>)}
      </ul>}
      {words.trim() && !suggested.length && <p className="dr-suggest-none">{t("drive.search.noNameMatches")}</p>}
      <div className="dr-suggest-foot">
        <Button className="dr-text" onMouseDown={(event) => event.preventDefault()} onClick={() => { setOpen(false); setActive(-1); onAdvanced(base); }}>{t("drive.search.advanced")}</Button>
        {!words.trim() && recent.length > 0 && <Button className="dr-text" onMouseDown={event => event.preventDefault()}
          onClick={() => remove()}>{t("drive.find.clearHistory")}</Button>}
        {available && words.trim() && <Button className="dr-text" onMouseDown={event => event.preventDefault()}
          onClick={() => { close(); props.onWorkspace(words); }}>{t("workspace.search.title")}</Button>}
        <Button className="dr-text dr-suggest-all" disabled={!value.trim()} onMouseDown={(event) => event.preventDefault()}
          onClick={() => run(base)}><span aria-hidden>{"\u21b5"}</span>{t("drive.search.allResults")}</Button>
      </div>
    </div>}
  </div>;
}
