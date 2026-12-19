import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { useSession } from "@open-workspace/client-core/account";
import { starterSummary } from "@open-workspace/core/approval-starters";
import { approvalStarterTemplates } from "@open-workspace/core/approvals";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { type FlowDocument, type FlowRunSummary, type FlowView } from "@open-workspace/automation-contracts";
import type { FlowTemplate } from "@open-workspace/automation-contracts/ai";
import { startsOnIncomingWebhook } from "@open-workspace/automation-contracts/incoming-webhooks";
import { requiresOrganizationReview } from "@open-workspace/automation-contracts/tree";
import { flowDslVersion } from "@open-workspace/automation-contracts";
import { translateText, useLocale, useT } from "@open-workspace/client-core/i18n";
import { useLiveEvents } from "@open-workspace/client-core/live";
import { formatWhen } from "@open-workspace/client-core/model";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Check, CircleAlert, CirclePause, ChevronLeft, ChevronRight, Clock3, Play, Search, Sparkles, Star, Upload, Users, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { api, finished, useAutomationAdminPrivileges, useLoaded, usePolling } from "./api";
import { Filter, SearchField, useShortcuts } from "./CapabilityPicker";
import { describeFlow, starterKind, starterKinds, types, type StepType } from "./discovery";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import { FlowMarks } from "./FlowMarks";
import { eventName, failureMessage } from "./labels";
import { scheduleLine } from "./Chart";
import { ShareReport } from "./ShareReport";

/*
 * Discover, My flows and Activity (FLW-001), after Workspace Studio's pages: start a new flow; one's own flows and those shared, on or off, with their last runs; and the runs, newest first,
 * filtered by flow and state. The same parts make the app's pages and, smaller, the quick panel in Chat.
 */

export const open = (hash: string) => { location.hash = hash; };

/** A new flow from nothing: a person runs it, and it has no steps yet. */
export const emptyFlow = (title: string): FlowDocument => ({ document: { dsl: flowDslVersion, namespace: "default", name: "flow", version: "1.0.0", title }, do: [] });

export function useCreateFlow(setProblem: (message: string) => void) {
  const t = useT();
  const [creating, setCreating] = useState(false);
  const create = async () => {
    setCreating(true);
    setProblem("");
    try {
      const flow = await api.create(emptyFlow(t("flows.discover.untitled")));
      open(`#/flows/f/${flow.id}`);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setCreating(false);
    }
  };
  return { creating, create };
}

/** A template's words in the reader's language: its English is the server's, its translations the catalog's, by its id. */
const templateText = (template: FlowTemplate, part: string, english: string) => translateText(`flows.template.${template.id}.${part}`, english);

const draftHelp = {
  history: "flows.describe.history",
  effects: "flows.describe.effects",
  source: "flows.describe.source",
  target: "flows.describe.target",
  state: "flows.describe.state",
  action: "flows.describe.action",
  schedule: "flows.describe.schedule",
  binding: "flows.describe.binding",
  starter: "flows.describe.starter",
} as const;

function clarification(error: unknown) {
  if (!(error instanceof CapabilityRefusal) || error.code !== "precondition_failed") return;
  const key = (error.detail as { draftNeeds?: unknown } | undefined)?.draftNeeds;
  if (typeof key === "string" && Object.hasOwn(draftHelp, key)) return draftHelp[key as keyof typeof draftHelp];
}

// The first topic owns the card in All. Other topics make it discoverable without duplicating it.
const topics: Record<string, string[]> = {
  summarize: ["files", "ai"], brief: ["reports", "files", "ai"], research: ["reports", "ai"],
  "new-file": ["team", "files"], "reviewed-announcement": ["team"], "addressed-announcement": ["team"],
  "meeting-minutes": ["meetings", "ai"], "meeting-notes-doc": ["meetings", "files"],
  "meeting-action-tasks": ["tasks", "meetings"], "meeting-preparation": ["meetings", "ai"],
  "meeting-followup-calendar": ["meetings", "tasks"], "meeting-followup-mail": ["mail", "meetings"],
  "meeting-report-delivery": ["reports", "meetings"], "personal-weekly-report": ["reports", "files"],
  "personal-mail-followups": ["mail", "tasks"], "watch-sources-weekly": ["reports", "ai"],
  "org-database-sync": ["sync"], "org-api-sync": ["sync"],
};
const topicsOf = (template: FlowTemplate) => topics[template.id] ?? [template.category === "ai" || template.category === "files" ? template.category : "other"];

/**
 * Discover (FLW-010), after Workspace Studio's: a box to describe a flow in words, the way to start from scratch, and
 * the templates by what they are for. A described flow is drafted by a model as a proposal, saved here as a flow that
 * is off and opened as its flowchart: nothing runs until its person has read it and turned it on. Where no model
 * serves drafting, the box is shown disabled with the reason.
 */
