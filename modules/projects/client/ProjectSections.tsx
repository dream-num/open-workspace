import { AgentEntryMark } from "@open-workspace/client-core/AgentEntryMark";
import { focusSecretaryComposer } from "@open-workspace/client-core/surface";
import { useModelsConfigured } from "@open-workspace/client-core/account";
import { useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayTimeZone, useLocalizationPreferences } from "@open-workspace/client-core/localization";
import { can, displayDate, type WorkspaceFile } from "@open-workspace/client-core/model";
import { isProjectCommunication } from "@open-workspace/client-core/project-communication";
import { fileAsNow } from "@open-workspace/client-core/storage";
import { errorText, Modal, ShareDialog } from "@open-workspace/client-core/shell";
import { Popover } from "@open-workspace/client-core/ui/Popover";
import { CalendarDays, ChevronDown, Link as LinkIcon, ListChecks, Plus, RefreshCw, Video, X } from "@open-workspace/client-core/ui/icons";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { APPROVAL_REQUEST_RESOURCE } from "@open-workspace/core/approvals";
import type { ProjectRecord, GoalBinding, GoalReportArtifact } from "@open-workspace/core/projects";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { anchorQuoteOf, passageAnchorHref } from "@open-workspace/core/anchors";
import { projectApi } from "./project-api";
import { ScheduleHistory } from "./ScheduleHistory";
import { ProjectBrief } from "./ProjectBrief";
import { ProjectComposer, type Draft } from "./ProjectComposer";
import { ProjectSchedule } from "./ProjectSchedule";
import { projectMonth } from "./project-month";
import {
  copyProjectFlow, projectionRows, projectRows, projectWindow, sourceBinding, sourceKind, sourceOptions,
  type ProjectItem, type ProjectRow, type Source,
} from "./project-sources";
import "./project-sections.css";

const choices = {
  communication: ["meeting", "conversation"],
  progress: ["task", "calendar", "event"],
  related: ["dependency"],
  review: [],
  automation: ["flow"],
  reference: ["reference"],
} as const satisfies Record<string, readonly Source[]>;

type Props = {
  editProject?(): void;
  section: keyof typeof choices;
  goal: ProjectRecord;
  canEdit: boolean;
  reload(): void;
  referenceId?: string;
};
type Picker = Source;
type Translate = ReturnType<typeof useT>;
type Action = (task: () => Promise<void>) => void;

const when = (date: number | string, locale: string) => displayDate(date, locale, { dateStyle: "medium", timeStyle: "short" });
const day = (date: number | string, locale: string) => displayDate(date, locale, { dateStyle: "medium" });

function details(item: ProjectItem, t: Translate, locale: string) {
  return [
    t(`projects.panel.kind.${item.kind}`),
    item.status && t(`projects.panel.status.${item.status}`),
    item.start !== undefined && when(item.start, locale),
    item.end !== undefined && when(item.end, locale),
    item.lastRun && t("projects.panel.lastRun", { state: t(`projects.panel.run.${item.lastRun.state}`), date: when(item.lastRun.at, locale) }),
  ].filter(Boolean).join(" · ");
}

function Range({ offset, change }: { offset: number; change(value: number): void }) {
  const t = useT();
  const locale = useLocale();
  const range = projectWindow(offset);
  return <div className="psect-tools">
    <button type="button" onClick={() => change(offset - 1)}>{t("projects.panel.previous")}</button>
    <span>{t("projects.panel.range", { from: day(range.from, locale), to: day(Date.parse(range.to) - 1, locale) })}</span>
    <button type="button" onClick={() => change(offset + 1)}>{t("projects.panel.next")}</button>
  </div>;
}

