import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { PageSurface, SurfaceSearchBox } from "@open-workspace/client-core/frames/PageSurface";
import { useT } from "@open-workspace/client-core/i18n";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { ArrowDown, ArrowLeft, ArrowUp, Lock, Plus, UserMinus, Users, Clock3, Building, Folder, Star, StarFilled, UserPlus, Settings, Menu, LogOut, X, ChevronLeft, ChevronRight } from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import {
  groupSubscriptions, type GroupPreference, type GroupSubscription, groupArchiveVisibilities, groupJoinPolicies, groupModerationPolicies, groupPostPolicies, groupRoles, groupTopicStatuses,
  type ExpandedGroupMember, type GroupArchiveVisibility, type GroupDetail, type GroupJoinPolicy, type GroupJoinRequest,
  type GroupModerationPolicy, type GroupPost, type GroupPostPolicy, type GroupRole, type GroupTopic, type GroupTopicStatus,
} from "@open-workspace/core/groups";
import { administers, type GroupMember } from "@open-workspace/core/organization";
import { ChatChoiceField, GroupSpaces, type ChatChoice } from "./GroupSpaces";
import { useDate } from "./shared";
import "./groups-app.css";

const views = ["my_groups", "recent", "all", "favorite", "stars"] as const;
type View = (typeof views)[number];
type DetailTab = "conversations" | "moderation" | "members" | "settings" | "about" | "subscription";

function updatePreference(id: string, patch: { subscription?: GroupSubscription; favorite?: boolean; visit?: boolean; topicId?: string; starred?: boolean }) {
  return callCapability<GroupPreference>("organization.group.preference.update", { id, ...patch });
}

function Subscription({ value, change, disabled }: { value?: GroupSubscription; change: (value: GroupSubscription) => void; disabled?: boolean }) {
  const t = useT();
  return <SelectControl aria-label={t("organization.groups.subscription")} value={value ?? "each"} disabled={disabled}
    onChange={event => change(event.target.value as GroupSubscription)}>
    {groupSubscriptions.map(option => <option key={option} value={option}>{t(`organization.groups.subscription.${option}`)}</option>)}
  </SelectControl>;
}

function Favorite({ active, select }: { active?: boolean; select: () => void }) {
  const t = useT();
  return <button type="button" className="grp-icon" title={t("organization.groups.favorite")} aria-pressed={Boolean(active)} onClick={select}>
    {active ? <StarFilled size={20}/> : <Star size={20}/>}
  </button>;
}

export default function GroupsApp({ app, route }: AppPageProps) {
  const t = useT();
  const session = useSession();
  const [, id, destination, topic] = route.split("/").filter(Boolean).map(safeDecode);
  const [search, setSearch] = useState("");
  const [view, setView] = useState<View>("my_groups");
  const [creating, setCreating] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [canCreate, setCanCreate] = useState(false);
  useEffect(() => {
    if (session?.principal?.workspace?.role === "guest") return;
    void callCapability<{ allowed: boolean }>("organization.group.creation", {}).then(result => setCanCreate(result.allowed), () => setCanCreate(false));
  }, [session?.principal?.workspace?.id]);
  useEffect(() => {
    const [path, query] = route.split("?");
    const params = new URLSearchParams(query);
    if (params.get("browse") === "1") setView("all");
    else if (canCreate && params.get("create") === "group") setCreating(true);
    else return;
    window.history.replaceState(null, "", "#" + path);
  }, [route, canCreate]);
  useEffect(() => { setSearch(""); }, [id]);
  const icons = [Users, Clock3, Building, Folder, Star];
  const selectView = (next: View) => { setView(next); setSearch(""); setDrawer(false); };
  const create = canCreate && <button className="grp-compose" onClick={() => { setCreating(true); setDrawer(false); }}>
    <Plus size={24}/>{t("organization.groups.create")}
  </button>;
  const navigation = <nav className="grp-nav" aria-label={t("organization.groups.app.title")}>
    {create}
    {views.map((entry, i) => {
      const Icon = icons[i];
      return <a key={entry} href="#/groups" aria-current={!id && entry === view ? "page" : undefined}
        onClick={() => selectView(entry)}>
        <Icon size={20}/>{t(`organization.groups.app.filter.${entry}`)}
      </a>;
    })}
  </nav>;
  return <PageSurface mode="workspace" app={app} className="grp-page"
    barLeading={<button className="grp-icon grp-menu" aria-label={t("organization.groups.app.filterLabel")} onClick={() => setDrawer(true)}><Menu/></button>}
    sidebar={navigation} chrome={{ bodyClassName: "grp-layout" }}
    barSearch={<SurfaceSearchBox value={search} onChange={setSearch} label={t(id ? "organization.groups.searchTopics" : "organization.groups.app.searchPlaceholder")}/>}
    overlays={<>
      {drawer && <Modal className="og-dialog" labelledBy="grp-drawer-title" onClose={() => setDrawer(false)}>
        <div className="grp-toolbar"><h2 id="grp-drawer-title">{t("organization.groups.app.title")}</h2>
          <button className="grp-icon" onClick={() => setDrawer(false)} aria-label={t("organization.cancel")}><X/></button></div>{navigation}
      </Modal>}
      {creating && <CreateGroupModal onClose={() => setCreating(false)} onCreated={(group, choice) => {
        setCreating(false);
        setView("my_groups");
        location.hash = `#/groups/${encodeURIComponent(group.id)}${choice === "none" ? "" : "/settings/" + choice}`;
      }}/>}
    </>}>
    <main className="grp-main">
      {!id && !drawer && <div className="grp-compact-nav">
        <SelectControl aria-label={t("organization.groups.app.filterLabel")} value={view}
          onChange={e => selectView(e.target.value as View)}>
          {views.map(entry => <option key={entry} value={entry}>{t(`organization.groups.app.filter.${entry}`)}</option>)}
        </SelectControl>
        {create}
      </div>}
      {id ? <GroupDetailView key={id + destination + topic} id={id} destination={destination} topic={topic} search={search}/>
        : <AllGroupsView key={view} view={view} query={search}/>}
    </main>
  </PageSurface>;
}

