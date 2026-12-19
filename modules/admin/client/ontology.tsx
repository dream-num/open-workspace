import { useEffect, useState } from "react";
import { conversationRoute } from "@open-workspace/core/navigation";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { pickLocalized, useLocale, useT } from "@open-workspace/client-core/i18n";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { errorText } from "@open-workspace/client-core/shell";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { DescribedRelation, DescribedType, EntityNeighbourhood, EntitySearchResult, OntologyDescription } from "@open-workspace/core/knowledge";
import OntologyGraph from "./ontology-graph";

/** A sample is queried with the viewer's own access, including when opening a relation. */
function Examples({ entry }: { entry: DescribedType | DescribedRelation }) {
  const t = useT();
  const [words, setWords] = useState("");
  const [search, setSearch] = useState<{ query: string }>();
  const [sample, setSample] = useState<EntitySearchResult>();
  const [entity, setEntity] = useState("");
  const [related, setRelated] = useState<EntityNeighbourhood>();
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let current = true;
    setSample(undefined); setRelated(undefined); setEntity(""); setFailure("");
    if (search) void callCapability<EntitySearchResult>("knowledge.entity.search", { query: search.query, limit: 8, ...("resources" in entry ? { type: entry.id } : {}) })
      .then(value => { if (current) setSample(value); }, error => { if (current) setFailure(errorText(error)); });
    return () => { current = false; };
  }, [entry, search]);
  useEffect(() => {
    let current = true;
    setRelated(undefined);
    if (entity) void callCapability<EntityNeighbourhood>("knowledge.entity.related", { id: entity, limit: 10, ...("events" in entry ? { relations: [entry.id] } : {}) })
      .then(value => { if (current) setRelated(value); }, error => { if (current) setFailure(errorText(error)); });
    return () => { current = false; };
  }, [entry, entity]);
  return <>
    <form onSubmit={event => { event.preventDefault(); setSearch({ query: words.trim() }); }}>
      <label>{t("admin.ontology.examples")} <input className="ad-input" value={words} onChange={event => setWords(event.target.value)}/></label>
      <button className="ad-button" disabled={!words.trim()}>{t("admin.ontology.find")}</button>
    </form>
    {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
    {!failure && ((search && !sample) || (entity && !related)) && <LoadingBar label={t("admin.loading")}/>}
    {sample && (sample.entities.length ? <label>{t("admin.ontology.example")} <SelectControl className="ad-input" value={entity} onChange={event => { setFailure(""); setEntity(event.target.value); }}>
      <option value="">{t("admin.ontology.choose")}</option>
      {sample.entities.map(item => <option key={item.id} value={item.id}>{item.name || item.id}</option>)}
    </SelectControl></label> : <p role="status">{t("admin.ontology.empty")}</p>)}
    {related && (related.relations.length ? <ul>{related.relations.map(relation => {
      const ends = [related.entity, ...related.entities];
      const name = (id: string) => { const item = ends.find(each => each.id === id); return item?.name || item?.type || id; };
      return <li key={relation.id}>{name(relation.from)} → {relation.type} → {name(relation.to)}
        {relation.sources.map(source => {
          const anchor = source.passage?.anchor;
          if (anchor?.kind === "message") return <span key={source.passage!.id}> · <a href={"#" + conversationRoute(anchor.conversation, anchor.thread, source.resource.id)}>{t("admin.ontology.openMessage")}</a></span>;
          if (anchor?.kind === "minutes" && anchor.href.startsWith("#/meet/minutes/")) return <span key={source.passage!.id}> · <a href={anchor.href}>{t("admin.ontology.openMinutes")}</a>
            {source.followThrough?.map(action => <span key={action.todo.resource.id}> · <a href={action.todo.href}>{action.todo.title}</a>
              {" (" + t(action.todo.state === "done" ? "admin.ontology.completedBy" : "admin.ontology.confirmedBy", { name: action.owner.name }) + ")"}
              {action.basis === "sharedSpeech" && <> · <a href={action.speech.href}>{t("admin.ontology.sharedSpeech")}</a></>}
              {action.delivered && <> · <a href={action.delivered.href}>{t("admin.ontology.reviewedReport")}</a></>}</span>)}</span>;
          return null;
        })}</li>;
    })}</ul> : <p role="status">{t("admin.ontology.noRelations")}</p>)}
  </>;
}

