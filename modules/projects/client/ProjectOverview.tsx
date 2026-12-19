import { useEffect, useMemo, useState, type ReactNode } from "react";
import { sessionScope, useSession } from "@open-workspace/client-core/account";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayNumber, displayTimeZone } from "@open-workspace/client-core/localization";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { displayDate, formatWhen, trashedIds, type WorkspaceFile } from "@open-workspace/client-core/model";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { ChevronRight, Clock3, FolderKanban, CalendarDays, ClipboardList, ListChecks, MessagesSquare, Users } from "@open-workspace/client-core/ui/icons";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import type { GoalWatch, ProjectRecord, ProjectSignal } from "@open-workspace/core/projects";
import { addDays, calendarDays, epochMilliseconds, instant } from "@open-workspace/intl/time";
import { PlanSummary } from "./ProjectPlan";
import { ProjectBrief } from "./ProjectBrief";
import { ProjectChat } from "./ProjectChat";
import { available } from "./project-groups";
import { useApprovalRows } from "./ProjectApprovals";
import { projectRows, scheduledItems, sourceKind, type ProjectRow } from "./project-sources";

const taskStates = ["done", "pending", "late"] as const;

type Destination = "graph" | "progress" | "approvals" | "people" | "communication";
interface Props {
  goal: ProjectRecord;
  watches: GoalWatch[];
  files: WorkspaceFile[];
  materials: ReactNode;
  checks: ReactNode;
  children: ReactNode;
  select(tab: Destination): void;
}