export function Discover({ compact, approvals }: { compact?: boolean; approvals?: boolean }) {
  const t = useT();
  const id = useId();
  const [problem, setProblem] = useState("");
  const [importing, setImporting] = useState(false);
  const { creating, create } = useCreateFlow(setProblem);
  const locale = useLocale();
  const offered = useLoaded(() => api.discover(), [locale]);
  const [words, setWords] = useState("");
  const [help, setHelp] = useState<ReturnType<typeof clarification>>();
  const [drafting, setDrafting] = useState(false);
  const [starting, setStarting] = useState("");
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState<string>();
  const [featuredIndex, setFeaturedIndex] = useState(0);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const drafts = offered.value?.drafting;
  const ready = drafts?.state === "ready";
  // Wait for React to re-enable the field before returning focus to a rejected description.
  useEffect(() => {
    if (help && ready && !drafting) prompt.current?.focus();
  }, [help, ready, drafting]);
  const describe = async () => {
    if (!words.trim() || drafting) return;
    setDrafting(true);
    setHelp(undefined);
    setProblem("");
    try {
      const proposal = await api.draft(words.trim());
      const flow = await api.create(proposal.definition, proposal.name);
      open(`#/flows/f/${flow.id}`);
    } catch (error) {
      const code = error instanceof CapabilityRefusal ? error.code : "";
      const correction = clarification(error);
      if (correction) {
        setHelp(correction);
      } else if (code === "not_enabled") setProblem(t("flows.describe.disabled"));
      else if (code === "not_configured") setProblem(t("flows.describe.unavailable"));
      else if (code === "rate_limited" || code === "unavailable") setProblem(t("flows.describe.busy"));
      else if (code === "forbidden") setProblem(t("flows.describe.forbidden"));
      else setProblem(t("flows.describe.failed"));
    } finally {
      setDrafting(false);
    }
  };
  const start = async (template: FlowTemplate) => {
    if (!template.definition) return;
    setStarting(template.id);
    setProblem("");
    try {
      const flow = await api.create(template.definition, templateText(template, "name", template.name));
      open(`#/flows/f/${flow.id}`);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setStarting("");
    }
  };
  const templates = offered.value?.templates ?? [];
  const query = search.trim().toLowerCase();
  const categories = [...new Set(templates.flatMap(topicsOf))];
  const categoryName = (key: string) => t(`flows.templates.${key}`);
  const displayed = templates.filter(template => (!category || topicsOf(template).includes(category)) &&
    (!query || [templateText(template, "name", template.name), templateText(template, "description", template.description),
      ...template.steps.map((step, index) => templateText(template, `step${index + 1}`, step)), ...topicsOf(template).map(categoryName),
    ].join(" ").toLowerCase().includes(query)));
  const approvalCards = approvals && (!category || category === "approvals") ? approvalStarterTemplates
    .map(starter => ({ slug: starter.slug, ...starterSummary(starter, locale) }))
    .filter(({ name, description }) => !query || [name, description, categoryName("approvals")].join(" ").toLowerCase().includes(query)) : [];
  const groups = new Map<string, FlowTemplate[]>();
  for (const template of displayed) {
    const topic = category ?? topicsOf(template)[0];
    if (!groups.has(topic)) groups.set(topic, []);
    groups.get(topic)!.push(template);
  }
  const featured = templates.filter((template) => template.definition);
  const suggestions = featured.length ? featured : templates;
  const currentIndex = suggestions.length ? featuredIndex % suggestions.length : 0;
  const current = suggestions[currentIndex];
  const businessReview = current?.id === "business-review";
  const FeaturedIcon = businessReview ? Sparkles : current?.category === "ai" ? AgentEntryMark : Star;
  const upcoming = [1, 2].filter((offset) => offset < suggestions.length)
    .map((offset) => (currentIndex + offset) % suggestions.length);
  const nameOf = (template: FlowTemplate) => templateText(template, "name", template.name);
  return <section className={`fl-discover ${compact ? "compact" : "fl-studio-discover"}`} aria-label={t("flows.nav.discover")}>
    {problem && <p className="fl-error" role="alert">{problem}</p>}
    {Boolean(offered.error) && <p className="fl-error" role="alert">{errorText(offered.error)}</p>}
    <div className="fl-discover-hero">
      {!compact && <h1>{t("flows.studio.hero")}</h1>}
      <form className="fl-describe" aria-busy={drafting} aria-label={t("flows.describe.title")} onSubmit={(event) => { event.preventDefault(); void describe(); }}>
        <label htmlFor={id}>{t("flows.describe.title")}</label>
        <textarea ref={prompt} id={id} rows={compact ? 2 : 1} maxLength={4000} value={words} placeholder={t("flows.describe.placeholder")} disabled={!ready || drafting}
          aria-invalid={help ? true : undefined} aria-describedby={help ? `${id}-help` : `${id}-note`} onKeyDown={(event) => {
            if (event.key === "Enter" && (event.metaKey || event.ctrlKey) && !event.nativeEvent.isComposing) { event.preventDefault(); void describe(); }
          }} onChange={(event) => { setHelp(undefined); setWords(event.target.value); }}/>
        {help && <div id={`${id}-help`} role="alert" className="fl-draft-help"><CircleAlert size={18}/><span>{t(help)}</span></div>}
        <div className="fl-describe-actions">
          <p id={`${id}-note`} className="fl-field-hint">{drafts && !ready ? t(drafts.state === "not_enabled" ? "flows.describe.disabled" : "flows.describe.unavailable") : t("flows.describe.note")}</p>
          <button type="submit" className="fl-button primary fl-describe-create" disabled={!ready || drafting || !words.trim()}>
            <AgentEntryMark size={18}/>{drafting ? t("flows.describe.creating") : t("flows.describe.create")}</button>
        </div>
        {!compact && !help && ready && !drafting && <div className="fl-prompt-examples">
          {["summary", "meeting", "schedule"].map((example) => <button type="button" className="fl-example" key={example}
            onClick={() => { setWords(t(`flows.example.${example}`)); prompt.current?.focus(); }}>{t(`flows.example.${example}Label`)}</button>)}
        </div>}
        {drafting && <p className="fl-loading" role="status">{t("flows.describe.creating")}</p>}
      </form>
      {!compact && current && <section className="fl-featured" aria-label={t("flows.studio.featured")}>
        <div className={`fl-featured-content${businessReview ? " fl-business-review" : ""}`}>
          <span className="fl-featured-label"><FeaturedIcon size={18}/>{businessReview ? t("flows.studio.personalReview") : categoryName(topicsOf(current)[0])}</span>
          <h2>{nameOf(current)}</h2>
          {businessReview ? <>
            <p>{t("flows.studio.reviewReason")}</p>
            <ol className="fl-review-steps">
              <li><Clock3 size={16}/>{current.steps[0]}</li>
              <li><Search size={16}/>{t("flows.studio.reviewCheck")}</li>
              <li><Check size={16}/>{t("flows.studio.reviewTask")}</li>
            </ol>
          </> : <p>{templateText(current, "description", current.description)}</p>}
          {!current.definition && <p className="fl-field-hint">{current.missing?.[0] ?? t("flows.templates.unavailable")}</p>}
          <div className="fl-featured-footer">
            {businessReview ? <span className="fl-review-off"><CirclePause size={16}/>{t("flows.studio.inactive")}</span>
              : current.definition && <FlowMarks definition={current.definition} strip/>}
            <button type="button" className="fl-button primary" disabled={!current.definition || Boolean(starting)} onClick={() => start(current)}>{t("flows.templates.use")}</button>
          </div>
        </div>
        {upcoming.map((index) => <button type="button" key={suggestions[index].id} className="fl-featured-preview" onClick={() => setFeaturedIndex(index)}>
          <span>{nameOf(suggestions[index])}</span><ChevronRight size={20}/>
        </button>)}
        {suggestions.length > 1 && <div className="fl-featured-navigation">
          <button type="button" className="fl-icon-button" aria-label={t("flows.studio.previous")} onClick={() => setFeaturedIndex((featuredIndex + suggestions.length - 1) % suggestions.length)}><ChevronLeft size={20}/></button>
          <button type="button" className="fl-icon-button" aria-label={t("flows.studio.next")} onClick={() => setFeaturedIndex((featuredIndex + 1) % suggestions.length)}><ChevronRight size={20}/></button>
        </div>}
      </section>}
    </div>
    <div className="fl-discover-actions">
      <button type="button" className="fl-button" disabled={creating} onClick={create}>{t("flows.discover.scratch")}</button>
      {!compact && <button type="button" className="fl-button" onClick={() => setImporting(true)}><Upload size={16}/>{t("flows.import.button")}</button>}
    </div>
    {importing && <ImportModal onClose={() => setImporting(false)}/>}
    {!compact && <SearchField label={t("flows.templates.search")} value={search} onChange={setSearch}/>}
    {!compact && <div className="fl-category-filter" role="group" aria-label={t("flows.studio.categories")}>
      {[undefined, ...new Set(approvals ? [...categories, "approvals"] : categories)].map((key) => <button type="button" key={key ?? "all"} aria-pressed={category === key}
        onClick={() => setCategory(key)}>{key ? categoryName(key) : t("flows.studio.all")}</button>)}
    </div>}
    {!compact && offered.value && !displayed.length && !approvalCards.length && <p className="fl-empty" role="status">{t("flows.catalog.empty")}</p>}
    {!compact && [...groups].map(([key, cards]) => <section key={key} className="fl-templates" aria-label={categoryName(key)}>
      <h2>{categoryName(key)}</h2>
      <ul>{cards.map((template) => <li key={template.id} className="fl-template">
        <h3>{templateText(template, "name", template.name)}</h3>
        <p>{templateText(template, "description", template.description)}</p>
        {template.definition && <FlowMarks definition={template.definition} strip/>}
        <details><summary>{t("flows.chart.steps")}</summary><ol>{template.steps.map((step, index) => <li key={index}>{templateText(template, `step${index + 1}`, step)}</li>)}</ol></details>
        {!template.definition && <p className="fl-field-hint" role="note">{template.missing?.[0] ?? t("flows.templates.unavailable")}</p>}
        <button type="button" className="fl-button" disabled={!template.definition || starting !== ""} aria-label={t("flows.templates.useNamed", { name: templateText(template, "name", template.name) })}
          onClick={() => start(template)}>{t("flows.templates.use")}</button>
      </li>)}</ul>
    </section>)}
    {approvalCards.length > 0 && <section className="fl-templates" aria-label={t("flows.templates.approvals")}>
      <h2>{t("flows.templates.approvals")}</h2>
      <ul>{approvalCards.map(({ slug, name, description }) => <li key={slug} className="fl-template">
        <h3>{name}</h3>
        <p>{description}</p>
        <a className="fl-button" href={`#/approvals/templates?starter=${encodeURIComponent(slug)}`} aria-label={t("flows.templates.useApprovalStarterNamed", { name })}>
          {t("flows.templates.useApprovalStarter")}
        </a>
      </li>)}</ul>
    </section>}
  </section>;
}

