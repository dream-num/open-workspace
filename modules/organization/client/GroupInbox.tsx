import { PersonChip } from "@open-workspace/client-core/people/PersonCard";
import { useRef, useState, type KeyboardEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { useT } from "@open-workspace/client-core/i18n";
import { errorText } from "@open-workspace/client-core/shell";
import { composing } from "@open-workspace/client-core/text";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Check, ChevronDown, CircleCheck, Clock3, Copy, MoveToInbox, Pencil, StickyNote, UserPlus } from "@open-workspace/client-core/ui/icons";
import { Menu } from "@open-workspace/client-core/ui/Menu";
import { Popover } from "@open-workspace/client-core/ui/Popover";
import { groupTopicStatuses, type ExpandedGroupMember, type GroupTopic, type GroupTopicStatus } from "@open-workspace/core/groups";
import { GroupError } from "./GroupActions";
import { GroupPerson, useGroupPictures } from "./GroupRoster";
import { useAnswer } from "./shared";

const statusIcons = { open: MoveToInbox, in_progress: Clock3, resolved: CircleCheck, duplicate: Copy };

export function TopicStatus({ value, editable }: { value: GroupTopicStatus; editable?: boolean }) {
  const t = useT();
  const Icon = statusIcons[value];
  return <span className="grp-status" data-status={value}>
    <Icon size={editable ? 16 : 14}/>{t(`organization.groups.status.${value}`)}{editable && <ChevronDown size={16}/>}
  </span>;
}

