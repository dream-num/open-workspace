import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayNumber, displayTimeZone } from "@open-workspace/client-core/localization";
import { Avatar } from "@open-workspace/client-core/PersonAvatar";
import { displayDate, formatWhen, trashedIds, type WorkspaceFile } from "@open-workspace/client-core/model";
import { ChevronRight, Clock3, FolderKanban, CalendarDays, ClipboardList, ListChecks, MessagesSquare, Users } from "@open-workspace/client-core/ui/icons";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import type { GoalWatch, ProjectRecord } from "@open-workspace/core/projects";
import { addDays, calendarDays, epochMilliseconds, instant } from "@open-workspace/intl/time";
import { ProjectChat } from "./ProjectChat";
import { available } from "./project-groups";
import { useApprovalRows } from "./ProjectApprovals";
import { projectRows, scheduledItems, sourceKind, type ProjectRow } from "./project-sources";

const taskStates = ["done", "pending", "late"] as const;

type Destination = "progress" | "approvals" | "people" | "communication";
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
    ? [[row.item.id, row.item] as const] : [])).values()];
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
    if (!loaded) return t("projects.loading");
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
  const ordered = owner ? [owner, ...team.filter(person => person !== owner)] : team;
  const badge = (person: typeof team[number]) => person.name || person.email || t(`workspace.project.role.${person.role}`);
  const visibleTasks = filter ? groups[filter] : open.filter(task => task.href !== first?.href || goal.openFindingsCount);
  return <div className="po-summary">
    {!ready ? <p role="status" className="prj-muted">{t("projects.summary.loading")}</p>
      : (approvals.some(row => !row.request) || rows.some(row => !row.item)) &&
        <p role="status" className="prj-muted">{t("projects.summary.unavailable")}</p>}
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
          {!result && <p className="prj-muted">{t("projects.loading")}</p>}
          {result && !requests.length && <p className="prj-muted">{t(approvals.length ? "projects.panel.unavailable" : "projects.summary.noRequests")}</p>}
          {!!requests.length && <small>{t("projects.summary.approvals")} · {displayNumber(pending.length)} · {t("projects.summary.approvalCount", { count: requests.filter(row => row.status === "approved").length })}</small>}
          {requests.slice(0, 4).map(request => <a key={request.id} className="po-line" href={"#/approvals/" + encodeURIComponent(request.id)}>
            <span className="po-icon"><ClipboardList size={16}/></span>
            <span className="po-copy"><bdi>{request.title}</bdi><small>{request.requesterName} · {formatWhen(request.updatedAt, locale)}</small></span>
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
              <Avatar user={{ id: change.author, name }} size={22}/>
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
          {ordered.slice(0, 4).map(person => <button type="button" key={person.userId} className="po-line" onClick={() => select("people")}>
            <Avatar user={{ id: person.userId, name: badge(person), email: person.email }} size={34}/>
            <span className="po-copy"><bdi>{badge(person)}</bdi>
              <small>{[t(`workspace.project.role.${person.role}`), person.responsibility].filter(Boolean).join(" · ")}</small>
            </span>
          </button>)}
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