function PickSource({ goal, kind, busy, select, offset: initial }: {
  goal: ProjectRecord; kind: Source; busy: boolean; select(item: ProjectItem): void; offset: number;
}) {
  const t = useT();
  const locale = useLocale();
  const [offset, setOffset] = useState(initial);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<ProjectItem[]>();
  const [failure, setFailure] = useState("");
  useEffect(() => {
    let live = true;
    setItems(undefined);
    setFailure("");
    void sourceOptions(kind, goal, offset).then((rows) => {
      if (!live) return;
      const type = sourceBinding(goal.workspaceId, kind, "").resource.type;
      const linked = new Set(goal.bindings.filter((entry) => entry.resource.type === type).map((entry) => entry.resource.id));
      setItems(rows.filter((item) => !linked.has(item.id)));
    }, (error) => { if (live) setFailure(errorText(error)); });
    return () => { live = false; };
  }, [goal, kind, offset]);
  const results = items?.filter((item) => item.title.toLocaleLowerCase(locale).includes(query.trim().toLocaleLowerCase(locale)));
  return <>
    {kind !== "calendar" && kind !== "event" && <p>{t("projects.panel.permission")}</p>}
    {kind === "event" && <Range offset={offset} change={setOffset}/>}
    <input type="search" aria-label={t("projects.panel.search")} placeholder={t("projects.panel.search")}
      value={query} onChange={(event) => setQuery(event.target.value)}/>
    <div className="psect-picker">
      {failure ? <p role="alert">{failure}</p> : !results ? <LoadingBar label={t("projects.panel.loading")}/>
        : !results.length ? <p>{t("projects.panel.noResults")}</p>
        : results.map((item) => <button type="button" key={item.id} disabled={busy} onClick={() => select(item)}>
          <span>{item.title || t(`projects.panel.kind.${item.kind}`)}</span>
          <small>{details(item, t, locale)}</small>
        </button>)}
    </div>
  </>;
}

function ScheduleSources({ rows, unlink, busy }: { rows: ProjectRow[]; unlink?: (binding: GoalBinding) => void; busy: boolean }) {
  const t = useT();
  const [page, setPage] = useState(0);
  const [show, setShow] = useState(false);
  const content = show ? rows : [];
  const size = 25;
  const current = Math.min(page, Math.max(0, Math.ceil(content.length / size) - 1));
  if (!rows.length) return null;
  return <div className="pt-sources">
    <div className="psect-header">
      <button type="button" aria-expanded={show} onClick={() => { setPage(0); setShow(!show); }}>
        {t("projects.plan.sourceCount", { count: rows.length })}</button>
    </div>
    {!!content.length && <SourceList rows={content.slice(current * size, (current + 1) * size)} busy={busy} unlink={unlink}/>}
    {content.length > size && <div className="psect-tools">
      <button type="button" disabled={!current} onClick={() => setPage(current - 1)}>{t("projects.panel.previous")}</button>
      <span>{current + 1} / {Math.ceil(content.length / size)}</span>
      <button type="button" disabled={(current + 1) * size >= content.length} onClick={() => setPage(current + 1)}>{t("projects.panel.next")}</button>
    </div>}
  </div>;
}

function checklist(previous: ProjectRecord) {
  const count = (kind: Source) => previous.bindings.filter((binding) => sourceKind(binding) === kind).length;
  return {
    people: new Set([previous.ownerId, ...previous.participants.map((person) => person.userId)]).size,
    files: previous.bindings.filter((binding) => binding.resource.type === FILE_RESOURCE).length,
    meetings: count("meeting"), groups: count("conversation"), tasks: count("task"),
    approvals: previous.bindings.filter((binding) => binding.resource.type === APPROVAL_REQUEST_RESOURCE).length,
    flows: count("flow"),
  };
}

export function ProjectReferencePlan({ referenceId, prepare, clone, busy }: {
  referenceId: string; prepare?(title: string): void; clone?(item: ProjectItem): void; busy?: boolean;
}) {
  const t = useT();
  const [snapshot, setSnapshot] = useState<ProjectRecord>();
  const [flows, setFlows] = useState<ProjectItem[]>([]);
  const [failed, setFailed] = useState(false);
  const loadFlows = !!clone;
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setFailed(false);
    setSnapshot(undefined);
    setFlows([]);
    void projectApi.getGoal(referenceId).then(async (goal) => {
      if (signal.aborted) return;
      if (goal.state !== "archived") { setFailed(true); return; }
      setSnapshot(goal);
      if (!loadFlows) return;
      const rows = await projectRows(goal, ["flow"], 0, signal);
      if (!signal.aborted) setFlows(rows.flatMap((row) => row.item ? [row.item] : []));
    }).catch(() => { if (!signal.aborted) setFailed(true); });
    return () => controller.abort();
  }, [referenceId, loadFlows]);
  if (!referenceId) return null;
  if (failed) return <p>{t("projects.panel.unavailable")}</p>;
  if (!snapshot || snapshot.id !== referenceId) return <LoadingBar label={t("projects.panel.loading")}/>;
  const names = snapshot.participants.map((person) => person.name).filter(Boolean).join(", ");
  return <div className="psect-plan">
    <h3>{t("projects.panel.plan", { title: snapshot.title })}</h3>
    {names && <p>{t("projects.panel.people", { names })}</p>}
    <ul>{Object.entries(checklist(snapshot)).filter(([, count]) => count > 0).map(([kind, count]) => {
      const title = t(`projects.panel.check.${kind}`);
      return <li key={kind}>
        <span>{title}<small>{t("projects.panel.precedent", { count })}</small></span>
        {prepare && <button type="button" disabled={busy} onClick={() => prepare(title)}>{t("projects.panel.createTask")}</button>}
      </li>;
    })}</ul>
    <p>{t("projects.panel.noCopy")}</p>
    {clone && flows.length > 0 && <>
      <p>{t("projects.panel.flowCopyNotice")}</p>
      {flows.map((flow) => <div className="psect-row" key={flow.id}>
        <a href={flow.href}>{flow.title}</a>
        <button type="button" disabled={busy} onClick={() => clone(flow)}>{t("projects.panel.copyFlow")}</button>
      </div>)}
    </>}
  </div>;
}

