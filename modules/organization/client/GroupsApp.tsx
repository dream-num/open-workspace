import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { PageSurface, SurfaceSearchBox } from "@open-workspace/client-core/frames/PageSurface";
import { useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { ArrowLeft, Lock, Plus, UserMinus, Users } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  groupArchiveVisibilities, groupJoinPolicies, groupModerationPolicies, groupPostPolicies, groupRoles, groupTopicStatuses,
  type ExpandedGroupMember, type GroupArchiveVisibility, type GroupDetail, type GroupJoinPolicy, type GroupJoinRequest,
  type GroupModerationPolicy, type GroupPost, type GroupPostPolicy, type GroupRole, type GroupTopic, type GroupTopicStatus,
} from "@open-workspace/core/groups";
import { administers, type GroupMember } from "@open-workspace/core/organization";
import "./groups-app.css";

type BrowseFilter = "all" | "my_groups" | "managed";
type DetailTab = "conversations" | "moderation" | "members" | "settings";

/**
 * Dedicated Groups workspace app (`#/groups` and `#/groups/<id>`):
 * - All Groups directory with live search, filter chips, self-join / request-to-join, and member group creation
 * - Group conversations & collaborative inbox (assignment, status, resolution notes)
 * - Moderation queue (approve / reject pending topics & posts)
 * - Direct & nested expanded members, business roles, join requests, and IT-lock enforcement banner
 * - Business settings management for owners, managers and org admins
 */
export default function GroupsApp({ app, route }: AppPageProps) {
  const t = useT();
  const segments = route.replace(/^\/+/, "").split("/").filter(Boolean);
  const groupId = segments[1] ? safeDecode(segments[1]) : undefined;
  const [search, setSearch] = useState("");

  return <PageSurface
    mode="workspace"
    app={app}
    className="grp-page"
    barSearch={groupId ? undefined : <SurfaceSearchBox value={search} onChange={setSearch} label={t("organization.groups.app.searchPlaceholder")}/>}
  >
    <main className="grp-main">
      {groupId ? <GroupDetailView key={groupId} id={groupId}/> : <AllGroupsView query={search}/>}
    </main>
  </PageSurface>;
}

