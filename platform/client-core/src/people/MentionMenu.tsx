import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { DirectoryEntry } from "@open-workspace/core/people";
import { useT } from "../i18n/index.ts";
import { usePeopleSearch, type PeopleQuery } from "./directory.ts";
import { listKeys, PeopleList } from "./PeopleList.tsx";

/*
 * The menu typing @ opens (PEO-003), as in Google Docs and Chat: under the caret, the people of the place first,
 * then recent ones, then the directory, used from the keyboard while the text keeps the focus. Any text that takes
 * mentions opens it with the query `mentionQueryAt` finds; a canvas editor such as the Univer SDK's, whose keys do not
 * pass through a field of the page, lets the menu take the keys it needs (`captureKeys`) while it is open.
 */
export function MentionMenu({ query, at, onPick, onClose, captureKeys, ...options }: PeopleQuery & {
  query: string;
  /** Where the caret is, in the viewport: the menu opens under it. */
  at: { left: number; top: number; bottom: number };
  onPick: (entry: DirectoryEntry) => void;
  onClose: () => void;
  captureKeys?: boolean;
}) {
  const t = useT();
  const id = useId();
  const [active, setActive] = useState(0);
  const { entries, loading } = usePeopleSearch(query, options);
  const latest = useRef({ entries, active, onPick, onClose });
  latest.current = { entries, active, onPick, onClose };
  useEffect(() => setActive(0), [query]);
  useEffect(() => {
    if (!captureKeys) return;
    // Before the editor sees them: the arrows, Enter, Tab and Escape belong to the menu while it is open.
    const listener = (event: KeyboardEvent) => {
      const { entries: shown, active: current } = latest.current;
      if (listKeys(event.key, shown.length, current, setActive, () => latest.current.onPick(shown[current]), () => latest.current.onClose())) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, [captureKeys]);
  // Under the caret, kept inside the window.
  const left = Math.max(8, Math.min(at.left, window.innerWidth - 328));
  const below = window.innerHeight - at.bottom > 280;
  const style = below ? { left, top: at.bottom + 4 } : { left, bottom: window.innerHeight - at.top + 4 };
  return createPortal(<div className="pp-menu" style={style} data-mention-menu>
    {entries.length ? <PeopleList id={id} entries={entries} active={Math.min(active, entries.length - 1)} onPick={onPick} onActive={setActive}
      label={t("workspace.people.mentionSuggestions")}/>
      : <p className="pp-none" role="status">{loading ? t("workspace.people.searching") : t("workspace.people.noMatch")}</p>}
  </div>, document.body);
}
