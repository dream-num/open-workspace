import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useEffect, useState, type FormEvent } from "react";
import { displayTimeZone } from "@open-workspace/client-core/localization";
import { createTimeService } from "@open-workspace/intl/time";
import { reminderInstant } from "./project-sources";
import { appById, turnedOff } from "@open-workspace/client-core/apps";
import { useSession } from "@open-workspace/client-core/account";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker, type PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { useProjectIdentity } from "@open-workspace/client-core/project-identity";
import { errorText } from "@open-workspace/client-core/shell";
import { limitedInput, UserText } from "@open-workspace/client-core/text";
import type { ProjectRecord } from "@open-workspace/core/projects";
import { projectApi } from "./project-api";
import { available, createProjectGroup, groupDefaults } from "./project-groups";
import { projectBindings } from "./project-sources";
import { ProjectReferencePlan } from "./ProjectSections";

interface Props {
  workspaceId: string;
  currentUserId?: string;
  project?: ProjectRecord;
  close(): void;
  saved(project: ProjectRecord): void;
}

export function ProjectForm({ workspaceId, currentUserId, project, close, saved }: Props) {
  const t = useT();
  const identity = useProjectIdentity();
  const session = useSession();
  const calendar = appById("calendar");
  const [title, setTitle] = useState(project?.title ?? "");
  const [summary, setSummary] = useState(project?.summary ?? "");
  const [objective, setObjective] = useState(project?.plan?.objective ?? "");
  const [criteria, setCriteria] = useState(project?.plan?.criteria ?? "");
  const original = project?.deadlineAt ? createTimeService().toLocal(project.deadlineAt, displayTimeZone()).slice(0, 16) : "";
  const [deadline, setDeadline] = useState(original);
  const [people, setPeople] = useState<PickerEntry[]>([]);
  const [history, setHistory] = useState<ProjectRecord[]>([]);
  const [query, setQuery] = useState("");
  const [referenceId, setReferenceId] = useState("");
  const [group, setGroup] = useState(false);
  const [chat, setChat] = useState(available("chat"));
  const [mail, setMail] = useState(true);
  const [notify, setNotify] = useState(false);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<ProjectRecord>();
  const [error, setError] = useState("");
  useEffect(() => {
    if (project) return;
    let active = true;
    void projectApi.listGoals({ state: "archived", limit: 200 }).then(result => {
      if (active) setHistory(result.goals);
    }).catch(reason => { if (active) setError(errorText(reason)); });
    return () => { active = false; };
  }, [project]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || !title.trim() || created) return;
    setBusy(true);
    setError("");
    try {
      const details = {
        title: title.trim(), summary: summary.trim(),
        ...((objective || criteria || project?.plan) && { plan: { milestones: [], dependencies: [], ...project?.plan, objective, criteria } }),
        ...(deadline && deadline !== original && { deadlineAt: reminderInstant(deadline) }),
      };
      if (project) {
        const result = await projectApi.updateGoal({ ...details, ...(original && !deadline && { deadlineAt: null }), projectId: project.id, expectedVersion: project.version });
        await identity.refresh();
        saved(result);
        return;
      }
      const participants = people.map(person => ({ userId: person.id, role: "contributor" as const }));
      const result = await projectApi.createGoal({
        ...details, participants, bindings: projectBindings(workspaceId, { referenceId }), createPrimaryDecision: false,
      });
      // Each optional app owns its side effects. Never retry creation when only setup failed.
      const failures: string[] = [];
      if (group) {
        try { await createProjectGroup(result, { ...groupDefaults(result), mail, chat, notify }); }
        catch (reason) { failures.push(errorText(reason)); }
      }
      void identity.refresh();
      if (failures.length) {
        setCreated(result);
        setError(failures.join(" · "));
      } else saved(result);
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  }
  const done = created ? () => saved(created) : close;
  return <Dialog title={t(project ? "projects.edit" : "projects.create")} className="prj-dialog" onClose={() => { if (!busy) done(); }}>
    {created ? <>
      <p>{t("projects.form.setup")}</p>
      <p role="alert">{error}</p>
      <button type="button" className="primary" onClick={done}>{t("projects.form.open")}</button>
    </> : <form onSubmit={event => void submit(event)}>
      <label>{t("projects.name")}
        <input autoFocus required dir="auto" value={title} onChange={event => setTitle(limitedInput(event, 240))}/>
      </label>
      <label>{t("projects.summary")}
        <textarea rows={3} dir="auto" value={summary} onChange={event => setSummary(limitedInput(event, 4000))}/>
      </label>
      <label>{t("projects.plan.objective")}
        <input dir="auto" maxLength={1000} value={objective} onChange={event => setObjective(event.target.value)}/>
      </label>
      <label>{t("projects.plan.criteria")}
        <textarea dir="auto" rows={2} maxLength={4000} value={criteria} onChange={event => setCriteria(event.target.value)}/>
      </label>
      <label>{t("projects.plan.deadline")}
        <input type="datetime-local" value={deadline} onChange={event => setDeadline(event.target.value)}/>
      </label>
      {!project && <>
        {history.length > 0 && <details>
          <summary>{t("projects.form.reference")}</summary>
          <input type="search" value={query} placeholder={t("projects.search")} aria-label={t("projects.search")}
            onChange={event => setQuery(event.target.value)}/>
          <div className="prj-references">
            {history.filter(row => row.title.toLowerCase().includes(query.trim().toLowerCase())).map(row =>
              <button key={row.id} className="text-button" type="button" aria-pressed={referenceId === row.id}
                onClick={() => setReferenceId(referenceId === row.id ? "" : row.id)}><UserText>{row.title}</UserText></button>)}
          </div>
          {referenceId && <ProjectReferencePlan key={referenceId} referenceId={referenceId}/>}
        </details>}
        <PeoplePicker kinds={["person"]} label={t("projects.nav.people")} placeholder={t("projects.team.find")}
          disabled={busy} exclude={[...(currentUserId ? [currentUserId] : []), ...people.map(item => item.id)]}
          onPick={person => {
            if (person.guest) return setError(t("projects.team.guest"));
            setPeople(items => [...items, person]);
            setError("");
          }}/>
        {people.length > 0 && <div className="prj-actions">{people.map(person =>
          <span key={person.id} className="prj-actions">
            <PersonChip id={person.id} name={person.name} picture={person.picture}/>
            <button type="button" className="text-button" aria-label={t("projects.form.remove", { name: person.name })}
              onClick={() => setPeople(items => items.filter(item => item.id !== person.id))}>×</button></span>)}</div>}
        {calendar && session && !turnedOff(calendar, session.servicesOff) && <p className="prj-muted">{t("projects.form.calendar")}</p>}
        {available("groups") && <label className="prj-check">
          <input type="checkbox" checked={group} onChange={event => setGroup(event.target.checked)}/>{t("projects.form.group")}
        </label>}
        {group && <>
          {available("chat") && <label className="prj-check">
            <input type="checkbox" checked={chat} onChange={event => setChat(event.target.checked)}/>{t("projects.team.chat")}
          </label>}
          <label className="prj-check">
            <input type="checkbox" checked={mail} onChange={event => setMail(event.target.checked)}/>{t("projects.team.mail")}
          </label>
          {mail && <label className="prj-check">
            <input type="checkbox" checked={notify} onChange={event => setNotify(event.target.checked)}/>{t("projects.team.notify")}
          </label>}
        </>}
      </>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="text-button" disabled={busy} onClick={close}>{t("workspace.cancel")}</button>
        <button type="submit" className="primary" disabled={busy || !title.trim()}>{t(project ? "projects.save" : "projects.submit")}</button>
      </div>
    </form>}
  </Dialog>;
}
