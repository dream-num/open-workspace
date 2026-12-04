import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { SEARCH_LIMIT, type DirectoryEntry, type DirectoryKind } from "@open-workspace/core/people";
import { useT } from "../i18n";
import { Users } from "../ui/icons";
import { recentPeople, rememberPick, searchPeople } from "./directory";
import { editDraft, insideMention, mentionQueryAt, pickMention, type MentionDraft } from "./mentions";
import { loadSkinPart } from "../interface";

void loadSkinPart("people");

/*
 * One picker of people for every app (PEO-003; decision 0030): the @ menu of any text that takes mentions, and the
 * same list in a field that picks people where there is no text (the To of a mail, an event's guests, a space's or a
 * group's members). People already in the place come first, then those the reader picked lately, then the directory;
 * groups and the members' agents follow where the place accepts them. Who is offered is the server's to decide
 * (organization.people.search): a guest is offered only the people they share a place with.
 *
 * It is used from the keyboard (arrows, Enter or Tab to pick, Escape to close), is a listbox that assistive technology
 * reads with the active option, and follows the composer's direction. Measures follow Google Chat's mention picker
 * (docs/ui/chat.md, "Mention picker").
 */

export interface PeopleQuery {
  /** What the place accepts: people, groups, agents. All when absent. */
  kinds?: DirectoryKind[];
  /** The people already in the place, ranked first. */
  among?: string[];
  /** Ids not to offer: those already picked. */
  exclude?: string[];
}

const WAIT = 120;

