import { Suspense, useId, useRef, useState } from "react";
import { appById } from "@open-workspace/client-core/apps";
import { useT } from "@open-workspace/client-core/i18n";
import { PassageLinks } from "@open-workspace/client-core/knowledge";
import { Modal, ProductIcon } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ClipboardList, ExternalLink, FileAudio, Layers, Link, Search, X } from "@open-workspace/client-core/ui/icons";
import { externalRecordLocator } from "@open-workspace/core/resource";
import type { RunSourceCitation } from "@open-workspace/copilot-contracts";
import { sourceKey, sourceName, type SourceOption, type useTurnSources } from "./turn-sources";

type Sources = ReturnType<typeof useTurnSources>;

export function SourceIcon({ option, size = 20 }: { option?: SourceOption; size?: number }) {
  if (option?.app) return <ProductIcon kind={option.app} size={size} menu/>;
  if (option?.selection.kind === "connection") return <Link size={size}/>;
  switch (option?.selection.kind === "workspace" ? option.selection.type : undefined) {
    case "minutes.summary": return <ClipboardList size={size}/>;
    case "transcription.transcript": return <FileAudio size={size}/>;
    case "automation.externalRef": return <ExternalLink size={size}/>;
    default: return <Layers size={size}/>;
  }
}

export function SelectedSources({ sources, disabled }: { sources: Sources; disabled: boolean }) {
  const t = useT();
  if (!sources.selected.length) return null;
  return <div className="cp-selected-sources" role="group" aria-label={t("copilot.source.selected")}>
    {sources.selected.map(selection => {
      const key = sourceKey(selection), option = sources.current(selection);
      const name = option ? sourceName(option) : t(sources.catalog ? "copilot.source.unavailable" : "copilot.loading");
      return <button type="button" className="cp-selected-source" key={key} disabled={disabled}
        title={t("copilot.source.remove", { name })} aria-label={t("copilot.source.remove", { name })} onClick={() => sources.remove(selection)}>
        <SourceIcon option={option} size={16}/><span className="cp-source-name">{name}</span><X size={14}/>
      </button>;
    })}
  </div>;
}

export function SourcePicker({ sources, close, beforeAuthorize, returnHash }: {
  sources: Sources; returnHash: string; close(): void; beforeAuthorize(): void;
}) {
  const t = useT();
  const title = useId();
  const input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [manage, setManage] = useState(false);
  const Manager = sources.catalog?.manage === false ? undefined : appById("connections")?.connectionManager;
  const options = sources.catalog?.entries.filter(option => sourceName(option).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  if (manage && Manager) return <Suspense fallback={<LoadingBar placement="dialog"/>}><Manager onClose={() => { setManage(false); sources.refresh(); }} onChanged={sources.refresh}
    beforeAuthorize={beforeAuthorize} returnTo={location.pathname + location.search + returnHash}/></Suspense>;
  return <Modal labelledBy={title} className="cp-source-dialog" focus={input} onClose={close}>
    <header><h2 id={title}>{t("copilot.sources")}</h2><button type="button" className="cp-icon" aria-label={t("workspace.close")} onClick={close}><X size={20}/></button></header>
    <div className="cp-source-query"><Search size={18}/><input type="search" ref={input} placeholder={t("copilot.source.find")}
      aria-label={t("copilot.source.find")} value={query} onChange={e => setQuery(e.target.value)}/></div>
    <div className="cp-source-summary">
      <span role="status">{sources.selected.length ? t("copilot.source.count", { count: sources.selected.length }) : t("copilot.source.hint")}</span>
      {sources.selected.length > 0 && <button type="button" className="cp-link" onClick={() => { sources.setSelected([]); input.current?.focus(); }}>{t("copilot.source.clear")}</button>}
    </div>
    <div className="cp-source-options">
      {!options && <LoadingBar label={t("copilot.loading")}/>}
      {sources.catalog?.error && <p role="alert">{t("copilot.source.loadFailed")} <button type="button" className="cp-link" onClick={sources.refresh}>{t("workspace.tryAgain")}</button></p>}
      {options?.length === 0 && <p role="status">{t("copilot.source.empty")}</p>}
      {(["workspace", "connection"] as const).map(kind => {
        const group = options?.filter(o => o.selection.kind === kind);
        if (!group?.length) return null;
        return <fieldset key={kind}><legend>{t(kind === "workspace" ? "copilot.source.workspace" : "copilot.source.connections")}</legend>
          {group.map(option => {
            const key = sourceKey(option.selection), checked = sources.chosen.has(key);
            return <label key={key} className="ph-check cp-source-option"><input type="checkbox" checked={checked}
              disabled={!checked && !sources.canAdd(option)}
              onChange={event => event.target.checked ? sources.add(option) : sources.remove(option.selection)}/>
              <SourceIcon option={option}/><span>{option.name}{option.detail && <small>{option.detail}</small>}</span></label>;
          })}
        </fieldset>;
      })}
    </div>
    <footer>{Manager && <button type="button" className="text-button" onClick={() => setManage(true)}>{t("copilot.source.manage")}</button>}
      <button type="button" className="primary" onClick={close}>{t("copilot.source.done")}</button></footer>
  </Modal>;
}

export function SourceCitations({ citations, sources }: { citations?: RunSourceCitation[]; sources?: ReadonlyMap<string, SourceOption> }) {
  const t = useT();
  if (!citations?.length) return null;
  const passages = citations.flatMap(c => c.kind === "workspace" ? [c.passage] : []);
  const outside = citations.filter(c => c.kind === "connection");
  return <section className="cp-source-citations" aria-label={t("copilot.source.cited")}><h3>{t("copilot.source.cited")}</h3>
    {citations.filter(c => c.kind === "project").map(c => <div className="cp-project-evidence" key={c.projectId}>
      <a href={"#/projects/p/" + encodeURIComponent(c.projectId)}>{c.title}</a>
      {c.items.map((item, index) => <a key={index} href={item.href}>{item.label}</a>)}
    </div>)}
    {passages.length > 0 && <PassageLinks passages={passages} name={p => sources?.get(sourceKey({ kind: "workspace", type: p.resource.type }))?.name} newTab/>}
    {outside.length > 0 && <ul>{outside.map((c, i) => {
      const href = externalRecordLocator(c.href, true), id = externalRecordLocator(c.recordId);
      const account = sources?.get(sourceKey(c));
      const detail = [account ? sourceName(account) : c.operation, id !== href && id !== c.label ? id : undefined].filter(Boolean).join(" · ");
      return <li key={i}>{href ? <a href={href} target="_blank" rel="noopener noreferrer">{c.label}</a> : <span>{c.label}</span>}
        <small>{detail}</small></li>;
    })}</ul>}
  </section>;
}
