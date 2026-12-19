import { Suspense, useMemo, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { appById, type ScheduleSurfaceProps } from "@open-workspace/client-core/apps";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { displayTimeZone } from "@open-workspace/client-core/localization";
import { errorText } from "@open-workspace/client-core/shell";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { Video } from "@open-workspace/client-core/ui/icons";
import { DISCUSSION_EVENT, DISCUSSION_ROOM, type ProjectRecord, type TaskDiscussion } from "@open-workspace/core/projects";
import { calendarDays, createTimeService, epochMilliseconds, instant } from "@open-workspace/intl/time";
import { orderDiscussions } from "./task-schedule";
import { projectApi } from "./project-api";
import { openProjectRoom, readSource, sourceBinding, type ProjectItem } from "./project-sources";

export const hasRoom = (item: ProjectItem) => item.meeting || item.attachments?.some(link => link.type === DISCUSSION_ROOM);
type Request = NonNullable<ScheduleSurfaceProps["request"]> & { date: string; task?: ProjectItem };
type Person = ScheduleSurfaceProps["people"][number];

async function discuss(project: string, link: TaskDiscussion) {
  // Creating the room or event may itself have advanced the project version.
  const current = await projectApi.getGoal(project);
  const plan = current.plan ?? { milestones: [], dependencies: [] };
  const discussions = plan.discussions ?? [];
  if (discussions.some(entry => entry.taskId === link.taskId && entry.type === link.type && entry.id === link.id)) return;
  await projectApi.updateGoal({ projectId: project, expectedVersion: current.version, plan: { ...plan, discussions: [...discussions, link] } });
}

function InstantRoom({ goal, task, people, close }: {
  goal: ProjectRecord; task?: ProjectItem; people: Person[]; close(): void;
}) {
  const t = useT();
  const [title, setTitle] = useState((task?.title || goal.title).slice(0, 200));
  const [invitees, setInvitees] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [room, setRoom] = useState<ProjectItem>();
  const [error, setError] = useState("");
  async function start() {
    if (busy || !title.trim()) return;
    setBusy(true);
    let created = room;
    try {
      if (!created) {
        created = await openProjectRoom(title.trim(), invitees);
        setRoom(created);
        await projectApi.bindResource({ projectId: goal.id, ...sourceBinding(goal.workspaceId, "meeting", created.id) });
      }
      if (task) await discuss(goal.id, { taskId: task.id, type: DISCUSSION_ROOM, id: created.id });
      location.hash = created.href;
    } catch (reason) {
      setError((created ? t("projects.plan.linkProblem") + " " : "") + errorText(reason));
    } finally { setBusy(false); }
  }
  return <Dialog className="psect-dialog pt-composer" title={t("projects.plan.instant")} onClose={() => { if (!busy) close(); }}>
    <form className="psect-stack" onSubmit={event => { event.preventDefault(); void start(); }}>
      <fieldset className="pt-fields" disabled={busy || !!room}>
        <label>{t("projects.plan.subject")}<input autoFocus value={title} required maxLength={200} onChange={event => setTitle(event.target.value)}/></label>
        {!!people.length && <>
          <div className="psect-header">
            <strong>{t("projects.plan.invite")}</strong>
            <button className="text-button" type="button" disabled={invitees.length === people.length}
              onClick={() => setInvitees(people.map(person => person.id))}>{t("projects.plan.inviteAll", { count: people.length })}</button>
          </div>
          <div className="pt-invitees">{people.map(({ id, name }) =>
            <div key={id}>
              <PersonChip id={id} name={name} size={28}/>
              <Checkbox aria-label={name} checked={invitees.includes(id)} onChange={event =>
                setInvitees(event.target.checked ? [...invitees, id] : invitees.filter(key => key !== id))}/>
            </div>)}</div>
        </>}
        <p>{t("projects.plan.roomHelp")}</p>
      </fieldset>
      {error && <p role="alert" className="pp-alert">{error}</p>}
      <div className="dialog-actions">
        {room && error ? <a href={room.href}>{t("projects.plan.roomReady")}</a> :
          <button type="submit" className="psect-primary" disabled={busy || !title.trim()}><Video size={18}/>
            {invitees.length ? t("projects.plan.roomInvite", { count: invitees.length }) : t("projects.plan.startRoom")}
          </button>}
      </div>
    </form>
  </Dialog>;
}

export function useScheduleSurface(goal: ProjectRecord, tasks: ProjectItem[], visible: boolean, date: string,
  reload: () => void, openTask: (item: ProjectItem) => void) {
  const t = useT();
  const session = useSession();
  const [activeDate, setActiveDate] = useState<string>();
  const [request, setRequest] = useState<Request>();
  const [room, setRoom] = useState<{ task?: ProjectItem }>();
  const [problem, setProblem] = useState("");
  const me = session?.principal?.user.id;
  const zone = displayTimeZone();
  const Calendar = !session?.servicesOff?.includes("calendar") && appById("calendar")?.Schedule;
  const writable = !!goal.canEdit && goal.state === "active";
  const people = useMemo(() => {
    const members = new Map(goal.participants.map(person => [person.userId, person.name || person.email || person.userId]));
    if (!members.has(goal.ownerId)) members.set(goal.ownerId, goal.ownerId);
    members.delete(me ?? "");
    return [...members].map(([id, name]) => ({ id, name }));
  }, [goal, me]);
  const sources = useMemo(() => {
    const ofType = (type: string) => new Set(goal.bindings.filter(row => row.resource.type === type).map(row => row.resource.id));
    return { itemIds: ofType("todos.item"), eventIds: ofType(DISCUSSION_EVENT), calendarIds: ofType("calendar.calendar"),
      featured: new Set(goal.plan?.featuredEvents) };
  }, [goal]);
  const local = (value?: number) => value === undefined ? date : createTimeService().toLocal(instant(value), zone).slice(0, 10);
  const create = (task?: ProjectItem) => {
    const today = calendarDays(zone).today;
    const first = visible && !task && activeDate ? activeDate : local(task?.start);
    setRequest({ kind: "create", title: task?.title ?? "", meeting: !!task, task, date: first < today ? today : first });
  };
  function related(task: ProjectItem, items: ProjectItem[]): ProjectItem[] {
    const links = goal.plan?.discussions?.filter(link => link.taskId === task.id) ?? [];
    const events = new Set(links.filter(link => link.type === DISCUSSION_EVENT).map(link => link.id));
    const meetings = new Set(links.filter(link => link.type === DISCUSSION_ROOM).map(link => link.id));
    const rooms: ProjectItem[] = goal.bindings.flatMap(row => row.resource.type === DISCUSSION_ROOM && meetings.has(row.resource.id)
      ? [{ id: row.resource.id, kind: "meeting", title: row.title || task.title, href: "", start: Date.parse(row.addedAt) }] : []);
    const scheduled = items.filter(item => item.kind === "event" && events.has(item.id));
    return orderDiscussions([...scheduled, ...rooms], epochMilliseconds(createTimeService().now()));
  }
  function open(item: ProjectItem) {
    if (item.kind === "task") openTask(item);
    else if (item.kind === "meeting") {
      void readSource(item.kind, item.id).then(room => { if (room) location.hash = room.href; }, reason => setProblem(errorText(reason)));
    } else if (item.kind === "event" && Calendar && goal.scheduleId) {
      setRequest({ kind: "open", event: item.id, occurrence: item.occurrence, date: local(item.start) });
    } else location.hash = item.href;
  }
  async function changed(id?: string) {
    setRequest(undefined);
    try {
      if (id && request?.task) await discuss(goal.id, { taskId: request.task.id, type: DISCUSSION_EVENT, id });
    } catch (reason) { setProblem(t("projects.plan.linkProblem") + " " + errorText(reason)); }
    finally { reload(); }
  }
  async function toggleFeatured(id: string) {
    const featured = new Set(sources.featured);
    if (featured.has(id)) featured.delete(id);
    else featured.add(id);
    try {
      const plan = goal.plan ?? { milestones: [], dependencies: [] };
      await projectApi.updateGoal({ projectId: goal.id, expectedVersion: goal.version, plan: { ...plan, featuredEvents: [...featured] } });
      setRequest(undefined);
      reload();
    } catch (reason) { setProblem(errorText(reason)); setRequest(undefined); }
  }
  function calendar(request?: Request) {
    if (!Calendar || !goal.scheduleId) return null;
    return <Suspense fallback={<LoadingBar label={t("projects.panel.loading")}/>}>
      <div className="pt-native">
        <Calendar scope={goal.scheduleId} date={request?.date ?? date} writable={writable}
          people={people} request={request} {...sources} onDateChange={request ? undefined : setActiveDate}
          toggleFeatured={writable ? toggleFeatured : undefined}
          openItem={id => {
            const item = tasks.find(row => row.kind === "task" && row.id === id);
            if (item) openTask(item);
            else location.hash = "#/tasks/item/" + encodeURIComponent(id);
          }}
          onChanged={changed} onClose={() => setRequest(undefined)}/>
      </div>
    </Suspense>;
  }
  return {
    open, related, create: Calendar && goal.scheduleId ? create : undefined, start: (task?: ProjectItem) => setRoom({ task }),
    surface: <>
      {problem && <p className="pp-alert" role="alert">{problem} <button type="button" onClick={() => setProblem("")}>{t("projects.panel.close")}</button></p>}
      {room && <InstantRoom goal={goal} task={room.task} people={people} close={() => setRoom(undefined)}/>}
      {visible && calendar()}
      {request && calendar(request)}
    </>,
  };
}
