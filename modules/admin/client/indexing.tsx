import { useEffect, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { translateText, useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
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
  return <div className="ad-card">
    <label className="ad-switch"><input type="checkbox" checked={pending ?? state?.enabled ?? false} disabled={!state || pending !== undefined} onChange={() => void change()}/>{name}</label>
    {state?.enabled && !state.effective && <p role="status">{t("admin.indexing.inherited")}</p>}
    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
  </div>;
}

type Folder = { id: string; name: string; kind: string; path: { id: string; name: string }[] };
function DrivePlaces({ choose }: { choose(folder: Folder): void }) {
  const t = useT();
  const [query, setQuery] = useState(""), [submitted, setSubmitted] = useState<string>();
  const [rows, setRows] = useState<Folder[]>(), [after, setAfter] = useState<string>();
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState("");
  async function search(more: boolean) {
    const words = more ? submitted : query.trim();
    setBusy(true); setFailure("");
    try {
      const page = await callCapability<Folder[]>("drive.admin.file.search", { query: words, trashed: false, limit: 50, ...(more ? { after } : {}) });
      const places = page.filter(item => item.kind === "folder" || item.kind === "project");
      setRows(previous => more ? [...(previous ?? []), ...places] : places);
      setAfter(page.length === 50 ? page.at(-1)?.id : undefined);
      setSubmitted(words);
    } catch (error) { setFailure(errorText(error)); }
    finally { setBusy(false); }
  }
  return <>
    <form className="ad-filters" onSubmit={event => { event.preventDefault(); void search(false); }}>
      <label>{t("admin.indexing.folder")} <input className="ad-input" value={query} onChange={event => setQuery(event.target.value)}/></label>
      <button type="submit" disabled={busy} className="ad-button">{t("admin.indexing.find")}</button>
    </form>
    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
    {rows && rows.length === 0 && !after && <p role="status">{t("admin.indexing.noPlaces")}</p>}
    {rows && rows.length > 0 && <ul>{rows.map(row => <li key={row.id}>
      <button className="ad-button" onClick={() => choose(row)}>{[...row.path.map(p => p.name), row.name].join(" / ")}</button>
    </li>)}</ul>}
    {after && <button className="ad-button" disabled={busy} onClick={() => void search(true)}>{t("admin.indexing.more")}</button>}
  </>;
}

export default function Indexing({ workspace }: { workspace: string }) {
  const t = useT();
  const [modules, setModules] = useState<IndexingModule[]>([]), [source, setSource] = useState("");
  const [generation, setGeneration] = useState(0);
  const [folder, setFolder] = useState<{ name: string; place: NonNullable<IndexingTarget["place"]> }>();
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let current = true;
    callCapability<IndexingModule[]>("admin.indexing.modules", {}).then(items => {
      if (current) { setModules(items); setSource(items[0]?.module ?? ""); }
    }, error => { if (current) setFailure(errorText(error)); });
    return () => { current = false; };
  }, []);
  const name = (id: string) => translateText(`admin.module.${id}`, id);
  return <section aria-label={t("admin.indexing.title")}>
    <h2>{t("admin.indexing.title")}</h2>
    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
    {modules.length > 1 && <label>{t("admin.indexing.source")} <select className="ad-input" value={source} onChange={event => { setFolder(undefined); setSource(event.target.value); }}>
      {modules.map(item => <option key={item.module} value={item.module}>{name(item.module)}</option>)}
    </select></label>}
    {source && <ScopeSwitch key={source} workspace={workspace} source={source} onChanged={() => setGeneration(value => value + 1)} name={t("admin.indexing.whole", { source: name(source) })}/>}
    {source === "drive" && <DrivePlaces choose={row => setFolder({ name: row.name, place: fileRef(workspace, row.id) })}/>}
    {folder && <ScopeSwitch key={folder.place.id} generation={generation} workspace={workspace} source={source} place={folder.place} name={t("admin.indexing.place", { name: folder.name })}/>}
  </section>;
}
