import { useEffect, useRef, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import RecurringTopics from "./recurring-topics";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  mappedKnowledgeFields, type MappingPreview, type OntologyDescription, type OntologyMapping, type OntologyMappingInput,
  type OntologyMappingState,
} from "@open-workspace/core/knowledge";

function Vocabulary({ item, update }: { item: OntologyMapping; update(patch: Partial<OntologyMapping>): void }) {
  const t = useT();
  const fields = ["aliases", "states", "watchStates"] as const;
  return <details className="ad-onto-vocabulary">
    <summary>{t("admin.mappings.business")}</summary>
    <p>{t("admin.mappings.vocabularyHint")}</p>
    <div>{fields.map(field => <label key={field}>{t(`admin.mappings.${field}`)}
      <input className="ad-input" defaultValue={item[field]?.join(", ") ?? ""} onChange={event => {
        const words = event.target.value.split(/[,\uFF0C]/u).map(word => word.trim()).filter(Boolean);
        update({ [field]: words.length ? words : undefined });
      }}/>
    </label>)}</div>
    {!item.topic && <>
      <label><input type="checkbox" checked={Boolean(item.outside)}
        onChange={event => update({ outside: event.target.checked ? { connectionId: "", recordType: "" } : undefined })}/>
        {t("admin.mappings.outside")}</label>
      {item.outside && <>
        <p>{t("admin.mappings.connectionHint")}</p>
        <div><label>{t("admin.mappings.connection")}<input className="ad-input" maxLength={200} value={item.outside.connectionId}
          onChange={event => update({ outside: { recordType: item.outside!.recordType, connectionId: event.target.value.trim() } })}/></label>
        <label>{t("admin.mappings.recordType")}<input className="ad-input" maxLength={120} value={item.outside.recordType}
          onChange={event => update({ outside: { connectionId: item.outside!.connectionId, recordType: event.target.value } })}/></label></div>
      </>}
    </>}
  </details>;
}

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
  const [focusedTermId, setFocusedTermId] = useState("");
  const sectionRef = useRef<HTMLElement>(null);
  useEffect(() => {
    let current = true;
    void Promise.all([callCapability<OntologyMappingState>("knowledge.ontology.settings", {}),
      callCapability<OntologyDescription>("knowledge.ontology.describe", {})]).then(([settings, description]) => {
      if (current) { setState(settings); setMappings(settings.mappings); setCatalog(description); setFailure(""); setReview(undefined); setVersion(undefined); }
    }, err => { if (current) setFailure(errorText(err)); });
    return () => { current = false; };
  }, [workspace, reload, externalRevision]);
  useEffect(() => {
    if (!focusRequest) return;
    let targetId = focusRequest.termId;
    if (focusRequest.createFromSource) {
      const base = focusRequest.createFromSource.replace(/[^A-Za-z0-9]/g, "");
      const suggestedId = focusRequest.kind === "type"
        ? `org.${base ? base[0].toUpperCase() + base.slice(1) : "Custom"}`
        : `org.${base ? base[0].toLowerCase() + base.slice(1) : "custom"}`;
      setMappings((prev) => {
        if (prev.some((m) => m.id === suggestedId)) return prev;
        return [...prev, { id: suggestedId, kind: focusRequest.kind, source: focusRequest.createFromSource!, description: "" }];
      });
      targetId = suggestedId;
      setFocusedTermId(suggestedId);
    } else {
      setFocusedTermId(focusRequest.termId);
    }
    requestAnimationFrame(() => {
      const target = sectionRef.current?.querySelector<HTMLElement>(`[data-mapping-id="${CSS.escape(targetId)}"]`) ?? sectionRef.current;
      target?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      target?.querySelector<HTMLInputElement>("input")?.focus();
    });
  }, [focusRequest]);
  const dirty = JSON.stringify(state?.mappings) !== JSON.stringify(mappings);
  function edit(next: OntologyMapping[]) { setMappings(next); setReview(undefined); setFailure(""); }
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
      onPublished(result.revision);
    } catch (err) { setFailure(errorText(err)); setReview(undefined); }
    finally { setBusy(false); }
  }
  return <section ref={sectionRef} aria-label={t("admin.mappings.title")}>
    <h2>{t("admin.mappings.title")}</h2>
    {failure && <p className="ad-error" role="alert">{t(failure)} <button type="button" className="ad-button" onClick={() => setReload(n => n + 1)}>{t("admin.mappings.reload")}</button></p>}
    {suggestions && state && <RecurringTopics key={workspace + ":" + state.revision} workspace={workspace} revision={state.revision} dirty={dirty || busy} onDraft={next => {
      setState(next); setMappings(next.mappings); setReview(undefined); setVersion(undefined); setFailure(""); onPublished(next.revision);
    }}/>}
    {state && catalog && <fieldset className="ad-card" disabled={busy}>
      <legend>{t("admin.mappings.revisions", { draft: state.revision, active: state.published })}</legend>
      {mappings.map((item, i) => <fieldset key={i} data-mapping-id={item.id} className={`ad-card${focusedTermId === item.id ? " ad-onto-focused" : ""}`}>
        <legend>{t(item.kind === "type" ? "admin.mappings.type" : "admin.mappings.relation")}</legend>
        <label>{t("admin.mappings.id")} <input className="ad-input" value={item.id} onChange={e => update(i, { id: e.target.value })}/></label>
        <label>{t("admin.mappings.source")} <SelectControl className="ad-input" value={item.source} onChange={e => update(i, { source: e.target.value, topic: undefined })}>
          {sources(item.kind).map(s => <option key={s.id}>{s.id}</option>)}
        </SelectControl></label>
        {item.kind === "type" && !item.outside && item.source === "Topic" && <label>{t("admin.mappings.topicMatch")} <input className="ad-input" maxLength={120} value={item.topic ?? ""} onChange={e => update(i, { topic: e.target.value || undefined })}/></label>}
        <label>{t("admin.mappings.description")} <input className="ad-input" value={item.description} onChange={e => update(i, { description: e.target.value })}/></label>
        {item.kind === "type" && <label>{t("admin.mappings.ownerId")} <input className="ad-input" maxLength={128} value={item.ownerId ?? ""} onChange={e => update(i, { ownerId: e.target.value.trim() || undefined })}/></label>}
        {item.kind === "type" && <>
          <Vocabulary key={JSON.stringify([state.revision, item.id])} item={item} update={patch => update(i, patch)}/>
          {(item.fields ?? []).map((field, j) => <div key={j}>
            <label>{t("admin.mappings.field")} <input className="ad-input" value={field.name} onChange={e => update(i, { fields: item.fields?.map((v, n) => j === n ? { ...v, name: e.target.value } : v) })}/></label>
            <label>{t("admin.mappings.from")} <SelectControl className="ad-input" value={field.source} onChange={e => update(i, { fields: item.fields?.map((v, n) => j === n ? { ...v, source: e.target.value as typeof field.source } : v) })}>
              {mappedKnowledgeFields.map(id => <option key={id}>{id}</option>)}
            </SelectControl></label>
            <button className="ad-button" type="button" onClick={() => update(i, { fields: item.fields?.filter((_, n) => n !== j) })}>{t("admin.mappings.removeField")}</button>
          </div>)}
          <button className="ad-button" type="button" onClick={() => update(i, { fields: [...item.fields ?? [], { name: "", source: "name" }] })}>{t("admin.mappings.addField")}</button>
        </>}
        <button className="ad-button" type="button" onClick={() => edit(mappings.filter((_, n) => i !== n))}>{t("admin.mappings.remove")}</button>
      </fieldset>)}
      <div>{(["type", "relation"] as const).map(kind => <button key={kind} className="ad-button" type="button"
        onClick={() => edit([...mappings, { id: "org.", kind, source: sources(kind)[0]?.id ?? "", description: "" }])}>{t(kind === "type" ? "admin.mappings.addType" : "admin.mappings.addRelation")}</button>)}</div>
      <div><button className="ad-button" type="button" disabled={!dirty} onClick={() => void change("draft")}>{t("admin.mappings.save")}</button></div>
      {mappings.length > 0 && <>
        <label>{t("admin.mappings.sampleTerm")} <SelectControl className="ad-input" value={term} onChange={e => { setTerm(e.target.value); setReview(undefined); }}>
          <option value="">{t("admin.mappings.noSample")}</option>{mappings.map((m,i) => <option key={i} value={m.id}>{m.id}</option>)}
        </SelectControl></label>
        {term && <label>{t("admin.mappings.entity")} <input className="ad-input" value={example} onChange={e => { setExample(e.target.value); setReview(undefined); }}/></label>}
      </>}
      <div><button className="ad-button" type="button" disabled={!!term && !example.trim()} onClick={() => void preview()}>{t("admin.mappings.preview")}</button></div>
      {state.versions.length > 0 && <label>{t("admin.mappings.history")} <SelectControl className="ad-input" value={version ?? ""} onChange={e => { setVersion(Number(e.target.value) || undefined); setReview(undefined); }}>
        <option value="">{t("admin.mappings.chooseVersion")}</option>{state.versions.map(v => <option key={v}>{v}</option>)}
      </SelectControl> <button className="ad-button" type="button" disabled={!version || version === state.published || dirty} onClick={() => void preview(version)}>{t("admin.mappings.previewRestore")}</button></label>}
      {review && <section aria-label={t("admin.mappings.impact")}>
        <h3>{t("admin.mappings.impact")}</h3>
        {(["added","changed","removed"] as const).map(kind => review.changes[kind].length > 0 &&
          <p key={kind}>{t(`admin.mappings.${kind}`, { items: review.changes[kind].join(", ") })}</p>)}
        {!review.changes.added.length && !review.changes.changed.length && !review.changes.removed.length && <p>{t("admin.mappings.same")}</p>}
        {review.changes.flows?.length ? <><h4>{t("admin.mappings.flows")}</h4><ul>{review.changes.flows.map(flow =>
          <li key={flow.id}><a href={`#/flows/f/${encodeURIComponent(flow.id)}`}>{flow.name}</a></li>)}</ul></> : null}
        {review.changes.sample && <pre>{JSON.stringify(review.changes.sample, null, 2)}</pre>}
        <button className="ad-button" type="button" disabled={dirty || !state.revision || (!review.version && state.revision === state.published)}
          onClick={() => void change(review.version ? "restore" : "publish")}>{t(review.version ? "admin.mappings.restore" : "admin.mappings.publish")}</button>
      </section>}
    </fieldset>}
  </section>;
}
