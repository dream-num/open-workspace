import { useMemo, useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import {
  fromDirectoryEntry, type AddressBookCard, type AddressBookEntry, type AddressBookKind, type AddressBookSource,
} from "@open-workspace/core/address-book";
import { SEARCH_LIMIT, type DirectoryEntry, type DirectoryKind, type DirectoryMemberState } from "@open-workspace/core/people";
import { Avatar as PersonAvatar } from "../PersonAvatar";
import { useT } from "../i18n";
import { Tag, Users } from "../ui/icons";
import { sessionScope, useSession } from "../account";
import { composing } from "../text";
import { directoryEntries, membersForContacts, recentPeople, rememberPick, searchAddressBook, searchPeople } from "./directory";
import { editDraft, insideMention, mentionQueryAt, pickMention, type MentionDraft } from "./mentions";
import { loadSkinPart } from "../interface";

void loadSkinPart("people");

/*
 * One picker of people for every app (PEO-003, BP50; decision 0030):
 * - In directory mode (default): searches the organization directory.
 * - In unified address-book mode (includeContacts, includeLabels, or sources): queries
 *   the workspace address book aggregating Directory, Groups, Personal Contacts, Other Contacts,
 *   Shared External Contacts and Labels, with GM3 source badges and ARIA combobox semantics.
 */

export type PickerEntry = Omit<DirectoryEntry, "kind" | "rank"> & Partial<Omit<AddressBookEntry, "kind" | "rank">> & {
  kind: AddressBookKind;
  source?: AddressBookSource;
  rank?: AddressBookEntry["rank"];
  detail?: string;
  departmentChoice?: { direct: boolean; toggle: () => void };
};

export interface PeopleQuery {
  /** What the place accepts: people, groups, agents (and labels in unified mode). All when absent. */
  kinds?: AddressBookKind[];
  /** Unified address-book sources to query; setting this or includeContacts/includeLabels uses the workspace address book. */
  sources?: AddressBookSource[];
  /** Include personal contacts, Other contacts and shared external contacts alongside the directory. */
  includeContacts?: boolean;
  /** Include personal contact labels alongside people and groups. */
  includeLabels?: boolean;
  /** The people already in the place, ranked first. */
  among?: string[];
  /** Ids not to offer: those already picked. */
  exclude?: string[];
  /** Sharing and invitations need a visible workspace account, not a private contact id. */
  resolveContacts?: boolean;
}

const WAIT = 120;

/** Resolve the people and groups already on a resource without listing the directory. */
export function useDirectoryEntries(ids: string[]) {
  const scope = sessionScope(useSession());
  const key = JSON.stringify([scope, ids]);
  const [answer, setAnswer] = useState<{ key: string; entries: DirectoryEntry[] }>();
  useEffect(() => {
    if (!ids.length) return;
    const controller = new AbortController();
    void directoryEntries(ids, controller.signal).then(entries => {
      if (!controller.signal.aborted) setAnswer({ key, entries });
    }, () => undefined);
    return () => controller.abort();
  }, [key]);
  return answer?.key === key ? answer.entries : [];
}

const empty = { results: [] as PickerEntry[], more: false, failed: false, members: new Map<string, AddressBookCard>() };

/** Results belong to one query and session, including during the debounce interval. */
export function usePeopleSearch(query: string | undefined, { kinds, sources, includeContacts, includeLabels, among, exclude, resolveContacts }: PeopleQuery) {
  const t = useT();
  const [direct, setDirect] = useState<string[]>([]);
  const scope = sessionScope(useSession());
  const key = JSON.stringify([scope, query, kinds, sources, includeContacts, includeLabels, among, exclude, resolveContacts]);
  const [answer, setAnswer] = useState<typeof empty & { key: string }>();
  useEffect(() => {
    if (query === undefined) { setAnswer(undefined); return; }
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(async () => {
      const skip = new Set(exclude ?? []);
      const limit = Math.min(SEARCH_LIMIT, 20 + skip.size);
      const request = { query, recent: recentPeople(), limit, ...(among?.length ? { among: among.slice(0, 500) } : {}) };
      try {
        let found;
        if (sources?.length || includeContacts || includeLabels || kinds?.includes("label")) {
          const selected: AddressBookSource[] = ["directory"];
          if (includeContacts) selected.push("contact", "other", "external");
          if (!kinds || kinds.includes("group")) selected.push("group");
          if (includeLabels || kinds?.includes("label")) selected.push("label");
          if (!kinds || kinds.includes("agent")) selected.push("agent");
          found = await searchAddressBook({ ...request, sources: sources?.length ? sources : selected, kinds }, signal);
        } else {
          const directoryKinds = kinds?.filter((kind): kind is DirectoryKind => kind !== "label");
          const page = await searchPeople({ ...request, kinds: directoryKinds }, signal);
          found = { results: page.results.map(fromDirectoryEntry), more: page.more };
        }
        // Inviting a colleague can also save them in Other contacts. Don't turn that copy into a second namesake.
        const directoryEmails = new Set<string>();
        if (resolveContacts) {
          for (const entry of found.results) {
            if (entry.source === "directory" && entry.email) directoryEmails.add(entry.email.trim().toLowerCase());
          }
        }
        const available = found.results.filter(entry => {
          if (skip.has(entry.id)) return false;
          if (entry.source === "other" && entry.email && directoryEmails.has(entry.email.trim().toLowerCase())) return false;
          return true;
        });
        const results = available.slice(0, 20);
        const members = resolveContacts ? await membersForContacts(results, signal) : empty.members;
        if (!signal.aborted) setAnswer({ key, results: ordered(results), more: found.more || available.length > results.length, failed: false, members });
      } catch {
        if (!signal.aborted) setAnswer({ ...empty, key, failed: true });
      }
    }, WAIT);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [key]);
  return useMemo(() => {
    if (query === undefined || answer?.key !== key) return { ...empty, loading: query !== undefined };
    // Keep both server-authorized IDs together. Never fabricate a second, potentially hidden target.
    const pair = new Map<string, { direct?: PickerEntry; subtree?: PickerEntry }>();
    for (const entry of answer.results) {
      if (entry.kind !== "group" || !entry.id.startsWith("dept-group:")) continue;
      const [prefix, id, depth] = entry.id.split(":");
      if (!prefix || !id || (depth !== "direct" && depth !== "subtree")) continue;
      pair.set(id, { ...pair.get(id), [depth]: entry });
    }
    if (!pair.size) return { ...answer, loading: false };
    const results: PickerEntry[] = [];
    for (const entry of answer.results) {
      const id = entry.id.split(":")[1];
      const department = entry.kind === "group" && entry.id.startsWith("dept-group:") ? pair.get(id) : undefined;
      if (!department) { results.push(entry); continue; }
      if (department.subtree && entry === department.direct) continue;
      const onlyDirect = !department.subtree || (Boolean(department.direct) && direct.includes(id));
      const choice = onlyDirect ? department.direct! : department.subtree!;
      const name = choice.name.replace(/ (?:and below|\(direct only\))$/, "");
      results.push({
        ...choice, name: t(onlyDirect ? "workspace.people.departmentDirect" : "workspace.people.departmentSubtree", { department: name }),
        ...(department.direct && department.subtree ? { departmentChoice: {
          direct: onlyDirect, toggle: () => setDirect(previous => previous.includes(id) ? previous.filter(key => key !== id) : [...previous, id]),
        } } : {}),
      });
    }
    return { ...answer, results, loading: false };
  }, [answer, key, query, direct, t]);
}

/** Directory members use the workspace fallback. Departed/erased members render in grayscale (OFF2). */
export function Avatar({ entry, size = 32 }: { entry: { id?: string; name: string; picture?: string; kind: AddressBookKind; source?: AddressBookSource; memberState?: DirectoryMemberState }; size?: number }) {
  const departed = entry.memberState === "departed" || entry.memberState === "erased";
  const erased = entry.memberState === "erased";
  const first = [...(entry.name.trim() || "?")][0].toLocaleUpperCase();
  if (entry.kind === "person" && !departed && (!entry.source || entry.source === "directory")) {
    return <PersonAvatar user={entry} size={size} className="pp-avatar person"/>;
  }
  if (!erased && entry.picture) {
    return <img className={`pp-avatar${departed ? " pp-avatar-departed" : ""}`} src={entry.picture} alt="" width={size} height={size} referrerPolicy="no-referrer" data-member-state={entry.memberState}/>;
  }
  return <span className={`pp-avatar ${entry.kind}${departed ? " pp-avatar-departed" : ""}`} style={{ width: size, height: size }} aria-hidden="true" data-member-state={entry.memberState}>
    {entry.kind === "group" ? <Users size={Math.round(size * 0.6)}/>
      : entry.kind === "label" ? <Tag size={Math.round(size * 0.55)}/>
      : erased ? <Users size={Math.round(size * 0.52)}/>
      : first}
  </span>;
}

/** What a row says under the name: an address, a guest's mark, an agent's person, a group's or label's size. */
function useDetail() {
  const t = useT();
  return (entry: PickerEntry) => {
    if (entry.detail) return entry.detail;
    if (entry.kind === "agent") return t("workspace.people.agentOf", { name: entry.ofName ?? "" });
    if (entry.kind === "group") return [entry.email, t("workspace.people.members", { count: entry.memberCount ?? 0 })].filter(Boolean).join(" · ");
    if (entry.kind === "label") return t("workspace.people.labelContacts", { count: entry.memberCount ?? 0 });
    return [entry.email, entry.company ?? entry.departmentPath, entry.title, entry.guest ? t("workspace.people.guest") : ""].filter(Boolean).join(" · ");
  };
}

const SECTIONS: { kind: AddressBookKind; heading: string }[] = [
  { kind: "person", heading: "workspace.people.people" },
  { kind: "group", heading: "workspace.people.groups" },
  { kind: "label", heading: "workspace.people.labels" },
  { kind: "agent", heading: "workspace.people.agents" },
];

export function DepartmentScope({ choice }: { choice: NonNullable<PickerEntry["departmentChoice"]> }) {
  const t = useT();
  return <label className="pp-detail" onMouseDown={e => { e.stopPropagation(); e.preventDefault(); }} onClick={e => e.stopPropagation()}>
    <input type="checkbox" checked={!choice.direct} onChange={choice.toggle}/> {t("workspace.people.includeDepartments")}
  </label>;
}

/** The list itself, a listbox whose active option the field that owns it names. */
export function PeopleList({ id, label, results, active, loading, failed, more, showSourceBadge, onPick, onActive }: {
  id: string; label: string; results: PickerEntry[]; active: number; loading?: boolean; failed?: boolean; more?: boolean;
  showSourceBadge?: boolean;
  onPick: (entry: PickerEntry) => void; onActive: (index: number) => void;
}) {
  const t = useT();
  const detail = useDetail();
  useEffect(() => { document.getElementById(`${id}-${active}`)?.scrollIntoView({ block: "nearest" }); }, [id, active]);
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
        <span className="pp-who">
          <span className="pp-name-row">
            <span className="pp-name">{entry.name}</span>
            {showSourceBadge && entry.source && <span className={`pp-badge source-${entry.source}`}>{t(`workspace.people.source.${entry.source}`)}</span>}
          </span>
          {entry.departmentChoice && <DepartmentScope choice={entry.departmentChoice}/>}
          {detail(entry) && <span className="pp-detail">{detail(entry)}</span>}
        </span>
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
function listKeys(event: KeyboardEvent, results: PickerEntry[], active: number, setActive: (index: number) => void, pick: (entry: PickerEntry) => void, close: () => void) {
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

/** The results in the order the list shows them: people, then groups, then labels, then agents. */
const ordered = (results: PickerEntry[]) => SECTIONS.flatMap(({ kind }) => results.filter((entry) => entry.kind === kind));

/**
 * A field that picks people where there is no text to mention them in. Typing narrows the list from the first
 * character; an empty field shows the place and recent people on focus.
 */
export function PeoplePicker({ label, placeholder, onPick, kinds, sources, includeContacts, includeLabels, among, exclude, disabled, showSourceBadge, inputId, value, onValueChange, searchOnFocus = true, additional = [] }: PeopleQuery & {
  label: string; placeholder?: string; onPick: (entry: PickerEntry) => void; disabled?: boolean; showSourceBadge?: boolean;
  searchOnFocus?: boolean; additional?: PickerEntry[];
  inputId?: string; value?: string; onValueChange?: (next: string) => void;
}) {
  const id = useId();
  const [internalText, setInternalText] = useState("");
  const text = value !== undefined ? value : internalText;
  const setText = (next: string) => {
    if (value === undefined) setInternalText(next);
    onValueChange?.(next);
  };
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const unified = Boolean(sources?.length || includeContacts || includeLabels || kinds?.includes("label"));
  const visible = open && (searchOnFocus || Boolean(text.trim()));
  const found = usePeopleSearch(visible ? text.trim() : undefined, { kinds, sources, includeContacts, includeLabels, among, exclude });
  const results = ordered([...found.results, ...additional]);
  const [pending, setPending] = useState<string>();
  useEffect(() => setActive(0), [found.results]);
  const pick = (entry: PickerEntry) => { rememberPick(entry); if (value === undefined) setInternalText(""); onPick(entry); setOpen(false); };
  // Enter can precede the reply. Never infer a selection among namesakes.
  useEffect(() => {
    if (pending === undefined || found.loading) return;
    setPending(undefined);
    if (!visible || text !== pending || results.length !== 1 || found.more) return;
    const needle = pending.trim().toLowerCase();
    if ([results[0].name, results[0].email].some(value => value?.toLowerCase() === needle)) pick(results[0]);
  }, [pending, visible, text, found.loading]);
  return <div className="pp-field">
    <input id={inputId} type="text" role="combobox" aria-label={label} placeholder={placeholder} value={text} disabled={disabled} autoComplete="off"
      aria-expanded={visible} aria-controls={visible ? `${id}-list` : undefined} aria-autocomplete="list" aria-activedescendant={visible && results[active] ? `${id}-list-${active}` : undefined}
      onChange={(event) => { setPending(undefined); setText(event.target.value); setOpen(true); }}
      onFocus={() => setOpen(true)} onBlur={() => { setPending(undefined); setOpen(false); }}
      onKeyDown={event => {
        if (composing(event)) return;
        if (!open && event.key === "ArrowDown") { setOpen(true); return; }
        if (!visible) return;
        if (event.key === "Enter" && found.loading) { event.preventDefault(); setPending(text); return; }
        if (event.key === "Escape") event.stopPropagation();
        listKeys(event, results, active, setActive, pick, () => setOpen(false));
      }}/>
    {visible && <div className="pp-popup"><PeopleList id={`${id}-list`} label={label} results={results} active={active} loading={found.loading} failed={found.failed} more={found.more}
      showSourceBadge={showSourceBadge ?? unified} onPick={pick} onActive={setActive}/></div>}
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
  const pick = (entry: PickerEntry) => {
    if (!asking || entry.kind === "label") return;
    rememberPick(entry);
    const done = pickMention(draft, asking.start, caret.current, entry as DirectoryEntry);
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
