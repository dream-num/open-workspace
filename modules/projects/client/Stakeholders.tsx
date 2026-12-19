import { useEffect, useState } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { Dialog } from "@open-workspace/client-core/home/dialogs";
import { useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker, type PickerEntry } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { errorText } from "@open-workspace/client-core/shell";
import { UserText } from "@open-workspace/client-core/text";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { MessageSquare, UserPlus, Users } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import type { GroupDetail, GroupSubscription } from "@open-workspace/core/groups";
import { conversationRoute } from "@open-workspace/core/navigation";
import { GET_LIMIT, peopleCapabilities, type DirectoryCard } from "@open-workspace/core/people";
import type { GoalParticipant, ProjectRecord, ProjectRole } from "@open-workspace/core/projects";
import { projectApi } from "./project-api";
import {
  available, browseGroups, conversationType, createProjectGroup, duplicateGroup,
  GroupCreatedError, groupDefaults, groupType, linkGroup,
} from "./project-groups";
import "./stakeholders.css";

export { createProjectGroup };

interface Props {
  goal: ProjectRecord;
  reload(): void;
  currentUserId?: string;
}

type Action = { type: "person"; person?: GoalParticipant } | { type: "transfer"; person: GoalParticipant } | { type: "link" | "create" };

const roles: Record<ProjectRole, string> = {
  owner: "projects.team.owner", decider: "projects.team.decider",
  contributor: "projects.team.contributor", observer: "projects.team.observer",
};

type Person = Pick<GoalParticipant, "userId" | "role" | "responsibility">;

async function updateParticipant(goal: ProjectRecord, person: Person, remove = false) {
  // This capability replaces the whole roster. Preserve everyone else's latest edits.
  const current = await projectApi.getGoal(goal.id);
  const others = current.participants.filter(row => row.userId !== person.userId)
    .map(({ userId, role, responsibility }) => ({ userId, role, responsibility }));
  await projectApi.setParticipants(goal.id, remove ? others : [...others, person]);
}

