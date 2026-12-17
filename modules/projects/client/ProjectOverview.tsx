import { useEffect, useMemo, useState, type ReactNode } from "react";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { displayTimeZone } from "@open-workspace/client-core/localization";
import { Avatar } from "@open-workspace/client-core/PersonAvatar";
import { displayDate, formatWhen, trashedIds, type WorkspaceFile } from "@open-workspace/client-core/model";
import { ChevronRight, Clock3, FolderKanban, CalendarDays, ClipboardList, ListChecks, MessagesSquare, Users } from "@open-workspace/client-core/ui/icons";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import type { GoalWatch, ProjectRecord } from "@open-workspace/core/projects";
import { addDays, calendarDays, epochMilliseconds, instant } from "@open-workspace/intl/time";
import { useApprovalRows } from "./ProjectApprovals";
import { projectRows, scheduledItems, sourceKind, type ProjectRow } from "./project-sources";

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
  const [result] = useApprovalRows(goal);
  const [schedule, setSchedule] = useState<{ rows: ProjectRow[]; now: number; until: number }>();
  useEffect(() => {
    let controller: AbortController;
    function refresh() {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      const now = Date.now();
      const dates = calendarDays(zone, now);
      const until = dates.start(addDays(dates.today, 30));
      const range = { from: instant(dates.start(dates.today)), to: instant(until), timeZone: zone };
      setSchedule(undefined);
      void projectRows(goal, ["task", "calendar", "event", "meeting", "conversation", "reference"], 0, signal, range).then(rows => {
        if (!signal.aborted) setSchedule({ rows, now, until });
      });
    }
    refresh();
    window.addEventListener("focus", refresh);
    return () => { controller.abort(); window.removeEventListener("focus", refresh); };
  }, [goal, zone]);

  const ready = !!schedule && !!result;
  const approvals = result ?? [];
  const { rows, now, until } = schedule ?? { rows: [], now: 0, until: 0 };
  const tasks = rows.flatMap(row => row.kind === "task" && row.item && row.item.status !== "dismissed" ? [row.item] : []);
  const open = tasks.filter(task => task.status !== "done").sort((a, b) => (a.due ?? Infinity) - (b.due ?? Infinity));
  const done = tasks.length - open.length;
  const requests = approvals.flatMap(row => row.request ?? []);
  const pending = requests.filter(row => row.status === "pending");
  const team = goal.participants;
  const owner = team.find(person => person.userId === goal.ownerId);
  const communication = goal.bindings.filter(binding => binding.communication || ["meeting", "conversation"].includes(sourceKind(binding) ?? ""));
  const metrics = [
    { tab: "progress", Icon: ListChecks, label: t("projects.summary.tasks"), value: tasks.length ? done + " / " + tasks.length : 0,
      detail: t("projects.summary.taskCount", { count: open.length }) },
    { tab: "approvals", Icon: ClipboardList, label: t("projects.summary.approvals"), value: pending.length,
      detail: t("projects.summary.approvalCount", { count: requests.filter(row => row.status === "approved").length }) },
    { tab: "communication", Icon: MessagesSquare, label: t("projects.summary.activity"), value: communication.length,
      detail: t("projects.summary.channelCount", { count: rows.filter(row => row.kind === "meeting" && row.item).length }) },
    { tab: "people", Icon: Users, label: t("projects.summary.people"), value: team.length,
      detail: owner?.name ? t("projects.summary.teamOwner", { name: owner.name }) : t("projects.nav.people") },
  ] as const;
  const date = (ms: number, allDay?: boolean) => displayDate(ms, locale, allDay
    ? { month: "short", day: "numeric" } : { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const events = scheduledItems(rows).filter(item => item.kind !== "task" && (item.end ?? item.start!) >= now && item.start! < until);
  const rooms = rows.flatMap(row => row.kind === "conversation" && row.item ? [row.item] : []);
  const references = rows.flatMap(row => row.kind === "reference" && row.item ? [row.item] : []);
  const notices = watches.filter(watch => watch.status === "triggered");
  const actions = [
    ...requests.filter(row => row.status === "returned").map(row => ({
      title: row.title, status: t("projects.approval.state.returned"), href: "#/approvals/" + encodeURIComponent(row.id),
      urgent: true, Icon: ClipboardList,
    })),
    ...open.map(task => ({
      title: task.title, href: task.href, urgent: task.due !== undefined && task.due < now, Icon: ListChecks,
      status: task.due === undefined ? t("projects.summary.openTask")
        : (task.due < now ? t("projects.summary.overdue") + " · " : "") + date(task.due, task.allDay),
    })),
    ...pending.map(row => ({
      title: row.title, status: t("projects.approval.state.pending"), href: "#/approvals/" + encodeURIComponent(row.id),
      urgent: false, Icon: ClipboardList,
    })),
  ];
  const [first, ...rest] = actions;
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
  return <div className="po-summary">
    <div className="prj-metrics">
      {metrics.map(({ tab, Icon, label, value, detail }) =>
        <button key={tab} type="button" onClick={() => select(tab)} className="prj-metric" title={detail}>
          <span className="po-icon"><Icon size={18} aria-hidden/></span>
          <span className="po-stat"><span>{label}</span><strong>{value}</strong></span>
          {tab === "progress" && tasks.length > 0 && <progress aria-label={label} value={done} max={tasks.length}/>}
        </button>)}
    </div>
    {!ready ? <p role="status" className="prj-muted">{t("projects.summary.loading")}</p>
      : (approvals.some(row => !row.request) || rows.some(row => !row.item)) &&
        <p role="status" className="prj-muted">{t("projects.summary.unavailable")}</p>}
    <div className="po-layout">
      <div className="po-main">
        {!!goal.openFindingsCount && checks}
        <section className="po-card">
          <div className="po-heading">
            <h2>{t("projects.summary.action")}</h2>
            <button type="button" onClick={() => select("progress")}>{t("projects.summary.allTasks")}<ChevronRight size={16}/></button>
          </div>
          {notices.slice(0, 2).map(item => <button type="button" className="po-line" key={item.id} onClick={() => {
            document.getElementById("project-reminders")?.focus();
          }}><span className="po-icon"><Clock3 size={18}/></span><bdi>{item.conditionSummary}</bdi><small>{t("projects.summary.reminder")}</small></button>)}
          {first && <a href={first.href} className="po-focus">
            <div><span><first.Icon size={18}/>{t("projects.summary.next")}</span>
              <small className={first.urgent ? "po-urgent" : ""}>{first.status}</small>
            </div>
            <strong>{first.title}<ChevronRight size={20}/></strong>
          </a>}
          {rest.slice(0, 3).map(({ title, href, status, urgent, Icon }) => <a key={href} className="po-line" href={href}>
            <span className="po-icon"><Icon size={18}/></span><bdi>{title}</bdi><small className={urgent ? "po-urgent" : ""}>{status}</small>
          </a>)}
          {ready && !notices.length && !actions.length && <p>{t("projects.summary.noAction")}</p>}
          {events.length > 0 && <div className="po-appointment">
            <h3>{t("projects.summary.schedule")}</h3>
            {events.slice(0, 3).map(item => <a key={item.href} className="po-line" href={item.href}>
              <span className="po-icon"><CalendarDays size={18}/></span><bdi>{item.title}</bdi><small>{date(item.start!, item.allDay)}</small>
            </a>)}
          </div>}
        </section>
        {materials}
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
        <section className="po-card">
          <div className="po-heading">
            <h2>{t("projects.summary.people")}</h2>
            <button type="button" onClick={() => select("people")}>{t("projects.summary.roles")}<ChevronRight size={16}/></button>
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
          {rooms.slice(0, 3).map(item => <a key={item.href} className="po-line" href={item.href}>
            <span className="po-icon"><MessagesSquare size={16}/></span><span className="po-copy"><bdi>{item.title}</bdi>
              <small>{t("projects.panel.kind.conversation")}</small></span><ChevronRight size={16}/>
          </a>)}
          <button type="button" className="po-line" onClick={() => select("communication")}>
            <span className="po-icon"><MessagesSquare size={18}/></span><span className="po-copy">
              <bdi>{t("projects.nav.communication")}</bdi><small>{t("projects.summary.channelCount", { count: rows.filter(row => row.kind === "meeting" && row.item).length })}</small>
            </span><ChevronRight size={16}/>
          </button>
          <button type="button" className="po-line" onClick={() => select("progress")}>
            <span className="po-icon"><CalendarDays size={18}/></span><span className="po-copy"><bdi>{t("projects.summary.manageSchedule")}</bdi>
              <small>{events.length ? t("projects.summary.eventCount", { count: events.length }) : t("projects.summary.noSchedule")}</small>
            </span><ChevronRight size={16}/>
          </button>
          <button type="button" className="po-line" onClick={() => select("approvals")}>
            <span className="po-icon"><ClipboardList size={18}/></span><span className="po-copy"><bdi>{t("projects.nav.approvals")}</bdi>
              <small>{t("projects.summary.approvalCount", { count: requests.filter(row => row.status === "approved").length })}</small>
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