function AssigneePicker({ topic, assign }: { topic: GroupTopic; assign: (id: string | null) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const options = useRef<HTMLDivElement>(null);
  const needle = query.trim().toLowerCase();
  const members = useAnswer<{ members: ExpandedGroupMember[] }>(open ? "organization.group.members.expanded" : undefined, { id: topic.groupId });
  const results = members.answer?.members.filter(member =>
    [member.name, member.email].join(" ").toLowerCase().includes(needle));
  const pictures = useGroupPictures([
    ...(topic.assigneeId ? [topic.assigneeId] : []),
    ...(open ? (members.answer?.members ?? []).map(member => member.userId) : []),
  ]);
  const select = (id: string | null) => {
    setOpen(false);
    if (id !== (topic.assigneeId ?? null)) assign(id);
  };
  function navigate(event: KeyboardEvent) {
    if (composing(event) || !options.current) return;
    if (event.key === "Enter" && event.target === search.current && needle && results?.length === 1) {
      event.preventDefault();
      select(results[0].userId);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const choices = Array.from(options.current.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"));
    if (!choices.length) return;
    event.preventDefault();
    const at = choices.findIndex(choice => choice === event.target);
    const next = event.key === "ArrowDown" ? at + 1 : at < 0 ? choices.length - 1 : at - 1;
    (choices[next] ?? search.current)?.focus();
  }

  return <Popover align="start" open={open} onOpenChange={next => { setOpen(next); setQuery(""); }}
    triggerClassName="grp-assignee" triggerLabel={t("organization.groups.app.assignee")} className="grp-assignee-menu"
    trigger={<>
      {topic.assigneeId
        ? <PersonChip id={topic.assigneeId} name={topic.assigneeName} picture={pictures.get(topic.assigneeId)} size={22} avatarOnly defer embedded/>
        : <UserPlus size={16}/>}
      <span>{topic.assigneeName ?? t("organization.groups.app.unassigned")}</span><ChevronDown size={16}/>
    </>}>
    <input ref={search} autoFocus type="search" onKeyDown={navigate}
      aria-label={t("organization.groups.searchMembers")} placeholder={t("organization.groups.searchMembers")}
      value={query} onChange={event => setQuery(event.target.value)}/>
    <div ref={options} className="grp-assignee-options" onKeyDown={navigate}>
      {!needle && <button type="button" aria-pressed={!topic.assigneeId} onClick={() => select(null)}>
        <UserPlus size={20}/><span>{t("organization.groups.app.unassigned")}</span>{!topic.assigneeId && <Check size={18}/>}
      </button>}
      {members.failure ? <GroupError message={members.failure} retry={members.reload}/> :
        !results ? <LoadingBar label={t("organization.loading")}/> :
        !results.length ? <p role="status">{t("organization.groups.noMatchingMembers")}</p> :
        results.map(member => <button key={member.userId} type="button" aria-pressed={member.userId === topic.assigneeId} onClick={() => select(member.userId)}>
          <PersonChip id={member.userId} name={member.name} picture={pictures.get(member.userId)} size={30} avatarOnly defer embedded/>
          <span>{member.name}<small>{member.email}</small></span>
          {member.userId === topic.assigneeId && <Check size={18}/>}
        </button>)}
    </div>
  </Popover>;
}

export type InboxDraft = { note?: string; updating?: boolean; updateError?: string };

export function InboxControls({ topic, manages, draft, edit, changed }: {
  topic: GroupTopic; manages: boolean; draft: InboxDraft; edit: (patch: InboxDraft) => void; changed: () => void;
}) {
  const t = useT();
  const user = useSession()?.principal?.user.id;
  const { note, updating: busy, updateError = "" } = draft;
  const editor = useRef<HTMLTextAreaElement>(null);
  const setNote = (value?: string) => edit({ note: value, updateError: "" });
  const editable = manages || Boolean(user && topic.assigneeId === user);
  const pictures = useGroupPictures(!manages && topic.assigneeId ? [topic.assigneeId] : []);
  const currentNote = topic.resolutionNote ?? "";

  async function update(patch: { status?: GroupTopicStatus; assigneeId?: string | null; resolutionNote?: string | null }) {
    if (busy) return;
    edit({ updating: true, updateError: "" });
    try {
      await callCapability("organization.group.topic.manage", { groupId: topic.groupId, topicId: topic.id, ...patch });
      if (patch.resolutionNote !== undefined) setNote();
      changed();
    } catch (cause) {
      edit({ updateError: errorText(cause) });
    } finally {
      edit({ updating: false });
    }
  }

  return <div className="grp-triage">
    <fieldset disabled={busy} className="grp-inbox-controls" aria-busy={busy}>
      {editable ? <Menu align="start" triggerLabel={t("organization.groups.app.topicStatus")}
        triggerClassName="grp-status-toggle" trigger={<TopicStatus value={topic.status} editable/>}
        entries={groupTopicStatuses.map(status => ({
          id: status, icon: statusIcons[status], disabled: status === topic.status,
          label: t(`organization.groups.status.${status}`), onSelect: () => void update({ status }),
        }))}/> : <TopicStatus value={topic.status}/>}
      {manages ? <AssigneePicker topic={topic} assign={assigneeId => void update({ assigneeId })}/> :
        topic.assigneeId && topic.assigneeName && <GroupPerson id={topic.assigneeId} name={topic.assigneeName}
          picture={pictures.get(topic.assigneeId)} size={24}/>}
      {editable && note === undefined && <Button size="sm" icon={currentNote ? Pencil : StickyNote} onClick={() => {
        setNote(currentNote);
        requestAnimationFrame(() => editor.current?.focus());
      }}>
        {t(currentNote ? "organization.groups.editNote" : "organization.groups.addNote")}
      </Button>}
    </fieldset>
    {editable && note !== undefined ? <form className="grp-note-edit" onSubmit={event => {
      event.preventDefault();
      void update({ resolutionNote: note.trim() || null });
    }}>
      <textarea ref={editor} rows={2} maxLength={2000} aria-label={t("organization.groups.app.resolutionNote")}
        placeholder={t("organization.groups.app.resolutionNote")} value={note} disabled={busy}
        onChange={event => setNote(event.target.value)}/>
      <div className="grp-row-end">
        <Button size="sm" disabled={busy} onClick={() => setNote()}>{t("organization.cancel")}</Button>
        <Button size="sm" variant="filled" type="submit" disabled={busy || note.trim() === currentNote}>{t("organization.save")}</Button>
      </div>
    </form> : currentNote && <div className="grp-note">
      <StickyNote size={16}/><span className="grp-post-body">{currentNote}</span>
    </div>}
    <GroupError message={updateError}/>
  </div>;
}
