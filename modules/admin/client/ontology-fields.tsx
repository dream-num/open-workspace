import { useEffect, useId, useState } from "react";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ArrowRight, ChevronDown, Link, Plus, Tag, Trash2 } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { mappedKnowledgeFields, type OntologyMapping } from "@open-workspace/core/knowledge";

interface EditProps {
  item: OntologyMapping;
  update(patch: Partial<OntologyMapping>): void;
}

// Only offer connections this person can use. Keep an existing binding editable if a product
// is disabled or the administrator does not hold the same grants as the flow owner.
function Connection({ outside, update }: Pick<EditProps, "update"> & { outside: NonNullable<OntologyMapping["outside"]> }) {
  const t = useT();
  const list = useId();
  const [choices, setChoices] = useState<Map<string, string>>();
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    void Promise.all([
      callCapability<{ id: string; name: string }[]>("automation.connection.list", {}, options).catch(() => []),
      callCapability<{ connector: string; connectorName: string; reads: boolean }[]>("automation.connection.operations", {}, options).catch(() => []),
    ]).then(([connections, operations]) => {
      if (controller.signal.aborted) return;
      const names = new Map(connections.map(connection => [connection.id, connection.name]));
      for (const op of operations) if (op.reads) names.set(op.connector, op.connectorName);
      setChoices(names);
    });
    return () => controller.abort();
  }, []);
  return <>
    {!choices && <LoadingBar label={t("admin.loading")}/>}
    <div className="ad-map-grid">
      <label>{t("admin.mappings.connection")}
        <input className="ad-input" list={list} autoComplete="off" maxLength={256} value={outside.connectionId}
          onChange={event => update({ outside: { ...outside, connectionId: event.target.value.trim() } })}/>
        <datalist id={list}>{Array.from(choices ?? [], ([id, name]) => <option key={id} value={id}>{name}</option>)}</datalist>
      </label>
      <label>{t("admin.mappings.recordType")}<input className="ad-input" maxLength={120} value={outside.recordType}
        onChange={event => update({ outside: { ...outside, recordType: event.target.value } })}/></label>
    </div>
    <p className="ad-map-note ad-map-connection"><Link size={16}/><span>
      {choices && outside.connectionId && !choices.has(outside.connectionId)
        ? t("admin.mappings.unavailable") : choices?.get(outside.connectionId) ?? t("admin.mappings.connectionHint")}
      </span><a href="#/flows/connections" target="_blank" rel="noopener noreferrer">{t("admin.mappings.openConnections")}</a>
    </p>
  </>;
}

function Vocabulary({ item, update }: EditProps) {
  const t = useT();
  const fields = ["aliases", "states", "watchStates"] as const;
  const unknown = item.watchStates?.filter(state => !item.states?.includes(state)) ?? [];
  return <details className="ad-map-vocabulary">
    <summary><Tag size={18}/>{t("admin.mappings.business")}<ChevronDown size={18}/></summary>
    <div className="ad-map-options">
      <p className="ad-map-note">{t("admin.mappings.vocabularyHint")}</p>
      <div className="ad-map-grid">{fields.map(field => <label key={field}>{t(`admin.mappings.${field}`)}
        <input className="ad-input" defaultValue={item[field]?.join(", ") ?? ""} aria-invalid={field === "watchStates" && unknown.length > 0}
          onChange={event => {
            const words = event.target.value.split(/[,\uFF0C]/u).map(word => word.trim()).filter(Boolean);
            update({ [field]: words.length ? words : undefined });
          }}/>
      </label>)}</div>
      {unknown.length > 0 && <p role="alert" className="ad-error">{t("admin.mappings.unknownStates", { names: unknown.join(", ") })}</p>}
      {!!item.states?.length && <div className="ad-map-states">{item.states.map((state, index) =>
        <span key={index} className={item.watchStates?.includes(state) ? "watched" : ""}>{state}
          {item.watchStates?.includes(state) && <small>{t("admin.mappings.watched")}</small>}</span>)}</div>}
      {!item.topic && <>
        <label className="ad-map-toggle"><input type="checkbox" checked={Boolean(item.outside)}
          onChange={event => update({ outside: event.target.checked ? { connectionId: "", recordType: "" } : undefined })}/>
          {t("admin.mappings.outside")}</label>
        {item.outside && <Connection outside={item.outside} update={update}/>}
      </>}
    </div>
  </details>;
}