/** The directory's answer to a question as it is typed, a moment after the typing stops. */
export function usePeopleSearch(query: string | undefined, { kinds, among, exclude }: PeopleQuery) {
  const [state, setState] = useState<{ results: DirectoryEntry[]; more: boolean; loading: boolean; failed: boolean }>({ results: [], more: false, loading: false, failed: false });
  const key = JSON.stringify([query, kinds, among, exclude]);
  useEffect(() => {
    if (query === undefined) { setState({ results: [], more: false, loading: false, failed: false }); return; }
    let live = true;
    setState((previous) => ({ ...previous, loading: true }));
    const timer = setTimeout(() => {
      const skip = new Set(exclude ?? []);
      searchPeople({ query, ...(kinds ? { kinds } : {}), ...(among?.length ? { among: among.slice(0, 500) } : {}), recent: recentPeople(), limit: Math.min(SEARCH_LIMIT, 20 + skip.size) })
        .then(({ results, more }) => { if (live) setState({ results: results.filter((entry) => !skip.has(entry.id)).slice(0, 20), more, loading: false, failed: false }); })
        .catch(() => { if (live) setState({ results: [], more: false, loading: false, failed: true }); });
    }, WAIT);
    return () => { live = false; clearTimeout(timer); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return state;
}

/** A person's picture, or the first letter of their name on a tint. */
export function Avatar({ entry, size = 32 }: { entry: Pick<DirectoryEntry, "name" | "picture" | "kind">; size?: number }) {
  const first = [...(entry.name.trim() || "?")][0].toLocaleUpperCase();
  if (entry.picture) return <img className="pp-avatar" src={entry.picture} alt="" width={size} height={size} referrerPolicy="no-referrer"/>;
  return <span className={`pp-avatar ${entry.kind}`} style={{ width: size, height: size }} aria-hidden="true">
    {entry.kind === "group" ? <Users size={Math.round(size * 0.6)}/> : first}
  </span>;
}

/** What a row says under the name: an address, a guest's mark, an agent's person, a group's size. */
function useDetail() {
  const t = useT();
  return (entry: DirectoryEntry) => {
    if (entry.kind === "agent") return t("workspace.people.agentOf", { name: entry.ofName ?? "" });
    if (entry.kind === "group") return [entry.email, t("workspace.people.members", { count: entry.memberCount ?? 0 })].filter(Boolean).join(" · ");
    return [entry.email, entry.guest ? t("workspace.people.guest") : ""].filter(Boolean).join(" · ");
  };
}

const SECTIONS: { kind: DirectoryKind; heading: string }[] = [
  { kind: "person", heading: "workspace.people.people" }, { kind: "group", heading: "workspace.people.groups" }, { kind: "agent", heading: "workspace.people.agents" },
];

/** The list itself, a listbox whose active option the field that owns it names. */
export function PeopleList({ id, label, results, active, loading, failed, more, onPick, onActive }: {
  id: string; label: string; results: DirectoryEntry[]; active: number; loading?: boolean; failed?: boolean; more?: boolean;
  onPick: (entry: DirectoryEntry) => void; onActive: (index: number) => void;
}) {
  const t = useT();
  const detail = useDetail();
  const rows: ReactNode[] = [];
  let index = 0;
  for (const { kind, heading } of SECTIONS) {
    const part = results.filter((entry) => entry.kind === kind);
    if (!part.length) continue;
    rows.push(<li key={`h-${kind}`} role="presentation" className="pp-heading">{t(heading)}</li>);
    for (const entry of part) {
      const at = index++;
      rows.push(<li key={`${entry.kind}:${entry.id}`} id={`${id}-${at}`} role="option" aria-selected={at === active} className="pp-option"
        onMouseDown={(event) => { event.preventDefault(); onPick(entry); }} onMouseMove={() => { if (at !== active) onActive(at); }}>
        <Avatar entry={entry}/>
        <span className="pp-who"><span className="pp-name">{entry.name}</span>{detail(entry) && <span className="pp-detail">{detail(entry)}</span>}</span>
      </li>);
    }
  }
  return <ul id={id} role="listbox" aria-label={label} className="pp-list">
    {rows}
    {!results.length && <li role="presentation" className="pp-end">{loading ? t("workspace.people.searching") : failed ? t("workspace.people.failed") : t("workspace.people.none")}</li>}
    {results.length > 0 && !loading && <li role="presentation" className="pp-end">{more ? t("workspace.people.typeMore") : t("workspace.people.noMore")}</li>}
  </ul>;
}

/** Keys that move through a list and pick from it, shared by the field and the @ behavior. Answers whether it used the key. */
function listKeys(event: KeyboardEvent, results: DirectoryEntry[], active: number, setActive: (index: number) => void, pick: (entry: DirectoryEntry) => void, close: () => void) {
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    if (!results.length) return false;
    event.preventDefault();
    setActive((active + (event.key === "ArrowDown" ? 1 : results.length - 1)) % results.length);
    return true;
  }
  if ((event.key === "Enter" || event.key === "Tab") && results[active] && !event.nativeEvent.isComposing) {
    event.preventDefault();
    pick(results[active]);
    return true;
  }
  if (event.key === "Escape") { event.preventDefault(); close(); return true; }
  return false;
}

/** The results in the order the list shows them: people, then groups, then agents. */
const ordered = (results: DirectoryEntry[]) => SECTIONS.flatMap(({ kind }) => results.filter((entry) => entry.kind === kind));

/**
 * A field that picks people where there is no text to mention them in. Typing narrows the list from the first
 * character; an empty field shows the place and recent people on focus.
 */
export function PeoplePicker({ label, placeholder, onPick, kinds, among, exclude, disabled }: PeopleQuery & {
  label: string; placeholder?: string; onPick: (entry: DirectoryEntry) => void; disabled?: boolean;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const found = usePeopleSearch(open ? text : undefined, { kinds, among, exclude });
  const results = ordered(found.results);
  useEffect(() => setActive(0), [found.results]);
  const pick = (entry: DirectoryEntry) => { rememberPick(entry); onPick(entry); setText(""); setOpen(false); };
  return <div className="pp-field">
    <input type="text" role="combobox" aria-label={label} placeholder={placeholder} value={text} disabled={disabled} autoComplete="off"
      aria-expanded={open} aria-controls={`${id}-list`} aria-autocomplete="list" aria-activedescendant={open && results[active] ? `${id}-list-${active}` : undefined}
      onChange={(event) => { setText(event.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
      onKeyDown={(event) => { if (!open && event.key === "ArrowDown") { setOpen(true); return; } listKeys(event, results, active, setActive, pick, () => setOpen(false)); }}/>
    {open && <div className="pp-popup"><PeopleList id={`${id}-list`} label={label} results={results} active={active} loading={found.loading} failed={found.failed} more={found.more}
      onPick={pick} onActive={setActive}/></div>}
  </div>;
}

/**
 * The @ behavior for a text input or text area the caller draws: it keeps the draft with its picked mentions, opens
 * the picker when an @ begins a word, and puts the picked name in. The caller spreads `bind` on its field and draws
 * `menu` beside it, and reads `draft` when sending; `mentionRefs` (./mentions.ts) turns it into references.
 */
export function useMentions(field: RefObject<HTMLTextAreaElement | HTMLInputElement | null>, query: PeopleQuery & { label?: string } = {}) {
  const t = useT();
  const id = useId();
  const [draft, setDraft] = useState<MentionDraft>({ text: "", picked: [] });
  const [asking, setAsking] = useState<{ start: number; query: string } | undefined>();
  const [active, setActive] = useState(0);
  const found = usePeopleSearch(asking?.query, query);
  const results = ordered(found.results);
  const caret = useRef(0);
  useEffect(() => setActive(0), [found.results]);
  const look = (next: MentionDraft, at: number) => {
    caret.current = at;
    setAsking(insideMention(next, at) ? undefined : mentionQueryAt(next.text, at));
  };
  const pick = (entry: DirectoryEntry) => {
    if (!asking) return;
    rememberPick(entry);
    const done = pickMention(draft, asking.start, caret.current, entry);
    setDraft(done.draft);
    setAsking(undefined);
    requestAnimationFrame(() => { field.current?.focus(); field.current?.setSelectionRange(done.caret, done.caret); });
  };
  const label = query.label ?? t("workspace.people.mention");
  const open = asking !== undefined;
  return {
    draft,
    /** Puts a draft in, as when a message is edited again; empty after sending. */
    setDraft: (next: MentionDraft) => { setDraft(next); setAsking(undefined); },
    bind: {
      value: draft.text, role: "combobox" as const, "aria-autocomplete": "list" as const, "aria-expanded": open, "aria-controls": `${id}-mentions`,
      "aria-activedescendant": open && results[active] ? `${id}-mentions-${active}` : undefined,
      onChange: (event: { target: HTMLTextAreaElement | HTMLInputElement }) => {
        const next = editDraft(draft, event.target.value);
        setDraft(next);
        look(next, event.target.selectionStart ?? next.text.length);
      },
      onSelect: (event: { currentTarget: HTMLTextAreaElement | HTMLInputElement }) => look(draft, event.currentTarget.selectionStart ?? 0),
      onBlur: () => setAsking(undefined),
      onKeyDown: (event: KeyboardEvent) => { if (open) listKeys(event, results, active, setActive, pick, () => setAsking(undefined)); },
    },
    open,
    menu: open ? <div className="pp-popup pp-mentions"><PeopleList id={`${id}-mentions`} label={label} results={results} active={active} loading={found.loading}
      failed={found.failed} more={found.more} onPick={pick} onActive={setActive}/></div> : null,
  };
}
