import { DriveLinkCards } from "@open-workspace/client-core/files/DriveLinkCards";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { scheduleProjectId } from "@open-workspace/core/projects";
import { addDays, daysBetween } from "@open-workspace/intl/time";
import { ScheduleHistory } from "./ScheduleHistory";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { translateParts, useLocale, useT } from "@open-workspace/client-core/i18n";
import { composing } from "@open-workspace/client-core/text";
import { mentionMade } from "@open-workspace/client-core/people/MentionNotice";
import { PeoplePicker, useMentions } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { Modal } from "@open-workspace/client-core/shell";
import { AlignLeft, ArrowDown, ArrowUp, AtSign, CalendarDays, Clock3, Link, ListChecks, Lock, Repeat, Star, StarFilled, Trash2, UserPlus, Users, X } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { PlainDate, TimeZoneId } from "@open-workspace/core/localization";
import { CalendarRefusal } from "./api";
import { dateText } from "./format";
import { repeatChoices } from "./layout";
import { TaskRuleActions } from "./PersonalTaskRules";
import { TodoDraftReview } from "./TodoDraftReview";
import { dueInput, sourceLink, todosApi, type Todo, type TodoChanges, type TodoList } from "./todos";

/*
 * A to-do in a panel (CAL-002 to CAL-007, CAL-013, CAL-020 to CAL-022), framed as Google Calendar's task popover
 * (docs/ui/calendar.md: 496px on #f0f4f9, radius 28px, round actions at the top right, a square and a 22px title,
 * "Mark completed" as a tonal button #c2e7ff at the bottom right). It holds what Google Tasks' details hold and what
 * the requirements add: the due date with or without a time, the planned time apart from it, the repetition, the
 * list, the steps, the related members picked with @, assigning, and the source under the reader's own access.
 */

export interface TodoDraft { date?: PlainDate; list?: string; parent?: string }

const pad = (value: number) => String(value).padStart(2, "0");
const plusHour = (clock: string) => { const [hours, minutes] = clock.split(":").map(Number); return `${pad(Math.min(23, hours + 1))}:${pad(minutes)}`; };