export default function OntologyFields({ item, update, sources, remove }: EditProps & { sources: string[]; remove(): void }) {
  const t = useT();
  const [confirming, setConfirming] = useState(false);
  const hint = useId();
  const type = item.kind === "type";
  return <div data-mapping-id={item.id} className="ad-map-editor">
    <div className="ad-map-row">
      <h3>{t(type ? "admin.mappings.type" : "admin.mappings.relation")}</h3>
      {confirming ? <div className="ad-map-tools">
        <button type="button" className="ad-button" onClick={() => setConfirming(false)}>{t("admin.mappings.cancel")}</button>
        <button type="button" className="ad-button ad-map-remove" onClick={remove}>{t("admin.mappings.confirmRemove")}</button>
      </div> : <button className="ad-button ad-map-text" type="button" onClick={() => setConfirming(true)}><Trash2 size={16}/>{t("admin.mappings.remove")}</button>}
    </div>
    <div className={type ? "ad-map-grid ad-map-basis" : "ad-map-grid"}>
      <label>{t("admin.mappings.id")}<input className="ad-input" aria-describedby={hint} value={item.id} onChange={e => update({ id: e.target.value })}/></label>
      <label>{t("admin.mappings.source")}<SelectControl className="ad-input" value={item.source} onChange={e => update({ source: e.target.value, topic: undefined })}>
        {sources.map(id => <option key={id}>{id}</option>)}
      </SelectControl></label>
      {type && <label>{t("admin.mappings.ownerId")}<input className="ad-input" placeholder={t("admin.mappings.ownerHint")} maxLength={128} value={item.ownerId ?? ""} onChange={e => update({ ownerId: e.target.value.trim() || undefined })}/></label>}
      {type && !item.outside && item.source === "Topic" && <label>{t("admin.mappings.topicMatch")}<input className="ad-input" maxLength={120} value={item.topic ?? ""} onChange={e => update({ topic: e.target.value || undefined })}/></label>}
      <p className="ad-map-wide ad-map-note" id={hint}>{t(type ? "admin.mappings.typeHint" : "admin.mappings.relationHint")}</p>
      <label className="ad-map-wide">{t("admin.mappings.description")}<input className="ad-input" value={item.description} onChange={e => update({ description: e.target.value })}/></label>
    </div>
    {type && <>
      <Vocabulary item={item} update={update}/>
      {(item.fields ?? []).map((field, index) => <div key={index} className="ad-map-field">
        <label>{t("admin.mappings.from")}<SelectControl className="ad-input" value={field.source} onChange={e => update({ fields: item.fields?.map((v, n) => n === index ? { ...v, source: e.target.value as typeof field.source } : v) })}>
          {mappedKnowledgeFields.map(id => <option key={id}>{id}</option>)}
        </SelectControl></label>
        <ArrowRight size={18}/>
        <label>{t("admin.mappings.field")}<input className="ad-input" maxLength={48} value={field.name} onChange={e => update({ fields: item.fields?.map((v, n) => n === index ? { ...v, name: e.target.value } : v) })}/></label>
        <button className="ad-button ad-map-text" type="button" title={t("admin.mappings.removeField")} aria-label={t("admin.mappings.removeField")}
          onClick={() => update({ fields: item.fields?.filter((_, n) => index !== n) })}><Trash2 size={18}/></button>
      </div>)}
      <button className="ad-button ad-map-text" type="button" onClick={() => update({ fields: [...item.fields ?? [], { name: "", source: "name" }] })}>
        <Plus size={18}/>{t("admin.mappings.addField")}
      </button>
    </>}
  </div>;
}
