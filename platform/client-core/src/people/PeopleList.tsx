import { Fragment } from "react";
import type { DirectoryEntry, DirectoryReason, PersonKind } from "@open-workspace/core/people";
import { useT } from "../i18n/index.ts";
import { Sparkles, Users } from "../ui/icons/index.ts";
import "./people.css";

/*
 * The rows a picker offers (PEO-003), as Google's people suggestions in the Share dialog and the @ menu of Docs and
 * Chat draw them: a 32 px picture or initial, the name, the address under it, and what kind of entry it is where it
 * is not a person. The rows are grouped by why they come where they do: the place's people, recent ones, the
 * directory. The listbox is driven from the field that owns it, which keeps the focus.
 */

const initial = (name: string) => ([...name.trim()][0] ?? "?").toUpperCase();

/** A person's picture, or the first letter of their name; a group's and an agent's mark. */
export function Avatar({ kind = "person", name, picture, size = 32 }: { kind?: PersonKind; name: string; picture?: string; size?: number }) {
  const style = { width: size, height: size, fontSize: Math.round(size * 0.44) };
  if (picture) return <img className="pp-avatar" src={picture} alt="" style={style} referrerPolicy="no-referrer"/>;
  return <span className={`pp-avatar ${kind}`} style={style} aria-hidden>
    {kind === "group" ? <Users size={Math.round(size * 0.56)}/> : kind === "agent" ? <Sparkles size={Math.round(size * 0.56)}/> : initial(name)}
  </span>;
}

const sections: Record<DirectoryReason, string> = { place: "workspace.people.inPlace", recent: "workspace.people.recent", directory: "workspace.people.directory" };

export function PeopleList({ id, entries, active, onPick, onActive, label }: {
  id: string; entries: DirectoryEntry[]; active: number; onPick: (entry: DirectoryEntry) => void; onActive: (index: number) => void; label: string;
}) {
  const t = useT();
  const grouped = new Set(entries.map((entry) => entry.reason)).size > 1;
  return <ul id={id} className="pp-list" role="listbox" aria-label={label}>
    {entries.map((entry, index) => <Fragment key={`${entry.kind}:${entry.id}`}>
      {grouped && (index === 0 || entries[index - 1].reason !== entry.reason) && <li className="pp-section" role="presentation">{t(sections[entry.reason])}</li>}
      <li id={`${id}-${index}`} role="option" aria-selected={index === active} className={index === active ? "active" : undefined}
        onMouseDown={(event) => { event.preventDefault(); onPick(entry); }} onMouseMove={() => onActive(index)}>
        <Avatar kind={entry.kind} name={entry.name} picture={entry.picture}/>
        <span className="pp-who">
          <strong>{entry.name}</strong>
          <small>{entry.kind === "agent" && entry.of ? t("workspace.people.agentOf", { name: entry.of.name })
            : entry.email ?? (entry.kind === "group" ? t("workspace.people.group") : "")}</small>
        </span>
        {entry.guest && <span className="pp-tag">{t("workspace.people.guest")}</span>}
      </li>
    </Fragment>)}
  </ul>;
}

/** Up, down, Enter and Tab over a list a field drives; Escape closes it. Answers whether the key was the list's. */
export function listKeys(key: string, count: number, active: number, set: (index: number) => void, pick: () => void, close: () => void) {
  if (key === "ArrowDown" && count) { set((active + 1) % count); return true; }
  if (key === "ArrowUp" && count) { set((active - 1 + count) % count); return true; }
  if ((key === "Enter" || key === "Tab") && count) { pick(); return true; }
  if (key === "Escape") { close(); return true; }
  return false;
}
