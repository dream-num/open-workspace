import { useEffect, useId, useState, type FormEvent } from "react";
import { useSession } from "@open-workspace/client-core/account";
import type { AppPageProps } from "@open-workspace/client-core/apps";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { PageSurface, SurfaceSearchBox } from "@open-workspace/client-core/frames/PageSurface";
import { useLocale, useT } from "@open-workspace/client-core/i18n";
import { useSidebarHeaderAction } from "@open-workspace/client-core/interface";
import { forgetCards } from "@open-workspace/client-core/people/directory";
import { PeoplePicker } from "@open-workspace/client-core/people/PeoplePicker";
import { errorText, Modal } from "@open-workspace/client-core/shell";
import { LoadingBar } from "@open-workspace/client-core/ui/LoadingBar";
import { Banner } from "@open-workspace/client-core/ui/Banner";
import { Button } from "@open-workspace/client-core/ui/Button";
import { Checkbox } from "@open-workspace/client-core/ui/Checkbox";
import { IconButton } from "@open-workspace/client-core/ui/IconButton";
import {
  ArrowDown, ArrowLeft, ArrowUp, Building, Check, ChevronLeft, ChevronRight, Clock3, Folder, Lock, LogOut,
  Mail, Menu, Plus, Search, Settings, Star, UserPlus, Users, X,
} from "@open-workspace/client-core/ui/icons";
import { SelectControl } from "@open-workspace/client-core/ui/Select";
import { Tabs } from "@open-workspace/client-core/ui/Tabs";
import {
  defaultGroupSettings, groupRoles, groupSubscriptions, type ExpandedGroupMember, type GroupDetail,
  type GroupJoinRequest, type GroupRole, type GroupSettingsValues, type GroupSubscription, type GroupTopic,
} from "@open-workspace/core/groups";
import { administers, type GroupMember } from "@open-workspace/core/organization";
import { Favorite, GroupEmpty, GroupError, Subscription, updatePreference } from "./GroupActions";
import { ConversationsTab, ModerationTab, matchesTopic, useConversationDrafts } from "./GroupConversations";
import { AvatarEditor, GroupPolicies, SettingsTab } from "./GroupSettings";
import { ChatChoiceField, GroupSpaces, type ChatChoice } from "./GroupSpaces";
import { GroupPerson, GroupPreview, GroupRoster, MembershipView, useGroupPictures } from "./GroupRoster";
import { FormDialog, useAnswer, useDate } from "./shared";
import "./groups-app.css";

const views = ["my_groups", "recent", "all", "favorite", "stars"] as const;
type View = (typeof views)[number];
type DetailTab = "conversations" | "moderation" | "members" | "settings" | "about" | "subscription";

export default function GroupsApp({ app, route }: AppPageProps) {
  const t = useT();
  const session = useSession();
  const headerAction = useSidebarHeaderAction();
  const [, id, destination, topic] = route.split("/").filter(Boolean).map(safeDecode);
  const [search, setSearch] = useState("");
  const [selectedTab, setSelectedTab] = useState<DetailTab>();
  const tab = selectedTab ?? (destination === "settings" || destination === "members" || destination === "moderation"
    ? destination : "conversations");
  const [view, setView] = useState<View>("my_groups");
  const [creating, setCreating] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [canCreate, setCanCreate] = useState(false);
  useEffect(() => {
    let active = true;
    setCanCreate(false);
    if (session?.principal?.workspace?.role === "guest") return;
    void callCapability<{ allowed: boolean }>("organization.group.creation", {}).then(result => {
      if (active) setCanCreate(result.allowed);
    }, () => undefined);
    return () => { active = false; };
  }, [session?.principal?.workspace?.id, session?.principal?.workspace?.role]);
  useEffect(() => {
    const [path, query] = route.split("?");
    const params = new URLSearchParams(query);
    if (params.get("browse") === "1") setView("all");
    else if (canCreate && params.get("create") === "group") setCreating(true);
    else return;
    window.history.replaceState(null, "", "#" + path);
  }, [route, canCreate]);
  useEffect(() => { setSearch(""); setSelectedTab(undefined); }, [route]);
  const selectTab = (next: DetailTab) => {
    if (next !== tab) setSearch("");
    setSelectedTab(next);
  };
  let searchLabel: string | undefined;
  if (!id) searchLabel = view === "stars" ? "organization.groups.searchTopics" : "organization.groups.app.searchPlaceholder";
  else if (tab === "members") searchLabel = "organization.groups.searchMembers";
  else if (tab === "conversations" || tab === "moderation") searchLabel = "organization.groups.searchTopics";
  const icons = [Users, Clock3, Building, Folder, Star];
  const selectView = (next: View) => { setView(next); setSearch(""); setDrawer(false); };
  const openCreate = () => { setCreating(true); setDrawer(false); };
  const create = canCreate && !headerAction && <button className="grp-compose" onClick={openCreate}>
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
    sidebarAction={headerAction && canCreate && <IconButton icon={Plus} size="sm" label={t("organization.groups.create")} onClick={openCreate}/>}
    barLeading={!headerAction && <button className="grp-icon grp-menu" aria-label={t("organization.groups.app.filterLabel")} onClick={() => setDrawer(true)}><Menu/></button>}
    sidebar={navigation} chrome={{ bodyClassName: "grp-layout" }}
    barSearch={searchLabel && <SurfaceSearchBox value={search} onChange={setSearch} label={t(searchLabel)}/>}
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
      {!id && !drawer && !headerAction && <div className="grp-compact-nav">
        <SelectControl aria-label={t("organization.groups.app.filterLabel")} value={view}
          onChange={e => selectView(e.target.value as View)}>
          {views.map(entry => <option key={entry} value={entry}>{t(`organization.groups.app.filter.${entry}`)}</option>)}
        </SelectControl>
        {create}
      </div>}
      {id ? <GroupDetailView key={id + destination + topic} id={id} tab={tab} setTab={selectTab} topic={topic} search={search} clearSearch={() => setSearch("")} view={view}/>
        : <AllGroupsView key={view} view={view} query={search} clear={() => setSearch("")} browse={() => selectView("all")}/>}
    </main>
  </PageSurface>;
}