/** What a flow's starter is, in a few words. */
export function starterLine(flow: FlowView, t: (id: string, params?: Record<string, string>) => string) {
  const kind = starterKind(flow.definition);
  const label = t(starterKinds[kind]);
  if (kind === "schedule") return `${label} · ${scheduleLine(flow.definition, t)}`;
  const type = flow.definition.schedule?.on?.one?.with?.type;
  return kind === "event" && type ? eventName(type, t) : label;
}

function flowStatus(flow: FlowView) {
  if (flow.enabled) return "on";
  return flow.activeRevision === undefined ? "draft" : "off";
}

const flowStatuses = { draft: "flows.versions.draft", on: "flows.editor.on", off: "flows.editor.off" };

export function MyFlows({ compact, me, onRan }: { compact?: boolean; me?: string; onRan?(): void }) {
  const t = useT();
  const locale = useLocale();
  const flows = useLoaded(() => api.flows(), []);
  useLiveEvents(["files.file.saved"], (event) => {
    if (flows.value?.some(flow => flow.id === event.subject)) void flows.reload();
  }, flows.reload);
  const principal = useSession()?.principal;
  const { canManageFlows } = useAutomationAdminPrivileges();
  const administrator = principal?.kind === "person" && !principal.via && canManageFlows;
  const [problem, setProblem] = useState("");
  const [running, setRunning] = useState<FlowView>();
  const [sharing, setSharing] = useState<FlowView>();
  const [importing, setImporting] = useState(false);
  const { creating, create } = useCreateFlow(setProblem);
  const [status, setStatus] = useState("");
  const list = flows.value ?? [];
  const favorites = useShortcuts("flows");
  const [query, setQuery] = useState("");
  const [starter, setStarter] = useState("");
  const [app, setApp] = useState("");
  const [step, setStep] = useState("");
  const [view, setView] = useState("");
  const needEffects = step === "query" || step === "action" || step === "external";
  const effects = useLoaded(async () => needEffects ? new Map((await api.functions()).map(fn => [fn.id, fn.effect])) : undefined, [needEffects]);
  const index = useMemo(() => {
    const entries = new Map<string, ReturnType<typeof describeFlow>>();
    const apps = new Set<string>();
    if (!compact) for (const flow of flows.value ?? []) {
      const entry = describeFlow(flow.definition, t, effects.value);
      entries.set(flow.id, entry);
      for (const name of entry.apps) apps.add(name);
    }
    return { entries, apps: [...apps] };
  }, [flows.value, t, effects.value, compact]);
  const words = query.trim().toLowerCase();
  const filtered = Boolean(words || starter || app || step || view);
  const visible = compact ? list : list.filter(flow => {
    if (status && flowStatus(flow) !== status) return false;
    if (view === "owned" && flow.owner.id !== me) return false;
    if (view === "shared" && !flow.shared) return false;
    if (view === "favorites" && !favorites.ids.includes(flow.id)) return false;
    if (view === "attention" && !flow.paused && !flow.failing && flow.lastRun?.state !== "failed") return false;
    const entry = index.entries.get(flow.id)!;
    if (starter && entry.starter !== starter) return false;
    if (app && !entry.apps.has(app)) return false;
    if (needEffects && !effects.value) return false;
    if (step === "external") {
      if (![...entry.calls].some(id => effects.value?.get(id) === "external")) return false;
    } else if (step && !entry.steps.has(step as StepType)) return false;
    return !words || words.split(/\s+/).every(word => flow.name.toLowerCase().includes(word) || entry.terms.includes(word));
  });
  const failing = visible.filter((flow) => flow.failing || flow.paused);
  const toggle = async (flow: FlowView) => {
    setProblem("");
    try {
      if (!flow.enabled && (flow.service || requiresOrganizationReview(flow.definition))) { window.location.hash = `/flows/f/${encodeURIComponent(flow.id)}`; return; }
      if (flow.enabled) await api.turnOff(flow.id); else await api.turnOn(flow.id, flow.draftRevision);
      await flows.reload();
    } catch (error) { setProblem(errorText(error)); }
  };
  const createButton = <button type="button" className="fl-button" disabled={creating} onClick={create}>
    {t("flows.discover.scratch")}
  </button>;
  const importButton = <button type="button" className="fl-button" onClick={() => setImporting(true)}>
    <Upload size={16}/>{t("flows.import.button")}
  </button>;
  return <section className={`fl-mine ${compact ? "compact" : ""}`} aria-label={t("flows.nav.mine")}>
    {!compact && list.length > 0 && <div className="fl-discover-actions">
      <label className="fl-status-filter">{t("flows.mine.filter")}
        <SelectControl value={status} onChange={(event) => setStatus(event.target.value)}>
          <option value="">{t("flows.mine.all")}</option>
          {Object.entries(flowStatuses).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
        </SelectControl>
      </label>
      {importButton}{createButton}
    </div>}
    {!compact && list.length > 0 && <>
      <SearchField label={t("flows.mine.search")} value={query} onChange={setQuery}/>
      <div className="fl-filters fl-catalog-filters">
        <Filter label={t("flows.mine.starters")} value={starter} options={Object.entries(starterKinds).map(([id, label]) => [id, t(label)])} onChange={setStarter}/>
        <Filter label={t("flows.catalog.apps")} value={app} options={index.apps.map(name => [name, name])} onChange={setApp}/>
        <Filter label={t("flows.mine.steps")} value={step} options={Object.entries({ ...types, external: "flows.mine.external" })
          .filter(([id]) => id !== "event").map(([id, label]) => [id, t(label)])} onChange={setStep}/>
        <Filter label={t("flows.mine.views")} value={view} options={[["owned", t("flows.mine.owned")], ["shared", t("flows.mine.shared")],
          ["favorites", t("flows.catalog.favorites")], ["attention", t("flows.mine.attention")]]} onChange={setView}/>
        {(filtered || status) && <button type="button" className="fl-text-button"
          onClick={() => { setQuery(""); setStarter(""); setApp(""); setStep(""); setView(""); setStatus(""); }}>{t("flows.activity.clearFilters")}</button>}
      </div>
    </>}
    {failing.map((flow) => <p key={flow.id} className="fl-notice" role="alert">
      {flow.paused ? <CirclePause size={18}/> : <CircleAlert size={18}/>}
      {flow.paused ? t("flows.mine.paused", { name: flow.name, reason: flow.paused.reason }) : t("flows.mine.failing", { name: flow.name, count: String(flow.failing!.runs), message: flow.failing!.error ? failureMessage(flow.failing!.error, t) : "" })}
      <a href={`#/flows/f/${flow.id}`}>{t("flows.mine.open")}</a>
    </p>)}
    {problem && <p className="fl-error" role="alert">{problem}</p>}
    {flows.error ? <p className="fl-error" role="alert">{errorText(flows.error)}</p> : !flows.value ? <LoadingBar placement="list" label={t("flows.loading")}/>
      : !list.length ? compact ? <p className="fl-empty">{t("flows.mine.empty")}</p>
        : <div className="fl-page-empty"><h2>{t("flows.mine.empty")}</h2><p>{t("flows.mine.emptyHint")}</p><div className="fl-discover-actions">{importButton}{createButton}</div></div>
        : needEffects && effects.error ? <p role="alert">{errorText(effects.error)}</p>
        : needEffects && !effects.value ? <LoadingBar placement="list" label={t("flows.loading")}/>
        : !visible.length ? <p className="fl-empty" role="status">{t(filtered ? "flows.catalog.empty" : "flows.mine.noMatches")}</p>
        : <table className="fl-table">
        <thead><tr><th>{t("flows.mine.name")}</th>{!compact && <th>{t("flows.mine.starter")}</th>}{!compact && <th>{t("flows.mine.lastRun")}</th>}<th>{t(compact ? "flows.mine.on" : "flows.activity.state")}</th></tr></thead>
        <tbody>{visible.map((flow) => {
          const manual = !flow.definition.schedule && !startsOnIncomingWebhook(flow.definition);
          return <tr key={flow.id}>
            <td><a className="fl-flow-identity" href={`#/flows/f/${flow.id}`} aria-label={flow.name}>
              <FlowMarks definition={flow.definition}/><span>{flow.name}</span>
            </a>{!compact && <IconButton size="sm" icon={Star} active={favorites.ids.includes(flow.id)} aria-pressed={favorites.ids.includes(flow.id)}
              label={t("flows.catalog.favorite", { name: flow.name })} onClick={() => favorites.update(flow.id)}/>}{flow.shared && <span className="fl-shared" title={t("flows.mine.sharedBy", { name: flow.owner.name })}><Users size={14}/>{t("flows.mine.shared")}</span>}</td>
            {!compact && <td className="fl-flow-starter"><span className="fl-mobile-label">{t("flows.mine.starter")}</span><span>{starterLine(flow, t)}</span>
              {flow.enabled && flow.schedule?.next && <span className="fl-field-hint">{t("flows.schedule.nextRow", { when: formatWhen(Date.parse(flow.schedule.next.at), locale) })}</span>}</td>}
            {!compact && <td className={flow.lastRun ? "fl-flow-run" : "fl-flow-no-run"}><span className="fl-mobile-label">{t("flows.mine.lastRun")}</span>{flow.lastRun ? <a href={`#/flows/r/${flow.lastRun.id}`} className={`fl-badge ${flow.lastRun.state}`}>{t(`flows.state.${flow.lastRun.state}`)} · {formatWhen(flow.lastRun.at, locale)}</a> : "—"}</td>}
            <td className="fl-row-actions">
              {!compact && <span className="fl-flow-status">{t(flowStatuses[flowStatus(flow)])}</span>}
              {flow.reportDelivery && flow.service && <button type="button" className="fl-text-button" onClick={() => setSharing(flow)}>{t("flows.report.share", { name: flow.service.name })}</button>}
              {manual && flow.enabled && !flow.reportDelivery && (flow.service ? administrator : flow.enabledBy?.id === me) && <button type="button" className="fl-icon-button" aria-label={t("flows.mine.run", { name: flow.name })} title={t("flows.mine.run", { name: flow.name })} onClick={() => setRunning(flow)}><Play size={20}/></button>}
              <button type="button" role="switch" aria-checked={flow.enabled} aria-label={t("flows.mine.toggle", { name: flow.name })} className={`fl-switch small ${flow.enabled ? "on" : ""}`}
                disabled={!flow.canEdit || (!administrator && Boolean(flow.service || requiresOrganizationReview(flow.definition)))} onClick={() => toggle(flow)}><span aria-hidden/></button>
            </td>
          </tr>;
        })}</tbody>
      </table>}
    {running && <RunValues flow={running} onStarted={onRan} onClose={() => setRunning(undefined)}/>}
    {sharing?.service && <ShareReport flow={sharing} service={sharing.service} onClose={() => setSharing(undefined)}/>}
    {importing && <ImportModal onClose={() => setImporting(false)}/>}
  </section>;
}

/** Imports an Open Workflow DSL 1.0 YAML or JSON document as a new inactive draft flow (FLW-015, FLW-BP-001). */
function ImportModal({ onClose }: { onClose(): void }) {
  const t = useT();
  const id = useId();
  const [name, setName] = useState("");
  const [content, setContent] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const submit = async () => {
    if (!content.trim() || busy) return;
    setBusy(true);
    setProblem("");
    try {
      const result = await api.importFlow({ content: content.trim(), format: "auto", ...(name.trim() ? { name: name.trim() } : {}) });
      onClose();
      open(`#/flows/f/${result.flow.id}`);
    } catch (error) {
      setProblem(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const onFile = (file: File | undefined) => {
    if (!file) return;
    if (!name.trim()) setName(file.name.replace(/\.(yaml|yml|json)$/i, ""));
    void file.text().then(setContent, (error: unknown) => setProblem(errorText(error)));
  };
  return <Modal className="fl-io-modal" labelledBy="fl-import-title" onClose={onClose}>
    <div className="fl-add-head">
      <h2 id="fl-import-title">{t("flows.import.title")}</h2>
      <button type="button" className="fl-icon-button" aria-label={t("flows.add.close")} onClick={onClose}><X size={20}/></button>
    </div>
    <p className="fl-panel-lead">{t("flows.import.lead")}</p>
    <form className="fl-panel-form" onSubmit={(event) => { event.preventDefault(); void submit(); }}>
      <div className="fl-field">
        <label htmlFor={`${id}-file`}>{t("flows.import.file")}</label>
        <input id={`${id}-file`} type="file" accept=".yaml,.yml,.json,application/yaml,application/json,text/yaml" onChange={(event) => onFile(event.target.files?.[0])}/>
      </div>
      <div className="fl-field">
        <label htmlFor={`${id}-name`}>{t("flows.import.name")}</label>
        <input id={`${id}-name`} value={name} placeholder={t("flows.import.namePlaceholder")} onChange={(event) => setName(event.target.value)}/>
      </div>
      <div className="fl-field">
        <label htmlFor={`${id}-content`}>{t("flows.import.content")}</label>
        <textarea id={`${id}-content`} className="fl-io-code" rows={10} value={content} placeholder={t("flows.import.contentPlaceholder")} onChange={(event) => setContent(event.target.value)}/>
      </div>
      {problem && <p className="fl-error" role="alert">{problem}</p>}
      <div className="fl-describe-actions">
        <button type="button" className="fl-button" onClick={onClose}>{t("flows.cancel")}</button>
        <button type="submit" className="fl-button primary" disabled={busy || !content.trim()}><Upload size={16}/>{busy ? t("flows.import.importing") : t("flows.import.submit")}</button>
      </div>
    </form>
  </Modal>;
}

/** Asks for the values a manual flow needs and runs it (FLW-002). */
export function RunValues({ flow, onClose, onStarted }: { flow: FlowView; onClose(): void; onStarted?(run: string): void }) {
  const t = useT();
  const schema = flow.definition.input?.schema?.document as { properties?: Record<string, { type?: string; description?: string }>; required?: string[] } | undefined;
  const [values, setValues] = useState<Record<string, string>>({});
  const [problem, setProblem] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const submit = async () => {
    if (submitting) return;
    setSubmitting(true);
    setProblem("");
    const typed = (key: string, value: string) => schema?.properties?.[key]?.type === "number" || schema?.properties?.[key]?.type === "integer" ? Number(value) : schema?.properties?.[key]?.type === "boolean" ? value === "true" : value;
    try {
      const started = await api.run({ id: flow.id, mode: "live", input: Object.fromEntries(Object.entries(values).filter(([, value]) => value !== "").map(([key, value]) => [key, typed(key, value)])) });
      onClose();
      if (onStarted) onStarted(started.run);
      else open(`#/flows/r/${started.run}`);
    } catch (error) { setProblem(errorText(error)); setSubmitting(false); }
  };
  return <form className="fl-run-values" aria-label={t("flows.mine.run", { name: flow.name })} onSubmit={(event) => { event.preventDefault(); void submit(); }}>
    <h2>{t("flows.mine.run", { name: flow.name })}</h2>
    {Object.entries(schema?.properties ?? {}).map(([key, field]) => <div key={key} className="fl-field">
      <label htmlFor={`fl-run-${flow.id}-${key}`}>{key}{schema?.required?.includes(key) ? " *" : ""}</label>
      {field.description && <p className="fl-field-hint">{field.description}</p>}
      <input id={`fl-run-${flow.id}-${key}`} value={values[key] ?? ""} onChange={(event) => setValues({ ...values, [key]: event.target.value })}/>
    </div>)}
    {problem && <p className="fl-error" role="alert">{problem}</p>}
    <div className="fl-describe-actions"><button type="button" className="fl-button" disabled={submitting} onClick={onClose}>{t("flows.cancel")}</button><button type="submit" className="fl-button primary" disabled={submitting}>{t("flows.mine.runNow")}</button></div>
  </form>;
}

const STATES = ["done", "failed", "waiting", "running", "queued", "cancelled", "suppressed"] as const;

/**
 * The decisions flows ask the reader for (F3), above their runs: what each asks, which flow and who asks, and the
 * answer, approve or decline. Only the people a step names see it; the first answer decides.
 */
export function Decisions({ compact, onAnswered }: { compact?: boolean; onAnswered?(): void }) {
  const t = useT();
  const locale = useLocale();
  const decisions = useLoaded(() => api.decisions(), []);
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState("");
  const answer = async (id: string, approved: boolean) => {
    setBusy(id); setProblem("");
    try { await api.answer(id, approved); await decisions.reload(); onAnswered?.(); }
    catch (error) { setProblem(errorText(error)); }
    finally { setBusy(""); }
  };
  if (!decisions.value?.length) return null;
  return <section className="fl-decisions" aria-label={t("flows.decision.title")}>
    <h2>{t("flows.decision.title")}</h2>
    <ul>{decisions.value.map((decision) => <li key={decision.id} className="fl-decision-item">
      <div>
        <p>{decision.message}</p>
        <p className="fl-field-hint"><a href={`#/flows/r/${decision.run}`}>{decision.name ?? t("flows.activity.deleted")}</a>{" · "}
          {t("flows.decision.asked", { name: decision.asker.name, when: formatWhen(decision.askedAt, locale) })}
          {!compact && ` · ${t("flows.decision.until", { when: formatWhen(decision.until, locale) })}`}</p>
      </div>
      <div className="fl-waiting-actions">
        <button type="button" className="fl-button primary" disabled={busy === decision.id} onClick={() => answer(decision.id, true)}><Check size={16}/>{t("flows.decision.approve")}</button>
        <button type="button" className="fl-button" disabled={busy === decision.id} onClick={() => answer(decision.id, false)}><X size={16}/>{t("flows.decision.decline")}</button>
      </div>
    </li>)}</ul>
    {problem && <p className="fl-error" role="alert">{problem}</p>}
  </section>;
}

export function Activity({ compact, onlyFlow }: { compact?: boolean; onlyFlow?: string }) {
  const t = useT();
  const locale = useLocale();
  const [flow, setFlow] = useState("");
  const [state, setState] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const flows = useLoaded(() => api.flows(), []);
  const selectedFlow = onlyFlow ?? flow;
  const runs = useLoaded(() => api.runs({ ...(selectedFlow ? { flow: selectedFlow } : {}), ...(state ? { state } : {}), limit: compact ? 20 : 100 }), [selectedFlow, state, compact]);
  usePolling(Boolean(runs.value?.some(run => !finished(run.state))), runs.reload, 2500);
  const refresh = async () => {
    setRefreshing(true);
    try { await Promise.all([flows.reload(), runs.reload()]); }
    finally { setRefreshing(false); }
  };
  const names = useMemo(() => new Map((flows.value ?? []).map((entry) => [entry.id, entry.name])), [flows.value]);
  const row = (run: FlowRunSummary) => <tr key={run.id}>
    <td><a href={`#/flows/r/${run.id}`}>{run.name ?? names.get(run.flow) ?? t("flows.activity.deleted")}</a>{run.mode === "test" && <span className="fl-shared">{t("flows.run.test")}</span>}</td>
    <td><span className={`fl-badge ${run.state}`}>{t(`flows.state.${run.state}`)}</span>{run.error && !compact && <span className="fl-run-error">{failureMessage(run.error, t)}</span>}
      {run.state === "waiting" && run.reason && !compact && <span className="fl-run-note">{run.reason}</span>}</td>
    {!compact && <td>{run.actor?.name ?? ""}</td>}
    <td>{formatWhen(run.at, locale)}</td>
  </tr>;
  return <section className={`fl-activity ${compact ? "compact" : ""}`} aria-label={t("flows.nav.activity")}>
    {!onlyFlow && <Decisions compact={compact} onAnswered={() => void runs.reload()}/>}
    <div className="fl-filters">
      {!onlyFlow && <SelectControl aria-label={t("flows.activity.flow")} value={flow} onChange={(event) => setFlow(event.target.value)}>
        <option value="">{t("flows.activity.allFlows")}</option>
        {(flows.value ?? []).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
      </SelectControl>}
      <SelectControl aria-label={t("flows.activity.state")} value={state} onChange={(event) => setState(event.target.value)}>
        <option value="">{t("flows.activity.allStates")}</option>
        {STATES.map((each) => <option key={each} value={each}>{t(`flows.state.${each}`)}</option>)}
      </SelectControl>
      <button type="button" className="fl-text-button" disabled={refreshing} onClick={refresh}>{t("flows.activity.refresh")}</button>
    </div>
    {runs.error ? <p className="fl-error" role="alert">{errorText(runs.error)}</p> : !runs.value ? <LoadingBar placement="list" label={t("flows.loading")}/>
      : !runs.value.length ? <div className={compact ? "fl-empty" : "fl-page-empty"}>
        <h2>{t(flow || state ? "flows.activity.noMatches" : "flows.activity.noActivity")}</h2>
        {flow || state
          ? <button type="button" className="fl-text-button" onClick={() => { setFlow(""); setState(""); }}>{t("flows.activity.clearFilters")}</button>
          : <p>{t("flows.activity.emptyHint")}</p>}
      </div> : <table className="fl-table">
        <thead><tr><th>{t("flows.mine.name")}</th><th>{t("flows.activity.state")}</th>{!compact && <th>{t("flows.activity.as")}</th>}<th>{t("flows.activity.when")}</th></tr></thead>
        <tbody>{runs.value.map(row)}</tbody>
      </table>}
  </section>;
}
