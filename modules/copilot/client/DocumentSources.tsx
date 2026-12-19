import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { CONTEXT_MAX_RESOURCES } from "@open-workspace/core/surface";
import { useEffect, useState } from "react";
import { useT } from "@open-workspace/client-core/i18n";
import { isTrashed, type WorkspaceFile } from "@open-workspace/client-core/model";
import { listFiles } from "@open-workspace/client-core/storage";

export function DocumentSources({ current, selected, onChange }: { current: string; selected: string[]; onChange(ids: string[]): void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<WorkspaceFile[]>();
  const [error, setError] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (!open) return;
    let live = true;
    setError(false);
    setFiles(undefined);
    void listFiles().then(all => {
      if (live) setFiles(all.filter(file => file.id !== current && (file.kind === "doc" || file.kind === "smartdoc") && !isTrashed(all, file)));
    }, () => { if (live) setError(true); });
    return () => { live = false; };
  }, [open, current]);
  const shown = files?.filter(file => file.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  return <details className="cp-doc-sources" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{selected.length ? t("copilot.sources.count", { count: selected.length }) : t("copilot.sources")}</summary>
    {open && <div>
      <input type="search" aria-label={t("copilot.sources.find")} placeholder={t("copilot.sources.find")} value={query} onChange={event => setQuery(event.target.value)}/>
      {error ? <p role="alert">{t("copilot.sources.error")}</p> : !shown ? <LoadingBar label={t("copilot.loading")}/>
        : !shown.length && <p role="status">{t("copilot.sources.empty")}</p>}
      {shown?.map(file => <label key={file.id}><input type="checkbox" checked={selected.includes(file.id)}
        disabled={!selected.includes(file.id) && selected.length + 1 >= CONTEXT_MAX_RESOURCES}
        onChange={event => onChange(event.target.checked ? [...selected, file.id] : selected.filter(id => id !== file.id))}/>{file.name}</label>)}
    </div>}
  </details>;
}