export function TodoPanel({ todo: given, draft, highlighted, lists, zone, me, onClose, onChanged }: {
  todo?: Todo; draft?: TodoDraft; highlighted?: boolean; lists: TodoList[]; zone: TimeZoneId; me: string; onClose: () => void; onChanged: (message: string, keepOpen?: boolean) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const heading = useId();
  const [todo, setTodo] = useState(given);
  const [history, setHistory] = useState(given?.scheduleChanges);
  useEffect(() => {
    if (!todo || todo.scheduleChanges) return;
    let active = true;
    void todosApi.get(todo.id).then(detail => {
      if (active && detail.version === todo.version) setHistory(detail.scheduleChanges);
    }, () => { if (active) setHistory(undefined); });
    return () => { active = false; };
  }, [todo]);
  const [starred, setStarred] = useState(given?.starred ?? false);
  useEffect(() => { setTodo(given); setStarred(given?.starred ?? false); }, [given]);
  const editable = !todo || todo.access !== "read";
  const managing = !todo || todo.access === "manage";
  const [title, setTitle] = useState(todo?.title ?? "");
  const notesField = useRef<HTMLTextAreaElement>(null);
  const mentions = useMentions(notesField, { kinds: ["person"], label: t("calendar.tasks.mentionPeople") });
  useEffect(() => { mentions.setDraft({ text: todo?.notes ?? "", picked: [] }); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [todo?.id]);
  const [dueDate, setDueDate] = useState<string>(todo?.due?.date ?? draft?.date ?? "");
  const [dueTime, setDueTime] = useState<string>(todo?.due?.time?.slice(0, 5) ?? "");
  const [planDate, setPlanDate] = useState<string>(todo?.planned?.start.slice(0, 10) ?? "");
  const [planLast, setPlanLast] = useState<string>(todo?.planned?.end.slice(0, 10) ?? "");
  const [planStart, setPlanStart] = useState<string>(todo?.planned?.start.slice(11, 16) ?? "09:00");
  const [planEnd, setPlanEnd] = useState<string>(todo?.planned?.end.slice(11, 16) ?? "10:00");
  const [repeat, setRepeat] = useState<string>(todo?.repeat?.rule ?? "");
  const [list, setList] = useState<string>(todo?.list ?? draft?.list ?? lists.find((entry) => entry.primary && entry.owner.id === me)?.id ?? `primary:${me}`);
  const project = scheduleProjectId(list);
  const canDelete = managing || (project && editable && (todo?.createdBy.id === me || lists.some(entry => entry.id === list && entry.owner.id === me)));
  const [busy, setBusy] = useState(todo?.busy ?? !project);
  const [related, setRelated] = useState<{ id: string; name?: string }[]>(todo?.related ?? []);
  const [membersCanEdit, setMembersCanEdit] = useState(todo?.membersCanEdit ?? false);
  const [steps, setSteps] = useState<Todo[]>([]);
  const [newStep, setNewStep] = useState("");
  const [asking, setAsking] = useState<number>();
  const [problem, setProblem] = useState<string>();
  const dueZone = todo?.due?.timeZone ?? zone;
  const planZone = todo?.planned?.timeZone ?? zone;
  const choices = dueDate ? repeatChoices(dueDate as PlainDate) : [];
  const own = lists.filter((entry) => entry.id === list || (!todo && entry.access !== "read") || (entry.owner.id === (todo?.owner.id ?? me) && entry.access === "manage"));

  const loadSteps = () => { if (todo && !todo.parent) void todosApi.items({}).then((found) => setSteps(found.filter((item) => item.parent === todo.id).sort((left, right) => left.position - right.position)), () => setSteps([])); };
  useEffect(loadSteps, [todo?.id, todo?.version]);
  const fail = (failure: unknown) => setProblem(failure instanceof Error ? failure.message : String(failure));
  const refresh = async (message: string) => { if (todo) setTodo(await todosApi.get(todo.id)); onChanged(message, true); };

  // A person picked with @ in the notes is a related member too (CAL-007).
  const picked = [...new Set(mentions.draft.picked.map((mention) => mention.id))].filter((id) => !related.some((person) => person.id === id) && id !== (todo?.owner.id ?? me));
  const relatedIds = [...related.map((person) => person.id), ...picked];

  async function save(event?: FormEvent) {
    event?.preventDefault();
    const name = title.trim();
    if (!name) { setProblem(t("calendar.tasks.needsTitle")); return; }
    const due = dueDate ? dueInput(dueDate as PlainDate, dueTime || undefined) : null;
    const zoneOfDue = dueDate && dueTime ? { dueTimeZone: dueZone } : {};
    if (planDate && (!planStart || !planEnd || (planLast || planDate) + planEnd <= planDate + planStart)) {
      setProblem(t("calendar.tasks.timeError"));
      return;
    }
    const plan = planDate ? { start: `${planDate}T${planStart}`, end: `${planLast || planDate}T${planEnd}`, timeZone: planZone } : undefined;
    try {
      if (!todo) {
        await todosApi.create({
          title: name, ...(mentions.draft.text.trim() ? { notes: mentions.draft.text } : {}), ...(due ? { due, ...zoneOfDue } : {}), ...(repeat && due ? { repeat } : {}),
          ...(draft?.parent ? { parent: draft.parent } : { list }), ...(plan ? { planned: plan } : {}), busy, ...(starred ? { starred: true } : {}), ...(!project && relatedIds.length ? { related: relatedIds } : {}),
        });
        // Whoever was added with @ is told after the organization's delay: the platform's notice offers Undo (MN1).
        if (relatedIds.length) mentionMade();
        onChanged(t("calendar.tasks.created"));
        return;
      }
      const changes: TodoChanges = {};
      if (name !== todo.title) changes.title = name;
      if (mentions.draft.text !== (todo.notes ?? "")) changes.notes = mentions.draft.text;
      const before = todo.due ? dueInput(todo.due.date, todo.due.time?.slice(0, 5)) : null;
      if (due !== before) Object.assign(changes, { due }, zoneOfDue);
      if ((repeat || null) !== (todo.repeat?.rule ?? null)) changes.repeat = repeat || null;
      if (busy !== todo.busy) changes.busy = busy;
      if (starred !== todo.starred) changes.starred = starred;
      if (managing) {
        if (list !== todo.list) changes.list = list;
        if (relatedIds.join() !== todo.related.map((person) => person.id).join()) changes.related = relatedIds;
        if (membersCanEdit !== todo.membersCanEdit) changes.membersCanEdit = membersCanEdit;
      }
      if (Object.keys(changes).length) await todosApi.update(todo.id, changes);
      if (changes.related) mentionMade();
      const planned = todo.planned ? `${todo.planned.start.slice(0, 16)}|${todo.planned.end.slice(0, 16)}` : "";
      if (plan && `${plan.start}|${plan.end}` !== planned) await todosApi.schedule(todo.id, plan.start, plan.end, plan.timeZone);
      if (!plan && todo.planned) await todosApi.unschedule(todo.id);
      onChanged(t("calendar.tasks.saved"));
    } catch (failure) { fail(failure); }
  }

  async function complete(steps?: "complete" | "leave") {
    if (!todo) return;
    try {
      if (todo.state === "done") { await todosApi.reopen(todo.id); onChanged(t("calendar.tasks.reopened")); return; }
      await todosApi.complete(todo.id, steps ? { steps } : {});
      onChanged(t("calendar.tasks.completed"));
    } catch (failure) {
      // With open steps the server asks whether to finish them too (CAL-006, LAT-16).
      const detail = failure instanceof CalendarRefusal ? failure.detail as { openSteps?: number } | undefined : undefined;
      if (detail?.openSteps) setAsking(detail.openSteps); else fail(failure);
    }
  }
  const act = (work: () => Promise<unknown>, message: string) => async () => { try { await work(); onChanged(message); } catch (failure) { fail(failure); } };
  const toggleStar = async () => {
    const next = !starred;
    if (!todo) { setStarred(next); return; }
    try {
      const updated = await todosApi.update(todo.id, { starred: next });
      setTodo(updated);
      setStarred(updated.starred);
      onChanged(t(updated.starred ? "calendar.tasks.starred" : "calendar.tasks.unstarred"), true);
    } catch (failure) { fail(failure); }
  };
  const stepAct = (work: () => Promise<unknown>) => async () => { try { await work(); loadSteps(); await refresh(t("calendar.tasks.saved")); } catch (failure) { fail(failure); } };
  const moveStep = (index: number, by: -1 | 1) => {
    const target = steps[index + by];
    if (!target) return;
    const beyond = steps[index + by * 2];
    const position = beyond ? (target.position + beyond.position) / 2 : target.position + by;
    return stepAct(() => todosApi.update(steps[index].id, { position }))();
  };
  const pending = todo?.state === "pending";
  const waitsForMe = pending && (todo?.assignedTo ? todo.assignedTo.id === me : todo?.owner.id === me);
  const link = sourceLink(todo?.source);

  return <Modal className={highlighted ? "cal-details cal-todo cal-anchor-detail" : "cal-details cal-todo"} labelledBy={heading} onClose={onClose}>
    <form onSubmit={save} data-anchor-highlight={highlighted ? "true" : undefined} data-task-id={todo?.id} data-list-id={todo?.list}>
      <div className="cal-details-actions">
        {editable && !pending && <button type="button" className={`cal-round cal-star ${starred ? "starred" : ""}`} aria-pressed={starred}
          aria-label={t(starred ? "calendar.tasks.unstar" : "calendar.tasks.star")} title={t(starred ? "calendar.tasks.unstar" : "calendar.tasks.star")}
          onClick={() => void toggleStar()}>{starred ? <StarFilled size={20}/> : <Star size={20}/>}</button>}
        {todo && canDelete && <button type="button" className="cal-round" aria-label={t("calendar.tasks.delete")} title={t("calendar.tasks.delete")}
          onClick={act(() => todosApi.remove(todo.id), t("calendar.tasks.deleted"))}><Trash2 size={20}/></button>}
        <button type="button" className="cal-round" aria-label={t("calendar.close")} title={t("calendar.close")} onClick={onClose}><X size={20}/></button>
      </div>
      <h2 id={heading} className="cal-visually-hidden">{todo ? t("calendar.tasks.editTask") : t("calendar.tasks.newTask")}</h2>
      <div className="cal-details-title">
        <span className="cal-swatch cal-task-swatch" aria-hidden/>
        <input className="cal-title-field cal-todo-title" aria-label={t("calendar.tasks.title")} placeholder={t("calendar.tasks.addTitle")} value={title} disabled={!editable && !waitsForMe}
          onChange={(change) => setTitle(change.target.value)} autoFocus={!todo}/>
      </div>
      {pending && <div className="cal-todo-pending" role="status">
        {todo?.acceptedInMeeting && <span className="cal-date-chip cal-accepted-chip" data-testid="accepted-in-meeting">{t("calendar.tasks.acceptedInMeeting")}</span>}
        {todo?.sourceChanged && <span>{t("calendar.tasks.minutesChanged")}</span>}
        <span>{waitsForMe ? (todo?.assignedBy ? translateParts("calendar.tasks.assignedBy", {
          name: <PersonChip key={todo.assignedBy.id} id={todo.assignedBy.id} name={todo.assignedBy.name} size={20}/>,
        }) : t("calendar.tasks.waitsForYou")) : translateParts("calendar.tasks.waitsFor", {
          name: todo?.assignedTo ? <PersonChip key={todo.assignedTo.id} id={todo.assignedTo.id} name={todo.assignedTo.name} size={20}/> : "",
        })}</span>
        {waitsForMe && todo && <span>
          <button type="button" className="cal-text-button" onClick={act(() => todosApi.dismiss(todo.id), t("calendar.tasks.dismissed"))}>{t("calendar.tasks.dismiss")}</button>
          <button type="button" className="cal-tonal" disabled={!title.trim()} onClick={act(() => todosApi.confirm(todo.id, {
            title: title.trim(), ...(list !== todo.list && { list }), due: dueDate ? dueInput(dueDate as PlainDate, dueTime || undefined) : null,
            ...(dueDate && dueTime && { dueTimeZone: dueZone }), expectedVersion: todo.version,
          }), t("calendar.tasks.confirmed"))}>{t("calendar.tasks.confirm")}</button>
        </span>}
      </div>}
      <div className="cal-row"><AlignLeft size={20} aria-hidden/>
        <DriveLinkCards text={mentions.draft.text}/>
        <div className="cal-todo-notes">
          <textarea ref={notesField} rows={2} aria-label={t("calendar.tasks.details")} placeholder={t("calendar.tasks.addDetails")} disabled={!editable} {...mentions.bind}/>
          {mentions.menu}
        </div>
      </div>
      <div className="cal-row"><CalendarDays size={20} aria-hidden/>
        <div className="cal-fields">
          <span className="cal-field-label">{t("calendar.tasks.due")}</span>
          <input type="date" aria-label={t("calendar.tasks.dueDate")} value={dueDate} disabled={!editable && !waitsForMe} onChange={(change) => setDueDate(change.target.value)}/>
          <input type="time" aria-label={t("calendar.tasks.dueTime")} value={dueTime} disabled={(!editable && !waitsForMe) || !dueDate} onChange={(change) => setDueTime(change.target.value)}/>
          {dueDate && editable && <button type="button" className="cal-round tiny" aria-label={t("calendar.tasks.clearDue")} title={t("calendar.tasks.clearDue")} onClick={() => { setDueDate(""); setDueTime(""); setRepeat(""); }}><X size={16}/></button>}
          {dueTime && <span className="cal-muted">{dueZone}</span>}
        </div>
      </div>
      <div className="cal-row"><Clock3 size={20} aria-hidden/>
        <div className="cal-fields">
          <span className="cal-field-label">{t("calendar.tasks.planned")}</span>
          <input type="date" aria-label={t("calendar.tasks.plannedDate")} value={planDate} disabled={!editable} onChange={change => {
            const date = change.target.value;
            setPlanLast(date && planDate && planLast ? addDays(date, daysBetween(planDate, planLast)) : date);
            setPlanDate(date);
          }}/>
          <input type="time" aria-label={t("calendar.tasks.plannedStart")} value={planStart} disabled={!editable || !planDate} onChange={(change) => { setPlanStart(change.target.value); if (planDate === planLast && change.target.value >= planEnd) setPlanEnd(plusHour(change.target.value)); }}/>
          <span aria-hidden>–</span>
          <input type="date" min={planDate} aria-label={t("calendar.tasks.lastDate")} value={planLast} disabled={!editable || !planDate} onChange={change => setPlanLast(change.target.value)}/>
          <input type="time" aria-label={t("calendar.tasks.plannedEnd")} value={planEnd} disabled={!editable || !planDate} onChange={(change) => setPlanEnd(change.target.value)}/>
          {todo?.planned && editable && <button type="button" className="cal-text-button" onClick={act(() => todosApi.unschedule(todo.id), t("calendar.tasks.unscheduled"))}>{t("calendar.tasks.removeFromCalendar")}</button>}
          {todo?.planned?.afterDue && <span className="cal-late">{t("calendar.tasks.afterDue")}</span>}
        </div>
      </div>
      {!project && !todo?.parent && !draft?.parent && <div className="cal-row"><Repeat size={20} aria-hidden/>
        <SelectControl aria-label={t("calendar.repeat")} value={repeat} disabled={!editable || !dueDate} onChange={(change) => setRepeat(change.target.value)}>
          <option value="">{t("calendar.repeat.none")}</option>
          {choices.filter((choice) => choice.rule).map((choice) => <option key={choice.id} value={choice.rule!}>
            {t(`calendar.repeat.${choice.id}`, { day: dueDate ? dateText(dueDate as PlainDate, locale, { weekday: "long" }) : "" })}</option>)}
          {repeat && !choices.some((choice) => choice.rule === repeat) && <option value={repeat}>{repeat}</option>}
        </SelectControl>
      </div>}
      {!draft?.parent && !todo?.parent && <div className="cal-row"><ListChecks size={20} aria-hidden/>
        <SelectControl aria-label={t("calendar.tasks.list")} value={list} disabled={!managing} onChange={change => {
          setList(change.target.value);
          if (scheduleProjectId(change.target.value)) { setBusy(false); setRepeat(""); setRelated([]); }
        }}>
          {(own.length ? own : lists).map((entry) => <option key={entry.id} value={entry.id}>{entry.primary && entry.title === "My tasks" ? t("calendar.tasks.myTasks") : entry.title}</option>)}
        </SelectControl>
      </div>}
      <div className="cal-row"><Lock size={20} aria-hidden/>
        <SelectControl aria-label={t("calendar.showAs")} value={busy ? "busy" : "free"} disabled={!editable} onChange={(change) => setBusy(change.target.value === "busy")}>
          <option value="busy">{t("calendar.busy")}</option><option value="free">{t("calendar.free")}</option>
        </SelectControl>
      </div>

      {todo && !todo.parent && <section className="cal-todo-steps" aria-label={t("calendar.tasks.steps")}>
        <h3>{t("calendar.tasks.steps")} <span className="cal-muted">{t("calendar.tasks.stepsDone", { done: todo.steps.done, total: todo.steps.total })}</span></h3>
        <ul>{steps.map((step, index) => <li key={step.id} className={step.state === "done" ? "done" : ""}>
          <Checkbox aria-label={t("calendar.tasks.stepDone", { title: step.title })} checked={step.state === "done"} disabled={!editable}
            onChange={stepAct(() => step.state === "done" ? todosApi.reopen(step.id) : todosApi.complete(step.id))}/>
          <span className="cal-step-title">{step.title}</span>
          <input type="date" aria-label={t("calendar.tasks.stepDue", { title: step.title })} value={step.due?.date ?? ""} disabled={!editable}
            onChange={(change) => void stepAct(() => todosApi.update(step.id, { due: change.target.value || null }))()}/>
          {editable && <>
            <button type="button" className="cal-round tiny" aria-label={t("calendar.tasks.stepUp", { title: step.title })} disabled={index === 0} onClick={() => void moveStep(index, -1)}><ArrowUp size={16}/></button>
            <button type="button" className="cal-round tiny" aria-label={t("calendar.tasks.stepDown", { title: step.title })} disabled={index === steps.length - 1} onClick={() => void moveStep(index, 1)}><ArrowDown size={16}/></button>
          </>}
          {managing && <button type="button" className="cal-text-button small" onClick={stepAct(() => todosApi.update(step.id, { parent: null }))}>{t("calendar.tasks.makeTask")}</button>}
        </li>)}</ul>
        {editable && <div className="cal-step-add">
          <input aria-label={t("calendar.tasks.addStep")} placeholder={t("calendar.tasks.addStep")} value={newStep} onChange={(change) => setNewStep(change.target.value)}
            onKeyDown={(key) => { if (key.key === "Enter" && !composing(key) && newStep.trim()) { key.preventDefault(); const name = newStep.trim(); setNewStep(""); void stepAct(() => todosApi.create({ title: name, parent: todo.id }))(); } }}/>
        </div>}
      </section>}

      {!project && <div className="cal-row"><Users size={20} aria-hidden/>
        <div className="cal-guests cal-fields">
          <span className="cal-field-label">{t("calendar.tasks.related")}</span>
          {related.length > 0 && <ul aria-label={t("calendar.tasks.related")}>{related.map((person) => <li key={person.id}>
            <PersonChip id={person.id} name={person.name}/>
            {managing && <button type="button" className="cal-round tiny" aria-label={t("calendar.removeGuest", { name: person.name ?? person.id })} onClick={() => setRelated(related.filter((entry) => entry.id !== person.id))}><X size={16}/></button>}
          </li>)}</ul>}
          {managing && <PeoplePicker searchOnFocus={false} label={t("calendar.tasks.addPeople")} placeholder={t("calendar.tasks.addPeople")} kinds={["person"]} exclude={[...relatedIds, todo?.owner.id ?? me]}
            onPick={(entry) => setRelated([...related, { id: entry.id, name: entry.name }])}/>}
          {managing && todo && <label className="cal-check"><Checkbox checked={membersCanEdit} onChange={(change) => setMembersCanEdit(change.target.checked)}/>{t("calendar.tasks.membersCanEdit")}</label>}
        </div>
      </div>}
      <ScheduleHistory changes={todo?.scheduleChanges ?? history}/>
      {todo && managing && !todo.parent && todo.state !== "done" && <div className="cal-row"><UserPlus size={20} aria-hidden/>
        <div className="cal-fields">
          {todo.assignedTo ? <span>{translateParts("calendar.tasks.waitsFor", {
            name: <PersonChip key={todo.assignedTo.id} id={todo.assignedTo.id} name={todo.assignedTo.name} size={20}/>,
          })}</span>
            : <PeoplePicker searchOnFocus={false} label={t("calendar.tasks.assign")} placeholder={t("calendar.tasks.assign")} kinds={["person"]} exclude={[todo.owner.id]}
              onPick={(entry) => void act(() => todosApi.assign(todo.id, entry.id), t("calendar.tasks.assigned", { name: entry.name }))()}/>}
        </div>
      </div>}
      {todo?.source && <div className="cal-row"><Link size={20} aria-hidden/>
        {link ? <a href={link}>{t("calendar.tasks.openSource")}</a>
          : <span className="cal-muted">{todo.source.available ? t("calendar.tasks.sourceElsewhere") : t("calendar.tasks.sourceUnavailable")}</span>}
      </div>}
      {todo && <TaskRuleActions todo={todo} mine={todo.owner.id === me} zone={zone} onError={fail} onChanged={() => onChanged(t("calendar.tasks.ruleUpdated"))}/>}
      {todo && (todo.canDelegate || todo.agentWork) && <TodoDraftReview todo={todo} onChange={setTodo} onError={fail}/>}
      {todo && todo.createdBy.kind !== "person" && <div className="cal-row"><AtSign size={20} aria-hidden/>
        <span className="cal-muted">{t(`calendar.tasks.madeBy.${todo.createdBy.kind}`, { name: todo.createdBy.name ?? todo.createdBy.id })}</span>
      </div>}

      {problem && <p className="cal-problem" role="alert">{problem}</p>}
      {asking !== undefined && <div className="cal-todo-ask" role="alertdialog" aria-label={t("calendar.tasks.openStepsQuestion", { count: asking })}>
        <p>{t("calendar.tasks.openStepsQuestion", { count: asking })}</p>
        <div className="cal-dialog-actions">
          <button type="button" className="cal-text-button" onClick={() => { setAsking(undefined); void complete("leave"); }}>{t("calendar.tasks.leaveSteps")}</button>
          <button type="button" className="cal-filled" onClick={() => { setAsking(undefined); void complete("complete"); }}>{t("calendar.tasks.finishSteps")}</button>
        </div>
      </div>}
      <div className="cal-dialog-actions">
        {todo && editable && (todo.state === "open" || todo.state === "done") && <button type="button" className="cal-tonal"
          disabled={todo.state === "open" && Boolean(todo.agentWork && todo.agentWork.state !== "accepted")} onClick={() => void complete()}>
          {todo.state === "done" ? t("calendar.tasks.markUncompleted") : t("calendar.tasks.markCompleted")}</button>}
        {editable && <button type="submit" className="cal-filled">{todo ? t("calendar.save") : t("calendar.tasks.create")}</button>}
      </div>
    </form>
  </Modal>;
}
