import { useCallback, useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  PLACE_MEMORY_TEXT_MAX,
  type PlaceMemoryCategory, type PlaceMemoryEntry, type PlaceMemoryKind,
} from "@open-workspace/core/place-memory";

/*
 * Place-scoped memory viewer & editor in Copilot Agent settings (AX3; AGH-015, AGH-016; HAT-09, HAT-10).
 * Clearly separated from personal memory ("Memory"): lets the person inspect and manage shared memory
 * for their Chat spaces and Meet meeting series.
 */

interface PlaceOption { id: string; label: string }

const categoriesByKind: Record<PlaceMemoryKind, readonly PlaceMemoryCategory[]> = {
  space: ["rule", "open_item", "decision", "faq", "contact", "note"],
  meeting_series: ["decision", "action_item", "parked", "preference", "note"],
};

export function PlaceMemoryPanel() {
  const t = useT();
  const [kind, setKind] = useState<PlaceMemoryKind>("space");
  const [places, setPlaces] = useState<PlaceOption[]>([]);
  const [placeId, setPlaceId] = useState("");
  const [entries, setEntries] = useState<PlaceMemoryEntry[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [category, setCategory] = useState<PlaceMemoryCategory>("rule");
  const [text, setText] = useState("");
  const [editing, setEditing] = useState<{ id: string; text: string; category: PlaceMemoryCategory; version: number }>();
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setCategory(categoriesByKind[kind][0]);
    setEditing(undefined);
    setEntries([]);
    setCanManage(false);
    setError("");
    let active = true;
    setLoading(true);
    const loadPlaces = kind === "space"
      ? callCapability<{ id: string; name?: string }[]>("chat.conversation.list", { kind: "space" })
        .then((rows) => rows.map((row) => ({ id: row.id, label: row.name?.trim() || row.id })))
      : callCapability<{ meetings: { id: string; title?: string; code?: string }[] }>("meet.meeting.list", {})
        .then((found) => (found.meetings ?? []).map((row) => ({ id: row.id, label: row.title?.trim() || row.code || row.id })));
    void loadPlaces.then((options) => {
      if (!active) return;
      setPlaces(options);
      setPlaceId((current) => options.some((entry) => entry.id === current) ? current : (options[0]?.id ?? ""));
    }, () => {
      if (!active) return;
      setPlaces([]);
      setPlaceId("");
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [kind]);

  const loadEntries = useCallback(() => {
    if (!placeId) { setEntries([]); setCanManage(false); return; }
    setError("");
    void callCapability<{ entries: PlaceMemoryEntry[]; canManage?: boolean }>("copilot.place.memory.list", { placeKind: kind, placeId })
      .then((found) => { setEntries(found.entries); setCanManage(Boolean(found.canManage)); }, (failure) => { setEntries([]); setCanManage(false); setError(errorText(failure)); });
  }, [kind, placeId]);

  useEffect(loadEntries, [loadEntries]);

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try { await work(); loadEntries(); return true; }
    catch (failure) { setError(errorText(failure)); return false; }
    finally { setBusy(false); }
  };

  const add = async () => {
    if (!placeId || !text.trim()) return;
    if (await run(() => callCapability("copilot.place.memory.add", { placeKind: kind, placeId, category, text: text.trim() }))) {
      setText("");
    }
  };

  const saveEdit = async () => {
    if (!placeId || !editing || !editing.text.trim()) return;
    if (await run(() => callCapability("copilot.place.memory.update", {
      placeKind: kind, placeId, id: editing.id, expectedVersion: editing.version, text: editing.text.trim(), category: editing.category,
    }))) {
      setEditing(undefined);
    }
  };

  const forget = (id: string) => void run(() => callCapability("copilot.place.memory.forget", { placeKind: kind, placeId, id }));
  const clearAll = () => void run(() => callCapability("copilot.place.memory.clear", { placeKind: kind, placeId }));

  return <section className="cp-place-memory" aria-label={t("copilot.placeMemory.title")}>
    <h3>{t("copilot.placeMemory.title")}</h3>
    <p className="cp-intro">{t("copilot.placeMemory.intro")}</p>
    <div className="cp-place-tabs" role="tablist" aria-label={t("copilot.placeMemory.title")}>
      <button type="button" role="tab" aria-selected={kind === "space"} className={kind === "space" ? "primary" : "secondary"}
        onClick={() => setKind("space")}>{t("copilot.placeMemory.tab.space")}</button>
      <button type="button" role="tab" aria-selected={kind === "meeting_series"} className={kind === "meeting_series" ? "primary" : "secondary"}
        onClick={() => setKind("meeting_series")}>{t("copilot.placeMemory.tab.meeting_series")}</button>
    </div>
    {loading ? <LoadingBar label={t("copilot.loading")}/>
      : !places.length ? <p className="cp-in-effect">{t(`copilot.placeMemory.noPlaces.${kind}`)}</p>
        : <>
          <div className="cp-field">
            <label htmlFor="cp-place-memory-select">{t(`copilot.placeMemory.select.${kind}`)}</label>
            <SelectControl id="cp-place-memory-select" value={placeId} onChange={(event) => { setPlaceId(event.target.value); setEditing(undefined); }}>
              {places.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </SelectControl>
          </div>
          {!entries.length ? <p className="cp-in-effect">{t("copilot.placeMemory.empty")}</p> : <ul>
            {entries.map((entry) => editing?.id === entry.id ? <li key={entry.id} className="cp-place-memory-edit">
              <SelectControl aria-label={t("copilot.placeMemory.categoryLabel")} value={editing.category} disabled={busy}
                onChange={(event) => setEditing({ ...editing, category: event.target.value as PlaceMemoryCategory })}>
                {categoriesByKind[kind].map((cat) => <option key={cat} value={cat}>{t(`copilot.placeMemory.category.${cat}`)}</option>)}
              </SelectControl>
              <input aria-label={t("copilot.placeMemory.editText")} value={editing.text} maxLength={PLACE_MEMORY_TEXT_MAX} disabled={busy}
                onChange={(event) => setEditing({ ...editing, text: event.target.value })}/>
              <div className="cp-place-memory-actions">
                <button type="button" className="primary" disabled={busy || !editing.text.trim()} onClick={() => void saveEdit()}>{t("copilot.placeMemory.save")}</button>
                <button type="button" className="secondary" disabled={busy} onClick={() => setEditing(undefined)}>{t("copilot.placeMemory.cancel")}</button>
              </div>
            </li> : <li key={entry.id}>
              <div className="cp-place-memory-item">
                <span className="cp-place-memory-badge">{t(`copilot.placeMemory.category.${entry.category}`)}</span>
                <span>{entry.text}</span>
              </div>
              {canManage && <div className="cp-place-memory-actions">
                <button type="button" className="secondary" disabled={busy} onClick={() => setEditing({ id: entry.id, text: entry.text, category: entry.category, version: entry.version })}>{t("copilot.placeMemory.edit")}</button>
                <button type="button" className="secondary" disabled={busy} onClick={() => forget(entry.id)}>{t("copilot.placeMemory.forget")}</button>
              </div>}
            </li>)}
          </ul>}
          {canManage && <form className="cp-place-memory-form" onSubmit={(event) => { event.preventDefault(); void add(); }}>
            <SelectControl aria-label={t("copilot.placeMemory.categoryLabel")} value={category} disabled={busy}
              onChange={(event) => setCategory(event.target.value as PlaceMemoryCategory)}>
              {categoriesByKind[kind].map((cat) => <option key={cat} value={cat}>{t(`copilot.placeMemory.category.${cat}`)}</option>)}
            </SelectControl>
            <input id="cp-place-memory-input" aria-label={t("copilot.placeMemory.add")} value={text} maxLength={PLACE_MEMORY_TEXT_MAX} disabled={busy}
              placeholder={t(`copilot.placeMemory.placeholder.${kind}`)} onChange={(event) => setText(event.target.value)}/>
            <button type="submit" className="secondary" disabled={busy || !text.trim()}>{t("copilot.placeMemory.add")}</button>
          </form>}
          {canManage && Boolean(entries.length) && <button type="button" className="secondary" disabled={busy} onClick={clearAll}>{t("copilot.placeMemory.clear")}</button>}
        </>}
    {error && <p className="cp-error" role="alert">{error}</p>}
  </section>;
}