export function Stakeholders({ goal, reload, currentUserId }: Props) {
  const t = useT();
  const session = useSession();
  const actor = currentUserId ?? session?.principal?.user.id;
  const manage = goal.state === "active" && (goal.canManage ?? goal.ownerId === actor);
  const groupsEnabled = available("groups");
  const chatEnabled = available("chat");
  const [cards, setCards] = useState(new Map<string, DirectoryCard>());
  const [groups, setGroups] = useState<GroupDetail[]>();
  const [canCreate, setCanCreate] = useState(false);
  const [rooms, setRooms] = useState(new Map<string, string>());
  const [dialog, setDialog] = useState<Action>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  const links = goal.bindings.filter(item => item.resource.type === groupType || item.resource.type === conversationType);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function loadPeople() {
      const ids = goal.participants.map(person => person.userId);
      const entries = new Map<string, DirectoryCard>();
      for (let start = 0; start < ids.length; start += GET_LIMIT) {
        const { people } = await callCapability<{ people: DirectoryCard[] }>(
          peopleCapabilities.get.id, { ids: ids.slice(start, start + GET_LIMIT) }, { signal },
        );
        for (const entry of people) entries.set(entry.id, entry);
      }
      if (!signal.aborted) setCards(entries);
    }
    setCards(new Map());
    void loadPeople().catch(() => undefined);
    return () => controller.abort();
  }, [goal.participants]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setCanCreate(false);
    setGroups(undefined);
    setRooms(new Map());
    if (groupsEnabled) {
      void browseGroups(signal).then(rows => { if (!signal.aborted) setGroups(rows); })
        .catch(() => { if (!signal.aborted) setGroups([]); });
      if (manage) void callCapability<{ allowed: boolean }>("organization.group.creation", {}, { signal })
        .then(result => { if (!signal.aborted) setCanCreate(result.allowed); }).catch(() => undefined);
    }
    const ids = goal.bindings.filter(row => row.resource.type === conversationType).map(row => row.resource.id);
    if (chatEnabled && ids.length) {
      void callCapability<{ id: string; name: string }[]>("chat.conversation.list", { ids }, { signal })
        .then(rows => { if (!signal.aborted) setRooms(new Map(rows.map(row => [row.id, row.name]))); }).catch(() => undefined);
    }
    return () => controller.abort();
  }, [goal.bindings, manage, groupsEnabled, chatEnabled, refresh]);

  function open(action?: Action) {
    setError("");
    setDialog(action);
  }

  async function run(work: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await work();
      setDialog(undefined);
      setRefresh(value => value + 1);
      reload();
    } catch (reason) {
      setError(errorText(reason));
      if (reason instanceof GroupCreatedError) {
        setDialog(undefined);
        setRefresh(value => value + 1);
        reload();
      }
    } finally {
      setBusy(false);
    }
  }

  return <section className="prj-team">
    <div className="prj-bar">
      <h2>{t("projects.team.title")}</h2>
      {manage && <button type="button" className="primary" disabled={busy} onClick={() => open({ type: "person" })}>
        <UserPlus size={18} aria-hidden/>{t("projects.team.add")}
      </button>}
    </div>
    {!dialog && error && <p className="error" role="alert">{error}</p>}
    <ul className="prj-list">
      {goal.participants.map(person => {
        const card = cards.get(person.userId);
        const name = card?.name ?? person.name ?? person.email ?? t("projects.team.person");
        const detail = [card?.title, card?.departmentPath, card?.email ?? person.email].filter(Boolean).join(" · ");
        return <li key={person.userId} className="prj-row">
          <div className="prj-info">
            <PersonChip id={person.userId} name={name} size={32}/>
            {detail && <span><UserText>{detail}</UserText></span>}
            {person.responsibility && <p className="prj-muted prj-summary"><UserText>{person.responsibility}</UserText></p>}
          </div>
          <span>{t(roles[person.role])}</span>
          {manage && <div className="prj-actions">
            <button type="button" disabled={busy} onClick={() => open({ type: "person", person })}>{t("projects.team.edit")}</button>
            {actor === goal.ownerId && person.userId !== actor && <button type="button" disabled={busy}
              onClick={() => open({ type: "transfer", person })}>{t("projects.team.transfer")}</button>}
          </div>}
        </li>;
      })}
    </ul>

    {(groupsEnabled || links.length > 0) && <>
      <div className="prj-bar">
        <h2>{t("projects.team.groups")}</h2>
        {manage && groupsEnabled && <div className="prj-actions">
          <button type="button" disabled={busy || !groups} onClick={() => open({ type: "link" })}>{t("projects.team.link")}</button>
          {canCreate && <button type="button" className="primary" disabled={busy || !groups} onClick={() => open({ type: "create" })}>
            {t("projects.team.create")}
          </button>}
        </div>}
      </div>
      <p className="prj-muted">{t("projects.team.independent")}</p>
      <ul className="prj-list">{links.map(binding => {
        const id = binding.resource.id;
        const chat = binding.resource.type === conversationType;
        const group = chat ? undefined : groups?.find(row => row.id === id);
        const name = chat ? rooms.get(id) : group?.name;
        const href = chat ? "#" + conversationRoute(id) : "#/groups/" + encodeURIComponent(id);
        return <li key={binding.id} className="prj-row">
          {chat ? <MessageSquare size={20} aria-hidden/> : <Users size={20} aria-hidden/>}
          <div className="prj-info">
            <strong>{name ? <a href={href}><UserText>{name}</UserText></a> : t("projects.team.restricted")}</strong>
            {group && <span>{t("projects.team.members", { count: group.memberCount })}</span>}
          </div>
          <div className="prj-actions">
            {group?.email && <a href={"mailto:" + encodeURIComponent(group.email)}><UserText>{group.email}</UserText></a>}
            {manage && <button type="button" disabled={busy} onClick={() => void run(() =>
              projectApi.unbindResource(goal.id, binding.resource, binding.id))}>{t("projects.unlink")}</button>}
          </div>
        </li>;
      })}</ul>
    </>}
    {manage && dialog && <TeamDialog action={dialog} goal={goal} groups={groups ?? []} busy={busy} error={error}
      close={() => open()} run={run}/>}
  </section>;
}