// A retrospective is an independent Drive document. Only the document's ACL
// changes here. Never grant access to the project or its source materials.
function ShareReview({ report }: { report: GoalReportArtifact }) {
  const t = useT();
  const heading = useId();
  const [reviewing, setReviewing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [file, setFile] = useState<WorkspaceFile>();
  const [error, setError] = useState("");
  async function chooseAudience() {
    setBusy(true);
    setError("");
    try {
      const current = await fileAsNow(encodeURIComponent(report.resource.id));
      if (!current || current.id !== report.resource.id || current.trashedAt || current.source || !can(current, "canShare")) {
        setError(t("projects.review.cannotShare"));
        return;
      }
      setFile(current);
      setReviewing(false);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  function close() {
    if (!busy) {
      setReviewing(false);
      setError("");
    }
  }
  return <>
    <button type="button" onClick={() => setReviewing(true)}>{t("projects.review.share")}</button>
    {reviewing && <Modal className="psect-dialog" labelledBy={heading} onClose={close}>
      <div className="psect-header">
        <h2 id={heading}>{t("projects.review.shareTitle")}</h2>
        <button type="button" disabled={busy} onClick={close} aria-label={t("projects.panel.close")}><X size={18} aria-hidden/></button>
      </div>
      <a className="psect-draft-link" href={report.href} target="_blank" rel="noopener noreferrer">{report.title}</a>
      <p>{t("projects.review.check")}</p>
      <p>{t("projects.review.access")}</p>
      {error && <p role="alert">{error}</p>}
      <div className="psect-tools">
        <button type="button" disabled={busy} onClick={close}>{t("projects.panel.close")}</button>
        <button type="button" className="psect-primary" disabled={busy} onClick={chooseAudience}>{t("projects.review.audience")}</button>
      </div>
    </Modal>}
    {file && <ShareDialog file={file} files={[file]} initialRole="viewer" onClose={() => setFile(undefined)}/>}
  </>;
}

function Review({ goal, canEdit, busy, perform, reload }: Props & { busy: boolean; perform: Action }) {
  const t = useT();
  const locale = useLocale();
  const [reports, setReports] = useState<GoalReportArtifact[]>();
  const [failure, setFailure] = useState("");
  const [notes, setNotes] = useState("");
  const [created, setCreated] = useState<GoalReportArtifact>();
  const [attempt, setAttempt] = useState(0);
  const counts = checklist(goal);
  useEffect(() => {
    let live = true;
    setFailure("");
    setReports(undefined);
    void projectApi.listReports(goal.id).then((result) => {
      if (live) setReports(result.reports);
    }, (error) => { if (live) setFailure(errorText(error)); });
    return () => { live = false; };
  }, [goal.id, goal.version, attempt]);
  const archiveNote = goal.archiveSnapshot?.note;
  function generate() {
    perform(async () => {
      const report = await projectApi.generateReport({
        projectId: goal.id, format: "doc", title: t("projects.panel.reportTitle", { title: goal.title }),
        prompt: [t("projects.panel.reportPrompt"), notes.trim()].filter(Boolean).join("\n"),
      });
      setCreated(report);
      setNotes("");
      setAttempt((value) => value + 1);
      reload();
    });
  }
  return <>
    <p>{t("projects.panel.summary", { ...counts, findings: goal.openFindingsCount })}</p>
    {typeof archiveNote === "string" && archiveNote && <p>{t("projects.panel.archiveNote", { note: archiveNote })}</p>}
    {canEdit && <div className="psect-stack">
      <label>{t("projects.panel.notes")}<textarea value={notes} rows={4} maxLength={1500}
        placeholder={t("projects.panel.notesHint")} onChange={(event) => setNotes(event.target.value)}/></label>
      <div className="psect-tools">
        <button type="button" className="psect-primary" disabled={busy} onClick={generate}>{t("projects.panel.generate")}</button>
        <span>{t("projects.panel.generateHelp")}</span>
      </div>
    </div>}
    {created && <p role="status"><a href={created.href}>{t("projects.panel.openDraft")}</a></p>}
    <h3>{t("projects.panel.reports")}</h3>
    {failure ? <p role="alert">{failure}<button type="button" onClick={() => setAttempt((value) => value + 1)}>{t("projects.panel.refresh")}</button></p>
      : !reports ? <LoadingBar label={t("projects.panel.loading")}/>
      : !reports.length ? <p>{t("projects.panel.noReports")}</p>
      : reports.map((report) => <div key={report.id} className="psect-row">
        <a href={report.href}>{report.title}<small>{when(report.createdAt, locale)}</small></a>
        {canEdit && report.resource.type === FILE_RESOURCE && report.format === "doc" && <ShareReview report={report}/>}
      </div>)}
  </>;
}

function SourceList({ rows, unlink, busy }: { rows: ProjectRow[]; unlink?: (binding: GoalBinding) => void; busy: boolean }) {
  const t = useT();
  const locale = useLocale();
  return <ul className="psect-list">
    {rows.map(({ binding, item, kind }) => <li className="psect-row" key={binding.id}>
      {item ? <a href={item.href}>
        {item.title || t(`projects.panel.kind.${item.kind}`)}
        <small>{details(item, t, locale)}</small>
      </a> : <span>{t("projects.panel.unavailable")}<small>{t(`projects.panel.kind.${kind}`)}</small></span>}
      {unlink && <button type="button" disabled={busy} onClick={() => unlink(binding)}
        aria-label={t("projects.panel.unlinkItem", { title: item?.title || t(`projects.panel.kind.${kind}`) })}>
        {t("projects.panel.unlink")}
      </button>}
    </li>)}
  </ul>;
}

export function ProjectSections(props: Props) {
  return <Section key={props.goal.id + "/" + props.section} {...props} canEdit={props.canEdit && props.goal.state === "active"}/>;
}

function Section(props: Props) {
  const configured = useModelsConfigured();
  const { section, goal, canEdit, reload, referenceId } = props;
  const locale = useLocale();
  const communications = section === "communication" ? goal.bindings.filter(binding => binding.communication) : [];
  const t = useT();
  const heading = useId();
  const [more, setMore] = useState(false);
  const [picker, setPicker] = useState<Picker>();
  const [draft, setDraft] = useState<Draft>();
  const offset = 0;
  const [monthOffset, setMonthOffset] = useState(0);
  const zone = displayTimeZone();
  const firstDay = useLocalizationPreferences()?.context.firstDayOfWeek ?? 7;
  const month = useMemo(() => section === "progress" ? projectMonth(zone, firstDay, monthOffset) : undefined,
    [section, zone, firstDay, monthOffset]);
  const [attempt, setAttempt] = useState(0);
  const [rows, setRows] = useState<ProjectRow[]>();
  const [failure, setFailure] = useState("");
  const [orphan, setOrphan] = useState<ProjectItem>();
  const [busy, setBusy] = useState(false);
  const kinds = choices[section];
  const pendingSchedule = useMemo(() => section === "progress" ? projectionRows(goal, ["task"]) : [], [goal, section]);
  const schedulePicker = picker === "calendar" || picker === "event";
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    if (section !== "progress") setRows(undefined);
    void projectRows(goal, kinds, offset, signal, month?.range).then((result) => {
      if (!signal.aborted) setRows(result);
    }).catch((error) => { if (!signal.aborted) setFailure(errorText(error)); });
    return () => controller.abort();
  }, [goal, kinds, offset, month, attempt]);

  function open(value?: Picker) {
    setDraft(undefined);
    setFailure("");
    setPicker(value);
  }
  const perform: Action = (action) => {
    if (busy || !canEdit) return;
    setBusy(true);
    setFailure("");
    void action().catch((error) => setFailure(errorText(error))).finally(() => setBusy(false));
  };
  async function link(item: ProjectItem) {
    await projectApi.bindResource({ projectId: goal.id, ...sourceBinding(goal.workspaceId, item.kind, item.id) });
    setOrphan(undefined);
    open();
    reload();
  }
  async function linkCreated(item: ProjectItem) {
    // Creating and linking are separate writes. A retry should reuse the new record.
    setOrphan(item);
    open();
    await link(item);
  }
  function unlink(binding: GoalBinding) {
    perform(async () => {
      await projectApi.unbindResource(goal.id, binding.resource, binding.id);
      reload();
    });
  }
  function prepare(title: string, first?: string, last?: string) {
    open();
    setDraft({ title, first, last });
  }
  const composer = draft && canEdit && <ProjectComposer draft={draft} goal={goal} busy={busy} problem={failure}
    close={() => open()} create={work => perform(async () => {
      const item = await work();
      if (!goal.scheduleId) return linkCreated(item);
      open();
      reload();
    })}/>;
  function saved(item: ProjectItem) {
    // Render the acknowledged task immediately. Live refresh still verifies the
    // project and access changes, without holding the pointer for a full reload.
    setRows(current => (current ?? pendingSchedule).map(row =>
      row.kind === "task" && row.item?.id === item.id && (row.item.version ?? 0) <= (item.version ?? 0)
        ? { ...row, item } : row));
  }
  function clone(item: ProjectItem) {
    perform(async () => {
      const name = t("projects.panel.flowName", { project: goal.title, flow: item.title });
      await linkCreated(await copyProjectFlow(item.id, name));
    });
  }
  const problem: ReactNode = failure && <p role="alert">{failure}</p>;
  const references = new Set(rows?.flatMap((row) => row.item?.kind === "reference" ? [row.item.id] : []));
  if (referenceId && referenceId !== goal.id) references.add(referenceId);
  return <section className="psect" aria-busy={busy}>
    {section !== "progress" && <div className="psect-header">
      <h2>{t(`projects.panel.title.${section}`)}</h2>
      <div className="psect-tools">
        {section === "communication" && <a href={"#/mail//search/" + encodeURIComponent(goal.title)}>{t("projects.panel.mail")}</a>}
        {section === "automation" && canEdit && configured && <button type="button"
          onClick={() => focusSecretaryComposer({ starter: t("projects.secretary.flowPrompt") })}>
          <AgentEntryMark size={16}/>{t("projects.secretary.workflow")}
        </button>}
        {section === "automation" && <a href="#/flows/mine">{t("projects.panel.studio")}</a>}
        {canEdit && kinds.filter(kind => kind !== "event" && kind !== "calendar").map((kind) => <button type="button" key={kind} disabled={busy} onClick={() => open(kind)}>
          <LinkIcon size={16} aria-hidden/>{t(`projects.panel.add.${kind}`)}
        </button>)}
        {section !== "review" && <button type="button" disabled={busy} aria-label={t("projects.panel.refresh")}
          onClick={() => { setFailure(""); setAttempt((value) => value + 1); }}><RefreshCw size={16} aria-hidden/>{t("projects.panel.refresh")}</button>}
      </div>
    </div>}
    {!picker && !draft && problem}
    {section !== "progress" && composer}
    {!busy && orphan && <div role="status" className="psect-tools">
      {t("projects.panel.createdOnly")}<a href={orphan.href}>{orphan.title}</a>
      {canEdit && <button type="button" onClick={() => perform(() => link(orphan))}>{t("projects.panel.retry")}</button>}
    </div>}
    {section === "communication" && <ProjectBrief goal={goal}/>}
    {communications.length > 0 && <ul className="psect-list">
      {communications.map(binding => {
        const { resource, anchor } = binding.communication!;
        if (!isProjectCommunication(anchor)) return null;
        const kind = t(`projects.communication.kind.${anchor.kind}`);
        const href = passageAnchorHref(resource, { ...anchor, quote: undefined });
        return <li className="psect-row" key={binding.id}>
          <span>
            {href ? <a href={href}>{kind}</a> : kind}
            <small>{when(binding.addedAt, locale)}</small>
            <p dir="auto">{anchorQuoteOf(anchor)?.exact}</p>
          </span>
          {canEdit && <button type="button" disabled={busy} onClick={() => unlink(binding)}
            aria-label={t("projects.panel.unlinkItem", { title: kind })}>{t("projects.panel.unlink")}</button>}
        </li>;
      })}
    </ul>}
    {section === "review" ? <Review {...props} busy={busy} perform={perform}/> : <>
      {!rows && <LoadingBar label={t("projects.panel.loading")}/>}
      {section === "progress" && month ? <>
        <ProjectSchedule goal={goal} reload={reload} saved={saved} composer={composer}
          editGoal={goal.canManage && goal.state === "active" ? props.editProject : undefined}
          actions={({ newEvent, instant, milestone }) => <>
            <button type="button" disabled={busy} title={t("projects.panel.refresh")} aria-label={t("projects.panel.refresh")}
              onClick={() => { setFailure(""); reload(); }}><RefreshCw size={16} aria-hidden/></button>
            {canEdit && <div className="pt-add">
              <Popover open={more} onOpenChange={setMore} triggerClassName="psect-primary" triggerLabel={t("projects.plan.create")}
                trigger={<><Plus size={16}/>{t("projects.plan.create")}<ChevronDown size={16}/></>}>
                <div className="prj-menu pt-create-menu">
                  <button type="button" disabled={busy} onClick={() => { setMore(false); prepare(""); }}>
                    {t("projects.panel.createTask")}<ListChecks size={16}/>
                  </button>
                  {newEvent && <button type="button" disabled={busy} onClick={() => { setMore(false); newEvent(); }}>
                    {t("projects.plan.createEvent")}<CalendarDays size={16}/>
                  </button>}
                  <button type="button" disabled={busy} onClick={() => { setMore(false); milestone(); }}>
                    {t("projects.plan.createMark")}<Plus size={16}/>
                  </button>
                  {instant && <button type="button" disabled={busy} onClick={() => { setMore(false); instant(); }}>
                    {t("projects.plan.instant")}<Video size={16}/>
                  </button>}
                  <hr/>
                  {(["task", "event"] as const).map(kind => <button key={kind} type="button" disabled={busy}
                    onClick={() => { setMore(false); open(kind); }}>
                    {t(kind === "task" ? "projects.panel.add.task" : "projects.panel.addSchedule")}<LinkIcon size={16} aria-hidden/>
                  </button>)}
                </div>
              </Popover>
            </div>}
          </>}
          create={canEdit && !busy ? (first, last) => prepare("", first, last) : undefined} rows={rows ?? pendingSchedule} month={month} offset={monthOffset} change={setMonthOffset}
          deadline={goal.deadlineAt ? Date.parse(goal.deadlineAt) : undefined}/>
        {rows && <ScheduleSources rows={rows} unlink={canEdit ? unlink : undefined} busy={busy}/>}
      </> : rows && (!rows.length ? !communications.length && <p>{t(`projects.panel.empty.${section}`)}</p>
        : <SourceList rows={rows} unlink={canEdit ? unlink : undefined} busy={busy}/>)}
      {section === "progress" && rows && <ScheduleHistory key={goal.id} goal={goal} rows={rows}/>}
      {section === "reference" && Array.from(references, (id) =>
        <ProjectReferencePlan key={id} referenceId={id} busy={busy} prepare={canEdit ? prepare : undefined} clone={canEdit ? clone : undefined}/>)}
    </>}
    {picker && canEdit && <Modal className="psect-dialog" labelledBy={heading} onClose={() => { if (!busy) open(); }}>
      <div className="psect-header">
        <h2 id={heading}>{schedulePicker ? t("projects.panel.addSchedule") : t(`projects.panel.add.${picker}`)}</h2>
        <button type="button" disabled={busy} aria-label={t("projects.panel.close")} onClick={() => open()}><X size={18} aria-hidden/></button>
      </div>
      {problem}
      {schedulePicker && <>
        <div className="psect-tools">
          {(["event", "calendar"] as const).map(kind => <button key={kind} type="button" disabled={busy}
            className={kind === picker ? "psect-primary" : undefined} aria-pressed={kind === picker}
            onClick={() => open(kind)}>{t(`projects.scope.${kind}`)}</button>)}
        </div>
        <p>{t(picker === "event" ? "projects.scope.eventHelp" : "projects.scope.calendarHelp")}</p>
      </>}
      <PickSource key={picker} kind={picker} goal={goal} busy={busy} offset={offset} select={(item) => perform(() => link(item))}/>
    </Modal>}
  </section>;
}
