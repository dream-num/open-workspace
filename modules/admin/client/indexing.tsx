import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { pickLocalized, useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { fileRef } from "@open-workspace/core/files";
import type { IndexingModule, IndexingState, IndexingTarget } from "@open-workspace/core/knowledge";

function ScopeSwitch({ workspace, source, place, name, generation = 0, onChanged }: { workspace: string; source: string; place?: IndexingTarget["place"]; name: string; generation?: number; onChanged?(): void }) {
  const t = useT();
  const [state, setState] = useState<IndexingState>();
  const [revision, refresh] = useState(0);
  const [pending, setPending] = useState<boolean>();
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let current = true;
    setState(undefined);
    callCapability<IndexingState>("admin.indexing.get", { module: source, place }).then(value => {
      if (current) setState(value);
    }, error => { if (current) setFailure(errorText(error)); });
    return () => { current = false; };
  }, [source, place, revision, generation]);
  async function change() {
    if (!state || pending !== undefined) return;
    const enabled = !state.enabled;
    setPending(enabled); setFailure("");
    try {
      setState(await callCapability<IndexingState>("admin.indexing.change", { module: source, place, enabled, expectedVersion: state.version, expectedWorkspace: workspace }));
      onChanged?.();
    } catch (error) { setFailure(errorText(error)); refresh(value => value + 1); }
    finally { setPending(undefined); }
  }
  return <div className="ad-indexing-switch">
    {!state && !failure && <LoadingBar label={t("admin.loading")}/>}
    <label className="ad-switch"><input type="checkbox" checked={pending ?? state?.enabled ?? false} disabled={!state || pending !== undefined} onChange={() => void change()}/>{name}</label>
    {state?.enabled && !state.effective && <p role="status">{t("admin.indexing.inherited")}</p>}
    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
  </div>;
}

/** A place whose indexing has a switch of its own: a folder or shared drive of Drive, a space of Chat. */
type Place = { id: string; name: string; label: string };
type PlacePage = { places: Place[]; after?: string };
type Folder = { id: string; name: string; kind: string; path: { id: string; name: string }[] };
type Conversation = { id: string; kind: string; name: string };

/** Folders and shared drives by name, as Drive's administration finds them. */
async function driveFolders(words: string, after?: string): Promise<PlacePage> {
  const page = await callCapability<Folder[]>("drive.admin.file.search", { query: words, trashed: false, limit: 50, ...(after ? { after } : {}) });
  return {
    places: page.filter(item => item.kind === "folder" || item.kind === "project")
      .map(item => ({ id: item.id, name: item.name, label: [...item.path.map(parent => parent.name), item.name].join(" / ") })),
    ...(page.length === 50 ? { after: page.at(-1)?.id } : {}),
  };
}
/** Spaces by name, from the conversations Chat's administration lists: names and members, never messages. */
async function chatSpaces(words: string, after?: string): Promise<PlacePage> {
  const page = await callCapability<Conversation[]>("chat.admin.conversation.list", { limit: 200, ...(after ? { after } : {}) });
  const wanted = words.toLocaleLowerCase();
  return {
    places: page.filter(item => item.kind === "space" && item.name.toLocaleLowerCase().includes(wanted)).map(item => ({ id: item.id, name: item.name, label: item.name })),
    ...(page.length === 200 ? { after: page.at(-1)?.id } : {}),
  };
}

function Places({ load, field, find, none, choose }: { load(words: string, after?: string): Promise<PlacePage>; field: string; find: string; none: string; choose(place: Place): void }) {
  const t = useT();
  const [query, setQuery] = useState(""), [submitted, setSubmitted] = useState("");
  const [rows, setRows] = useState<Place[]>(), [after, setAfter] = useState<string>();
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState("");
  async function search(more: boolean) {
    const words = more ? submitted : query.trim();
    setBusy(true); setFailure("");
    try {
      const page = await load(words, more ? after : undefined);
      setRows(previous => more ? [...(previous ?? []), ...page.places] : page.places);
      setAfter(page.after);
      setSubmitted(words);
    } catch (error) { setFailure(errorText(error)); }
    finally { setBusy(false); }
  }
  return <>
    <form className="ad-filters ad-indexing-search" onSubmit={event => { event.preventDefault(); void search(false); }}>
      <label className="ad-indexing-label"><span>{t(field)}</span><input className="ad-input" value={query} onChange={event => setQuery(event.target.value)}/></label>
      <button type="submit" disabled={busy} className="ad-button">{t(find)}</button>
    </form>
    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
    {busy && <LoadingBar label={t("admin.loading")}/>}
    {rows && rows.length === 0 && !after && <p role="status">{t(none)}</p>}
    {rows && rows.length > 0 && <ul>{rows.map(row => <li key={row.id}>
      <button className="ad-button" onClick={() => choose(row)}>{row.label}</button>
    </li>)}</ul>}
    {after && <button className="ad-button" disabled={busy} onClick={() => void search(true)}>{t("admin.indexing.more")}</button>}
  </>;
}

export default function Indexing({ workspace }: { workspace: string }) {
  const t = useT();
  const locale = useLocale();
  const [modules, setModules] = useState<IndexingModule[]>(), [source, setSource] = useState("");
  const [generation, setGeneration] = useState(0);
  const [folder, setFolder] = useState<{ name: string; place: NonNullable<IndexingTarget["place"]> }>();
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let current = true;
    callCapability<IndexingModule[]>("admin.indexing.modules", {}).then(items => {
      // Drive is in every installation and opens first; the other sources follow in the list.
      if (current) { setModules(items); setSource((items.find(item => item.module === "drive") ?? items[0])?.module ?? ""); }
    }, error => { if (current) setFailure(errorText(error)); });
    return () => { current = false; };
  }, []);
  const name = (id: string) => {
    const display = modules?.find((item) => item.module === id)?.display;
    return pickLocalized(display?.name ?? id, display?.translations, locale, `admin.module.${id}`);
  };
  return <section className="ad-section" aria-label={t("admin.indexing.title")}>
    <h2>{t("admin.indexing.title")}</h2>
    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
    {!modules && !failure && <LoadingBar label={t("admin.loading")}/>}
    <div className="ad-card ad-indexing-panel">
      {modules && modules.length > 1 && <label className="ad-indexing-source"><span>{t("admin.indexing.source")}</span><SelectControl className="ad-input" value={source} onChange={event => { setFolder(undefined); setSource(event.target.value); }}>
        {modules.map(item => <option key={item.module} value={item.module}>{name(item.module)}</option>)}
      </SelectControl></label>}
      {source && <ScopeSwitch key={source} workspace={workspace} source={source} onChanged={() => setGeneration(value => value + 1)} name={t("admin.indexing.whole", { source: name(source) })}/>}
      {source === "drive" && <Places key="drive-places" load={driveFolders} field="admin.indexing.folder" find="admin.indexing.find" none="admin.indexing.noPlaces"
        choose={row => setFolder({ name: row.name, place: fileRef(workspace, row.id) })}/>}
      {source === "chat" && <Places key="chat-places" load={chatSpaces} field="admin.indexing.space" find="admin.indexing.findSpaces" none="admin.indexing.noSpaces"
        choose={row => setFolder({ name: row.name, place: { workspace, type: "chat.conversation", id: row.id } })}/>}
      {folder && <ScopeSwitch key={folder.place.id} generation={generation} workspace={workspace} source={source} place={folder.place} name={t("admin.indexing.place", { name: folder.name })}/>}
    </div>
  </section>;
}
