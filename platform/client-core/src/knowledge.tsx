import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { conversationRoute, documentRoute, isInternalRoute } from "@open-workspace/core/navigation";
import { passageFields, type KnowledgeAnswer, type KnowledgePassage, type KnowledgeSearchInput, type KnowledgeSearchPage, type PassageField } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { createTimeService, epochMilliseconds } from "@open-workspace/intl/time";
import { appById, appName } from "./apps";
import { callCapability } from "./capabilities";
import { useT } from "./i18n";
import { deviceTimeZone } from "./localization";
import { errorText, Modal } from "./shell";
import { Search, X } from "./ui/icons";
import { loadSkinPart } from "./interface";

void loadSkinPart("knowledge");

export function passageHref(passage: KnowledgePassage) {
  const { anchor, resource } = passage;
  if (anchor.kind === "minutes" || anchor.kind === "source") return anchor.href.startsWith("#") && isInternalRoute(anchor.href.slice(1)) ? anchor.href : undefined;
  if (anchor.kind === "message") return "#" + conversationRoute(anchor.conversation, anchor.thread, resource.id);
  if (resource.type === FILE_RESOURCE_TYPE) return "#" + documentRoute(resource.id) + "?" + new URLSearchParams({ passage: passage.id, revision: passage.revision });
}

function columnName(column: number) {
  let label = "";
  for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
  return label;
}

export function PassageLinks({ passages, name, newTab }: { passages: KnowledgePassage[]; name?(source: KnowledgePassage): string | undefined; newTab?: boolean }) {
  const t = useT();
  return <ol className="ws-sources">{passages.map(source => {
    const { anchor } = source;
    const href = passageHref(source);
    const product = appById(source.resource.type.split(".")[0]);
    const label = name?.(source) ?? (product ? appName(product) : t("workspace.search.openSource"));
    const position = anchor.kind === "cell" ? columnName(anchor.column) + (anchor.row + 1)
      : anchor.kind === "range" ? columnName(anchor.startColumn) + (anchor.startRow + 1) + "–" + columnName(anchor.endColumn) + (anchor.endRow + 1)
      : anchor.kind === "page" ? t("workspace.search.page", { number: anchor.page })
      : anchor.kind === "minutes" ? Math.floor(anchor.startMs / 60000) + ":" + String(Math.floor(anchor.startMs / 1000) % 60).padStart(2, "0") : "";
    return <li key={source.id}>{href ? <a href={href} target={newTab ? "_blank" : undefined} rel={newTab ? "noopener noreferrer" : undefined}>{label}{position && " · " + position}</a> : <strong>{label}</strong>}
      <blockquote dir="auto">{source.text}</blockquote></li>;
  })}</ol>;
}

const fieldLabels: Record<PassageField, string> = {
  body: "workspace.search.fields.body", formula: "workspace.search.fields.formula", chart: "workspace.search.fields.chart",
  namedRange: "workspace.search.fields.namedRange", comment: "workspace.search.fields.comment", record: "workspace.search.fields.record",
};
const time = createTimeService();
type Place = { place?: ResourceRef; module?: string; label: string };