function safeDecode(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

function AllGroupsView({ query, view }: { query: string; view: View }) {
  const t = useT();
  const date = useDate();
  const session = useSession();
  const [groups, setGroups] = useState<GroupDetail[]>();
  const [stars, setStars] = useState<GroupTopic[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [managed, setManaged] = useState(false);
  const [reverse, setReverse] = useState(false);
  const [page, setPage] = useState(0);

  useEffect(() => {
    let live = true;
    setPage(0);
    setSelected([]);
    void callCapability<GroupDetail[]>("organization.group.browse", { filter: view === "my_groups" ? view : "all" }).then(async entries => {
      if (view === "stars") {
        const topics: GroupTopic[] = [];
        for (const group of entries) {
          if (!group.preference?.starred?.length || !live) continue;
          const list = await callCapability<GroupTopic[]>("organization.group.topic.list", { groupId: group.id }).catch(() => []);
          topics.push(...list.filter(topic => group.preference?.starred?.includes(topic.id)));
        }
        if (live) setStars(topics);
      }
      if (live) setGroups(entries);
    }).catch(cause => { if (live) setError(errorText(cause)); });
    return () => { live = false; };
  }, [revision, view]);
  useEffect(() => { setPage(0); }, [query, managed, reverse]);
  useEffect(() => { setSelected([]); }, [page, query, managed, reverse]);

  const act = async (work: () => Promise<unknown>) => {
    setBusy(true); setError(""); setNotice("");
    try { await work(); } catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); setRevision(n => n + 1); }
  };
  const join = (group: GroupDetail) => act(async () => {
    const result = await callCapability<{ joined: boolean }>("organization.group.join", { id: group.id });
    setNotice(t(result.joined ? "organization.groups.app.joinedNotice" : "organization.groups.app.requestedNotice", { name: group.name }));
  });
  const matches = (value: string) => value.toLowerCase().includes(query.trim().toLowerCase());
  const filtered = (groups ?? []).filter(group => {
    if (view === "recent" && !group.preference?.lastVisit) return false;
    if (view === "favorite" && !group.preference?.favorite) return false;
    if (managed && group.myRole !== "manager" && group.myRole !== "owner") return false;
    return matches([group.name, group.email, group.description].join(" "));
  });
  if (view === "recent") filtered.sort((a, b) => b.preference!.lastVisit! - a.preference!.lastVisit!);
  if (reverse) filtered.reverse();
  const rows = filtered.slice(page * 50, (page + 1) * 50);
  const selectable = rows.filter(group => group.isMember && group.email && group.settings.distributionEnabled).map(group => group.id);
  const shownStars = stars.filter(topic => matches(topic.subject));
  return <>
    <div className="grp-toolbar">
      <h1>{t(`organization.groups.app.filter.${view}`)} <small>{view === "stars" ? shownStars.length : filtered.length}</small></h1>
      {view !== "stars" && <div className="grp-row-end">
        {selected.length > 0 && <SelectControl aria-label={t("organization.groups.bulk")} value="" disabled={busy}
          onChange={event => {
            const subscription = event.target.value as GroupSubscription;
            void act(async () => { for (const id of selected) await updatePreference(id, { subscription }); });
          }}>
          <option disabled value="">{t("organization.groups.bulk")}</option>
          {groupSubscriptions.map(option => <option key={option} value={option}>{t(`organization.groups.subscription.${option}`)}</option>)}
        </SelectControl>}
        {view === "my_groups" && <label className="grp-check"><Checkbox checked={managed} onChange={e => setManaged(e.target.checked)}/>{t("organization.groups.app.filter.managed")}</label>}
        {filtered.length > 50 && <>
          <button className="grp-icon" disabled={!page} title={t("organization.groups.previous")} onClick={() => setPage(page - 1)}><ChevronLeft/></button>
          <button className="grp-icon" disabled={filtered.length <= (page + 1) * 50} title={t("organization.groups.next")} onClick={() => setPage(page + 1)}><ChevronRight/></button>
        </>}
      </div>}
    </div>
    {error && <p className="grp-alert" role="alert">{error}</p>}
    {notice && <p className="grp-notice" role="status">{notice}</p>}
    {!groups && !error && <p role="status">{t("organization.loading")}</p>}
    {groups && !(view === "stars" ? shownStars.length : rows.length) && <div className="grp-empty" role="status">
      <Users size={48}/>{t(view === "stars" ? "organization.groups.app.noTopics" : "organization.groups.app.empty")}
    </div>}
    {view === "stars" ? shownStars.map(topic => <div key={topic.id} className="grp-row-end grp-star-row">
      <Favorite active select={() => void act(() => updatePreference(topic.groupId, { topicId: topic.id, starred: false }))}/>
      <a href={`#/groups/${encodeURIComponent(topic.groupId)}/conversations/${encodeURIComponent(topic.id)}`}>{topic.subject}</a>
      <span className="grp-meta">{groups?.find(group => group.id === topic.groupId)?.name}</span>
    </div>) : rows.length > 0 && <>
      <div className="grp-record grp-columns">
        <Checkbox aria-label={t("organization.groups.selectAll")} checked={!!selected.length && selected.length === selectable.length}
          indeterminate={!!selected.length && selected.length < selectable.length}
          disabled={!selectable.length} onChange={e => setSelected(e.target.checked ? selectable : [])}/>
        <button onClick={() => setReverse(!reverse)}>{t("organization.groups.app.title")}{reverse ? <ArrowDown size={16}/> : <ArrowUp size={16}/>}</button>
        <span className="grp-date">{t("organization.groups.joinDate")}</span>
        <span className="grp-subscription-title">{t("organization.groups.subscription")}</span>
      </div>
      {rows.map(group => {
        const url = `#/groups/${encodeURIComponent(group.id)}`;
        const manages = administers(session?.principal?.workspace?.role) || group.myRole === "owner" || group.myRole === "manager";
        return <article className="grp-record" data-selected={selected.includes(group.id) || undefined} key={group.id}>
          <Checkbox aria-label={group.name} disabled={!selectable.includes(group.id)} checked={selected.includes(group.id)}
            onChange={e => setSelected(e.target.checked ? [...selected, group.id] : selected.filter(id => id !== group.id))}/>
          <a className="grp-name" href={url}><Users size={20}/><span>{group.name}<small>{group.email ?? group.description}</small></span></a>
          <span className="grp-date">{date(group.joinedAt)}</span>
          <div className="grp-choice">
            {selectable.includes(group.id) ? <Subscription value={group.preference?.subscription} disabled={busy}
              change={subscription => void act(() => updatePreference(group.id, { subscription }))}/>
              : !group.isMember && !group.membershipLocked && !group.automatic && group.settings.joinPolicy !== "invited_only"
                ? <button className="grp-btn" disabled={busy || group.hasPendingJoinRequest} onClick={() => void join(group)}>
                  {t(group.hasPendingJoinRequest ? "organization.groups.app.pendingRequest" : group.settings.joinPolicy === "open" ? "organization.groups.app.join" : "organization.groups.app.requestJoin")}
                </button> : "—"}
          </div>
          <div className="grp-actions">
            {manages && <a className="grp-icon" title={t("organization.groups.app.tabSettings")} href={url + "/settings"}><Settings size={20}/></a>}
            {manages && !group.automatic && !group.membershipLocked && <a className="grp-icon" title={t("organization.groups.addWho")} href={url + "/members"}><UserPlus size={20}/></a>}
            {group.myRole && !group.automatic && !group.membershipLocked && <button className="grp-icon" title={t("organization.groups.app.leave")}
              onClick={() => { if (window.confirm(t("organization.groups.confirmLeave", { name: group.name }))) void act(() => callCapability("organization.group.leave", { id: group.id })); }}><LogOut size={20}/></button>}
            <Favorite active={group.preference?.favorite} select={() => void act(() => updatePreference(group.id, { favorite: !group.preference?.favorite }))}/>
          </div>
        </article>;
      })}
    </>}
  </>;
}

