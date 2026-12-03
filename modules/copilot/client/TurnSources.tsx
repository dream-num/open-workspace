import { Suspense, useId, useRef, useState } from "react";
import { appById } from "@open-workspace/client-core/apps";
import { useT } from "@open-workspace/client-core/i18n";
import { PassageLinks } from "@open-workspace/client-core/knowledge";
import { Modal } from "@open-workspace/client-core/shell";
import { BookOpen, Layers, Link, Search, X } from "@open-workspace/client-core/ui/icons";
import { CONTEXT_MAX_RESOURCES } from "@open-workspace/core/surface";
import type { RunSourceCitation } from "@open-workspace/copilot-contracts";
import { sourceKey, sourceName, type useTurnSources } from "./turn-sources";

type Sources = ReturnType<typeof useTurnSources>;

export function SelectedSources({ sources, disabled }: { sources: Sources; disabled: boolean }) {
  const t = useT();
  if (!sources.selected.length) return null;
  return <div className="cp-selected-sources" role="group" aria-label={t("copilot.source.selected")}>
    {sources.selected.map(selection => {
      const key = sourceKey(selection), option = sources.available.get(key);
      const name = option ? sourceName(option) : t(sources.catalog ? "copilot.source.unavailable" : "copilot.loading");
      return <button type="button" className="cp-selected-source" key={key} disabled={disabled}
        title={t("copilot.source.remove", { name })} aria-label={t("copilot.source.remove", { name })} onClick={() => sources.remove(selection)}>
        {selection.kind === "workspace" ? <BookOpen size={16}/> : <Link size={16}/>}<span>{name}</span><X size={14}/>
      </button>;
    })}
  </div>;
}

export function SourcePicker({ sources, open, onOpen, beforeAuthorize, disabled }: {
  sources: Sources; open: boolean; onOpen(open: boolean): void; beforeAuthorize(): void; disabled: boolean;
}) {
  const t = useT();
  const title = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [manage, setManage] = useState(false);
  const Manager = appById("connections")?.connectionManager;
  const options = sources.catalog?.entries.filter(option => sourceName(option).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  function close() { onOpen(false); setQuery(""); setManage(false); }
  return <>
    <button type="button" className="cp-source-trigger" onClick={() => onOpen(true)} disabled={disabled}
      aria-haspopup="dialog" aria-expanded={open}><Layers size={18}/>{t("copilot.sources")}</button>
    {open && (manage && Manager ? <Suspense fallback={null}><Manager onClose={() => { setManage(false); sources.refresh(); }} onChanged={sources.refresh}
      beforeAuthorize={beforeAuthorize} returnTo={location.pathname + location.search + location.hash}/></Suspense>
      : <Modal labelledBy={title} className="cp-source-dialog" focus={input} onClose={close}>
        <header><h2 id={title}>{t("copilot.sources")}</h2><button type="button" className="cp-icon" aria-label={t("workspace.close")} onClick={close}><X size={20}/></button></header>
        <label className="cp-source-query"><Search size={18}/><input type="search" ref={input} placeholder={t("copilot.source.find")}
          aria-label={t("copilot.source.find")} value={query} onChange={e => setQuery(e.target.value)}/></label>
        <div className="cp-source-options">
          {!options && <p role="status">{t("copilot.loading")}</p>}
          {sources.catalog?.error && <p role="alert">{t("copilot.source.loadFailed")} <button type="button" className="cp-link" onClick={sources.refresh}>{t("workspace.tryAgain")}</button></p>}
          {options?.length === 0 && <p role="status">{t("copilot.source.empty")}</p>}
          {(["workspace", "connection"] as const).map(kind => {
            const group = options?.filter(o => o.selection.kind === kind);
            if (!group?.length) return null;
            return <fieldset key={kind}><legend>{t(kind === "workspace" ? "copilot.source.workspace" : "copilot.source.connections")}</legend>
              {group.map(option => {
                const key = sourceKey(option.selection), checked = sources.chosen.has(key);
                return <label key={key} className="cp-source-option"><input type="checkbox" checked={checked}
                  disabled={!checked && sources.selected.length >= CONTEXT_MAX_RESOURCES}
                  onChange={event => event.target.checked ? sources.add(option) : sources.remove(option.selection)}/>
                  <span>{option.name}{option.detail && <small>{option.detail}</small>}</span></label>;
              })}
            </fieldset>;
          })}
        </div>
        <footer>{Manager && <button type="button" className="text-button" onClick={() => setManage(true)}>{t("copilot.source.manage")}</button>}
          <button type="button" className="primary" onClick={close}>{t("copilot.source.done")}</button></footer>
      </Modal>)}
  </>;
}

export function SourceCitations({ citations }: { citations?: RunSourceCitation[] }) {
  const t = useT();
  if (!citations?.length) return null;
  const passages = citations.flatMap(c => c.kind === "workspace" ? [c.passage] : []);
  return <section className="cp-source-citations" aria-label={t("copilot.source.cited")}><h3>{t("copilot.source.cited")}</h3>
    {passages.length > 0 && <PassageLinks passages={passages} newTab/>}
    <ul>{citations.map((c, i) => {
      if (c.kind !== "connection") return null;
      const url = c.href && URL.canParse(c.href) ? new URL(c.href) : undefined;
      return <li key={i}>{url?.protocol === "https:" && !url.username && !url.password
        ? <a href={url.href} target="_blank" rel="noopener noreferrer">{c.label}</a> : <span>{c.label}</span>}</li>;
    })}</ul>
  </section>;
}