export function WorkspaceSearch({ initial = "", scope, close, name, newTab, zone = deviceTimeZone() }: {
  initial?: string; scope?: Place; close(): void; name?(source: KnowledgePassage): string | undefined; newTab?: boolean; zone?: string;
}) {
  const t = useT(), title = useId(), input = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(initial), [local, setLocal] = useState(Boolean(scope));
  const [person, setPerson] = useState(""), [from, setFrom] = useState(""), [to, setTo] = useState("");
  const [type, setType] = useState(""), [sources, setSources] = useState<{ type: string; module: string }[]>([]);
  const [field, setField] = useState<PassageField | "">("");
  const [results, setResults] = useState<KnowledgeSearchPage>(), [answer, setAnswer] = useState<KnowledgeAnswer>();
  const [busy, setBusy] = useState<"sources" | "answer">(), [error, setError] = useState("");
  const turn = useRef(0);
  const agent = appById("agent"), Identity = agent?.Identity, Mark = agent?.Mark;

  function invalidate() { ++turn.current; setResults(undefined); setAnswer(undefined); setBusy(undefined); setError(""); }
  function request(): KnowledgeSearchInput {
    return { query: query.trim(), ranking: "keyword", limit: 8, ...(local && scope ? { place: scope.place, module: scope.module } : {}),
      person: person.trim() || undefined, type: type.trim() || undefined, field: field || undefined,
      from: from ? epochMilliseconds(time.dayBounds(from, zone).start) : undefined, to: to ? epochMilliseconds(time.dayBounds(to, zone).end) : undefined };
  }
  async function search(event?: FormEvent, cursor?: string) {
    event?.preventDefault();
    if (!query.trim()) return;
    const run = ++turn.current;
    setBusy("sources"); setError(""); setAnswer(undefined);
    if (!cursor) setResults(undefined);
    try {
      const page = await callCapability<KnowledgeSearchPage>("knowledge.search", { ...request(), cursor });
      if (run !== turn.current) return;
      setResults(prior => ({ ...page, passages: cursor ? [...prior?.passages ?? [], ...page.passages] : page.passages }));
    } catch (e) { if (run === turn.current) setError(errorText(e)); }
    finally { if (run === turn.current) setBusy(undefined); }
  }
  useEffect(() => {
    let live = true;
    void callCapability<{ sources: { type: string; module: string }[] }>("knowledge.source.list").then(page => { if (live) setSources(page.sources); }, () => {});
    if (initial.trim()) void search();
    return () => { live = false; ++turn.current; };
  }, []);
  async function ask() {
    if (!results?.passages.length) return;
    const run = ++turn.current;
    setBusy("answer"); setAnswer(undefined); setError("");
    try {
      const { query: question, ...filters } = request();
      const result = await callCapability<KnowledgeAnswer>("knowledge.answer", { ...filters, question,
        evidence: results.passages.slice(0, filters.limit).map(({ id, revision }) => ({ id, revision })) });
      if (run === turn.current) setAnswer(result);
    } catch (e) { if (run === turn.current) { setError(errorText(e)); if (["precondition_failed", "not_found", "forbidden"].includes((e as { code?: string }).code ?? "")) setResults(undefined); } }
    finally { if (run === turn.current) setBusy(undefined); }
  }
  return <Modal labelledBy={title} className="ws-knowledge" focus={input} onClose={close}>
    <header><h2 id={title}>{t("workspace.search.title")}</h2><button type="button" className="ws-search-close" onClick={close} aria-label={t("workspace.search.close")}><X size={20}/></button></header>
    <form onSubmit={search}>
      <div className="ws-query"><Search size={20}/><input type="search" ref={input} value={query} required maxLength={2000} aria-label={t("workspace.search.query")}
        placeholder={t("workspace.search.query")} onChange={e => { invalidate(); setQuery(e.target.value); }}/><button>{t("workspace.search.run")}</button></div>
      <div className="ws-options">{scope && <label>{t("workspace.search.scope")}<select value={local ? "place" : "workspace"} onChange={e => { invalidate(); setType(""); setLocal(e.target.value === "place"); }}>
        <option value="place">{scope.label}</option><option value="workspace">{t("workspace.search.workspace")}</option></select></label>}
        <details><summary>{t("workspace.search.filters")}</summary><div className="ws-filters">
          <label>{t("workspace.search.source")}<select value={type} onChange={e => { invalidate(); setType(e.target.value); }}>
            <option value="">{t("workspace.search.allSources")}</option>{sources.filter(source => !local || !scope?.module || scope.module === source.module)
              .map(source => { const app = appById(source.module); return <option key={source.type} value={source.type}>{app ? appName(app) : source.type}</option>; })}</select></label>
          <label>{t("workspace.search.field")}<select value={field} onChange={e => { invalidate(); setField(e.target.value as PassageField | ""); }}>
            <option value="">{t("workspace.search.all")}</option>{passageFields.map(f => <option key={f} value={f}>{t(fieldLabels[f])}</option>)}</select></label>
          <label>{t("workspace.search.person")}<input value={person} onChange={e => { invalidate(); setPerson(e.target.value); }}/></label>
          <label>{t("workspace.search.from")}<input type="date" value={from} max={to} onChange={e => { invalidate(); setFrom(e.target.value); }}/></label>
          <label>{t("workspace.search.to")}<input type="date" value={to} min={from} onChange={e => { invalidate(); setTo(e.target.value); }}/></label>
        </div></details></div>
    </form>
    {busy && <p role="status">{t(busy === "sources" ? "workspace.search.loading" : "workspace.search.answering")}</p>}
    {error && <p role="alert">{error}</p>}
    {answer && <section aria-live="polite"><p>{answer.found ? answer.answer : t("workspace.search.noAnswer")}</p>
      {answer.found && <PassageLinks passages={answer.sources} name={name} newTab={newTab}/>}</section>}
    {results?.unavailableModules?.length ? <p role="status">{t("workspace.search.partial", { sources: results.unavailableModules.join(", ") })}</p> : null}
    {results && <section aria-label={t("workspace.search.sources")}><h3>{t("workspace.search.sources")}</h3>
      {results.passages.length ? <>{Identity && Mark && <Identity>{identity => identity?.active && <button type="button" className="ws-ask" disabled={Boolean(busy)} onClick={() => void ask()}>
        <Mark size={24} state={busy === "answer" ? "thinking" : answer ? "done" : "idle"}/>{t("workspace.search.ask", { name: identity.name })}</button>}</Identity>}
        <PassageLinks passages={results.passages} name={name} newTab={newTab}/></> : <p>{t("workspace.search.empty")}</p>}
      {results.nextCursor && <button type="button" className="text-button" disabled={Boolean(busy)} onClick={() => void search(undefined, results.nextCursor)}>{t("workspace.search.more")}</button>}
    </section>}
  </Modal>;
}