function TeamDialog({ action, goal, groups, busy, error, close, run }: {
  action: Action; goal: ProjectRecord; groups: GroupDetail[]; busy: boolean; error: string;
  close(): void; run(work: () => Promise<unknown>): Promise<void>;
}) {
  const t = useT();
  const person = action.type === "person" || action.type === "transfer" ? action.person : undefined;
  const [picked, setPicked] = useState<PickerEntry>();
  const [role, setRole] = useState<ProjectRole>(person?.role ?? "contributor");
  const [note, setNote] = useState(person?.responsibility ?? "");
  const [groupId, setGroupId] = useState("");
  const [options, setOptions] = useState(() => groupDefaults(goal));
  const selectable = groups.filter(group => !goal.bindings.some(row => row.resource.type === groupType && row.resource.id === group.id));
  const conflict = duplicateGroup(groups, options.name, options.mail ? options.email : undefined);
  const userId = person?.userId ?? picked?.id;
  const name = person?.name ?? person?.email ?? picked?.name ?? t("projects.team.person");
  const title = action.type === "person" ? t(person ? "projects.team.edit" : "projects.team.add")
    : action.type === "transfer" ? t("projects.team.transfer") : action.type === "link" ? t("projects.team.link") : t("projects.team.create");
  const disabled = action.type === "person" ? !userId || picked?.guest
    : action.type === "link" ? !groupId : action.type === "create" && (!options.name.trim() || Boolean(conflict));

  function submit() {
    if (action.type === "transfer") return projectApi.transfer(goal.id, action.person.userId, goal.version);
    if (action.type === "link") return linkGroup(goal, groupId);
    if (action.type === "create") return createProjectGroup(goal, options);
    return updateParticipant(goal, { userId: userId!, role, responsibility: note.trim() });
  }

  return <Dialog title={title} className="prj-dialog prj-team-dialog" onClose={() => { if (!busy) close(); }}>
    <form onSubmit={event => { event.preventDefault(); if (!busy && !disabled) void run(submit); }}>
      {action.type === "person" && <>
        {person ? <PersonChip id={person.userId} name={name} size={28}/> : <>
          <PeoplePicker kinds={["person"]} label={t("projects.team.find")} placeholder={t("projects.team.find")}
            disabled={busy} exclude={goal.participants.map(row => row.userId)} onPick={setPicked}/>
          {picked && <PersonChip id={picked.id} name={picked.name} size={28}/>}
          {picked?.guest && <p role="alert">{t("projects.team.guest")}</p>}
        </>}
        {person?.userId !== goal.ownerId && <label>{t("projects.team.role")}
          <SelectControl disabled={busy} value={role} onChange={event => setRole(event.target.value as ProjectRole)}>
            <option value="contributor">{t(roles.contributor)}</option>
            <option value="decider">{t(roles.decider)}</option>
            <option value="observer">{t(roles.observer)}</option>
          </SelectControl>
        </label>}
        <label>{t("projects.team.note")}
          <textarea rows={3} maxLength={500} value={note} disabled={busy} onChange={event => setNote(event.target.value)}/>
        </label>
      </>}
      {action.type === "transfer" && <p>{t("projects.team.confirmTransfer", { name, title: goal.title })}</p>}
      {action.type === "link" && <>
        <label>{t("projects.team.choose")}
          <SelectControl value={groupId} disabled={busy} onChange={event => setGroupId(event.target.value)}>
            <option value="">{t(selectable.length ? "projects.team.choose" : "projects.team.noGroups")}</option>
            {selectable.map(row => <option key={row.id} value={row.id}>{[row.name, row.email].filter(Boolean).join(" · ")}</option>)}
          </SelectControl>
        </label>
        <p className="prj-muted">{t("projects.team.independent")}</p>
      </>}
      {action.type === "create" && <>
        <label>{t("projects.team.name")}
          <input required maxLength={160} disabled={busy} value={options.name} onChange={event => setOptions({ ...options, name: event.target.value })}/>
        </label>
        <p className="prj-muted">{t("projects.team.initial", { count: goal.participants.length })}</p>
        {available("chat") && <label className="prj-toggle">
          <Checkbox checked={options.chat} disabled={busy} onChange={event => setOptions({ ...options, chat: event.target.checked })}/>
          {t("projects.team.chat")}
        </label>}
        <label className="prj-toggle">
          <Checkbox checked={options.mail} disabled={busy} onChange={event => setOptions({ ...options, mail: event.target.checked })}/>
          {t("projects.team.mail")}
        </label>
        {options.mail && <>
          <label>{t("projects.team.address")}
            <input type="email" placeholder={t("projects.team.auto")} value={options.email} disabled={busy}
              onChange={event => setOptions({ ...options, email: event.target.value })}/>
          </label>
          <label>{t("projects.team.subscription")}
            <SelectControl disabled={busy} value={options.subscription}
              onChange={event => setOptions({ ...options, subscription: event.target.value as GroupSubscription })}>
              <option value="each">{t("projects.team.each")}</option>
              <option value="digest">{t("projects.team.digest")}</option>
              <option value="abridged">{t("projects.team.abridged")}</option>
              <option value="none">{t("projects.team.none")}</option>
            </SelectControl>
          </label>
          <label className="prj-toggle">
            <Checkbox checked={options.notify} disabled={busy} onChange={event => setOptions({ ...options, notify: event.target.checked })}/>
            {t("projects.team.notify")}
          </label>
          {options.notify && <p className="prj-muted">{t("projects.team.welcome", { name: options.name })}</p>}
        </>}
        {conflict && <p className="error" role="alert">{t("projects.team.duplicate")}</p>}
      </>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {action.type === "person" && person && person.userId !== goal.ownerId && <button type="button" className="text-button" disabled={busy}
          onClick={() => void run(() => updateParticipant(goal, person, true))}>{t("projects.team.remove")}</button>}
        <button type="button" className="text-button" disabled={busy} onClick={close}>{t("workspace.cancel")}</button>
        <button type="submit" className="primary" disabled={busy || disabled}>{action.type === "person" ? t("projects.save") : title}</button>
      </div>
    </form>
  </Dialog>;
}