function safeDecode(value: string) {
  try { return decodeURIComponent(value); } catch { return value; }
}

const pageSize = 50;

function AllGroupsView({ query, view, clear, browse }: { query: string; view: View; clear: () => void; browse: () => void }) {
  const locale = useLocale();
  const t = useT();
  const date = useDate();
  const session = useSession();
  const [groups, setGroups] = useState<GroupDetail[]>();
  const [leaving, setLeaving] = useState<GroupDetail>();
  const [stars, setStars] = useState<GroupTopic[]>([]);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [partial, setPartial] = useState(false);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<string[]>([]);
  const [managed, setManaged] = useState(false);
  const [reverse, setReverse] = useState(false);
  const [page, setPage] = useState(0);

  useEffect(() => {
    let live = true;
    setPartial(false);
    void callCapability<GroupDetail[]>("organization.group.browse", { filter: view === "my_groups" ? view : "all" }).then(async entries => {
      if (view === "stars") {
        const topics: GroupTopic[] = [];
        let failed = false;
        for (const group of entries) {
          if (!group.preference?.starred?.length || !live) continue;
          const list = await callCapability<GroupTopic[]>("organization.group.topic.list", { groupId: group.id }).catch(() => {
            failed = true;
            return [];
          });
          topics.push(...list.filter(topic => group.preference?.starred?.includes(topic.id)));
        }
        if (live) {
          setPartial(failed);
          setStars(topics.sort((a, b) => b.lastPostAt - a.lastPostAt));
        }
      }
      if (live) setGroups(entries);
    }).catch(cause => { if (live) setError(errorText(cause)); });
    return () => { live = false; };
  }, [revision, view]);
  useEffect(() => { setPage(0); }, [query, managed, reverse]);
  useEffect(() => { setSelected([]); }, [page, query, managed, reverse]);

  const select = (ids: string[]) => {
    setNotice("");
    setSelected(ids);
  };
  const reload = () => { forgetCards(); setError(""); setRevision(n => n + 1); };
  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setNotice("");
    try { await work(); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  };
  const join = (group: GroupDetail) => act(async () => {
    const result = await callCapability<{ joined: boolean }>("organization.group.join", { id: group.id });
    setNotice(t(result.joined ? "organization.groups.app.joinedNotice" : "organization.groups.app.requestedNotice", { name: group.name }));
    reload();
  });
  const change = async (id: string, patch: Parameters<typeof updatePreference>[1]) => {
    const preference = await updatePreference(id, patch);
    setGroups(current => current?.map(group => group.id === id ? { ...group, preference } : group));
    if (patch.topicId) setStars(current => current.filter(topic => topic.id !== patch.topicId));
    if (view === "favorite" && patch.favorite === false) setSelected(current => current.filter(key => key !== id));
  };
  const subscribe = (subscription: GroupSubscription, singleId?: string) => act(async () => {
    if (singleId) {
      await change(singleId, { subscription });
      setNotice(t("organization.groups.subscribed", { count: 1 }));
      return;
    }
    const ids = selected;
    const remaining = [...ids];
    for (const id of ids) {
      try {
        await change(id, { subscription });
        remaining.shift();
      } catch (cause) {
        setSelected(remaining);
        if (remaining.length !== ids.length) setNotice(t("organization.groups.subscribed", { count: ids.length - remaining.length }));
        throw cause;
      }
    }
    setSelected([]);
    setNotice(t("organization.groups.subscribed", { count: ids.length }));
  });
  const matches = (value: string) => value.toLowerCase().includes(query.trim().toLowerCase());
  const filtered = (groups ?? []).filter(group => {
    if (view === "recent" && !group.preference?.lastVisit) return false;
    if (view === "favorite" && !group.preference?.favorite) return false;
    if (managed && group.myRole !== "manager" && group.myRole !== "owner") return false;
    return matches([group.name, group.email, group.description].join(" "));
  });
  if (view === "recent") filtered.sort((a, b) => (b.preference?.lastVisit ?? 0) - (a.preference?.lastVisit ?? 0));
  else filtered.sort((a, b) => a.name.localeCompare(b.name, locale, { numeric: true, sensitivity: "base" }));
  if (reverse) filtered.reverse();
  const groupNames = new Map(groups?.map(group => [group.id, group.name]));
  const shownStars = stars.filter(topic => matchesTopic(topic, query) || matches(groupNames.get(topic.groupId) ?? ""));
  const count = view === "stars" ? shownStars.length : filtered.length;
  const current = Math.min(page, Math.max(0, Math.ceil(count / pageSize) - 1));
  const start = current * pageSize;
  const end = Math.min(start + pageSize, count);
  const rows = filtered.slice(start, end);
  const selectable = rows.filter(group => group.isMember && group.email && group.settings.distributionEnabled).map(group => group.id);
  const pageStars = shownStars.slice(start, end);
  const pictures = useGroupPictures(pageStars.map(topic => topic.authorId));
  const searching = Boolean(query.trim() || managed);
  const emptyIcon = searching ? <Search size={48}/> : view === "recent" ? <Clock3 size={48}/> :
    view === "stars" || view === "favorite" ? <Star size={48}/> : <Users size={48}/>;

  return <>
    <div className="grp-toolbar grp-browse">
      <h1>{t(`organization.groups.app.filter.${view}`)}{groups && <small>{t("organization.spaces.count", { count })}</small>}</h1>
      <div className="grp-row-end">
        {view === "my_groups" && <label className="grp-check"><Checkbox disabled={busy} checked={managed} onChange={e => setManaged(e.target.checked)}/>{t("organization.groups.app.filter.managed")}</label>}
        {count > pageSize && <div className="grp-pager">
          <span className="grp-meta">{t("organization.groups.range", { start: start + 1, end, count })}</span>
          <IconButton icon={ChevronLeft} size="sm" disabled={busy || !current} label={t("organization.groups.previous")} onClick={() => setPage(current - 1)}/>
          <IconButton icon={ChevronRight} size="sm" disabled={busy || end === count} label={t("organization.groups.next")} onClick={() => setPage(current + 1)}/>
        </div>}
      </div>
    </div>
    <GroupError message={error} retry={!groups ? reload : undefined}/>
    {partial && <GroupError message={t("organization.groups.starredUnavailable")} retry={reload}/>}
    {notice && <Banner tone="success">{notice}</Banner>}
    {!groups && !error && <LoadingBar label={t("organization.loading")}/>}
    {groups && !count && !partial && <GroupEmpty icon={emptyIcon} title={t(searching
      ? view === "stars" ? "organization.groups.noMatchingTopics" : "organization.groups.app.empty"
      : `organization.groups.emptyView.${view}`)}>
      {searching ? <Button onClick={() => { clear(); setManaged(false); }}>{t("organization.groups.resetFilters")}</Button> :
        view !== "all" && <Button variant="outlined" onClick={browse}>{t("organization.groups.browse")}</Button>}
    </GroupEmpty>}
    {selected.length > 0 && <div className="grp-bulk" aria-busy={busy}>
      <IconButton icon={X} size="sm" label={t("organization.groups.clearSelection")} disabled={busy} onClick={() => setSelected([])}/>
      <strong role="status">{t("organization.groups.selected", { count: selected.length })}</strong>
      <SelectControl aria-label={t("organization.groups.bulk")} value="" disabled={busy}
        onChange={event => void subscribe(event.target.value as GroupSubscription)}>
        <option disabled value="">{t("organization.groups.bulk")}</option>
        {groupSubscriptions.map(option => <option key={option} value={option}>{t(`organization.groups.subscription.${option}`)}</option>)}
      </SelectControl>
    </div>}
    {view === "stars" ? pageStars.map(topic => <article key={topic.id} className="grp-star-row">
      <Favorite topic active disabled={busy} select={() => void act(() => change(topic.groupId, { topicId: topic.id, starred: false }))}/>
      <div>
        <a className="grp-name" href={`#/groups/${encodeURIComponent(topic.groupId)}/conversations/${encodeURIComponent(topic.id)}`}>{topic.subject}</a>
        <small className="grp-meta">{groupNames.get(topic.groupId)}</small>
      </div>
      <GroupPerson id={topic.authorId} name={topic.authorName} picture={pictures.get(topic.authorId)} size={28}/>
      <span className="grp-meta">{t("organization.groups.app.postCount", { count: topic.postCount })}</span>
      <time className="grp-meta">{date(topic.lastPostAt)}</time>
    </article>) : rows.length > 0 && <>
      <div className="grp-record grp-columns">
        <Checkbox aria-label={t("organization.groups.selectAll")} checked={!!selected.length && selected.length === selectable.length}
          indeterminate={!!selected.length && selected.length < selectable.length}
          disabled={busy || !selectable.length} onChange={e => select(e.target.checked ? selectable : [])}/>
        <button disabled={busy} onClick={() => setReverse(!reverse)}>{t("organization.groups.app.title")}{reverse ? <ArrowDown size={16}/> : <ArrowUp size={16}/>}</button>
        <span className="grp-date">{t(view === "recent" ? "organization.groups.visited" : "organization.groups.joinDate")}</span>
        <span className="grp-subscription-title">{t("organization.groups.subscription")}</span>
      </div>
      {rows.map(group => {
        const url = `#/groups/${encodeURIComponent(group.id)}`;
        const manages = administers(session?.principal?.workspace?.role) || group.myRole === "owner" || group.myRole === "manager";
        return <article className="grp-record" data-selected={selected.includes(group.id) || undefined} key={group.id}>
          <Checkbox aria-label={group.name} disabled={busy || !selectable.includes(group.id)} checked={selected.includes(group.id)}
            onChange={e => select(e.target.checked ? [...selected, group.id] : selected.filter(id => id !== group.id))}/>
          <div className="grp-name-cell">
            <GroupPreview group={group} revision={revision}/>
            <a className="grp-name" href={url}>{group.name}
              <small>{group.email ?? group.description ?? t("organization.groups.app.memberCount", { count: group.memberCount })}</small>
            </a>
            {group.membershipLocked && <Lock size={16} aria-label={t("organization.groups.managedMembers")}/>}
          </div>
          <span className="grp-date">{date(view === "recent" ? group.preference?.lastVisit : group.joinedAt)}</span>
          <div className="grp-choice">
            {selectable.includes(group.id) ? <Subscription value={group.preference?.subscription} disabled={busy}
              change={subscription => void subscribe(subscription, group.id)}/>
              : !group.isMember && !group.membershipLocked && !group.automatic && group.settings.joinPolicy !== "invited_only"
                ? <Button variant="outlined" size="sm" disabled={busy || group.hasPendingJoinRequest} onClick={() => void join(group)}>
                  {t(group.hasPendingJoinRequest ? "organization.groups.app.pendingRequest" : group.settings.joinPolicy === "open" ? "organization.groups.app.join" : "organization.groups.app.requestJoin")}
                </Button> : <span className="grp-meta">{t(group.isMember ? "organization.groups.webOnly" : "organization.groups.joinPolicy.invited_only")}</span>}
          </div>
          <div className="grp-actions">
            {manages && <IconButton icon={Settings} size="sm" label={t("organization.groups.app.tabSettings")} href={url + "/settings"}/>}
            {manages && !group.automatic && !group.membershipLocked && <IconButton icon={UserPlus} size="sm" label={t("organization.groups.addMembers")} href={url + "/members"}/>}
            {group.myRole && !group.automatic && !group.membershipLocked && <IconButton icon={LogOut} size="sm"
              disabled={busy} label={t("organization.groups.app.leave")} onClick={() => setLeaving(group)}/>}
            <Favorite disabled={busy} active={group.preference?.favorite} select={() => void act(() => change(group.id, { favorite: !group.preference?.favorite }))}/>
          </div>
        </article>;
      })}
    </>}
    {leaving && <LeaveGroupDialog group={leaving} onClose={() => setLeaving(undefined)} onLeft={() => {
      setSelected([]);
      setNotice(t("organization.groups.app.leftNotice", { name: leaving.name }));
      reload();
    }}/>}
  </>;
}