function CreateGroupModal({ onClose, onCreated }: { onClose: () => void; onCreated: (group: GroupDetail, choice: ChatChoice) => void }) {
  const [chat, setChat] = useState<ChatChoice>("none");
  const t = useT();
  const titleId = useId();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [step, setStep] = useState(1);
  const [subscription, setSubscription] = useState<GroupSubscription>("each");
  const [people, setPeople] = useState<{ id: string; name: string; role: "member" | "manager" }[]>([]);
  const [postPolicy, setPostPolicy] = useState<GroupPostPolicy>("members");
  const [archiveVisibility, setArchiveVisibility] = useState<GroupArchiveVisibility>("members");
  const [discoverable, setDiscoverable] = useState(true);
  const actor = useSession()?.principal?.user;
  const [description, setDescription] = useState("");
  const [joinPolicy, setJoinPolicy] = useState<GroupJoinPolicy>("ask");
  const [collaborativeInbox, setCollaborativeInbox] = useState(false);
  const [moderationPolicy, setModerationPolicy] = useState<GroupModerationPolicy>("none");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (step < 3) { setStep(step + 1); return; }
    setBusy(true); setError("");
    try {
      const created = await callCapability<GroupDetail>("organization.group.create", {
        name: name.trim(),
        ...(email.trim() ? { email: email.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        initialMembers: people.map(({ id, role }) => ({ id, role })),
        subscription: email.trim() ? subscription : "each",
        settings: { joinPolicy, collaborativeInbox, moderationPolicy, postPolicy, archiveVisibility, discoverable },
      });
      onCreated(created, chat);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return <Modal className="og-dialog" labelledBy={titleId} onClose={onClose}>
    <form className="grp-create" onSubmit={(e) => void submit(e)}>
      <h2 id={titleId}>{t("organization.groups.create")} <small>{step} / 3</small></h2>
      <div className="grp-progress" aria-hidden="true">
        {[1, 2, 3].map(n => <span key={n} data-complete={n <= step || undefined}/>)}
      </div>
      {error && <p className="grp-alert" role="alert">{error}</p>}
      {step === 1 && <>
      <label className="grp-field">{t("organization.name")}<input value={name} onChange={(e) => setName(e.target.value)} autoFocus required/></label>
      <label className="grp-field">{t("organization.groups.address")}<input type="email" aria-describedby={titleId + "-address"} placeholder={t("organization.groups.app.emailPlaceholder")} value={email} onChange={(e) => setEmail(e.target.value)}/></label>
      <p className="grp-meta" id={titleId + "-address"}>{t("organization.groups.noMail")}</p>
      <label className="grp-field">{t("organization.description")}<textarea rows={2} value={description} onChange={(e) => setDescription(e.target.value)}/></label>
      </>}
      {step === 2 && <>
      <label className="grp-check"><Checkbox checked={discoverable} onChange={e => setDiscoverable(e.target.checked)}/>{t("organization.groups.settings.discoverable")}</label>
      <div className="grp-form-grid">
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
        <Checkbox checked={collaborativeInbox} onChange={(e) => setCollaborativeInbox(e.target.checked)}/>
        <span>{t("organization.groups.settings.collaborativeInbox")}</span>
      </label>
      </>}
      {step === 3 && <>
        <p>{actor?.name} · {t("organization.groups.role.owner")}</p>
        <PeoplePicker label={t("organization.groups.addWho")} placeholder={t("organization.groups.choose")} kinds={["person"]}
          exclude={[actor?.id ?? "", ...people.map(p => p.id)]}
          onPick={entry => setPeople([...people, { id: entry.id, name: entry.name, role: "member" }])}/>
        {people.map(person => <div className="grp-toolbar" key={person.id}>{person.name}
          <SelectControl aria-label={person.name} value={person.role} onChange={e => setPeople(people.map(p =>
            p.id === person.id ? { ...p, role: e.target.value as "manager" | "member" } : p))}>
            <option value="member">{t("organization.groups.role.member")}</option>
            <option value="manager">{t("organization.groups.role.manager")}</option>
          </SelectControl>
          <button type="button" className="grp-icon" aria-label={t("organization.cancel")} onClick={() => setPeople(people.filter(p => p.id !== person.id))}><X/></button>
        </div>)}
        <ChatChoiceField choice={chat} change={setChat}/>
        {email.trim() && <label className="grp-field">{t("organization.groups.initialSubscription")}<Subscription value={subscription} change={setSubscription}/></label>}
      </>}
      <div className="grp-row-end">
        {step > 1 && <button type="button" className="grp-btn" onClick={() => setStep(step - 1)}>{t("organization.groups.previous")}</button>}
        <button type="button" className="grp-btn" onClick={onClose} disabled={busy}>{t("organization.cancel")}</button>
        <button type="submit" className="grp-btn primary" disabled={busy || !name.trim()}>{t(step === 3 ? "organization.create" : "organization.groups.next")}</button>
      </div>
    </form>
  </Modal>;
}

function GroupDetailView({ id, destination, topic, search }: { id: string; destination?: string; topic?: string; search: string }) {
  const t = useT();
  const session = useSession();
  const isOrgAdmin = administers(session?.principal?.workspace?.role) || Boolean(session?.principal?.scopes.includes("admin"));
  const [group, setGroup] = useState<GroupDetail>();
  const [tab, setTab] = useState<DetailTab>(destination === "members" || destination === "settings" ? destination : "conversations");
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
  const membershipBlocked = Boolean(group?.automatic || group?.membershipLocked);
  useEffect(() => { void updatePreference(id, { visit: true }).catch(cause => setError(errorText(cause))); }, [id]);
  const save = (patch: Parameters<typeof updatePreference>[1]) => {
    void updatePreference(id, patch).then(preference => setGroup(current => current && { ...current, preference }), cause => setError(errorText(cause)));
  };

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
    <a className="og-back" href="#/groups"><ArrowLeft size={18}/>{t("organization.groups.app.filter.my_groups")}</a>
    {error && <p className="grp-alert" role="alert">{error}</p>}
    {notice && <p className="grp-notice" role="status">{notice}</p>}
    {!group && !error && <p className="grp-meta" role="status">{t("organization.loading")}</p>}
    {group && <>
      <div className="grp-toolbar">
        <div className="grp-identity">
          <Users size={24}/>
          <div>
            <h1>{group.name}</h1>
            <div className="grp-meta">
              {[group.email, group.description].filter(Boolean).join(" · ")}
            </div>
          </div>
        </div>
        <div className="grp-card-actions">
          <Favorite active={group.preference?.favorite} select={() => save({ favorite: !group.preference?.favorite })}/>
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

      {membershipBlocked && <div className="grp-lock-banner" role="status">
        <Lock size={16}/>
        <span>{t("organization.groups.managedMembers")}</span>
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
        <button type="button" role="tab" className="grp-tab" aria-selected={tab === "about"} onClick={() => setTab("about")}>{t("organization.groups.about")}</button>
        {group.isMember && group.email && group.settings.distributionEnabled && <button type="button" role="tab" className="grp-tab" aria-selected={tab === "subscription"} onClick={() => setTab("subscription")}>{t("organization.groups.mySettings")}</button>}
        {manages && <button type="button" role="tab" aria-selected={tab === "settings"} className={`grp-tab ${tab === "settings" ? "active" : ""}`}
          onClick={() => setTab("settings")}>
          {t("organization.groups.app.tabSettings")}
        </button>}
      </div>

      {tab === "about" && <section className="grp-panel">
        <p>{group.description ?? group.name}</p>
        <p>{t("organization.groups.settings.joinPolicy")} · {t(`organization.groups.joinPolicy.${group.settings.joinPolicy}`)}</p>
        <p>{t("organization.groups.settings.postPolicy")} · {t(`organization.groups.postPolicy.${group.settings.postPolicy}`)}</p>
        <p>{t("organization.groups.settings.archiveVisibility")} · {t(`organization.groups.archiveVisibility.${group.settings.archiveVisibility}`)}</p>
      </section>}
      {tab === "subscription" && <section className="grp-panel"><label className="grp-field">{t("organization.groups.subscription")}
        <Subscription value={group.preference?.subscription} change={subscription => save({ subscription })}/></label>
        <p>{t("organization.groups.subscriptionHint")}</p></section>}
      {tab === "conversations" && <ConversationsTab group={group} initial={topic} search={search} save={save} refreshKey={refresh} onChanged={() => setRefresh((n) => n + 1)}/>}
      {tab === "moderation" && manages && <ModerationTab group={group} refreshKey={refresh} onChanged={() => setRefresh((n) => n + 1)}/>}
      {tab === "members" && <MembersTab group={group} manages={manages} owns={owns} membershipBlocked={membershipBlocked} refreshKey={refresh} onChanged={() => setRefresh((n) => n + 1)}/>}
      {tab === "settings" && manages && !group.departmentId && <GroupSpaces group={group} initial={topic}/>}
      {tab === "settings" && manages && <SettingsTab group={group} isOrgAdmin={isOrgAdmin} onSaved={(updated) => { setGroup(updated); setNotice(t("organization.saved")); }}/>}
    </>}
  </>;
}

function ConversationsTab({ group, refreshKey, onChanged, initial, search, save }: { initial?: string; search: string; save: (patch: Parameters<typeof updatePreference>[1]) => void; group: GroupDetail; refreshKey: number; onChanged: () => void }) {
  const t = useT();
  const [topics, setTopics] = useState<GroupTopic[]>();
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [selectedId, setSelectedId] = useState<string | undefined>(initial);
  const user = useSession()?.principal?.user.id;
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
        ...(groupTopicStatuses.some(status => status === statusFilter) ? { status: statusFilter as GroupTopicStatus } : {}),
        ...(statusFilter === "mine" ? { assigneeId: user } : {}),
      });
      setTopics(statusFilter === "unassigned" ? list.filter(topic => !topic.assigneeId) : list);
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
        {group.settings.collaborativeInbox && (["all", "mine", "unassigned", ...groupTopicStatuses] as const).map((st) => (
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
        {(topics ?? []).filter(item => [item.subject, item.authorName].join(" ").toLowerCase().includes(search.toLowerCase())).map((topic) => <div key={topic.id} className="grp-thread-row">
          <Favorite active={group.preference?.starred?.includes(topic.id)} select={() => save({ topicId: topic.id, starred: !group.preference?.starred?.includes(topic.id) })}/>
          <button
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
        </button></div>)}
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
        id: group.id, ...(group.departmentId ? {} : { name: name.trim(), email: email.trim() || null, description: description.trim() || null }),
        settings: { ...(group.automatic ? {} : { joinPolicy }), postPolicy, archiveVisibility, moderationPolicy, discoverable, collaborativeInbox, distributionEnabled },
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
      <label className="grp-field">{t("organization.name")}<input value={name} readOnly={Boolean(group.departmentId)} onChange={(e) => setName(e.target.value)} required/></label>
      <label className="grp-field">{t("organization.groups.address")}<input type="email" readOnly={Boolean(group.departmentId)} value={email} onChange={(e) => setEmail(e.target.value)}/></label>
    </div>
    <label className="grp-field">{t("organization.description")}<textarea rows={2} readOnly={Boolean(group.departmentId)} value={description} onChange={(e) => setDescription(e.target.value)}/></label>
    <div className="grp-form-grid">
      <label className="grp-field">{t("organization.groups.settings.joinPolicy")}
        <SelectControl value={group.automatic ? "invited_only" : joinPolicy} disabled={group.automatic} onChange={(e) => setJoinPolicy(e.target.value as GroupJoinPolicy)}>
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
    <label className="grp-check"><Checkbox checked={discoverable} onChange={(e) => setDiscoverable(e.target.checked)}/><span>{t("organization.groups.settings.discoverable")}</span></label>
    <label className="grp-check"><Checkbox checked={collaborativeInbox} onChange={(e) => setCollaborativeInbox(e.target.checked)}/><span>{t("organization.groups.settings.collaborativeInbox")}</span></label>
    <label className="grp-check"><Checkbox checked={distributionEnabled} onChange={(e) => setDistributionEnabled(e.target.checked)}/><span>{t("organization.groups.settings.distributionEnabled")}</span></label>
    <div className="grp-row-end">
      <button type="submit" className="grp-btn primary" disabled={busy || !name.trim()}>{t("organization.save")}</button>
    </div>
  </form>;
}