export function ProjectOverview({ goal, watches, files, select, materials, checks, children }: Props) {
  const t = useT();
  const locale = useLocale();
  const zone = displayTimeZone();
  // Remember a time, never the source text, member names, or the computed recap.
  const visitKey = "project-viewed:" + sessionScope(useSession()) + "." + goal.id;
  const [previous] = useState(() => {
    try { return Number(localStorage.getItem(visitKey)) || 0; } catch { return 0; }
  });
  const [filter, setFilter] = useState<typeof taskStates[number]>();
  const chat = available("chat");
  const [result] = useApprovalRows(goal);
  const [schedule, setSchedule] = useState<{ rows: ProjectRow[]; now: number; until: number }>();
  useEffect(() => {
    let controller: AbortController;
    let timer: number | undefined;
    function refresh() {
      window.clearTimeout(timer);
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      const now = Date.now();
      const dates = calendarDays(zone, now);
      const until = dates.start(addDays(dates.today, 30));
      const range = { from: instant(dates.start(dates.today)), to: instant(until), timeZone: zone };

      void projectRows(goal, ["task", "calendar", "event", "meeting", "conversation", "reference"], 0, signal, range).then(rows => {
        if (signal.aborted) return;
        setSchedule({ rows, now, until });
        let next = dates.start(addDays(dates.today, 1));
        for (const { item } of rows) {
          if (item?.kind === "task" && item.status === "open" && item.due !== undefined && item.due >= now) next = Math.min(next, item.due);
        }
        timer = window.setTimeout(refresh, next - Date.now() + 50);
      });
    }
    setSchedule(undefined);
    refresh();
    window.addEventListener("focus", refresh);
    return () => { window.clearTimeout(timer); controller.abort(); window.removeEventListener("focus", refresh); };
  }, [goal, zone]);

  const ready = !!schedule && !!result;
  const approvals = result ?? [];
  const { rows, now, until } = schedule ?? { rows: [], now: 0, until: 0 };
  const tasks = [...new Map(rows.flatMap(row => row.kind === "task" && row.item && row.item.status !== "dismissed"
    ? [[row.item.id, row.item] as const] : [])).values()].map(item =>
    item.status === "open" && item.due !== undefined ? { ...item, overdue: item.due < now } : item);
  const open = tasks.filter(task => task.status !== "done").sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity));
  const groups = {
    done: tasks.filter(item => item.status === "done"),
    pending: open.filter(item => !item.overdue),
    late: open.filter(item => item.overdue),
  };
  const requests = [...new Map(approvals.flatMap(row => row.request ? [[row.request.id, row.request] as const] : [])).values()];
  const pending = requests.filter(row => row.status === "pending");
  const team = goal.participants;
  const owner = team.find(person => person.userId === goal.ownerId);
  const communication = goal.bindings.filter(binding => binding.communication || ["meeting", "conversation"].includes(sourceKind(binding) ?? ""));
  const date = (ms: number, allDay?: boolean) => displayDate(ms, locale, allDay
    ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const events = scheduledItems(rows).filter(item => item.kind !== "task" && (item.end ?? item.start!) >= now && item.start! < until);
  const rooms = rows.flatMap(row => row.kind === "conversation" && row.item ? [row.item] : []);
  const references = rows.flatMap(row => row.kind === "reference" && row.item ? [row.item] : []);
  const notices = watches.filter(watch => watch.status === "triggered");
  const room = rooms.find(row => row.space);
  const restrictedChat = rows.some(row => row.kind === "conversation" && !row.item);
  const meetingRows = rows.filter(row => row.kind === "meeting");
  const scheduleUnavailable = rows.some(row => ["meeting", "event", "calendar"].includes(row.kind) && !row.item);
  const summary = (loaded: boolean, unavailable: boolean, value: string) => {
    if (!loaded) return <LoadingBar label={t("projects.loading")}/>;
    if (unavailable) return t("projects.panel.unavailable");
    return value;
  };
  const returned = requests.find(item => item.status === "returned");
  const nextRequest = returned ?? (!open.length ? pending[0] : undefined);
  const first = nextRequest ? {
    title: nextRequest.title, href: "#/approvals/" + encodeURIComponent(nextRequest.id),
    status: t(`projects.approval.state.${nextRequest.status}`), note: nextRequest.requesterName,
    urgent: !!returned, Icon: ClipboardList,
  } : open.length ? {
    title: open[0].title, href: open[0].href, urgent: open[0].overdue, Icon: ListChecks, note: open[0].notes,
    status: open[0].due === undefined ? t("projects.summary.openTask")
      : (open[0].overdue ? t("projects.summary.overdue") + " · " : "") + date(open[0].due, open[0].allDay),
  } : undefined;
  const linkedFiles = useMemo(() => {
    const ids = new Set(goal.bindings.filter(binding => [FILE_RESOURCE, "file"].includes(binding.resource.type))
      .map(binding => binding.resource.id));
    if (!ids.size) return new Map<string, string>();
    const trash = trashedIds(files);
    return new Map(files.filter(file => ids.has(file.id) && !trash.has(file.id)).map(file => [file.id, file.name]));
  }, [files, goal.bindings]);
  // Resolve titles from readable sources. A retained binding alone does not authorize a preview.
  const titles = new Map(rows.map(row => [row.binding.id, row.item?.title]));
  const changes = goal.bindings.flatMap(binding => {
    const title = [FILE_RESOURCE, "file"].includes(binding.resource.type)
      ? linkedFiles.get(binding.resource.id) : titles.get(binding.id);
    return title ? [{ id: binding.id, title, author: binding.addedBy, at: binding.addedAt }] : [];
  }).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 3);
  useEffect(() => {
    if (!ready || !now) return;
    try { localStorage.setItem(visitKey, String(now)); } catch { /* The overview works without local storage. */ }
  }, [visitKey, ready, now]);
  const byBinding = new Map(rows.map(row => [row.binding.id, row.item]));
  const approvalById = new Map(approvals.map(row => [row.binding.id, row.request]));
  const updates = new Map<string, { title: string; href: string; at: number; linked: boolean }>();
  for (const binding of goal.bindings) {
    const item = byBinding.get(binding.id);
    const request = approvalById.get(binding.id);
    const file = linkedFiles.has(binding.resource.id) ? files.find(f => f.id === binding.resource.id) : undefined;
    const title = file?.name ?? item?.title ?? request?.title;
    if (!title || item && !["task", "reference"].includes(item.kind)) continue;
    const changed = request?.updatedAt ?? file?.modifiedAt ?? (item?.updatedAt ? Date.parse(item.updatedAt) : 0);
    const at = Math.max(Date.parse(binding.addedAt), changed || 0);
    const href = item?.href ?? (request ? "#/approvals/" + encodeURIComponent(request.id)
      : "#/projects/p/" + encodeURIComponent(goal.id) + "?material=" + encodeURIComponent(binding.id));
    const key = JSON.stringify([binding.resource.type, binding.resource.id, binding.pinnedRevision]);
    if (at > (updates.get(key)?.at ?? 0)) updates.set(key, { title, href, at, linked: !changed || changed <= Date.parse(binding.addedAt) });
  }
  const recent = [...updates.values()].sort((a, b) => b.at - a.at);
  const completed = new Set(groups.done.map(item => item.href));
  const facts: ProjectSignal[] = recent.filter(item =>
    !item.href.startsWith("#/tasks/item/") || completed.has(item.href)).slice(0, 3).map(item => ({
    ...item, kind: "progress", text: t(completed.has(item.href) ? "projects.brief.done" : item.linked ? "projects.brief.linked" : "projects.context.updated", { title: item.title }),
    author: previous && item.at > previous ? t("projects.context.since") : undefined,
  }));
  for (const item of open) {
    if (item.due === undefined || (!item.overdue && (item.end ?? 0) <= item.due + 1)) continue;
    facts.push({ kind: "risk", href: item.href, at: item.due, text: t(item.overdue ? "projects.brief.late" : "projects.brief.delayed", { title: item.title }) });
    if (facts.length >= 6) break;
  }
  if (goal.state === "active" && goal.plan && ready) {
    const days = calendarDays(displayTimeZone(), now);
    const href = "#/projects/p/" + encodeURIComponent(goal.id) + "?section=progress";
    const index = new Map(tasks.map(item => [item.id, item]));
    for (const mark of goal.plan.milestones) {
      if (mark.done || mark.date >= days.today) continue;
      facts.unshift({ kind: "risk", href, at: days.end(mark.date), text: t("projects.plan.missed", { title: mark.title }) });
      break;
    }
    for (const edge of goal.plan.dependencies) {
      const before = index.get(edge.before), after = index.get(edge.after);
      if (!before || !after || before.status === "done" || after.status === "done" || !after.start) continue;
      if ((before.end ?? before.start ?? 0) <= after.start) continue;
      facts.unshift({ kind: "risk", href, at: after.start, text: t("projects.plan.violation", { before: before.title, after: after.title }) });
      break;
    }
  }
  if (returned) facts.unshift({ kind: "risk", href: "#/approvals/" + encodeURIComponent(returned.id), at: returned.updatedAt,
    text: t("projects.brief.returned", { title: returned.title }) });
  if (goal.state === "active" && goal.deadlineAt && Date.parse(goal.deadlineAt) < now)
    facts.unshift({ kind: "risk", href: "#/projects/p/" + encodeURIComponent(goal.id) + "?section=progress",
      at: Date.parse(goal.deadlineAt), text: t("projects.brief.deadline") });
  const ordered = owner ? [owner, ...team.filter(person => person !== owner)] : team;
  const badge = (person: typeof team[number]) => person.name || person.email || t(`workspace.project.role.${person.role}`);
  const visibleTasks = filter ? groups[filter] : open.filter(task => task.href !== first?.href || goal.openFindingsCount);
  return <div className="po-summary">
    <ProjectBrief goal={goal} facts={facts} pending={!ready}/>
    {!ready ? <LoadingBar label={t("projects.summary.loading")}/>
      : (approvals.some(row => !row.request) || rows.some(row => !row.item)) &&
        <p role="status" className="prj-muted">{t("projects.summary.unavailable")}</p>}
    <PlanSummary goal={goal}/>
    <div className="po-layout">
      <div className="po-lead">
        {!!goal.openFindingsCount && <div className="po-priority">{checks}</div>}
        {ready && !goal.openFindingsCount && <section className="po-focus">
          {first ? <a href={first.href}>
            <div><span><first.Icon size={18}/>{t("projects.summary.next")}</span>
              <small className={first.urgent ? "po-urgent" : ""}>{first.status}</small>
            </div>
            <strong>{first.title}<ChevronRight size={20}/></strong>
            {first.note && <p>{first.note}</p>}
          </a> : <><span><ListChecks size={18}/>{t("projects.summary.action")}</span>
            <strong>{rows.some(row => row.kind === "task" && !row.item) || approvals.some(row => !row.request)
              ? t("projects.panel.unavailable") : t("projects.summary.noAction")}</strong></>}
          <div className="po-shortcuts">
            <button type="button" onClick={() => select("progress")}><CalendarDays size={16}/>
              {goal.canEdit && goal.state === "active" && !tasks.length ? t("projects.summary.start") : t("projects.summary.allTasks")}</button>
            <button type="button" onClick={() => select("communication")}><MessagesSquare size={16}/>{t("projects.summary.activity")}</button>
          </div>
        </section>}
      </div>
      <section className="po-tasks" aria-label={t("projects.summary.tasks")}>
        <div className="po-heading">
          <h2 title={t("projects.summary.liveTasks")}>{t("projects.summary.tasks")}</h2>
          <button type="button" onClick={() => select("progress")}>{t("projects.summary.manage")}<ChevronRight size={16}/></button>
        </div>
        {rows.some(row => row.kind === "task" && !row.item) && <p role="status">{t("projects.panel.unavailable")}</p>}
        {schedule && (tasks.length > 0 || !rows.some(row => row.kind === "task")) && <div className="po-counts">
          {taskStates.map(key => <button type="button" key={key} data-state={key} aria-pressed={filter === key}
            disabled={!groups[key].length && filter !== key} onClick={() => setFilter(filter === key ? undefined : key)}>
            <strong>{displayNumber(groups[key].length)}</strong>{t(`projects.summary.${key}`)}
          </button>)}
        </div>}
        {!!tasks.length && <div className="po-bands" aria-hidden>
          {taskStates.map(key => groups[key].length > 0 &&
            <i key={key} data-state={key} style={{ flexGrow: groups[key].length }}/>)}
        </div>}
        {!!tasks.length && <small title={t("projects.summary.liveTasks")}>{t("projects.summary.taskCount", { count: open.length })}</small>}
        <div className="po-task-list">{visibleTasks.map(task =>
          <a key={task.id} className="po-line" href={task.href}>
            <ListChecks size={16}/><bdi>{task.title}</bdi><small className={task.overdue ? "po-urgent" : ""}>
              {task.due !== undefined && date(task.due, task.allDay)}</small>
          </a>)}</div>
      </section>
      <div className="po-main">
        {materials}
        <section className="po-approvals">
          <div className="po-heading">
            <h2>{t("projects.summary.approvalProgress")}</h2>
            <button type="button" onClick={() => select("approvals")}>{t("projects.summary.openApprovals")}<ChevronRight size={16}/></button>
          </div>
          {!result && <LoadingBar label={t("projects.loading")}/>}
          {result && !requests.length && <p className="prj-muted">{t(approvals.length ? "projects.panel.unavailable" : "projects.summary.noRequests")}</p>}
          {!!requests.length && <small>{t("projects.summary.approvals")} · {displayNumber(pending.length)} · {t("projects.summary.approvalCount", { count: requests.filter(row => row.status === "approved").length })}</small>}
          {requests.slice(0, 4).map(request => <a key={request.id} className="po-line" href={"#/approvals/" + encodeURIComponent(request.id)}>
            <span className="po-icon"><ClipboardList size={16}/></span>
            <span className="po-copy"><bdi>{request.title}</bdi><small><PersonChip id={request.requesterId} name={request.requesterName} size={22}/> · {formatWhen(request.updatedAt, locale)}</small></span>
            <small className="po-status" data-status={request.status}>{t(`projects.approval.state.${request.status}`)}</small>
          </a>)}
        </section>
        {(notices.length > 0 || events.length > 0) && <section className="po-card">
          {notices.slice(0, 2).map(item => <button type="button" className="po-line" key={item.id} onClick={() => {
            document.getElementById("project-reminders")?.focus();
          }}><span className="po-icon"><Clock3 size={18}/></span><bdi>{item.conditionSummary}</bdi><small>{t("projects.summary.reminder")}</small></button>)}
          {events.length > 0 && <div className="po-appointment">
            <h3>{t("projects.summary.schedule")}</h3>
            {events.slice(0, 3).map(item => <a key={item.href} className="po-line" href={item.href}>
              <span className="po-icon"><CalendarDays size={18}/></span><bdi>{item.title}</bdi><small>{date(item.start!, item.allDay)}</small>
            </a>)}
          </div>}
        </section>}
        {!goal.openFindingsCount && checks}
        {!!changes.length && <section className="po-card">
          <div className="po-heading"><h2>{t("projects.summary.recent")}</h2></div>
          {changes.map(change => {
            const participant = team.find(person => person.userId === change.author);
            const name = participant ? badge(participant) : t("projects.summary.member");
            return <div className="po-line" key={change.id}>
              <PersonChip id={change.author} name={name} size={22} className="prj-avatar"/>
              <bdi>{t("projects.summary.linked", { name, title: change.title })}</bdi>
              <small>{formatWhen(epochMilliseconds(change.at), locale)}</small>
            </div>;
          })}
        </section>}
      </div>
      <aside className="po-side">
        {chat && schedule && <ProjectChat key={goal.id + "/" + room?.id} room={room} workspace={goal.workspaceId}
          active={goal.state === "active"} restricted={restrictedChat}
          manage={goal.canEdit && goal.state === "active" ? () => select("communication") : undefined}/>}

        <section className="po-card">
          <div className="po-heading">
            <h2>{t("projects.summary.people")} · {displayNumber(team.length)}</h2>
            <button type="button" title={owner?.name ? t("projects.summary.teamOwner", { name: owner.name }) : undefined}
              onClick={() => select("people")}><Users size={16}/>{t("projects.summary.roles")}<ChevronRight size={16}/></button>
          </div>
          {ordered.slice(0, 4).map(person => <div key={person.userId} className="po-line">
            <PersonChip id={person.userId} name={badge(person)} size={32}/>
            <small>{[t(`workspace.project.role.${person.role}`), person.responsibility].filter(Boolean).join(" · ")}</small>
          </div>)}
        </section>
        <section className="po-card">
          <div className="po-heading"><h2>{t("projects.summary.space")}</h2></div>
          {rooms.filter(item => !chat || item !== room).slice(0, 3).map(item => <a key={item.href} className="po-line" href={item.href}>
            <span className="po-icon"><MessagesSquare size={16}/></span><span className="po-copy"><bdi>{item.title}</bdi>
              <small>{t("projects.panel.kind.conversation")}</small></span><ChevronRight size={16}/>
          </a>)}
          <button type="button" className="po-line" onClick={() => select("communication")}>
            <span className="po-icon"><MessagesSquare size={18}/></span><span className="po-copy">
              <bdi>{t("projects.summary.activity")} · {displayNumber(communication.length)}</bdi>
              <small>{summary(!!schedule, meetingRows.some(row => !row.item), t("projects.summary.channelCount", { count: meetingRows.length }))}</small>
            </span><ChevronRight size={16}/>
          </button>
          <button type="button" className="po-line" onClick={() => select("progress")}>
            <span className="po-icon"><CalendarDays size={18}/></span><span className="po-copy"><bdi>{t("projects.summary.manageSchedule")}</bdi>
              <small>{summary(!!schedule, scheduleUnavailable, events.length ? t("projects.summary.eventCount", { count: events.length }) : t("projects.summary.noSchedule"))}</small>
            </span><ChevronRight size={16}/>
          </button>
          <button type="button" className="po-line" onClick={() => select("approvals")}>
            <span className="po-icon"><ClipboardList size={18}/></span><span className="po-copy"><bdi>{t("projects.nav.approvals")}</bdi>
              <small>{summary(!!result, approvals.some(row => !row.request), t("projects.summary.approvalCount", { count: requests.filter(row => row.status === "approved").length }))}</small>
            </span><ChevronRight size={16}/>
          </button>
        </section>
        {!!references.length && <section className="po-card">
          <div className="po-heading"><h2>{t("projects.nav.reference")}</h2></div>
          {references.map(item => <a key={item.id} href={item.href} className="po-line">
            <span className="po-icon"><FolderKanban size={18}/></span><bdi>{item.title}</bdi><ChevronRight size={16}/>
          </a>)}
        </section>}
        {children}
      </aside>
    </div>
  </div>;
}