function LeaveGroupDialog({ group, onClose, onLeft }: { group: GroupDetail; onClose: () => void; onLeft: () => void }) {
  const t = useT();
  return <FormDialog title={t("organization.groups.app.leave")} action={t("organization.groups.app.leave")} destructive
    onClose={onClose} onSubmit={() => callCapability("organization.group.leave", { id: group.id }).then(onLeft)}>
    <p>{t("organization.groups.confirmLeave", { name: group.name })}</p>
  </FormDialog>;
}

function CreateGroupModal({ onClose, onCreated }: { onClose: () => void; onCreated: (group: GroupDetail, choice: ChatChoice) => void }) {
  const [chat, setChat] = useState<ChatChoice>("none");
  const t = useT();
  const titleId = useId();
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [avatar, setAvatar] = useState<string | null>();
  const [reading, setReading] = useState(false);
  const [step, setStep] = useState(1);
  const [subscription, setSubscription] = useState<GroupSubscription>("each");
  const [people, setPeople] = useState<{ id: string; name: string; picture?: string; role: "member" | "manager" }[]>([]);
  const [settings, setSettings] = useState<GroupSettingsValues>({ ...defaultGroupSettings, joinPolicy: "ask" });
  const actor = useSession()?.principal?.user;
  const [description, setDescription] = useState("");
  const steps = ["organization.groups.groupDetails", "organization.groups.joinSettings", "organization.groups.addMembers"];
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || reading || !name.trim()) return;
    if (step < 3) { setStep(step + 1); return; }
    setBusy(true); setError("");
    try {
      const created = await callCapability<GroupDetail>("organization.group.create", {
        name: name.trim(),
        ...(email.trim() ? { email: email.trim() } : {}),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(avatar ? { avatarPng: avatar } : {}),
        initialMembers: people.map(({ id, role }) => ({ id, role })),
        subscription: email.trim() ? subscription : "each",
        settings,
      });
      onCreated(created, chat);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return <Modal className="og-dialog grp-create-dialog" labelledBy={titleId} onClose={() => { if (!busy) onClose(); }}>
    <form className="grp-create" onSubmit={(e) => void submit(e)}>
      <h2 id={titleId}>{t("organization.groups.create")}</h2>
      <ol className="grp-progress" aria-live="polite">
        {steps.map((label, i) => <li key={label} aria-current={i + 1 === step ? "step" : undefined} data-complete={i < step - 1 || undefined}>
          <span>{i < step - 1 ? <Check size={16}/> : i + 1}</span>{t(label)}
        </li>)}
      </ol>
      <GroupError message={error}/>
      {step === 1 && <>
        <AvatarEditor name={name} value={avatar} change={setAvatar} reading={reading} setReading={setReading}/>
        <label className="grp-field">{t("organization.name")}<input value={name} onChange={(e) => setName(e.target.value)} autoFocus maxLength={160} required/></label>
        <label className="grp-field">{t("organization.groups.address")}<input type="email" aria-describedby={titleId + "-address"} placeholder={t("organization.groups.app.emailPlaceholder")} value={email} onChange={(e) => setEmail(e.target.value)}/></label>
        <p className="grp-meta" id={titleId + "-address"}>{t("organization.groups.noMail")}</p>
        <label className="grp-field">{t("organization.description")}<textarea rows={2} maxLength={1000} value={description} onChange={(e) => setDescription(e.target.value)}/></label>
      </>}
      {step === 2 && <div className="grp-policies"><GroupPolicies value={settings} change={setSettings}/></div>}
      {step === 3 && <>
        {actor && <div className="grp-toolbar">
          <GroupPerson id={actor.id} name={actor.name} picture={actor.picture}/>
          <span className="grp-badge primary">{t("organization.groups.role.owner")}</span>
        </div>}
        <PeoplePicker label={t("organization.groups.addWho")} placeholder={t("organization.groups.choose")} kinds={["person"]}
          exclude={[actor?.id ?? "", ...people.map(p => p.id)]}
          onPick={entry => setPeople([...people, { id: entry.id, name: entry.name, picture: entry.picture, role: "member" }])}/>
        {people.map(person => <div className="grp-toolbar grp-invite" key={person.id}>
          <GroupPerson id={person.id} name={person.name} picture={person.picture}/>
          <SelectControl aria-label={t("organization.roleOf", { name: person.name })} value={person.role} onChange={e => setPeople(people.map(p =>
            p.id === person.id ? { ...p, role: e.target.value as "manager" | "member" } : p))}>
            <option value="member">{t("organization.groups.role.member")}</option>
            <option value="manager">{t("organization.groups.role.manager")}</option>
          </SelectControl>
          <button type="button" className="grp-icon" aria-label={t("organization.groups.removeName", { name: person.name })} onClick={() => setPeople(people.filter(p => p.id !== person.id))}><X/></button>
        </div>)}
        <ChatChoiceField choice={chat} change={setChat}/>
        {email.trim() && <label className="grp-field">{t("organization.groups.initialSubscription")}<Subscription value={subscription} change={setSubscription}/></label>}
      </>}
      <div className="grp-row-end">
        {step > 1 && <Button disabled={busy} onClick={() => { setError(""); setStep(step - 1); }}>{t("organization.groups.previous")}</Button>}
        <Button onClick={onClose} disabled={busy}>{t("organization.cancel")}</Button>
        <Button type="submit" variant="filled" disabled={busy || reading || !name.trim()}>{t(step === 3 ? "organization.create" : "organization.groups.next")}</Button>
      </div>
    </form>
  </Modal>;
}