export interface OntologyProps {
  workspace?: string;
  revision: number;
  onOpenMapping?: (termId: string, kind: "type" | "relation", createFromSource?: string) => void;
  onDraftCreated?: (revision: number) => void;
}

export default function Ontology({ workspace, revision, onOpenMapping, onDraftCreated }: OntologyProps) {
  const t = useT();
  const locale = useLocale();
  const [catalog, setCatalog] = useState<OntologyDescription>();
  const [chosen, setChosen] = useState("");
  const [viewMode, setViewMode] = useState<"graph" | "list">("graph");
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let current = true;
    void callCapability<OntologyDescription>("knowledge.ontology.describe", {}).then(value => {
      if (current) {
        setCatalog(value); setFailure("");
        setChosen(id => [...value.types, ...value.relations].some(entry => entry.id === id) ? id : value.types[0]?.id ?? value.relations[0]?.id ?? "");
      }
    }, error => { if (current) setFailure(errorText(error)); });
    return () => { current = false; };
  }, [revision]);
  const entry = catalog?.types.find(item => item.id === chosen) ?? catalog?.relations.find(item => item.id === chosen);
  return <>
    {workspace && <div className="ad-onto-head" id="knowledge-ontology" tabIndex={-1}>
      <h2>{t("admin.ontology.graph.title")}</h2>
      <div className="ad-family-tabs" role="tablist" aria-label={t("admin.ontology.viewMode")}>
        <button type="button" role="tab" aria-selected={viewMode === "graph"} className={`ad-family-tab${viewMode === "graph" ? " active" : ""}`} onClick={() => setViewMode("graph")}>
          {t("admin.ontology.view.graph")}
        </button>
        <button type="button" role="tab" aria-selected={viewMode === "list"} className={`ad-family-tab${viewMode === "list" ? " active" : ""}`} onClick={() => setViewMode("list")}>
          {t("admin.ontology.view.list")}
        </button>
      </div>
    </div>}
    {workspace && viewMode === "graph" && (
      <OntologyGraph
        workspace={workspace}
        revision={revision}
        selectedId={chosen}
        onSelectTerm={setChosen}
        onOpenMapping={(termId, kind, createFromSource) => onOpenMapping?.(termId, kind, createFromSource)}
        onDraftCreated={(rev) => onDraftCreated?.(rev)}
      />
    )}
    <section className="ad-map-catalog" aria-label={t("admin.ontology.title")}>
      <h2>{t("admin.ontology.title")}</h2>
      {failure && <p role="alert" className="ad-error">{t(failure)}</p>}
      {!catalog && !failure && <LoadingBar label={t("admin.loading")}/>}
      {catalog && <div className="ad-card">
        <div><label>{t("admin.ontology.term")} <SelectControl className="ad-input" value={chosen} onChange={event => setChosen(event.target.value)}>
          <optgroup label={t("admin.ontology.types")}>{catalog.types.map(item => <option key={item.id}>{item.id}</option>)}</optgroup>
          <optgroup label={t("admin.ontology.relations")}>{catalog.relations.map(item => <option key={item.id}>{item.id}</option>)}</optgroup>
        </SelectControl></label>
        {entry && <>
          <p>{entry.description}</p>
          <p>{t("admin.ontology.declared", { module: pickLocalized(entry.moduleDisplay?.name ?? entry.module, entry.moduleDisplay?.translations, locale, `admin.module.${entry.module}`) })}</p>
          {"resources" in entry && entry.resources.length > 0 && <p>{t("admin.ontology.resources", { names: entry.resources.join(", ") })}</p>}
          {"events" in entry && entry.events.length > 0 && <p>{t("admin.ontology.events", { names: entry.events.join(", ") })}</p>}
          {"lifecycle" in entry && !!entry.lifecycle?.length && <p>{t("admin.ontology.events", { names: entry.lifecycle.join(", ") })}</p>}
        </>}</div>
        {entry && <div className="ad-map-example"><Examples key={entry.id} entry={entry}/></div>}
      </div>}
    </section>
  </>;
}