function safeDecode(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function AllGroupsView({ query }: { query: string }) {
  const t = useT();
  const session = useSession();
  const isGuest = session?.principal?.workspace?.role === "guest";
  const [filter, setFilter] = useState<BrowseFilter>("all");
  const [groups, setGroups] = useState<GroupDetail[]>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [creating, setCreating] = useState(false);
  const [busyId, setBusyId] = useState<string>();

  const load = useCallback(async () => {
    setError("");
    try {
      const data = await callCapability<GroupDetail[]>("organization.group.browse", {
        filter, ...(query.trim() ? { query: query.trim() } : {}),
      });
      setGroups(data);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [filter, query]);

  useEffect(() => {
    const timer = window.setTimeout(() => { void load(); }, 100);
    return () => window.clearTimeout(timer);
  }, [load]);

  const joinGroup = async (group: GroupDetail) => {
    setBusyId(group.id); setError(""); setNotice("");
    try {
      const res = await callCapability<{ joined: boolean; status: string }>("organization.group.join", { id: group.id });
      setNotice(res.joined ? t("organization.groups.app.joinedNotice", { name: group.name }) : t("organization.groups.app.requestedNotice", { name: group.name }));
      await load();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusyId(undefined);
    }
  };

  return <>
    <div className="grp-toolbar grp-directory">
      <h1>{t("organization.groups.app.title")}</h1>
      <div className="grp-filters" role="group" aria-label={t("organization.groups.app.filterLabel")}>
        {(["all", "my_groups", "managed"] as const).map((entry) => <button
          key={entry} type="button" className={`grp-pill ${filter === entry ? "active" : ""}`}
          aria-pressed={filter === entry} onClick={() => setFilter(entry)}
        >{t(`organization.groups.app.filter.${entry}`)}</button>)}
      </div>
      {!isGuest && <button type="button" className="grp-btn primary" onClick={() => setCreating(true)}>
        <Plus size={16}/>{t("organization.groups.create")}
      </button>}
    </div>
    {error && <p className="grp-alert" role="alert">{error}</p>}
    {notice && <p className="grp-notice" role="status">{notice}</p>}
    {!groups && !error && <p className="grp-meta" role="status">{t("organization.loading")}</p>}
    {groups && groups.length === 0 && <p className="grp-empty" role="status">
      <Users aria-hidden size={48}/>{t("organization.groups.app.empty")}
    </p>}
    {groups && groups.length > 0 && <div className="grp-list">
      {groups.map((group) => <article key={group.id} className="grp-card">
        <div className="grp-card-main">
          <div className="grp-card-title">
            <a href={`#/groups/${encodeURIComponent(group.id)}`}>{group.name}</a>
            {group.myRole && <span className="grp-badge primary">{t(`organization.groups.role.${group.myRole}`)}</span>}
            {group.settings.collaborativeInbox && <span className="grp-badge">{t("organization.groups.app.collaborativeBadge")}</span>}
            {group.membershipLocked && <span className="grp-badge warning" title={group.membershipLockSettings?.join(", ")}>
              <Lock size={14}/>{t("organization.groups.itLockedBadge")}
            </span>}
          </div>
          <div className="grp-meta">
            {[group.email, t("organization.groups.app.memberCount", { count: group.memberCount }), t(`organization.groups.joinPolicy.${group.settings.joinPolicy}`)].filter(Boolean).join(" · ")}
          </div>
          {group.description && <p className="grp-desc">{group.description}</p>}
        </div>
        <div className="grp-card-actions">
          {!group.isMember && !group.membershipLocked && group.settings.joinPolicy !== "invited_only" && (
            group.hasPendingJoinRequest
              ? <span className="grp-badge">{t("organization.groups.app.pendingRequest")}</span>
              : <button type="button" className="grp-btn" disabled={busyId === group.id} onClick={() => void joinGroup(group)}>
                  {group.settings.joinPolicy === "open" ? t("organization.groups.app.join") : t("organization.groups.app.requestJoin")}
                </button>
          )}
          <a className="grp-btn" href={`#/groups/${encodeURIComponent(group.id)}`}>{t("organization.groups.app.open")}</a>
        </div>
      </article>)}
    </div>}
    {creating && <CreateGroupModal onClose={() => setCreating(false)} onCreated={(created) => {
      setCreating(false);
      location.hash = `#/groups/${encodeURIComponent(created.id)}`;
    }}/>}
  </>;
}

function CreateGroupModal({ onClose, onCreated }: { onClose: () => void; onCreated: (group: GroupDetail) => void }) {
  const t = useT();
  const titleId = useId();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [slug, setSlug] = useState("");
  const [description, setDescription] = useState("");
  const [joinPolicy, setJoinPolicy] = useState<GroupJoinPolicy>("ask");
  const [collaborativeInbox, setCollaborativeInbox] = useState(false);
  const [moderationPolicy, setModerationPolicy] = useState<GroupModerationPolicy>("none");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      const created = await callCapability<GroupDetail>("organization.group.create", {
        name: name.trim(),
        ...(email.trim() ? { email: email.trim() } : slug.trim() ? { slug: slug.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        settings: { joinPolicy, collaborativeInbox, moderationPolicy },
      });
      onCreated(created);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return <Modal className="og-dialog" labelledBy={titleId} onClose={onClose}>
    <form className="grp-create" onSubmit={(e) => void submit(e)}>
      <h2 id={titleId}>{t("organization.groups.create")}</h2>
      {error && <p className="grp-alert" role="alert">{error}</p>}
      <label className="grp-field">{t("organization.name")}<input value={name} onChange={(e) => setName(e.target.value)} autoFocus required/></label>
      <label className="grp-field">{t("organization.groups.address")}<input type="email" placeholder={t("organization.groups.app.emailPlaceholder")} value={email} onChange={(e) => setEmail(e.target.value)}/></label>
      <label className="grp-field">{t("organization.groups.app.slug")}<input disabled={Boolean(email.trim())} placeholder={t("organization.groups.app.slugPlaceholder")} value={slug} onChange={(e) => setSlug(e.target.value)}/></label>
      <label className="grp-field">{t("organization.description")}<textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)}/></label>
      <div className="grp-form-grid">
        <label className="grp-field">{t("organization.groups.settings.joinPolicy")}
          <SelectControl value={joinPolicy} onChange={(e) => setJoinPolicy(e.target.value as GroupJoinPolicy)}>
            {groupJoinPolicies.map((p) => <option key={p} value={p}>{t(`organization.groups.joinPolicy.${p}`)}</option>)}
          </SelectControl>
        </label>
        <label className="grp-field">{t("organization.groups.settings.moderationPolicy")}
          <SelectControl value={moderationPolicy} onChange={(e) => setModerationPolicy(e.target.value as GroupModerationPolicy)}>
            {groupModerationPolicies.map((p) => <option key={p} value={p}>{t(`organization.groups.moderationPolicy.${p}`)}</option>)}
          </SelectControl>
        </label>
      </div>
      <label className="grp-check">
        <input type="checkbox" checked={collaborativeInbox} onChange={(e) => setCollaborativeInbox(e.target.checked)}/>
        <span>{t("organization.groups.settings.collaborativeInbox")}</span>
      </label>
      <div className="grp-row-end">
        <button type="button" className="grp-btn" onClick={onClose} disabled={busy}>{t("organization.cancel")}</button>
        <button type="submit" className="grp-btn primary" disabled={busy || !name.trim()}>{t("organization.create")}</button>
      </div>
    </form>
  </Modal>;
}

function GroupDetailView({ id }: { id: string }) {
  const t = useT();
  const session = useSession();
  const isOrgAdmin = administers(session?.principal?.workspace?.role) || Boolean(session?.principal?.scopes.includes("admin"));
  const [group, setGroup] = useState<GroupDetail>();
  const [tab, setTab] = useState<DetailTab>("conversations");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);

  const loadGroup = useCallback(async () => {
    setError("");
    try {
      setGroup(await callCapability<GroupDetail>("organization.group.get", { id }));
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [id]);

  useEffect(() => { void loadGroup(); }, [loadGroup, refresh]);

  const manages = Boolean(group && (isOrgAdmin || group.myRole === "owner" || group.myRole === "manager"));
  const owns = Boolean(group && (isOrgAdmin || group.myRole === "owner"));
  const membershipBlocked = Boolean(group?.membershipLocked && !isOrgAdmin);

  const joinOrLeave = async (action: "join" | "leave") => {
    if (!group) return;
    setError(""); setNotice("");
    try {
      if (action === "join") {
        const res = await callCapability<{ joined: boolean }>("organization.group.join", { id: group.id });
        setNotice(res.joined ? t("organization.groups.app.joinedNotice", { name: group.name }) : t("organization.groups.app.requestedNotice", { name: group.name }));
      } else {
        await callCapability("organization.group.leave", { id: group.id });
        setNotice(t("organization.groups.app.leftNotice", { name: group.name }));
      }
      setRefresh((n) => n + 1);
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  return <>
    <a className="og-back" href="#/groups"><ArrowLeft size={18}/>{t("organization.groups.app.backToAll")}</a>
    {error && <p className="grp-alert" role="alert">{error}</p>}
    {notice && <p className="grp-notice" role="status">{notice}</p>}
    {!group && !error && <p className="grp-meta" role="status">{t("organization.loading")}</p>}
    {group && <>
      <div className="grp-toolbar">
        <div>
          <h1>{group.name}</h1>
          <div className="grp-meta">
            {[group.email, group.description].filter(Boolean).join(" · ")}
          </div>
        </div>
        <div className="grp-card-actions">
          {group.myRole && <span className="grp-badge primary">{t(`organization.groups.role.${group.myRole}`)}</span>}
          {group.settings.collaborativeInbox && <span className="grp-badge">{t("organization.groups.app.collaborativeBadge")}</span>}
          {!group.isMember && !membershipBlocked && group.settings.joinPolicy !== "invited_only" && !group.hasPendingJoinRequest && (
            <button type="button" className="grp-btn primary" onClick={() => void joinOrLeave("join")}>
              {group.settings.joinPolicy === "open" ? t("organization.groups.app.join") : t("organization.groups.app.requestJoin")}
            </button>
          )}
          {group.myRole && !membershipBlocked && (
            <button type="button" className="grp-btn" onClick={() => void joinOrLeave("leave")}>{t("organization.groups.app.leave")}</button>
          )}
        </div>
      </div>

      {group.membershipLocked && <div className="grp-lock-banner" role="status">
        <Lock size={16}/>
        <span>{t("organization.groups.membershipLocked", { settings: (group.membershipLockSettings ?? []).join(", ") })}</span>
      </div>}

      <div className="grp-tabs" role="tablist" aria-label={group.name}>
        <button type="button" role="tab" aria-selected={tab === "conversations"} className={`grp-tab ${tab === "conversations" ? "active" : ""}`}
          onClick={() => setTab("conversations")}>
          {group.settings.collaborativeInbox ? t("organization.groups.app.tabInbox") : t("organization.groups.app.tabConversations")}
        </button>
        {manages && <button type="button" role="tab" aria-selected={tab === "moderation"} className={`grp-tab ${tab === "moderation" ? "active" : ""}`}
          onClick={() => setTab("moderation")}>
          {t("organization.groups.app.tabModeration")}{group.pendingModerationCount ? ` (${group.pendingModerationCount})` : ""}
        </button>}
        <button type="button" role="tab" aria-selected={tab === "members"} className={`grp-tab ${tab === "members" ? "active" : ""}`}
          onClick={() => setTab("members")}>
          {t("organization.groups.members")} ({group.memberCount})
        </button>
        {manages && <button type="button" role="tab" aria-selected={tab === "settings"} className={`grp-tab ${tab === "settings" ? "active" : ""}`}
          onClick={() => setTab("settings")}>
          {t("organization.groups.app.tabSettings")}
        </button>}
      </div>

      {tab === "conversations" && <ConversationsTab group={group} refreshKey={refresh} onChanged={() => setRefresh((n) => n + 1)}/>}
      {tab === "moderation" && manages && <ModerationTab group={group} refreshKey={refresh} onChanged={() => setRefresh((n) => n + 1)}/>}
      {tab === "members" && <MembersTab group={group} manages={manages} owns={owns} membershipBlocked={membershipBlocked} refreshKey={refresh} onChanged={() => setRefresh((n) => n + 1)}/>}
      {tab === "settings" && manages && <SettingsTab group={group} isOrgAdmin={isOrgAdmin} onSaved={(updated) => { setGroup(updated); setNotice(t("organization.saved")); }}/>}
    </>}
  </>;
}

function ConversationsTab({ group, refreshKey, onChanged }: { group: GroupDetail; refreshKey: number; onChanged: () => void }) {
  const t = useT();
  const [topics, setTopics] = useState<GroupTopic[]>();
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [selectedId, setSelectedId] = useState<string>();
  const [thread, setThread] = useState<{ topic: GroupTopic; posts: GroupPost[] }>();
  const [expandedMembers, setExpandedMembers] = useState<ExpandedGroupMember[]>([]);
  const [composing, setComposing] = useState(false);
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [reply, setReply] = useState("");
  const [resolutionNote, setResolutionNote] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  const loadTopics = useCallback(async () => {
    setError("");
    try {
      const list = await callCapability<GroupTopic[]>("organization.group.topic.list", {
        groupId: group.id,
        ...(statusFilter !== "all" ? { status: statusFilter as GroupTopicStatus } : {}),
      });
      setTopics(list);
      if (selectedId && !list.some((item) => item.id === selectedId)) setSelectedId(undefined);
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [group.id, statusFilter, selectedId]);

  useEffect(() => { void loadTopics(); }, [loadTopics, refreshKey]);
  useEffect(() => {
    if (!group.settings.collaborativeInbox) return;
    void callCapability<{ members: ExpandedGroupMember[] }>("organization.group.members.expanded", { id: group.id })
      .then((res) => setExpandedMembers(res.members), () => undefined);
  }, [group.id, group.settings.collaborativeInbox, refreshKey]);

  const loadThread = useCallback(async (topicId: string) => {
    setError("");
    try {
      const data = await callCapability<{ topic: GroupTopic; posts: GroupPost[] }>("organization.group.topic.get", { groupId: group.id, topicId });
      setThread(data);
      setResolutionNote(data.topic.resolutionNote ?? "");
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [group.id]);

  useEffect(() => {
    if (selectedId) void loadThread(selectedId);
    else setThread(undefined);
  }, [selectedId, loadThread, refreshKey]);

  const createTopic = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true); setError(""); setNotice("");
    try {
      const res = await callCapability<{ topic: GroupTopic; deliveredTo: string[] }>("organization.group.topic.create", {
        groupId: group.id, subject: subject.trim(), body: body.trim(),
      });
      setSubject(""); setBody(""); setComposing(false);
      setNotice(res.topic.moderationState === "pending"
        ? t("organization.groups.app.pendingModerationNotice")
        : res.deliveredTo.length
          ? t("organization.groups.app.postedAndDistributed", { count: res.deliveredTo.length })
          : t("organization.groups.app.postedNotice"));
      setSelectedId(res.topic.id);
      onChanged();
      await loadTopics();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const postReply = async (event: FormEvent) => {
    event.preventDefault();
    if (!selectedId) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const res = await callCapability<{ post: GroupPost }>("organization.group.post.create", {
        groupId: group.id, topicId: selectedId, body: reply.trim(),
      });
      setReply("");
      if (res.post.moderationState === "pending") setNotice(t("organization.groups.app.pendingModerationNotice"));
      await loadThread(selectedId);
      await loadTopics();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const updateInbox = async (patch: { status?: GroupTopicStatus; assigneeId?: string | null; resolutionNote?: string | null }) => {
    if (!selectedId) return;
    setBusy(true); setError("");
    try {
      await callCapability("organization.group.topic.manage", { groupId: group.id, topicId: selectedId, ...patch });
      await loadThread(selectedId);
      await loadTopics();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return <section className="grp-panel">
    <div className="grp-toolbar" style={{ marginBlockEnd: 0 }}>
      <div className="grp-filters">
        {group.settings.collaborativeInbox && (["all", ...groupTopicStatuses] as const).map((st) => (
          <button key={st} type="button" className={`grp-pill ${statusFilter === st ? "active" : ""}`} onClick={() => setStatusFilter(st)}>
            {st === "all" ? t("organization.groups.app.statusAll") : t(`organization.groups.status.${st}`)}
          </button>
        ))}
      </div>
      <button type="button" className="grp-btn primary" onClick={() => setComposing((v) => !v)}>
        <Plus size={16}/>{t("organization.groups.app.newTopic")}
      </button>
    </div>

    {error && <p className="grp-alert" role="alert">{error}</p>}
    {notice && <p className="grp-notice" role="status">{notice}</p>}

    {composing && <form onSubmit={(e) => void createTopic(e)} className="grp-panel" style={{ background: "var(--ow-color-surface-tonal)" }}>
      <label className="grp-field">{t("organization.groups.app.subject")}<input value={subject} onChange={(e) => setSubject(e.target.value)} required/></label>
      <label className="grp-field">{t("organization.groups.app.message")}<textarea rows={3} value={body} onChange={(e) => setBody(e.target.value)} required/></label>
      <div className="grp-row-end">
        <button type="button" className="grp-btn" onClick={() => setComposing(false)} disabled={busy}>{t("organization.cancel")}</button>
        <button type="submit" className="grp-btn primary" disabled={busy || !subject.trim() || !body.trim()}>{t("organization.groups.app.postTopic")}</button>
      </div>
    </form>}

    <div className="grp-split">
      <div className="grp-list">
        {topics && topics.length === 0 && <p className="grp-meta">{t("organization.groups.app.noTopics")}</p>}
        {(topics ?? []).map((topic) => <button
          key={topic.id} type="button" className={`grp-topic-item ${selectedId === topic.id ? "selected" : ""}`}
          onClick={() => setSelectedId(topic.id)}
        >
          <div className="grp-card-title">
            <strong>{topic.subject}</strong>
            {topic.moderationState !== "approved" && <span className="grp-badge warning">{t(`organization.groups.moderation.${topic.moderationState}`)}</span>}
            {group.settings.collaborativeInbox && <span className="grp-badge">{t(`organization.groups.status.${topic.status}`)}</span>}
          </div>
          <span className="grp-meta">
            {[topic.authorName, topic.assigneeName ? t("organization.groups.app.assignedTo", { name: topic.assigneeName }) : undefined, t("organization.groups.app.postCount", { count: topic.postCount })].filter(Boolean).join(" · ")}
          </span>
        </button>)}
      </div>

      <div>
        {!thread && <p className="grp-meta">{t("organization.groups.app.selectTopic")}</p>}
        {thread && <div className="grp-panel" style={{ padding: 14 }}>
          <div>
            <h2 style={{ margin: "0 0 4px", fontSize: "var(--ow-font-size-18)" }}>{thread.topic.subject}</h2>
            <span className="grp-meta">{thread.topic.authorName}</span>
          </div>

          {group.settings.collaborativeInbox && <div className="grp-inbox-controls">
            <label className="grp-field">{t("organization.groups.app.topicStatus")}
              <SelectControl value={thread.topic.status} disabled={busy} onChange={(e) => void updateInbox({ status: e.target.value as GroupTopicStatus })}>
                {groupTopicStatuses.map((st) => <option key={st} value={st}>{t(`organization.groups.status.${st}`)}</option>)}
              </SelectControl>
            </label>
            <label className="grp-field">{t("organization.groups.app.assignee")}
              <SelectControl value={thread.topic.assigneeId ?? ""} disabled={busy} onChange={(e) => void updateInbox({ assigneeId: e.target.value || null })}>
                <option value="">{t("organization.groups.app.unassigned")}</option>
                {expandedMembers.map((m) => <option key={m.userId} value={m.userId}>{m.name}</option>)}
              </SelectControl>
            </label>
            <label className="grp-field">{t("organization.groups.app.resolutionNote")}
              <div style={{ display: "flex", gap: 6 }}>
                <input value={resolutionNote} onChange={(e) => setResolutionNote(e.target.value)}/>
                <button type="button" className="grp-btn" disabled={busy} onClick={() => void updateInbox({ resolutionNote: resolutionNote || null })}>
                  {t("organization.save")}
                </button>
              </div>
            </label>
          </div>}

          <div className="grp-posts">
            {thread.posts.map((post) => <div key={post.id} className="grp-post">
              <div className="grp-card-title">
                <strong>{post.authorName}</strong>
                {post.source === "email" && <span className="grp-badge">{t("organization.email")}</span>}
                {post.moderationState !== "approved" && <span className="grp-badge warning">{t(`organization.groups.moderation.${post.moderationState}`)}</span>}
              </div>
              <p className="grp-post-body">{post.body}</p>
            </div>)}
          </div>

          {thread.topic.moderationState === "approved" && <form onSubmit={(e) => void postReply(e)} style={{ display: "grid", gap: 8 }}>
            <label className="grp-field">{t("organization.groups.app.reply")}
              <textarea rows={2} value={reply} onChange={(e) => setReply(e.target.value)} required/>
            </label>
            <div className="grp-row-end">
              <button type="submit" className="grp-btn primary" disabled={busy || !reply.trim()}>{t("organization.groups.app.sendReply")}</button>
            </div>
          </form>}
        </div>}
      </div>
    </div>
  </section>;
}

function ModerationTab({ group, refreshKey, onChanged }: { group: GroupDetail; refreshKey: number; onChanged: () => void }) {
  const t = useT();
  const [pendingTopics, setPendingTopics] = useState<GroupTopic[]>([]);
  const [error, setError] = useState("");
  const [busyId, setBusyId] = useState<string>();

  const load = useCallback(async () => {
    setError("");
    try {
      setPendingTopics(await callCapability<GroupTopic[]>("organization.group.topic.list", { groupId: group.id, moderationState: "pending" }));
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [group.id]);

  useEffect(() => { void load(); }, [load, refreshKey]);

  const decide = async (topicId: string, decision: "approve" | "reject") => {
    setBusyId(topicId); setError("");
    try {
      await callCapability("organization.group.moderation.decide", {
        groupId: group.id, targetKind: "topic", targetId: topicId, decision,
      });
      await load();
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusyId(undefined);
    }
  };

  return <section className="grp-panel">
    {error && <p className="grp-alert" role="alert">{error}</p>}
    {pendingTopics.length === 0 && <p className="grp-meta">{t("organization.groups.app.noPendingModeration")}</p>}
    <div className="grp-list">
      {pendingTopics.map((topic) => <div key={topic.id} className="grp-card">
        <div className="grp-card-main">
          <strong>{topic.subject}</strong>
          <span className="grp-meta">{topic.authorName}</span>
        </div>
        <div className="grp-card-actions">
          <button type="button" className="grp-btn primary" disabled={busyId === topic.id} onClick={() => void decide(topic.id, "approve")}>
            {t("organization.groups.app.approve")}
          </button>
          <button type="button" className="grp-btn danger" disabled={busyId === topic.id} onClick={() => void decide(topic.id, "reject")}>
            {t("organization.groups.app.reject")}
          </button>
        </div>
      </div>)}
    </div>
  </section>;
}

function MembersTab({
  group, manages, owns, membershipBlocked, refreshKey, onChanged,
}: {
  group: GroupDetail; manages: boolean; owns: boolean; membershipBlocked: boolean; refreshKey: number; onChanged: () => void;
}) {
  const t = useT();
  const [members, setMembers] = useState<GroupMember[]>();
  const [showExpanded, setShowExpanded] = useState(false);
  const [expanded, setExpanded] = useState<{ effectiveCount: number; members: ExpandedGroupMember[] }>();
  const [requests, setRequests] = useState<GroupJoinRequest[]>([]);
  const [addRole, setAddRole] = useState<GroupRole>("member");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      setMembers(await callCapability<GroupMember[]>("organization.group.members", { id: group.id }));
      if (manages) {
        setRequests(await callCapability<GroupJoinRequest[]>("organization.group.joinrequest.list", { id: group.id, state: "pending" }));
      }
      if (showExpanded) {
        setExpanded(await callCapability<{ effectiveCount: number; members: ExpandedGroupMember[] }>("organization.group.members.expanded", { id: group.id }));
      }
    } catch (cause) {
      setError(errorText(cause));
    }
  }, [group.id, manages, showExpanded]);

  useEffect(() => { void load(); }, [load, refreshKey]);

  const act = async (work: Promise<unknown>) => {
    setError("");
    try {
      await work;
      await load();
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    }
  };

  const inside = [group.id, ...(members ?? []).map((m) => m.id)];

  return <section className="grp-panel">
    {error && <p className="grp-alert" role="alert">{error}</p>}
    {manages && !membershipBlocked && <div className="og-inline" style={{ alignItems: "flex-end" }}>
      <PeoplePicker
        label={t("organization.groups.addWho")}
        placeholder={t("organization.groups.choose")}
        kinds={["person", "group"]}
        exclude={inside}
        onPick={(entry) => void act(callCapability("organization.group.member.add", {
          id: group.id, kind: entry.kind === "group" ? "group" : "user", member: entry.id,
          ...(entry.kind === "person" ? { role: addRole } : {}),
        }))}
      />
      <label className="grp-field" style={{ maxWidth: 160 }}>
        {t("organization.role")}
        <SelectControl value={addRole} onChange={(e) => setAddRole(e.target.value as GroupRole)}>
          {groupRoles.filter((r) => r !== "owner" || owns).map((r) => <option key={r} value={r}>{t(`organization.groups.role.${r}`)}</option>)}
        </SelectControl>
      </label>
    </div>}

    <div className="grp-toolbar" style={{ marginBlockEnd: 0 }}>
      <div className="grp-filters">
        <button type="button" className={`grp-pill ${!showExpanded ? "active" : ""}`} onClick={() => setShowExpanded(false)}>
          {t("organization.groups.app.directMembers")}
        </button>
        <button type="button" className={`grp-pill ${showExpanded ? "active" : ""}`} onClick={() => setShowExpanded(true)}>
          {t("organization.groups.app.expandedMembers")}{expanded ? ` (${expanded.effectiveCount})` : ""}
        </button>
      </div>
    </div>

    {!showExpanded && members && <div className="grp-table-wrap">
      <table className="grp-table" aria-label={t("organization.groups.members")}>
        <thead>
          <tr>
            <th>{t("organization.name")}</th>
            <th>{t("organization.email")}</th>
            <th>{t("organization.groups.kind")}</th>
            <th>{t("organization.role")}</th>
            {manages && <th><span className="og-hidden">{t("organization.actions")}</span></th>}
          </tr>
        </thead>
        <tbody>
          {members.map((member) => <tr key={`${member.kind}:${member.id}`}>
            <td>{member.kind === "group" ? <a className="og-link" href={`#/groups/${encodeURIComponent(member.id)}`}>{member.name}</a> : <PersonName id={member.id} entry={member}/>}</td>
            <td>{member.email ?? "—"}</td>
            <td>{t(`organization.groups.kind.${member.kind}`)}</td>
            <td>
              {member.kind === "user" && owns ? (
                <SelectControl aria-label={t("organization.roleOf", { name: member.name })} value={member.role ?? "member"}
                  onChange={(e) => void act(callCapability("organization.group.member.role.set", { id: group.id, userId: member.id, role: e.target.value as GroupRole }))}>
                  {groupRoles.map((r) => <option key={r} value={r}>{t(`organization.groups.role.${r}`)}</option>)}
                </SelectControl>
              ) : member.kind === "user" ? t(`organization.groups.role.${member.role ?? "member"}`) : "—"}
            </td>
            {manages && <td>
              <div className="grp-row-end">
                <button type="button" className="grp-btn" disabled={membershipBlocked}
                  aria-label={t("organization.groups.removeName", { name: member.name })}
                  onClick={() => void act(callCapability("organization.group.member.remove", { id: group.id, kind: member.kind, member: member.id }))}>
                  <UserMinus size={16}/>
                </button>
              </div>
            </td>}
          </tr>)}
        </tbody>
      </table>
    </div>}

    {showExpanded && expanded && <div className="grp-table-wrap">
      <table className="grp-table" aria-label={t("organization.groups.app.expandedMembers")}>
        <thead>
          <tr>
            <th>{t("organization.name")}</th>
            <th>{t("organization.email")}</th>
            <th>{t("organization.groups.app.membershipSource")}</th>
          </tr>
        </thead>
        <tbody>
          {expanded.members.map((m) => <tr key={m.userId}>
            <td>{m.name}</td>
            <td>{m.email ?? "—"}</td>
            <td>
              <div className="og-chip-list">
                {m.direct && <span className="grp-badge primary">{t("organization.groups.app.direct")}</span>}
                {m.viaGroups.map((via) => <span key={via.id} className="grp-badge">{t("organization.groups.app.viaGroup", { name: via.name })}</span>)}
              </div>
            </td>
          </tr>)}
        </tbody>
      </table>
    </div>}

    {manages && requests.length > 0 && <div>
      <h3 style={{ margin: "12px 0 8px", fontSize: "var(--ow-font-size-16)" }}>{t("organization.groups.app.joinRequests")}</h3>
      <div className="grp-list">
        {requests.map((req) => <div key={req.id} className="grp-card">
          <div className="grp-card-main">
            <strong>{req.userName}</strong>
            <span className="grp-meta">{[req.userEmail, req.message].filter(Boolean).join(" · ")}</span>
          </div>
          <div className="grp-card-actions">
            <button type="button" className="grp-btn primary" disabled={membershipBlocked}
              onClick={() => void act(callCapability("organization.group.joinrequest.decide", { groupId: group.id, requestId: req.id, decision: "approve" }))}>
              {t("organization.groups.app.approve")}
            </button>
            <button type="button" className="grp-btn danger"
              onClick={() => void act(callCapability("organization.group.joinrequest.decide", { groupId: group.id, requestId: req.id, decision: "reject" }))}>
              {t("organization.groups.app.reject")}
            </button>
          </div>
        </div>)}
      </div>
    </div>}
  </section>;
}

function SettingsTab({ group, isOrgAdmin, onSaved }: { group: GroupDetail; isOrgAdmin: boolean; onSaved: (updated: GroupDetail) => void }) {
  const t = useT();
  const [name, setName] = useState(group.name);
  const [email, setEmail] = useState(group.email ?? "");
  const [description, setDescription] = useState(group.description ?? "");
  const [joinPolicy, setJoinPolicy] = useState<GroupJoinPolicy>(group.settings.joinPolicy);
  const [postPolicy, setPostPolicy] = useState<GroupPostPolicy>(group.settings.postPolicy);
  const [archiveVisibility, setArchiveVisibility] = useState<GroupArchiveVisibility>(group.settings.archiveVisibility);
  const [moderationPolicy, setModerationPolicy] = useState<GroupModerationPolicy>(group.settings.moderationPolicy);
  const [discoverable, setDiscoverable] = useState(group.settings.discoverable);
  const [collaborativeInbox, setCollaborativeInbox] = useState(group.settings.collaborativeInbox);
  const [distributionEnabled, setDistributionEnabled] = useState(group.settings.distributionEnabled);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true); setError("");
    try {
      const updated = await callCapability<GroupDetail>("organization.group.settings.update", {
        id: group.id, name: name.trim(), email: email.trim() || null, description: description.trim() || null,
        settings: { joinPolicy, postPolicy, archiveVisibility, moderationPolicy, discoverable, collaborativeInbox, distributionEnabled },
      });
      onSaved(updated);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return <form className="grp-panel" onSubmit={(e) => void submit(e)}>
    {error && <p className="grp-alert" role="alert">{error}</p>}
    <div className="grp-form-grid">
      <label className="grp-field">{t("organization.name")}<input value={name} onChange={(e) => setName(e.target.value)} required/></label>
      <label className="grp-field">{t("organization.groups.address")}<input type="email" value={email} onChange={(e) => setEmail(e.target.value)}/></label>
    </div>
    <label className="grp-field">{t("organization.description")}<textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)}/></label>
    <div className="grp-form-grid">
      <label className="grp-field">{t("organization.groups.settings.joinPolicy")}
        <SelectControl value={joinPolicy} onChange={(e) => setJoinPolicy(e.target.value as GroupJoinPolicy)}>
          {groupJoinPolicies.map((p) => <option key={p} value={p} disabled={p === "open" && group.membershipLocked && !isOrgAdmin}>
            {t(`organization.groups.joinPolicy.${p}`)}
          </option>)}
        </SelectControl>
      </label>
      <label className="grp-field">{t("organization.groups.settings.postPolicy")}
        <SelectControl value={postPolicy} onChange={(e) => setPostPolicy(e.target.value as GroupPostPolicy)}>
          {groupPostPolicies.map((p) => <option key={p} value={p}>{t(`organization.groups.postPolicy.${p}`)}</option>)}
        </SelectControl>
      </label>
      <label className="grp-field">{t("organization.groups.settings.archiveVisibility")}
        <SelectControl value={archiveVisibility} onChange={(e) => setArchiveVisibility(e.target.value as GroupArchiveVisibility)}>
          {groupArchiveVisibilities.map((p) => <option key={p} value={p}>{t(`organization.groups.archiveVisibility.${p}`)}</option>)}
        </SelectControl>
      </label>
      <label className="grp-field">{t("organization.groups.settings.moderationPolicy")}
        <SelectControl value={moderationPolicy} onChange={(e) => setModerationPolicy(e.target.value as GroupModerationPolicy)}>
          {groupModerationPolicies.map((p) => <option key={p} value={p}>{t(`organization.groups.moderationPolicy.${p}`)}</option>)}
        </SelectControl>
      </label>
    </div>
    <label className="grp-check"><input type="checkbox" checked={discoverable} onChange={(e) => setDiscoverable(e.target.checked)}/><span>{t("organization.groups.settings.discoverable")}</span></label>
    <label className="grp-check"><input type="checkbox" checked={collaborativeInbox} onChange={(e) => setCollaborativeInbox(e.target.checked)}/><span>{t("organization.groups.settings.collaborativeInbox")}</span></label>
    <label className="grp-check"><input type="checkbox" checked={distributionEnabled} onChange={(e) => setDistributionEnabled(e.target.checked)}/><span>{t("organization.groups.settings.distributionEnabled")}</span></label>
    <div className="grp-row-end">
      <button type="submit" className="grp-btn primary" disabled={busy || !name.trim()}>{t("organization.save")}</button>
    </div>
  </form>;
}