function GroupDetailView({ id, tab, setTab, topic, search, clearSearch, view }: {
  id: string; tab: DetailTab; setTab: (tab: DetailTab) => void; topic?: string; search: string; clearSearch: () => void; view: View;
}) {
  const t = useT();
  const session = useSession();
  const isOrgAdmin = administers(session?.principal?.workspace?.role) || Boolean(session?.principal?.scopes.includes("admin"));
  const [group, setGroup] = useState<GroupDetail>();
  const conversations = useConversationDrafts(topic);
  const [leaving, setLeaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const date = useDate();
  const [refresh, setRefresh] = useState(0);
  const [portrait, setPortrait] = useState(0);
  const refreshPortrait = () => {
    forgetCards();
    setPortrait(value => value + 1);
  };

  useEffect(() => {
    let live = true;
    setError("");
    void callCapability<GroupDetail>("organization.group.get", { id }).then(result => {
      if (live) setGroup(result);
    }, cause => { if (live) setError(errorText(cause)); });
    return () => { live = false; };
  }, [id, refresh]);

  const manages = Boolean(group && (isOrgAdmin || group.myRole === "owner" || group.myRole === "manager"));
  const owns = Boolean(group && (isOrgAdmin || group.myRole === "owner"));
  const archive = group?.settings.archiveVisibility;
  const posts = group?.settings.postPolicy;
  const canRead = owns || archive === "organization" || (archive === "managers" && manages) || (archive === "members" && Boolean(group?.isMember));
  const canPost = owns || posts === "anyone" || posts === "organization" || (posts === "managers" && manages) || (posts === "members" && Boolean(group?.isMember));
  const membershipBlocked = Boolean(group?.automatic || group?.membershipLocked);
  useEffect(() => {
    if (!group) return;
    if (tab === "settings" && !manages) setTab("conversations");
    if (tab === "moderation" && (!manages || !canRead)) setTab("conversations");
    if (tab === "subscription" && (!group.isMember || !group.email || !group.settings.distributionEnabled)) setTab("conversations");
  }, [group, manages, canRead, tab, setTab]);
  useEffect(() => { void updatePreference(id, { visit: true }).catch(cause => setError(errorText(cause))); }, [id]);
  const save = (patch: Parameters<typeof updatePreference>[1]) => {
    setSaving(true);
    setError("");
    setNotice("");
    void updatePreference(id, patch).then(preference => {
      setGroup(current => current && { ...current, preference });
      if (patch.subscription) setNotice(t("organization.saved"));
    }, cause => setError(errorText(cause))).finally(() => setSaving(false));
  };

  const tabs: { value: DetailTab; label: string }[] = [];
  if (group) {
    tabs.push({ value: "conversations", label: t(group.settings.collaborativeInbox ? "organization.groups.app.tabInbox" : "organization.groups.app.tabConversations") });
    if (manages && canRead) {
      const count = group.pendingModerationCount;
      tabs.push({ value: "moderation", label: count ? t("organization.groups.moderationCount", { count }) : t("organization.groups.app.tabModeration") });
    }
    tabs.push({ value: "members", label: t("organization.groups.membersCount", { count: group.memberCount }) });
    tabs.push({ value: "about", label: t("organization.groups.about") });
    if (group.isMember && group.email && group.settings.distributionEnabled) {
      tabs.push({ value: "subscription", label: t("organization.groups.mySettings") });
    }
    if (manages) tabs.push({ value: "settings", label: t("organization.groups.app.tabSettings") });
  }

  const join = async () => {
    if (!group || saving) return;
    setSaving(true);
    setError(""); setNotice("");
    try {
      const res = await callCapability<{ joined: boolean }>("organization.group.join", { id });
      refreshPortrait();
      setNotice(t(res.joined ? "organization.groups.app.joinedNotice" : "organization.groups.app.requestedNotice", { name: group.name }));
      setRefresh(n => n + 1);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  };

  return <>
    <a className="og-back" href="#/groups"><ArrowLeft size={18}/>{t(`organization.groups.app.filter.${view}`)}</a>
    <GroupError message={error} retry={!group ? () => setRefresh(n => n + 1) : undefined}/>
    {notice && <Banner tone="success">{notice}</Banner>}
    {!group && !error && <LoadingBar label={t("organization.loading")}/>}
    {group && <>
      <div className="grp-toolbar">
        <div className="grp-identity">
          <GroupPreview group={group} revision={portrait} size={48}/>
          <div>
            <h1>{group.name}</h1>
            <div className="grp-meta">
              {[group.email, group.description].filter(Boolean).join(" · ")}
            </div>
          </div>
        </div>
        <div className="grp-card-actions">
          <Favorite disabled={saving} active={group.preference?.favorite} select={() => save({ favorite: !group.preference?.favorite })}/>
          {group.myRole && <span className="grp-badge primary">{t(`organization.groups.role.${group.myRole}`)}</span>}
          {group.settings.collaborativeInbox && <span className="grp-badge">{t("organization.groups.app.collaborativeBadge")}</span>}
          {!group.isMember && !membershipBlocked && group.settings.joinPolicy !== "invited_only" && !group.hasPendingJoinRequest && (
            <Button variant="filled" disabled={saving} onClick={() => void join()}>
              {group.settings.joinPolicy === "open" ? t("organization.groups.app.join") : t("organization.groups.app.requestJoin")}
            </Button>
          )}
          {group.hasPendingJoinRequest && <span className="grp-badge">{t("organization.groups.app.pendingRequest")}</span>}
          {group.myRole && !membershipBlocked && (
            <Button variant="outlined" icon={LogOut} disabled={saving} onClick={() => setLeaving(true)}>{t("organization.groups.app.leave")}</Button>
          )}
        </div>
      </div>

      {leaving && <LeaveGroupDialog group={group} onClose={() => setLeaving(false)} onLeft={() => {
        refreshPortrait();
        setGroup(undefined);
        setNotice(t("organization.groups.app.leftNotice", { name: group.name }));
        setTab("conversations");
        setRefresh(n => n + 1);
      }}/>}
      {membershipBlocked && <div className="grp-lock-banner" role="status">
        <Lock size={16}/>
        <span>{t("organization.groups.managedMembers")}</span>
      </div>}

      <Tabs className="grp-tabs" aria-label={group.name} value={tab} onValueChange={value => { setNotice(""); setTab(value as DetailTab); }} items={tabs}/>
      <SelectControl className="grp-section" aria-label={t("organization.groups.section")} value={tab}
        onChange={event => { setNotice(""); setTab(event.target.value as DetailTab); }}>
        {tabs.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
      </SelectControl>

      {tab === "about" && <section className="grp-panel">
        <h2>{t("organization.groups.groupDetails")}</h2>
        <dl className="grp-about">
          <div><dt>{t("organization.groups.members")}</dt><dd><Button size="sm" icon={Users} onClick={() => setTab("members")}>
            {t("organization.groups.app.memberCount", { count: group.memberCount })}</Button></dd></div>
          {group.joinedAt && <div><dt>{t("organization.groups.joinDate")}</dt><dd>{date(group.joinedAt)}</dd></div>}
          {group.email && <div><dt>{t("organization.groups.address")}</dt><dd>{group.email}</dd></div>}
          {group.description && <div><dt>{t("organization.description")}</dt><dd>{group.description}</dd></div>}
          <div><dt>{t("organization.groups.settings.joinPolicy")}</dt><dd>{t(`organization.groups.joinPolicy.${group.settings.joinPolicy}`)}</dd></div>
          <div><dt>{t("organization.groups.settings.postPolicy")}</dt><dd>{t(`organization.groups.postPolicy.${group.settings.postPolicy}`)}</dd></div>
          <div><dt>{t("organization.groups.settings.archiveVisibility")}</dt><dd>{t(`organization.groups.archiveVisibility.${group.settings.archiveVisibility}`)}</dd></div>
          <div><dt>{t("organization.groups.settings.moderationPolicy")}</dt><dd>{t(`organization.groups.moderationPolicy.${group.settings.moderationPolicy}`)}</dd></div>
        </dl>
      </section>}
      {tab === "subscription" && <section className="grp-panel grp-delivery">
        <h2><Mail size={20}/>{t("organization.groups.delivery")}</h2>
        <label className="grp-field">{t("organization.groups.subscription")}
          <Subscription value={group.preference?.subscription} disabled={saving} change={subscription => save({ subscription })}/>
        </label>
        <span className="grp-meta">{t("organization.groups.subscriptionHint")}</span>
      </section>}
      {tab === "conversations" && <ConversationsTab group={group} conversations={conversations} search={search} clearSearch={clearSearch}
        manages={manages} canRead={canRead} canPost={canPost} saving={saving} star={(topicId, starred) => save({ topicId, starred })}
        onChanged={() => setRefresh(n => n + 1)}/>}
      {tab === "moderation" && manages && canRead && <ModerationTab group={group} search={search} clearSearch={clearSearch} onChanged={() => setRefresh(n => n + 1)}/>}
      {tab === "members" && <MembersTab group={group} manages={manages} owns={owns} membershipBlocked={membershipBlocked} search={search} onChanged={() => { refreshPortrait(); setRefresh(n => n + 1); }}/>}
      {tab === "settings" && manages && !group.departmentId && <GroupSpaces group={group} initial={topic}/>}
      {tab === "settings" && manages && <SettingsTab group={group} isOrgAdmin={isOrgAdmin} onSaved={updated => { setGroup(updated); refreshPortrait(); }}/>}
    </>}
  </>;
}

function MembersTab({ group, manages, owns, membershipBlocked, search, onChanged }: {
  group: GroupDetail; manages: boolean; owns: boolean; membershipBlocked: boolean; search: string; onChanged: () => void;
}) {
  const t = useT();
  const [showExpanded, setShowExpanded] = useState(false);
  const [rejecting, setRejecting] = useState<GroupJoinRequest>();
  const [addRole, setAddRole] = useState<GroupRole>("member");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const picker = useId();
  const id = group.id;
  const members = useAnswer<GroupMember[]>("organization.group.members", { id });
  const requests = useAnswer<GroupJoinRequest[]>(manages ? "organization.group.joinrequest.list" : undefined, { id, state: "pending" });
  const expanded = useAnswer<{ effectiveCount: number; members: ExpandedGroupMember[] }>(
    showExpanded ? "organization.group.members.expanded" : undefined, { id });
  const pending = manages && !requests.failure ? requests.answer ?? [] : [];
  const pictures = useGroupPictures(pending.map(request => request.userId));
  const matches = pending.filter(request => [request.userName, request.userEmail].join(" ").toLowerCase().includes(search.trim().toLowerCase()));
  const current = showExpanded ? expanded : members;

  const reload = () => {
    members.reload();
    requests.reload();
    expanded.reload();
    onChanged();
  };
  const act = async (work: Promise<unknown>) => {
    setBusy(true); setError("");
    try { await work; reload(); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(false); }
  };
  const excluded = [id, ...(members.answer ?? []).map(member => member.id)];

  return <section className="grp-panel grp-members">
    <GroupError message={error}/>
    <GroupError message={current.failure} retry={current.reload}/>
    {manages && <GroupError message={requests.failure} retry={requests.reload}/>}
    <div className="grp-toolbar">
      <MembershipView expanded={showExpanded} count={expanded.answer?.effectiveCount} change={setShowExpanded}/>
      {manages && !membershipBlocked && <div className="grp-add">
        <div className="grp-field">
          <label htmlFor={picker}><UserPlus size={16}/>{t("organization.groups.addMembers")}</label>
          <PeoplePicker inputId={picker} label={t("organization.groups.addWho")} placeholder={t("organization.groups.choose")}
            kinds={["person", "group"]} exclude={excluded} disabled={busy || !members.answer || Boolean(members.failure)}
            onPick={entry => void act(callCapability("organization.group.member.add", {
              id, kind: entry.kind === "group" ? "group" : "user", member: entry.id,
              ...(entry.kind === "person" ? { role: addRole } : {}),
            }))}/>
        </div>
        <label className="grp-field">{t("organization.role")}
          <SelectControl value={addRole} disabled={busy} onChange={e => setAddRole(e.target.value as GroupRole)}>
            {groupRoles.filter(r => r === "member" || owns).map(r => <option key={r} value={r}>{t(`organization.groups.role.${r}`)}</option>)}
          </SelectControl>
        </label>
      </div>}
    </div>

    {matches.length > 0 && <div className="grp-requests">
      <h3>{t("organization.groups.app.joinRequests")}</h3>
      {matches.map(req => <div key={req.id} className="grp-card">
        <div className="grp-card-main">
          <GroupPerson id={req.userId} name={req.userName} picture={pictures.get(req.userId)}/>
          <span className="grp-meta">{[req.userEmail, req.message].filter(Boolean).join(" · ")}</span>
        </div>
        <div className="grp-card-actions">
          <Button variant="filled" icon={Check} disabled={busy || membershipBlocked}
            onClick={() => void act(callCapability("organization.group.joinrequest.decide", { groupId: id, requestId: req.id, decision: "approve" }))}>
            {t("organization.groups.app.approve")}
          </Button>
          <Button variant="outlined" icon={X} disabled={busy} onClick={() => setRejecting(req)}>{t("organization.groups.app.reject")}</Button>
        </div>
      </div>)}
    </div>}

    {rejecting && <FormDialog title={t("organization.groups.rejectRequest", { name: rejecting.userName })}
      destructive action={t("organization.groups.app.reject")} onClose={() => setRejecting(undefined)}
      onSubmit={() => callCapability("organization.group.joinrequest.decide", { groupId: id, requestId: rejecting.id, decision: "reject" }).then(reload)}>
      <p>{t("organization.groups.requestImpact", { group: group.name })}</p>
    </FormDialog>}
    {!current.answer && !current.failure && <LoadingBar label={t("organization.loading")}/>}
    {!showExpanded && members.answer && !members.failure && <GroupRoster expanded={false} members={members.answer}
      query={search} groupPath="#/groups/" groupName={group.name}
      role={member => owns && !group.automatic ? (
        <SelectControl aria-label={t("organization.roleOf", { name: member.name })} value={member.role ?? "member"} disabled={busy}
          onChange={e => void act(callCapability("organization.group.member.role.set", { id, userId: member.id, role: e.target.value as GroupRole }))}>
          {groupRoles.map(r => <option key={r} value={r}>{t(`organization.groups.role.${r}`)}</option>)}
        </SelectControl>
      ) : t(`organization.groups.role.${member.role ?? "member"}`)}
      disabled={member => busy || membershipBlocked || (!owns && (member.role === "owner" || member.role === "manager"))}
      remove={manages ? member => callCapability("organization.group.member.remove", { id, kind: member.kind, member: member.id }).then(reload) : undefined}/>}
    {showExpanded && expanded.answer && !expanded.failure && <GroupRoster expanded members={expanded.answer.members}
      query={search} groupPath="#/groups/" groupName={group.name}/>}
  </section>;
}
