import { AgentEntryMark } from "./AgentEntryMark";
import { LoadingBar } from "./ui/LoadingBar";
import { SelectControl } from "./ui/Select";
import { displayDate, type WorkspaceFile } from "./model";
import { Fragment, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { FILE_RESOURCE_TYPE } from "@open-workspace/core/files";
import { passageAnchorHref } from "@open-workspace/core/anchors";
import { conversationRoute, isInternalRoute } from "@open-workspace/core/navigation";
import { passageFields, type KnowledgeAnswer, type KnowledgePassage, type KnowledgeSearchInput, type KnowledgeSearchPage, type PassageField } from "@open-workspace/core/knowledge";
import type { ResourceRef } from "@open-workspace/core/resource";
import { addDays, createTimeService, epochMilliseconds } from "@open-workspace/intl/time";
import { AiReportProblemMenu } from "./AiReportProblemItem";
import { appById, appName } from "./apps";
import { callCapability } from "./capabilities";
import { useLocale, useT } from "./i18n";
import { displayTimeZone } from "./localization";
import { uploadIcon } from "./uploads";
import { errorText, Modal, ProductIcon } from "./shell";
import { Search, X } from "./ui/icons";
import { loadSkinPart } from "./interface";

void loadSkinPart("knowledge");


export function passageHref(passage: KnowledgePassage) {
  const { anchor, resource } = passage;
  if (anchor.kind === "minutes" || anchor.kind === "source") return anchor.href.startsWith("#") && isInternalRoute(anchor.href.slice(1)) ? anchor.href : undefined;
  if (anchor.kind === "message") return "#" + conversationRoute(anchor.conversation, anchor.thread, resource.id);
  return passageAnchorHref(resource, anchor, { passageId: passage.id, revision: passage.revision });
}

function columnName(column: number) {
  let label = "";
  for (let n = column + 1; n > 0; n = Math.floor((n - 1) / 26)) label = String.fromCharCode(65 + (n - 1) % 26) + label;
  return label;
}

const sourceModuleMessages: Record<string, string> = {
  minutes: "workspace.search.source.minutes",
  transcription: "workspace.search.source.transcription",
  todos: "workspace.search.source.todos",
};

function sourceModuleLabel(module: string, t: (id: string) => string): string {
  const app = appById(module);
  if (app) return appName(app);
  const messageId = sourceModuleMessages[module];
  return messageId ? t(messageId) : module;
}

function highlightedSnippet(text: string, query?: string): ReactNode {
  const trimmed = query?.trim();
  if (!trimmed) return text;
  const terms = [...new Set(trimmed.split(/\s+/).filter(term => term.length >= 2))].slice(0, 8);
  if (!terms.length) return text;
  const escaped = terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(${escaped.join("|")})`, "gi");
  const parts = text.split(pattern);
  if (parts.length <= 1) return text;
  return parts.map((part, idx) => idx % 2 === 1 ? <mark key={idx}>{part}</mark> : <Fragment key={idx}>{part}</Fragment>);
}

export function PassageLinks({ passages, files, name, newTab, highlight, action }: {
  passages: KnowledgePassage[];
  files?: WorkspaceFile[];
  name?(source: KnowledgePassage): string | undefined;
  newTab?: boolean;
  highlight?: string;
  action?(source: KnowledgePassage): ReactNode;
}) {
  const t = useT();
  const locale = useLocale();
  const catalog = useMemo(() => files && new Map(files.map(file => [file.id, file])), [files]);
  return <ol className="ws-sources">{passages.map(source => {
    const { anchor } = source;
    const href = passageHref(source);
    const moduleId = source.resource.type.split(".")[0];
    const badge = sourceModuleLabel(moduleId, t);
    const file = source.resource.type === FILE_RESOURCE_TYPE ? catalog?.get(source.resource.id) : undefined;
    const Upload = file?.kind === "upload" ? uploadIcon(file) : undefined;
    const label = name?.(source) ?? file?.name ?? badge ?? t("workspace.search.openSource");
    const position = anchor.kind === "cell" ? columnName(anchor.column) + (anchor.row + 1)
      : anchor.kind === "range" ? columnName(anchor.startColumn) + (anchor.startRow + 1) + "–" + columnName(anchor.endColumn) + (anchor.endRow + 1)
      : anchor.kind === "page" ? t("workspace.search.page", { number: anchor.page })
      : anchor.kind === "outsideRecord" ? (anchor.field ? `${anchor.recordId} · ${anchor.field}` : anchor.recordId)
      : anchor.kind === "minutes" || anchor.kind === "transcriptSegment" ? Math.floor(anchor.startMs / 60000) + ":" + String(Math.floor(anchor.startMs / 1000) % 60).padStart(2, "0") : "";
    const when = source.updatedAt > 0 ? displayDate(source.updatedAt, locale, { dateStyle: "medium" }) : "";
    return <li key={source.id} className="ws-result-card">
      <div className="ws-result-head">
        {Upload ? <Upload size={20}/> : <ProductIcon kind={file?.kind ?? moduleId} size={20}/>}
        {label !== badge && <span className="ws-result-badge">{badge}</span>}
        {href ? <a href={href} target={newTab ? "_blank" : undefined} rel={newTab ? "noopener noreferrer" : undefined}>{label}{position && " · " + position}</a>
          : <strong>{label}{position && " · " + position}</strong>}
        {when && <span className="ws-result-meta">{when}</span>}
        {action?.(source)}
      </div>
      <blockquote className="ws-result-snippet" dir="auto">{highlightedSnippet(source.text, highlight)}</blockquote>
    </li>;
  })}</ol>;
}

const fieldLabels: Record<PassageField, string> = {
  body: "workspace.search.fields.body", formula: "workspace.search.fields.formula", chart: "workspace.search.fields.chart",
  namedRange: "workspace.search.fields.namedRange", comment: "workspace.search.fields.comment", record: "workspace.search.fields.record",
};
const datePresets = ["any", "today", "week", "month", "custom"] as const;
type DatePreset = typeof datePresets[number];
const datePresetLabels: Record<DatePreset, string> = {
  any: "workspace.search.anyTime",
  today: "workspace.search.today",
  week: "workspace.search.past7Days",
  month: "workspace.search.past30Days",
  custom: "workspace.search.customDates",
};

const time = createTimeService();
type Place = { place?: ResourceRef; module?: string; label: string };

interface SearchBodyProps {
  files?: WorkspaceFile[];
  initial?: string;
  scope?: Place;
  name?(source: KnowledgePassage): string | undefined;
  newTab?: boolean;
  zone?: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  action?(source: KnowledgePassage): ReactNode;
}

function SearchBody({ files, initial = "", scope, name, newTab, zone = displayTimeZone(), inputRef, action }: SearchBodyProps) {
  const t = useT();
  const fallbackInput = useRef<HTMLInputElement>(null);
  const input = inputRef ?? fallbackInput;
  const [query, setQuery] = useState(initial), [local, setLocal] = useState(Boolean(scope));
  const [person, setPerson] = useState(""), [datePreset, setDatePreset] = useState<DatePreset>("any");
  const [from, setFrom] = useState(""), [to, setTo] = useState("");
  const [type, setType] = useState(""), [sources, setSources] = useState<{ type: string; module: string }[]>([]);
  const [field, setField] = useState<PassageField | "">("");
  const [results, setResults] = useState<KnowledgeSearchPage>(), [answer, setAnswer] = useState<KnowledgeAnswer>();
  const [busy, setBusy] = useState<"sources" | "answer">(), [error, setError] = useState("");
  const turn = useRef(0);
  const Identity = appById("agent")?.Identity;

  function invalidate() { ++turn.current; setResults(undefined); setAnswer(undefined); setBusy(undefined); setError(""); }

  function resolveBounds(preset: DatePreset, customFrom: string, customTo: string): { from?: number; to?: number } {
    if (preset === "any") return {};
    if (preset === "custom") {
      return {
        from: customFrom ? epochMilliseconds(time.dayBounds(customFrom, zone).start) : undefined,
        to: customTo ? epochMilliseconds(time.dayBounds(customTo, zone).end) : undefined,
      };
    }
    const days = preset === "today" ? 0 : preset === "week" ? 7 : 30;
    return { from: epochMilliseconds(time.dayBounds(addDays(time.today(zone), -days), zone).start) };
  }

  function request(overrides?: { type?: string; preset?: DatePreset; person?: string; field?: PassageField | ""; from?: string; to?: string }): KnowledgeSearchInput {
    const nextType = overrides?.type ?? type;
    const nextPreset = overrides?.preset ?? datePreset;
    const nextPerson = overrides?.person ?? person;
    const nextField = overrides?.field ?? field;
    const bounds = resolveBounds(nextPreset, overrides?.from ?? from, overrides?.to ?? to);
    return {
      query: query.trim(), ranking: "keyword", limit: 12,
      ...(local && scope ? { place: scope.place, module: scope.module } : {}),
      person: nextPerson.trim() || undefined,
      type: nextType.trim() || undefined,
      field: nextField || undefined,
      ...bounds,
    };
  }

  async function runSearch(req: KnowledgeSearchInput, cursor?: string) {
    if (!req.query) return;
    const run = ++turn.current;
    setBusy("sources"); setError(""); setAnswer(undefined);
    if (!cursor) setResults(undefined);
    try {
      const page = await callCapability<KnowledgeSearchPage>("knowledge.search", { ...req, cursor });
      if (run !== turn.current) return;
      setResults(prior => ({ ...page, passages: cursor ? [...prior?.passages ?? [], ...page.passages] : page.passages }));
    } catch (e) { if (run === turn.current) setError(errorText(e)); }
    finally { if (run === turn.current) setBusy(undefined); }
  }

  function search(event?: FormEvent, cursor?: string) {
    event?.preventDefault();
    void runSearch(request(), cursor);
  }

  useEffect(() => {
    let live = true;
    void callCapability<{ sources: { type: string; module: string }[] }>("knowledge.source.list").then(page => { if (live) setSources(page.sources); }, () => {});
    if (initial.trim()) void runSearch({ query: initial.trim(), ranking: "keyword", limit: 12, ...(scope ? { place: scope.place, module: scope.module } : {}) });
    return () => { live = false; ++turn.current; };
  }, []);

  async function ask() {
    if (!results?.passages.length) return;
    const run = ++turn.current;
    setBusy("answer"); setAnswer(undefined); setError("");
    try {
      const { query: question, ...filters } = request();
      const result = await callCapability<KnowledgeAnswer>("knowledge.answer", {
        ...filters, question,
        evidence: results.passages.slice(0, filters.limit).map(({ id, revision }) => ({ id, revision })),
      });
      if (run === turn.current) setAnswer(result);
    } catch (e) {
      if (run === turn.current) {
        setError(errorText(e));
        if (["precondition_failed", "not_found", "forbidden"].includes((e as { code?: string }).code ?? "")) setResults(undefined);
      }
    } finally { if (run === turn.current) setBusy(undefined); }
  }

  const visibleSources = sources.filter(source => !local || !scope?.module || scope.module === source.module);
  const hasFilters = Boolean(type || datePreset !== "any" || person.trim() || field);

  function selectApp(nextType: string) {
    invalidate();
    setType(nextType);
    if (query.trim()) void runSearch(request({ type: nextType }));
  }

  function selectDate(nextPreset: DatePreset) {
    invalidate();
    setDatePreset(nextPreset);
    if (nextPreset !== "custom") { setFrom(""); setTo(""); }
    if (query.trim() && nextPreset !== "custom") void runSearch(request({ preset: nextPreset, from: "", to: "" }));
  }

  function clearFilters() {
    invalidate();
    setType(""); setDatePreset("any"); setFrom(""); setTo(""); setPerson(""); setField("");
    if (query.trim()) void runSearch(request({ type: "", preset: "any", from: "", to: "", person: "", field: "" }));
  }

  return <>
    <form onSubmit={search}>
      <div className="ws-query">
        <Search size={20}/>
        <input type="search" ref={input} value={query} required maxLength={2000} aria-label={t("workspace.search.query")}
          placeholder={t("workspace.search.query")} onChange={e => { invalidate(); setQuery(e.target.value); }}/>
        <button type="submit">{t("workspace.search.run")}</button>
      </div>

      <div className="ws-chip-row" role="group" aria-label={t("workspace.search.appFilters")}>
        <button type="button" className="ws-chip" aria-pressed={!type} onClick={() => selectApp("")}>{t("workspace.search.allSources")}</button>
        {visibleSources.map(source => (
          <button key={source.type} type="button" className="ws-chip" aria-pressed={type === source.type}
            onClick={() => selectApp(type === source.type ? "" : source.type)}>
            {sourceModuleLabel(source.module, t)}
          </button>
        ))}
      </div>

      <div className="ws-chip-row" role="group" aria-label={t("workspace.search.dateFilters")}>
        {datePresets.map(preset => (
          <button key={preset} type="button" className="ws-chip" aria-pressed={datePreset === preset}
            onClick={() => selectDate(preset)}>
            {t(datePresetLabels[preset])}
          </button>
        ))}
        <input type="text" className="ws-owner-filter" value={person} aria-label={t("workspace.search.person")}
          placeholder={t("workspace.search.ownerPlaceholder")} onChange={e => { invalidate(); setPerson(e.target.value); }}/>
        {hasFilters && <button type="button" className="text-button" onClick={clearFilters}>{t("workspace.search.clearFilters")}</button>}
      </div>

      <div className="ws-options">
        {scope && <label>{t("workspace.search.scope")}<SelectControl value={local ? "place" : "workspace"} onChange={e => { invalidate(); setType(""); setLocal(e.target.value === "place"); }}>
          <option value="place">{scope.label}</option><option value="workspace">{t("workspace.search.workspace")}</option></SelectControl></label>}
        <details open={datePreset === "custom"}><summary>{t("workspace.search.filters")}</summary><div className="ws-filters">
          <label>{t("workspace.search.source")}<SelectControl value={type} onChange={e => { invalidate(); setType(e.target.value); }}>
            <option value="">{t("workspace.search.allSources")}</option>{visibleSources.map(source =>
              <option key={source.type} value={source.type}>{sourceModuleLabel(source.module, t)}</option>)}</SelectControl></label>
          <label>{t("workspace.search.field")}<SelectControl value={field} onChange={e => { invalidate(); setField(e.target.value as PassageField | ""); }}>
            <option value="">{t("workspace.search.all")}</option>{passageFields.map(f => <option key={f} value={f}>{t(fieldLabels[f])}</option>)}</SelectControl></label>
          <label>{t("workspace.search.from")}<input type="date" value={from} max={to} onChange={e => { invalidate(); setDatePreset("custom"); setFrom(e.target.value); }}/></label>
          <label>{t("workspace.search.to")}<input type="date" value={to} min={from} onChange={e => { invalidate(); setDatePreset("custom"); setTo(e.target.value); }}/></label>
        </div></details>
      </div>
    </form>

    {busy === "sources" ? <LoadingBar label={t("workspace.search.loading")}/> : busy && <p role="status">{t("workspace.search.answering")}</p>}
    {error && <p role="alert">{error}</p>}
    {answer && <section aria-live="polite">
      <div className="ws-result-head">
        <p>{answer.found ? answer.answer : t("workspace.search.noAnswer")}</p>
        {answer.found && <AiReportProblemMenu outputId={`search-answer:${query.trim().slice(0, 120)}`} outputKind="search_result"/>}
      </div>
      {answer.found && <PassageLinks files={files} passages={answer.sources} name={name} newTab={newTab} highlight={query}/>}</section>}
    {results?.unavailableModules?.length ? <p role="status">{t("workspace.search.partial", { sources: results.unavailableModules.join(", ") })}</p> : null}
    {results && <section aria-label={t("workspace.search.sources")}>
      <div className="ws-result-head">
        <h3>{t("workspace.search.sources")}</h3>
        {results.passages.length > 0 && <AiReportProblemMenu outputId={`search:${query.trim().slice(0, 120)}`} outputKind="search_result"/>}
      </div>
      {results.passages.length ? <>{Identity && <Identity>{identity => identity?.active && <button type="button" className="ws-ask" disabled={Boolean(busy)} onClick={() => void ask()}>
        <AgentEntryMark size={24}/>{t("workspace.search.ask", { name: identity.name })}</button>}</Identity>}
        <PassageLinks files={files} passages={results.passages} name={name} newTab={newTab} highlight={query} action={action}/></> : <p>{t("workspace.search.empty")}</p>}
      {results.nextCursor && <button type="button" className="text-button" disabled={Boolean(busy)} onClick={() => search(undefined, results.nextCursor)}>{t("workspace.search.more")}</button>}
    </section>}
  </>;
}

/** Full-page unified cross-app search view (BP35; KNO-BP-001). */
export function UnifiedSearch(props: Omit<SearchBodyProps, "inputRef">) {
  const t = useT();
  return <section className="ws-search-page" aria-label={t("workspace.search.title")}>
    <header><h2>{t("workspace.search.title")}</h2></header>
    <SearchBody {...props}/>
  </section>;
}

export function WorkspaceSearch({ close, ...props }: Omit<SearchBodyProps, "inputRef"> & { close(): void }) {
  const t = useT(), title = useId(), input = useRef<HTMLInputElement>(null);
  return <Modal labelledBy={title} className="ws-knowledge" focus={input} onClose={close}>
    <header><h2 id={title}>{t("workspace.search.title")}</h2><button type="button" className="ws-search-close" onClick={close} aria-label={t("workspace.search.close")}><X size={20}/></button></header>
    <SearchBody {...props} inputRef={input}/>
  </Modal>;
}
