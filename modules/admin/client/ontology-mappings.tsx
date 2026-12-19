import { useEffect, useRef, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { BookOpen, Check, History, Layers, Link, Plus, Search } from "@open-workspace/client-core/ui/icons";
import OntologyFields from "./ontology-fields";
import RecurringTopics from "./recurring-topics";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  type MappingPreview, type OntologyDescription, type OntologyMapping, type OntologyMappingInput,
  type OntologyMappingState,
} from "@open-workspace/core/knowledge";
import "./ontology.css";

type Review = { changes: MappingPreview; version?: number };

export interface OntologyFocusRequest {
  termId: string;
  kind: "type" | "relation";
  createFromSource?: string;
  seq: number;
}

/** Organization terms and field projections use the same checked graph as the example picker. */
export default function OntologyMappings({
  workspace,
  onPublished,
  suggestions,
  focusRequest,
  externalRevision,
}: {
  workspace: string;
  onPublished(revision: number): void;
  suggestions: boolean;
  focusRequest?: OntologyFocusRequest;
  externalRevision?: number;
}) {
  const t = useT();
  const [catalog, setCatalog] = useState<OntologyDescription>();
  const [state, setState] = useState<OntologyMappingState>();
  const [mappings, setMappings] = useState<OntologyMapping[]>([]);
  const [review, setReview] = useState<Review>();
  const [version, setVersion] = useState<number>();
  const [example, setExample] = useState("");
  const [term, setTerm] = useState("");
  const [busy, setBusy] = useState(false), [failure, setFailure] = useState("");
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState(0);
  const [filter, setFilter] = useState("");
  const active = Math.min(selected, mappings.length - 1);
  const item = mappings[active];
  const reviewRef = useRef<HTMLElement>(null);
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    let current = true;
    void Promise.all([callCapability<OntologyMappingState>("knowledge.ontology.settings", {}),
      callCapability<OntologyDescription>("knowledge.ontology.describe", {})]).then(([settings, description]) => {
      if (current) { setState(settings); setMappings(settings.mappings); setCatalog(description); setFailure(""); setReview(undefined); setVersion(undefined); }
    }, err => { if (current) setFailure(errorText(err)); });
    return () => { current = false; };
  }, [workspace, reload, externalRevision]);
  const [focusPending, setFocusPending] = useState(false);
  useEffect(() => {
    if (!focusPending || busy) return;
    const target = sectionRef.current?.querySelector<HTMLElement>("[data-mapping-id]");
    if (!target) return;
    sectionRef.current?.querySelector(".ad-map-terms [aria-pressed=true]")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    target.scrollIntoView({ block: "nearest" });
    target.querySelector<HTMLInputElement>("input")?.focus({ preventScroll: true });
    setFocusPending(false);
  }, [focusPending, busy, item]);
  const handled = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (!focusRequest || !state || handled.current === focusRequest.seq) return;
    const { createFromSource, kind } = focusRequest;
    const base = createFromSource?.replace(/[^A-Za-z0-9]/g, "") || "custom";
    const id = createFromSource ? "org." + (kind === "type" ? base[0].toUpperCase() : base[0].toLowerCase()) + base.slice(1) : focusRequest.termId;
    const index = mappings.findIndex(entry => entry.id === id);
    if (index < 0 && !createFromSource) return;
    handled.current = focusRequest.seq;
    if (index < 0 && createFromSource) {
      setMappings([...mappings, { id, kind, source: createFromSource, description: "" }]);
      setReview(undefined);
    }
    setSelected(index < 0 ? mappings.length : index);
    setFilter("");
    setFocusPending(true);
  }, [focusRequest, state, mappings]);
  useEffect(() => {
    if (review) reviewRef.current?.focus();
  }, [review]);
  const dirty = JSON.stringify(state?.mappings) !== JSON.stringify(mappings);
  function edit(next: OntologyMapping[]) {
    setMappings(next); setReview(undefined); setFailure("");
    if (term && !next.some(entry => entry.id === term)) { setTerm(""); setExample(""); }
  }
  function add(kind: OntologyMapping["kind"]) {
    setFilter("");
    setSelected(mappings.length);
    edit([...mappings, { id: "org.", kind, source: sources(kind)[0]?.id ?? "", description: "" }]);
    setFocusPending(true);
  }
  function update(at: number, patch: Partial<OntologyMapping>) { edit(mappings.map((item, i) => i === at ? { ...item, ...patch } : item)); }
  function sources(kind: OntologyMapping["kind"]) { return (kind === "type" ? catalog?.types : catalog?.relations)?.filter(item => !item.id.startsWith("org.")) ?? []; }
  async function preview(at?: number) {
    setBusy(true); setFailure(""); setReview(undefined);
    try {
      const changes = await callCapability<MappingPreview>("knowledge.ontology.preview", at ? { version: at }
        : { mappings, ...(example.trim() && term ? { term, example: { id: example.trim() } } : {}) });
      setReview({ changes, version: at });
    } catch (err) { setFailure(errorText(err)); }
    finally { setBusy(false); }
  }
  async function change(action: OntologyMappingInput["action"]) {
    if (!state) return;
    setBusy(true); setFailure("");
    try {
      const input: OntologyMappingInput = { action, expectedWorkspace: workspace, expectedRevision: state.revision,
        ...(action === "draft" ? { mappings } : action === "restore" ? { version: review?.version } : {}) };
      const result = await callCapability<OntologyMappingState>("knowledge.ontology.change", input);
      setState(result); setMappings(result.mappings); setReview(undefined); setVersion(undefined);
      if (action === "restore") { setTerm(""); setExample(""); setFilter(""); setSelected(0); }
      onPublished(result.revision);
    } catch (err) { setFailure(errorText(err)); setReview(undefined); }
    finally { setBusy(false); }
  }
  const needle = filter.trim().toLowerCase();
  const visible = mappings.map((entry, index) => ({ entry, index })).filter(({ entry }) =>
    [entry.id, entry.source, entry.description, ...(entry.aliases ?? [])].some(value => value.toLowerCase().includes(needle)));
  const invalidStates = (entry: OntologyMapping) => entry.watchStates?.some(value => !entry.states?.includes(value));
  const invalid = mappings.some(invalidStates);
  const pending = dirty || state?.revision !== state?.published;
  const sample = review?.changes.sample;
  return <section ref={sectionRef} className="ad-mappings" id="ontology-mappings" tabIndex={-1} aria-label={t("admin.mappings.title")}>
    <div className="ad-map-row">
      <div>
        <h2>{t("admin.mappings.title")}</h2>
        <p className="ad-map-note">{t("admin.mappings.lead")}</p>
      </div>
      {state && catalog && <div className="ad-map-tools">
        <button type="button" className="ad-button" disabled={busy} onClick={() => add("relation")}><Link size={18}/>{t("admin.mappings.addRelation")}</button>
        <button type="button" className="ad-button primary" disabled={busy} onClick={() => add("type")}><Plus size={18}/>{t("admin.mappings.addType")}</button>
      </div>}
    </div>
    {failure && <p className="ad-error" role="alert">{t(failure)} <button type="button" className="ad-button" onClick={() => { setFailure(""); setReload(n => n + 1); }}>{t("admin.mappings.reload")}</button></p>}
    {!state && !failure && <LoadingBar label={t("admin.loading")}/>}
    {suggestions && state && <RecurringTopics key={workspace + ":" + state.revision} workspace={workspace} revision={state.revision} dirty={dirty || busy} onDraft={next => {
      setSelected(Math.max(0, next.mappings.length - 1)); setFilter("");
      setState(next); setMappings(next.mappings); setReview(undefined); setVersion(undefined); setFailure(""); onPublished(next.revision);
    }}/>}
    {state && catalog && <fieldset className="ad-map-frame" disabled={busy}>
      <div className="ad-map-row ad-map-bar">
        <div className="ad-map-version" role="status">
          <span className={pending ? "pending" : state.published ? "" : "empty"}>
            {!pending && !!state.published && <Check size={16}/>}
            {t(dirty ? "admin.mappings.unsaved" : state.revision !== state.published ? "admin.mappings.draft" : state.published ? "admin.mappings.published" : "admin.mappings.emptyStatus")}
          </span>
          {t("admin.mappings.revisions", { draft: state.revision, active: state.published })}
        </div>
        {(item || state.revision || dirty) && <div className="ad-map-tools">
          <button className={`ad-button${dirty ? " primary" : ""}`} type="button" disabled={!dirty || invalid} onClick={() => void change("draft")}>{t("admin.mappings.save")}</button>
          <button className={`ad-button${!dirty && state.revision !== state.published ? " primary" : ""}`} type="button"
            disabled={invalid || (!!term && !example.trim())} onClick={() => void preview()}>{t("admin.mappings.preview")}</button>
        </div>}
      </div>
      {item ? <div className="ad-map-workspace">
        <div className="ad-map-list">
          <label className="ad-map-filter"><Search size={18}/><input type="search" aria-label={t("admin.mappings.filter")} placeholder={t("admin.mappings.filter")}
            value={filter} onChange={e => setFilter(e.target.value)}/></label>
          <div className="ad-map-terms">
            {visible.map(({ entry, index }) => {
              const Icon = entry.kind === "type" ? Layers : Link;
              return <button type="button" key={index} aria-pressed={index === active} aria-invalid={invalidStates(entry)} onClick={() => setSelected(index)}>
                <Icon size={18}/><span><strong>{entry.id === "org." ? t("admin.mappings.newTerm") : entry.id}</strong>
                <small>{entry.source}{entry.outside && " · " + entry.outside.recordType}</small></span>
              </button>;
            })}
            {!visible.length && <p className="ad-map-note" role="status">{t("admin.mappings.noResults")}</p>}
          </div>
        </div>
        <OntologyFields key={`${state.revision}:${active}:${mappings.length}`} item={item} update={patch => update(active, patch)}
          sources={sources(item.kind).map(source => source.id)} remove={() => {
            edit(mappings.filter((_, index) => index !== active)); setSelected(Math.max(0, active - 1)); setFilter("");
          }}/>
      </div> : <div className="ad-map-empty"><BookOpen size={24}/><div>
        <h3>{t("admin.mappings.emptyTitle")}</h3><p className="ad-map-note">{t("admin.mappings.emptyBody")}</p>
      </div></div>}
      {(mappings.length > 0 || state.versions.length > 0) && <div className="ad-map-bottom">
        {mappings.length > 0 && <label>{t("admin.mappings.sampleTerm")}<SelectControl className="ad-input" value={term} onChange={e => { setTerm(e.target.value); setReview(undefined); }}>
          <option value="">{t("admin.mappings.noSample")}</option>{mappings.map((m,i) => <option key={i} value={m.id}>{m.id}</option>)}
        </SelectControl></label>}
        {term && <label>{t("admin.mappings.entity")}<input className="ad-input" value={example} onChange={e => { setExample(e.target.value); setReview(undefined); }}/></label>}
        {state.versions.length > 0 && <>
          <label>{t("admin.mappings.history")}<SelectControl className="ad-input" value={version ?? ""} onChange={e => { setVersion(Number(e.target.value) || undefined); setReview(undefined); }}>
            <option value="">{t("admin.mappings.chooseVersion")}</option>{state.versions.map(v => <option key={v}>{v}</option>)}
          </SelectControl></label>
          <button type="button" className="ad-button" disabled={!version || version === state.published || dirty} onClick={() => void preview(version)}>
            <History size={18}/>{t("admin.mappings.previewRestore")}
          </button>
        </>}
      </div>}
      {review && <section className="ad-map-preview" ref={reviewRef} tabIndex={-1} aria-label={t("admin.mappings.impact")}>
        <h3>{t("admin.mappings.impact")}</h3>
        {(["added","changed","removed"] as const).map(kind => review.changes[kind].length > 0 &&
          <p key={kind}>{t(`admin.mappings.${kind}`, { items: review.changes[kind].join(", ") })}</p>)}
        {!review.changes.added.length && !review.changes.changed.length && !review.changes.removed.length && <p>{t("admin.mappings.same")}</p>}
        {review.changes.flows?.length ? <><h4>{t("admin.mappings.flows")}</h4><ul>{review.changes.flows.map(flow =>
          <li key={flow.id}><a href={`#/flows/f/${encodeURIComponent(flow.id)}`}>{flow.name}</a></li>)}</ul></> : null}
        {sample && <div className="ad-map-sample">
          <strong>{sample.entity.name || sample.entity.id}</strong>
          <dl>{Object.entries(sample.fields).map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
          <details><summary>{t("admin.mappings.details")}</summary><pre>{JSON.stringify(sample, null, 2)}</pre></details>
        </div>}
        {dirty && <p className="ad-map-note">{t("admin.mappings.saveBeforePublish")}</p>}
        <button className="ad-button primary" type="button" disabled={dirty || !state.revision || (!review.version && state.revision === state.published)}
          onClick={() => void change(review.version ? "restore" : "publish")}>{t(review.version ? "admin.mappings.restore" : "admin.mappings.publish")}</button>
      </section>}
    </fieldset>}
  </section>;
}
